import { inflateRawSync, inflateSync } from 'node:zlib';
import { markdownLines } from './markdown.js';
import { redactEmbeddedUrls } from './url.js';
import { stripUnsafeControls } from './text.js';

const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_PDF_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_PDF_ARRAY_DEPTH = 64;
const MAX_PDF_INLINE_IMAGE_HEADER_BYTES = 16 * 1024;
const MAX_PDF_INLINE_IMAGE_INPUT_BYTES = 64 * 1024;
const MAX_PDF_STREAM_METADATA_BYTES = 4 * 1024;
const PDF_SPACE = /^[\u0000\t\n\f\r ]$/;
const PDF_DELIMITER = /^[()[\]<>%/]$/;

// PDFDocEncoding uses these characters in place of Latin-1, per ISO 32000-1 Table D.2.
const PDF_DOC_ACCENTS = '˘ˇˆ˙˝˛˚˜'; // 0x18–0x1f
const PDF_DOC_SYMBOLS = '•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž�€'; // 0x80–0xa0
type PdfStringEncoding = 'latin1' | 'pdfDoc';

function pdfString(bytes: Buffer, encoding: PdfStringEncoding): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.alloc(bytes.length - 2);
    for (let index = 2; index + 1 < bytes.length; index += 2) {
      swapped[index - 2] = bytes[index + 1];
      swapped[index - 1] = bytes[index];
    }
    return swapped.toString('utf16le');
  }
  const text = bytes.toString('latin1');
  if (encoding === 'latin1') return text;
  return text.replace(/[\x18-\x1f\x7f-\xa0\xad]/g, (character) => {
    const code = character.charCodeAt(0);
    if (code < 0x20) return PDF_DOC_ACCENTS[code - 0x18];
    if (code >= 0x80 && code <= 0xa0) return PDF_DOC_SYMBOLS[code - 0x80];
    return '\ufffd';
  });
}

function pdfLiteral(value: string, encoding: PdfStringEncoding): string {
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  let result = '';
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== '\\') {
      result += value[index];
      continue;
    }
    const next = value[index + 1];
    if (next === '\r' || next === '\n') {
      index++;
      if (next === '\r' && value[index + 1] === '\n') index++;
      continue;
    }
    if (next && /^[0-7]$/.test(next)) {
      let digits = next;
      while (digits.length < 3 && /^[0-7]$/.test(value[index + 1 + digits.length]))
        digits += value[index + 1 + digits.length];
      index += digits.length;
      result += String.fromCharCode(Number.parseInt(digits, 8));
      continue;
    }
    result += (next && escapes[next]) || next || '\\';
    if (next) index++;
  }
  return pdfString(Buffer.from(result, 'latin1'), encoding);
}

function pdfHex(value: string, encoding: PdfStringEncoding): string {
  value = value.replace(/\s/g, '');
  return pdfString(Buffer.from(value.length % 2 ? `${value}0` : value, 'hex'), encoding);
}

type PdfToken =
  | { kind: 'text'; value: string }
  | { kind: 'array'; values: PdfToken[] }
  | { kind: 'word'; value: string };

interface PdfTokenScan {
  start?: number;
  arrayDepth?: number;
  maxTokens?: number;
  contentLimits?: PdfLimits;
  stringEncoding?: PdfStringEncoding;
}

function pdfTokens(
  source: string,
  {
    start = 0,
    arrayDepth = 0,
    maxTokens = Number.POSITIVE_INFINITY,
    contentLimits,
    stringEncoding = 'latin1',
  }: PdfTokenScan = {},
): { tokens: PdfToken[]; next: number } {
  const tokens: PdfToken[] = [];
  let index = start;
  while (index < source.length && tokens.length < maxTokens) {
    const char = source[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (arrayDepth > 0 && char === ']') return { tokens, next: index + 1 };
    if (char === '%') {
      const end = source.slice(index + 1).search(/[\r\n]/);
      index = end < 0 ? source.length : index + end + 2;
      continue;
    }
    if (char === '(') {
      let literalDepth = 1;
      let value = '';
      index++;
      while (index < source.length && literalDepth > 0) {
        const current = source[index];
        if (current === '\\') {
          value += current;
          index++;
          if (index < source.length) value += source[index++];
          continue;
        }
        if (current === '(') literalDepth++;
        else if (current === ')') {
          literalDepth--;
          if (!literalDepth) {
            index++;
            break;
          }
        }
        value += current;
        index++;
      }
      tokens.push({ kind: 'text', value: pdfLiteral(value, stringEncoding) });
      continue;
    }
    if (char === '<' && source[index + 1] !== '<') {
      const end = source.indexOf('>', index + 1);
      if (end >= 0) {
        tokens.push({ kind: 'text', value: pdfHex(source.slice(index + 1, end), stringEncoding) });
        index = end + 1;
        continue;
      }
    }
    if ((char === '<' || char === '>') && source[index + 1] === char) {
      tokens.push({ kind: 'word', value: char + char });
      index += 2;
      continue;
    }
    if (char === '[') {
      if (arrayDepth >= MAX_PDF_ARRAY_DEPTH) {
        let nesting = 1;
        while (++index < source.length && nesting) {
          if (source[index] === '[') nesting++;
          if (source[index] === ']') nesting--;
        }
        continue;
      }
      const nested = pdfTokens(source, {
        start: index + 1,
        arrayDepth: arrayDepth + 1,
        stringEncoding,
      });
      tokens.push({ kind: 'array', values: nested.tokens });
      index = nested.next;
      continue;
    }
    let end = index + 1;
    while (end < source.length && !/[\s()[\]<>%/]/.test(source[end])) end++;
    const value = source.slice(index, end);
    tokens.push({ kind: 'word', value });
    if (value === 'BI' && contentLimits) {
      const imageEnd = pdfInlineImageEnd(source, end, contentLimits);
      if (imageEnd === undefined) {
        contentLimits.notes.add(
          'Some PDF inline images could not be skipped safely; later text may be missing.',
        );
        return { tokens, next: source.length };
      }
      end = imageEnd;
    }
    index = end;
  }
  return { tokens, next: index };
}

function firstPdfToken(source: string | undefined): PdfToken | undefined {
  return source === undefined ? undefined : pdfTokens(source, { maxTokens: 1 }).tokens[0];
}

type PdfMatrix = [number, number, number, number, number, number];
interface PdfTextChunk {
  text: string;
  x?: number;
  y?: number;
}

function pdfMultiply(left: PdfMatrix, right: PdfMatrix): PdfMatrix {
  const [a, b, c, d, e, f] = left;
  const [g, h, i, j, k, l] = right;
  return [
    a * g + c * h,
    b * g + d * h,
    a * i + c * j,
    b * i + d * j,
    a * k + c * l + e,
    b * k + d * l + f,
  ];
}

function pdfNumber(token: PdfToken | undefined): number | undefined {
  if (token?.kind !== 'word' || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token.value)) return undefined;
  const value = Number(token.value);
  return Number.isFinite(value) ? value : undefined;
}

const INLINE_IMAGE_KEYS: Record<string, string> = {
  '/W': '/Width',
  '/H': '/Height',
  '/BPC': '/BitsPerComponent',
  '/CS': '/ColorSpace',
  '/IM': '/ImageMask',
  '/F': '/Filter',
  '/DP': '/DecodeParms',
  '/D': '/Decode',
  '/I': '/Interpolate',
};

const IMAGE_DEVICE_COMPONENTS = new Map([
  ['/G', 1],
  ['/DeviceGray', 1],
  ['/RGB', 3],
  ['/DeviceRGB', 3],
  ['/CMYK', 4],
  ['/DeviceCMYK', 4],
]);

function pdfInlineImageSize(
  fields: Map<string, PdfToken>,
): { bytes: number; rows: number } | undefined {
  const width = pdfNumber(fields.get('/Width'));
  const rows = pdfNumber(fields.get('/Height'));
  if (!width || !rows || !Number.isSafeInteger(width) || !Number.isSafeInteger(rows))
    return undefined;
  if (width < 1 || rows < 1) return undefined;

  const mask = fields.get('/ImageMask');
  if (mask && (mask.kind !== 'word' || !['true', 'false'].includes(mask.value))) return undefined;
  const imageMask = mask?.value === 'true';
  const bitsField = fields.get('/BitsPerComponent');
  const bits = imageMask && !bitsField ? 1 : pdfNumber(bitsField);
  if (!bits || ![1, 2, 4, 8, 16].includes(bits) || (imageMask && bits !== 1)) return undefined;

  const color = fields.get('/ColorSpace');
  let components: number | undefined;
  if (imageMask) components = 1;
  else if (color?.kind === 'word') components = IMAGE_DEVICE_COMPONENTS.get(color.value);
  else if (color?.kind === 'array') {
    const [kind, base, high, lookup] = color.values;
    const maximum = pdfNumber(high);
    if (
      color.values.length === 4 &&
      kind.kind === 'word' &&
      ['/Indexed', '/I'].includes(kind.value) &&
      base.kind === 'word' &&
      IMAGE_DEVICE_COMPONENTS.has(base.value) &&
      maximum !== undefined &&
      Number.isInteger(maximum) &&
      maximum >= 0 &&
      maximum <= 255 &&
      lookup.kind === 'text'
    )
      components = 1;
  }
  if (!components) return undefined;
  const rowBits = width * components * bits;
  const bytes = Math.ceil(rowBits / 8) * rows;
  return Number.isSafeInteger(rowBits) && bytes <= MAX_PDF_STREAM_BYTES
    ? { bytes, rows }
    : undefined;
}

function pdfInlineImageEndMarker(
  source: string,
  end: number | undefined,
  hasAsciiDelimiter = false,
): number | undefined {
  if (end === undefined || (!hasAsciiDelimiter && !PDF_SPACE.test(source[end] || '')))
    return undefined;
  while (PDF_SPACE.test(source[end] || '')) end++;
  if (source.slice(end, end + 2) !== 'EI') return undefined;
  const after = source[end + 2];
  return !after || PDF_SPACE.test(after) || PDF_DELIMITER.test(after) ? end + 2 : undefined;
}

function pdfInlineAsciiEnd(source: string, start: number, hex: boolean): number | undefined {
  const end = Math.min(source.length, start + MAX_PDF_INLINE_IMAGE_INPUT_BYTES);
  const alphabet = hex ? /^[0-9a-f]$/i : /^[!-uz]$/;
  for (let index = start; index < end; index++) {
    const char = source[index];
    if (hex && char === '>') return index + 1;
    if (!hex && char === '~' && index + 1 < end && source[index + 1] === '>') return index + 2;
    if (!PDF_SPACE.test(char) && !alphabet.test(char)) break;
  }
}

function pdfInlineFlateEnd(
  source: string,
  start: number,
  size: { bytes: number; rows: number },
  limits: PdfLimits,
): number | undefined {
  const maxOutputLength = Math.min(
    size.bytes + size.rows,
    MAX_PDF_STREAM_BYTES,
    MAX_PDF_DECOMPRESSED_BYTES - limits.inlineImageBytes,
  );
  if (maxOutputLength < size.bytes) return undefined;
  const input = Buffer.from(
    source.slice(start, start + MAX_PDF_INLINE_IMAGE_INPUT_BYTES),
    'latin1',
  );
  try {
    const { buffer, engine } = inflateSync(input, { info: true, maxOutputLength }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    limits.inlineImageBytes += buffer.length;
    const consumed = engine.bytesWritten;
    if (
      buffer.length >= size.bytes &&
      Number.isSafeInteger(consumed) &&
      consumed > 0 &&
      consumed <= input.length
    )
      return start + consumed;
  } catch {
    limits.inlineImageBytes += maxOutputLength;
  }
}

function pdfInlineImageEnd(source: string, start: number, limits: PdfLimits): number | undefined {
  const header = source.slice(start, start + MAX_PDF_INLINE_IMAGE_HEADER_BYTES);
  const fields = new Map<string, PdfToken>();
  let cursor = 0;
  let data: number | undefined;
  while (cursor < header.length) {
    const key = pdfTokens(header, { start: cursor, maxTokens: 1 });
    const token = key.tokens[0];
    if (token?.kind !== 'word') return undefined;
    if (token.value === 'ID') {
      data = start + key.next;
      break;
    }
    if (!token.value.startsWith('/')) return undefined;
    const name = INLINE_IMAGE_KEYS[token.value] ?? token.value;
    const value = pdfTokens(header, { start: key.next, maxTokens: 1 });
    const field = value.tokens[0];
    if (!field || fields.has(name)) return undefined;
    fields.set(name, field);
    const valueEnd =
      field.kind === 'word' && field.value === '<<'
        ? pdfDictionaryEnd(header, value.next - 2)
        : value.next;
    if (valueEnd === undefined) return undefined;
    cursor = valueEnd;
  }
  if (data === undefined) return undefined;

  const filter = fields.get('/Filter');
  const filters = filter?.kind === 'array' ? filter.values : filter ? [filter] : [];
  const first = filters[0];
  const encoding = first?.kind === 'word' ? first.value : '';
  if (['/AHx', '/ASCIIHexDecode', '/A85', '/ASCII85Decode'].includes(encoding)) {
    const end = pdfInlineAsciiEnd(source, data, ['/AHx', '/ASCIIHexDecode'].includes(encoding));
    return pdfInlineImageEndMarker(source, end, true);
  }
  if (!PDF_SPACE.test(source[data] || '')) return undefined;
  const size = pdfInlineImageSize(fields);
  if (!size) return undefined;
  const afterCrlf = source.slice(data, data + 2) === '\r\n' ? data + 2 : undefined;
  if (!filters.length)
    return (
      pdfInlineImageEndMarker(source, data + 1 + size.bytes) ??
      (afterCrlf === undefined
        ? undefined
        : pdfInlineImageEndMarker(source, afterCrlf + size.bytes))
    );
  if (filters.length === 1 && ['/Fl', '/FlateDecode'].includes(encoding)) {
    const end = pdfInlineFlateEnd(source, afterCrlf ?? data + 1, size, limits);
    return pdfInlineImageEndMarker(source, end);
  }
}

function pdfTextOperators(body: string, limits: PdfLimits): PdfTextChunk[] {
  const chunks: PdfTextChunk[] = [];
  let currentChunk: PdfTextChunk | undefined;
  let operands: PdfToken[] = [];
  let inText = false;
  let positioned = false;
  let matrix: PdfMatrix = [1, 0, 0, 1, 0, 0];
  let line: PdfMatrix = [...matrix];
  let transform: PdfMatrix = [...matrix];
  const saved: PdfMatrix[] = [];
  let leading = 0;
  const moveLine = (x: number, y: number) => {
    line = pdfMultiply(line, [1, 0, 0, 1, x, y]);
    matrix = [...line];
    positioned = true;
    currentChunk = undefined;
  };
  const show = (text: string) => {
    if (currentChunk) {
      currentChunk.text += text;
      return;
    }
    if (!text.trim()) return;
    const point = pdfMultiply(transform, matrix);
    currentChunk = {
      text,
      x: positioned ? point[4] : undefined,
      y: positioned ? point[5] : undefined,
    };
    chunks.push(currentChunk);
  };
  for (const token of pdfTokens(body, { contentLimits: limits }).tokens) {
    if (token.kind !== 'word' || token.value.startsWith('/') || pdfNumber(token) !== undefined) {
      operands.push(token);
      continue;
    }
    const numbers = operands.map(pdfNumber);
    const last = operands.at(-1);
    if (token.value === 'BT') {
      inText = true;
      positioned = false;
      currentChunk = undefined;
      matrix = [1, 0, 0, 1, 0, 0];
      line = [...matrix];
    } else if (token.value === 'ET') inText = false;
    else if (token.value === 'q') saved.push([...transform]);
    else if (token.value === 'Q') {
      transform = saved.pop() || transform;
      currentChunk = undefined;
    } else if (
      token.value === 'cm' &&
      numbers.length === 6 &&
      numbers.every((n) => n !== undefined)
    ) {
      transform = pdfMultiply(transform, numbers as PdfMatrix);
      currentChunk = undefined;
    } else if (inText) {
      if (token.value === 'Tm' && numbers.length === 6 && numbers.every((n) => n !== undefined)) {
        matrix = numbers as PdfMatrix;
        line = [...matrix];
        positioned = true;
        currentChunk = undefined;
      } else if (
        (token.value === 'Td' || token.value === 'TD') &&
        numbers.length === 2 &&
        numbers.every((n) => n !== undefined)
      ) {
        if (token.value === 'TD') leading = -numbers[1]!;
        moveLine(numbers[0]!, numbers[1]!);
      } else if (token.value === 'TL' && numbers[0] !== undefined) leading = numbers[0];
      else if (token.value === 'T*') moveLine(0, -leading);
      else if (
        (token.value === 'Tj' || token.value === "'" || token.value === '"') &&
        last?.kind === 'text'
      ) {
        if (token.value !== 'Tj') moveLine(0, -leading);
        show(last.value);
      } else if (token.value === 'TJ' && last?.kind === 'array') {
        let text = '';
        for (const value of last.values) {
          if (value.kind === 'text') text += value.value;
          else {
            const adjustment = pdfNumber(value);
            const shown = text || currentChunk?.text;
            if (adjustment !== undefined && adjustment <= -100 && shown && !/\s$/.test(shown))
              text += ' ';
          }
        }
        show(text);
      }
    }
    operands = [];
  }
  return chunks;
}

interface PdfStreamRange {
  start: number;
  end: number;
}

interface PdfObject {
  id: number;
  generation: number;
  body: string;
  stream?: PdfStreamRange;
}

interface PdfLimits {
  decompressedBytes: number;
  inlineImageBytes: number;
  notes: Set<string>;
}

interface PdfDocumentText {
  markdown: string;
  pages: string[];
  note?: string;
}

interface PdfOutlineEntry {
  title: string;
  level: number;
  pageIndex?: number;
  top?: number;
  left?: number;
}

function pdfDictionaryEnd(source: string, start = 0): number | undefined {
  let index = start;
  while (/\s/.test(source[index] || '') && index < source.length) index++;
  if (source.slice(index, index + 2) !== '<<') return undefined;
  let depth = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '%') {
      while (index < source.length && !/[\r\n]/.test(source[index])) index++;
      continue;
    }
    if (char === '(') {
      let literalDepth = 1;
      while (++index < source.length && literalDepth) {
        if (source[index] === '\\') index++;
        else if (source[index] === '(') literalDepth++;
        else if (source[index] === ')') literalDepth--;
      }
      continue;
    }
    if (char === '<' && source[index + 1] !== '<') {
      const end = source.indexOf('>', index + 1);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.slice(index, index + 2) === '<<') {
      depth++;
      index += 2;
    } else if (source.slice(index, index + 2) === '>>') {
      index += 2;
      if (--depth === 0) return index;
    } else index++;
  }
  return undefined;
}

function pdfDictionary(body: string): string {
  const end = pdfDictionaryEnd(body);
  return end === undefined ? body : body.slice(0, end);
}

function pdfStreamDataStart(source: string, offset: number): number | undefined {
  const header = source.slice(offset, offset + MAX_PDF_STREAM_METADATA_BYTES);
  const { tokens, next } = pdfTokens(header, { maxTokens: 1 });
  if (tokens[0]?.kind !== 'word' || tokens[0].value !== 'stream') return undefined;
  const eol = offset + next;
  if (source.startsWith('\r\n', eol)) return eol + 2;
  if (source[eol] === '\n' || source[eol] === '\r') return eol + 1;
}

function pdfStreamEndMarker(source: string, dataEnd: number): number | undefined {
  let marker = dataEnd;
  if (source.startsWith('\r\n', marker)) marker += 2;
  else if (source[marker] === '\n' || source[marker] === '\r') marker++;
  if (!source.startsWith('endstream', marker)) return undefined;
  const after = marker + 'endstream'.length;
  const delimiter = source[after];
  return !delimiter || PDF_SPACE.test(delimiter) || PDF_DELIMITER.test(delimiter)
    ? after
    : undefined;
}

function parsePdfObjects(
  source: string,
  knownObjects?: ReadonlyMap<number, PdfObject>,
): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const unresolvedLengths = new Set<number>();
  const pattern = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    const id = Number(match[1]);
    const generation = Number(match[2]);
    const start = pattern.lastIndex;
    let searchFrom = pdfDictionaryEnd(source, start) ?? start;
    const streamStart = pdfStreamDataStart(source, searchFrom);
    let stream: PdfStreamRange | undefined;
    if (streamStart !== undefined) {
      const { length, reference } = pdfStreamLength(
        source.slice(start, searchFrom),
        knownObjects ?? objects,
      );
      const dataEnd =
        length !== undefined && length <= source.length - streamStart
          ? streamStart + length
          : undefined;
      const marker = dataEnd === undefined ? undefined : pdfStreamEndMarker(source, dataEnd);
      if (dataEnd !== undefined && marker !== undefined) {
        stream = { start: streamStart - start, end: dataEnd - start };
        searchFrom = marker;
      } else {
        if (!knownObjects && reference !== undefined) unresolvedLengths.add(reference);
        searchFrom = source.indexOf('endstream', streamStart);
      }
      if (searchFrom < 0) break;
    }
    const end = source.indexOf('endobj', searchFrom);
    if (end < 0) break;
    if (Number.isSafeInteger(id))
      objects.set(id, { id, generation, body: source.slice(start, end), stream });
    pattern.lastIndex = end + 'endobj'.length;
  }
  // Writers can store a stream's byte count after the stream itself.
  if ([...unresolvedLengths].some((id) => pdfScalarLength(objects.get(id)) !== undefined))
    return parsePdfObjects(source, objects);
  return objects;
}

function pdfDictionaryValue(
  body: string,
  key: string,
  stringEncoding?: PdfStringEncoding,
): PdfToken[] {
  const tokens = pdfTokens(pdfDictionary(body), { stringEncoding }).tokens;
  let depth = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind !== 'word') continue;
    if (token.value === '<<') depth++;
    else if (token.value === '>>') depth--;
    else if (depth === 1 && token.value === `/${key}`) return tokens.slice(index + 1);
  }
  return [];
}

function pdfHasType(body: string, type: string): boolean {
  const value = pdfDictionaryValue(body, 'Type')[0];
  return value?.kind === 'word' && value.value === `/${type}`;
}

function pdfTokenReference(tokens: PdfToken[]): number | undefined {
  const id = pdfNumber(tokens[0]);
  const generation = pdfNumber(tokens[1]);
  return id !== undefined &&
    Number.isSafeInteger(id) &&
    generation !== undefined &&
    tokens[2]?.kind === 'word' &&
    tokens[2].value === 'R'
    ? id
    : undefined;
}

function pdfReference(body: string, key: string): number | undefined {
  return pdfTokenReference(pdfDictionaryValue(body, key));
}

function pdfByteCount(token: PdfToken | undefined): number | undefined {
  const count = pdfNumber(token);
  return count !== undefined && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

function pdfScalarLength(object: PdfObject | undefined): number | undefined {
  if (!object || object.body.length > MAX_PDF_STREAM_METADATA_BYTES) return undefined;
  const { tokens } = pdfTokens(object.body, { maxTokens: 2 });
  return tokens.length === 1 ? pdfByteCount(tokens[0]) : undefined;
}

function pdfStreamLength(
  body: string,
  objects?: ReadonlyMap<number, PdfObject>,
): { length?: number; reference?: number } {
  const values = pdfDictionaryValue(body, 'Length');
  const reference = pdfTokenReference(values);
  if (reference === undefined) return { length: pdfByteCount(values[0]) };
  const object = objects?.get(reference);
  const length = object?.generation === pdfNumber(values[1]) ? pdfScalarLength(object) : undefined;
  return { length, reference };
}

function pdfReferences(
  body: string,
  key: string,
  objects: ReadonlyMap<number, PdfObject>,
): number[] {
  const value = pdfDictionaryValue(body, key);
  if (value[0]?.kind === 'array') return pdfArrayReferences(value[0].values);
  const single = pdfTokenReference(value);
  if (single === undefined) return [];
  const referencedValue = firstPdfToken(objects.get(single)?.body);
  return referencedValue?.kind === 'array' ? pdfArrayReferences(referencedValue.values) : [single];
}

function pdfArrayReferences(items: PdfToken[]): number[] {
  const references: number[] = [];
  for (let index = 0; index < items.length; index++) {
    const reference = pdfTokenReference(items.slice(index, index + 3));
    if (reference !== undefined) references.push(reference);
  }
  return references;
}

function pdfDictionaryText(body: string, key: string): string | undefined {
  const value = pdfDictionaryValue(body, key, 'pdfDoc')[0];
  return value?.kind === 'text'
    ? stripUnsafeControls(value.value).replace(/\s+/g, ' ').trim()
    : undefined;
}

function pdfDestination(
  body: string,
  objects: Map<number, PdfObject>,
): { page?: number; top?: number; left?: number } {
  let values = pdfDictionaryValue(body, 'Dest');
  if (!values.length) {
    const action = pdfDictionaryValue(body, 'A');
    const reference = pdfTokenReference(action);
    const actionBody =
      reference === undefined
        ? pdfDictionary(body).slice(pdfDictionary(body).search(/\/A\b/) + 2)
        : objects.get(reference)?.body || '';
    values = pdfDictionaryValue(actionBody, 'D');
  }
  const reference = pdfTokenReference(values);
  const value = reference === undefined ? values[0] : firstPdfToken(objects.get(reference)?.body);
  if (value?.kind !== 'array') return {};
  const destination = value.values;
  const page = pdfTokenReference(destination);
  const mode = destination[3];
  const kind = mode?.kind === 'word' ? mode.value : '';
  if (kind === '/XYZ')
    return { page, left: pdfNumber(destination[4]), top: pdfNumber(destination[5]) };
  if (kind === '/FitH' || kind === '/FitBH') return { page, top: pdfNumber(destination[4]) };
  if (kind === '/FitR')
    return { page, left: pdfNumber(destination[4]), top: pdfNumber(destination[7]) };
  return { page };
}

function decodePdfStream(
  bytes: Buffer,
  compressed: boolean,
  limits: PdfLimits,
): string | undefined {
  const skipped = () => {
    limits.notes.add(
      'Some PDF streams could not be decoded within the extraction limits; text may be missing.',
    );
    return undefined;
  };
  if (bytes.length > MAX_PDF_STREAM_BYTES) return skipped();
  let decoded = bytes;
  if (compressed) {
    try {
      decoded = inflateSync(bytes, { maxOutputLength: MAX_PDF_STREAM_BYTES });
    } catch {
      try {
        decoded = inflateRawSync(bytes, { maxOutputLength: MAX_PDF_STREAM_BYTES });
      } catch {
        return skipped();
      }
    }
  }
  if (
    decoded.length > MAX_PDF_STREAM_BYTES ||
    limits.decompressedBytes + decoded.length > MAX_PDF_DECOMPRESSED_BYTES
  )
    return skipped();
  limits.decompressedBytes += decoded.length;
  return decoded.toString('latin1');
}

function pdfStreamDocuments(body: string, limits: PdfLimits, stream?: PdfStreamRange): string[] {
  const documents: string[] = [];
  const dictionaryEnd = pdfDictionaryEnd(body);
  const decode = (dictionary: string, data: string) => {
    const filter = pdfDictionaryValue(dictionary, 'Filter')[0];
    const filters = filter?.kind === 'array' ? filter.values : filter ? [filter] : [];
    if (
      filters.some((value) => value.kind !== 'word' || value.value !== '/FlateDecode') ||
      filters.length > 1
    ) {
      limits.notes.add('Some PDF stream filters are unsupported; text may be missing.');
      return;
    }
    const text = decodePdfStream(Buffer.from(data, 'latin1'), filters.length === 1, limits);
    if (text !== undefined) documents.push(text);
  };
  if (stream) {
    decode(body.slice(0, dictionaryEnd ?? stream.start), body.slice(stream.start, stream.end));
    return documents;
  }
  const pattern = /\bstream(?:\r\n|\r|\n)([\s\S]*?)(?:\r\n|\r|\n)endstream\b/g;
  if (dictionaryEnd !== undefined) pattern.lastIndex = dictionaryEnd;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body))) {
    const dictionary =
      dictionaryEnd === undefined ? body.slice(0, match.index) : body.slice(0, dictionaryEnd);
    const start = match.index + /^stream(?:\r\n|\r|\n)/.exec(match[0])![0].length;
    const { length } = pdfStreamLength(dictionary);
    const end = length !== undefined && length <= body.length - start ? start + length : undefined;
    const data =
      end !== undefined && pdfStreamEndMarker(body, end) !== undefined
        ? body.slice(start, end)
        : match[1];
    if (dictionaryEnd !== undefined) pattern.lastIndex = start + data.length;
    decode(dictionary, data);
  }
  return documents;
}

function pdfPageReferences(objects: Map<number, PdfObject>): number[] {
  const catalog = [...objects.values()].find((object) => pdfHasType(object.body, 'Catalog'));
  const roots = [...objects.values()].filter((object) => pdfHasType(object.body, 'Pages'));
  const catalogRoot = catalog ? pdfReference(catalog.body, 'Pages') : undefined;
  const root =
    catalogRoot === undefined
      ? roots.find((object) => pdfReference(object.body, 'Parent') === undefined) || roots[0]
      : objects.get(catalogRoot);
  const pages: number[] = [];
  const seen = new Set<number>();
  const visit = (id: number, depth: number) => {
    if (depth > MAX_PDF_ARRAY_DEPTH || seen.has(id)) return;
    seen.add(id);
    const object = objects.get(id);
    if (!object) return;
    if (pdfHasType(object.body, 'Page')) {
      pages.push(id);
      return;
    }
    for (const child of pdfReferences(object.body, 'Kids', objects)) visit(child, depth + 1);
  };
  if (root) visit(root.id, 0);
  if (pages.length) return pages;
  return [...objects.values()]
    .filter((object) => pdfHasType(object.body, 'Page'))
    .map((object) => object.id);
}

function pdfOutlineEntries(
  objects: Map<number, PdfObject>,
  pageIndexes: Map<number, number>,
): PdfOutlineEntry[] {
  const catalog = [...objects.values()].find((object) => pdfHasType(object.body, 'Catalog'));
  const rootId = catalog ? pdfReference(catalog.body, 'Outlines') : undefined;
  const root =
    rootId === undefined
      ? [...objects.values()].find((object) => pdfHasType(object.body, 'Outlines'))
      : objects.get(rootId);
  const first = root ? pdfReference(root.body, 'First') : undefined;
  if (first === undefined) return [];
  const entries: PdfOutlineEntry[] = [];
  const seen = new Set<number>();
  const visit = (start: number, level: number) => {
    let current: number | undefined = start;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const object = objects.get(current);
      if (!object) break;
      const title = pdfDictionaryText(object.body, 'Title');
      if (title) {
        const destination = pdfDestination(object.body, objects);
        entries.push({
          title,
          level,
          pageIndex: destination.page === undefined ? undefined : pageIndexes.get(destination.page),
          top: destination.top,
          left: destination.left,
        });
      }
      const child = pdfReference(object.body, 'First');
      if (child !== undefined && level < MAX_PDF_ARRAY_DEPTH) visit(child, level + 1);
      current = pdfReference(object.body, 'Next');
    }
  };
  visit(first, 0);
  return entries;
}

function pdfPageText(
  page: PdfObject,
  objects: ReadonlyMap<number, PdfObject>,
  readStreams: (id: number) => string[],
  limits: PdfLimits,
): PdfTextChunk[] {
  const contentReferences = pdfReferences(page.body, 'Contents', objects);
  const documents = (contentReferences.length ? contentReferences : [page.id]).flatMap(readStreams);
  return pdfTextOperators(documents.join('\n'), limits);
}

function pdfText(text: string, kind: 'body' | 'title'): string {
  const normalized = redactEmbeddedUrls(stripUnsafeControls(text))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  if (kind === 'title') return normalized.replace(/^( {0,3})(?=#{1,6}\s|`{3,}|~{3,})/gm, '$1\\');
  const escaped = normalized
    .replace(/[\\`*_[\]~|<>&]/g, '\\$&')
    .replace(/^( {0,3})(?=#{1,6}(?:[ \t]|$)|[-+](?:[ \t]|$)|(?:-+|=+)[ \t]*$)/gm, '$1\\')
    .replace(/^( {0,3}\d{1,9})(?=[.)](?:[ \t]|$))/gm, '$1\\');
  if (!/^(?: {4}| {0,3}\t)/m.test(escaped)) return escaped;
  // Markdown uses the text in indented code blocks verbatim.
  return Array.from(markdownLines(escaped), ({ raw, kind }) =>
    kind === 'code' ? raw.replace(/\\(.)/g, '$1') : raw,
  ).join('');
}

function pdfOutlinePosition(entry: PdfOutlineEntry, chunks: PdfTextChunk[]): number | undefined {
  if (entry.top === undefined) return 0;
  let best: { index: number; distance: number } | undefined;
  for (const [index, chunk] of chunks.entries()) {
    if (chunk.y === undefined) continue;
    const delta = entry.top - chunk.y;
    const distance =
      (delta < -2 ? 1_000_000 : 0) +
      Math.abs(delta) +
      (entry.left === undefined || chunk.x === undefined
        ? 0
        : Math.abs(entry.left - chunk.x) / 10_000);
    if (!best || distance < best.distance) best = { index, distance };
  }
  return best?.index;
}

export function extractPdfDocument(base64: string): PdfDocumentText {
  const source = Buffer.from(base64, 'base64').toString('latin1');
  const objects = parsePdfObjects(source);
  const limits: PdfLimits = { decompressedBytes: 0, inlineImageBytes: 0, notes: new Set() };
  const streams = new Map<number, string[]>();
  const readStreams = (id: number) => {
    const cached = streams.get(id);
    if (cached) return cached;
    const object = objects.get(id);
    if (!object) return [];
    const documents = pdfStreamDocuments(object.body, limits, object.stream);
    streams.set(id, documents);
    return documents;
  };
  const pageReferences = pdfPageReferences(objects);
  if (!pageReferences.length) {
    const documents = [...objects.keys()].flatMap(readStreams);
    if (!documents.length) documents.push(...pdfStreamDocuments(source, limits));
    if (!documents.length && !/\bstream(?:\r\n|\r|\n)/.test(source)) documents.push(source);
    return {
      markdown: pdfText(
        pdfTextOperators(documents.join('\n'), limits)
          .map((chunk) => chunk.text)
          .join('\n'),
        'body',
      ),
      pages: [],
      note: [...limits.notes].join('\n') || undefined,
    };
  }
  const pageIndexes = new Map(pageReferences.map((id, index) => [id, index]));
  const pageChunks = pageReferences.map((id) =>
    pdfPageText(objects.get(id)!, objects, readStreams, limits),
  );
  const outline = pdfOutlineEntries(objects, pageIndexes);
  const headings = new Map<number, Map<number, string[]>>();
  let missedOutlines = false;
  for (const entry of outline) {
    if (entry.pageIndex === undefined) {
      missedOutlines = true;
      continue;
    }
    const position = pdfOutlinePosition(entry, pageChunks[entry.pageIndex]);
    if (position === undefined) {
      missedOutlines = true;
      continue;
    }
    const page = headings.get(entry.pageIndex) || new Map<number, string[]>();
    const values = page.get(position) || [];
    values.push(`${'#'.repeat(Math.min(3, entry.level + 1))} ${pdfText(entry.title, 'title')}`);
    page.set(position, values);
    headings.set(entry.pageIndex, page);
  }
  if (missedOutlines)
    limits.notes.add(
      'Some PDF outline destinations could not be matched to extracted text; those headings were omitted.',
    );
  const usePageSections = !headings.size;
  let textlessPages = 0;
  const pages = pageChunks.map((chunks, index) => {
    const pageHeadings = headings.get(index);
    const body = chunks.map((chunk) => pdfText(chunk.text, 'body'));
    const parts: string[] = usePageSections ? [`# Page ${index + 1}`] : [];
    for (let position = 0; position <= body.length; position++) {
      parts.push(...(pageHeadings?.get(position) || []));
      if (position < body.length) parts.push(body[position]);
    }
    if (!body.some(Boolean)) {
      textlessPages++;
      parts.push(
        'PDF text could not be extracted from this page. Use a screenshot of the visible tab.',
      );
    }
    return parts.filter(Boolean).join('\n\n');
  });
  if (textlessPages)
    limits.notes.add(
      `No readable text was extracted from ${textlessPages} of ${pages.length} PDF pages; try a screenshot of the visible tab.`,
    );
  return { markdown: pages.join('\n\n'), pages, note: [...limits.notes].join('\n') || undefined };
}
