import { parseHTML } from 'linkedom';
import { markdownHeadings } from './headings.js';
import { inlineCodeEnds, markdownBlocks } from './markdown.js';
import { stripUnsafeControls } from './text.js';
import { redactEmbeddedUrls } from './url.js';

export interface SearchMatch {
  line: string;
  section: string;
}

type TextRange = [start: number, end: number];
type SearchLine = SearchMatch & { cellRanges?: TextRange[] };

const escapable = /^[!-/:-@\[-`{-~]$/;
const punctuation = /[\p{P}\p{S}]/u;

function before(text: string, index: number): string {
  const last = text.charCodeAt(index - 1);
  return text.slice(index - (last >= 0xdc00 && last <= 0xdfff ? 2 : 1), index);
}

function inlineText(text: string): string {
  const codeEnds = inlineCodeEnds(text);

  const parts: Array<{ text: string; remaining?: number; opens?: boolean; closes?: boolean }> = [];
  const openers = new Map<string, number[]>();
  let copied = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '\\' && escapable.test(text[index + 1] || '')) {
      parts.push({ text: text.slice(copied, index) }, { text: text[++index] });
      copied = index + 1;
    } else if (char === '`') {
      let length = 1;
      while (text[index + length] === '`') length++;
      const end = codeEnds.get(index);
      if (end === undefined) {
        index += length - 1;
        continue;
      }
      let code = text.slice(index + length, end - length);
      if (code.startsWith(' ') && code.endsWith(' ') && /\S/.test(code)) code = code.slice(1, -1);
      parts.push({ text: text.slice(copied, index) }, { text: code });
      index = end - 1;
      copied = end;
    } else if (char === '*' || char === '_' || char === '~') {
      let end = index + 1;
      while (text[end] === char) end++;
      const length = end - index;
      if (char === '~' && length > 2) {
        index = end - 1;
        continue;
      }
      const previous = before(text, index);
      const next = end < text.length ? String.fromCodePoint(text.codePointAt(end)!) : '';
      const left =
        Boolean(next) &&
        !/\s/.test(next) &&
        (!punctuation.test(next) || !previous || /\s/.test(previous) || punctuation.test(previous));
      const right =
        Boolean(previous) &&
        !/\s/.test(previous) &&
        (!punctuation.test(previous) || !next || /\s/.test(next) || punctuation.test(next));
      const opens = left && (char !== '_' || !right || punctuation.test(previous));
      const closes = right && (char !== '_' || !left || punctuation.test(next));
      parts.push({ text: text.slice(copied, index) });
      const part = { text: char, remaining: length, opens, closes };
      const delimiter = char === '~' ? `${char}${length}` : char;
      const candidates = openers.get(delimiter) || [];
      if (closes) {
        while (part.remaining && candidates.length) {
          const opener = parts[candidates[candidates.length - 1]];
          if (
            char !== '~' &&
            (opens || opener.closes) &&
            (length + opener.remaining!) % 3 === 0 &&
            (length % 3 !== 0 || opener.remaining! % 3 !== 0)
          )
            break;
          const take = Math.min(part.remaining, opener.remaining!);
          if (!take) break;
          part.remaining -= take;
          opener.remaining! -= take;
          if (!opener.remaining) candidates.pop();
        }
      }
      if (opens && part.remaining) candidates.push(parts.length);
      openers.set(delimiter, candidates);
      parts.push(part);
      index = end - 1;
      copied = end;
    }
  }
  parts.push({ text: text.slice(copied) });
  return parts
    .map((part) => (part.remaining === undefined ? part.text : part.text.repeat(part.remaining)))
    .join('');
}

function cssKeyword(value: string | undefined): string {
  return (value ?? '')
    .replace(/\s*!important\s*$/i, '')
    .trim()
    .toLowerCase();
}

function renderedTableCells(html: string): string[] {
  const { document } = parseHTML(html);
  const omitted = new WeakSet<Element>();
  const invisible = new Set<Element>();
  for (const element of document.querySelectorAll<HTMLElement>('*')) {
    const parent = element.parentElement;
    if (parent && omitted.has(parent)) {
      omitted.add(element);
      continue;
    }
    const style = element.hasAttribute('style') ? element.style : undefined;
    const visibility = style && cssKeyword(style.visibility);
    if (
      element.hasAttribute('hidden') ||
      (style && cssKeyword(style.display) === 'none') ||
      visibility === 'collapse'
    ) {
      omitted.add(element);
      element.remove();
      continue;
    }
    const inheritsHidden = parent && invisible.has(parent);
    const overridesHidden = visibility === 'visible' || visibility === 'initial';
    if (visibility === 'hidden' || (inheritsHidden && !overridesHidden)) {
      invisible.add(element);
      for (const child of [...element.childNodes])
        if (child.nodeType !== child.ELEMENT_NODE) child.remove();
    }
  }
  for (const element of [...invisible].reverse()) if (!element.hasChildNodes()) element.remove();

  const visible = Array.from(document.querySelectorAll<HTMLElement>('caption, th, td')).flatMap(
    (cell) => {
      for (const nested of cell.querySelectorAll('table')) nested.replaceWith('\n');
      const code = Array.from(cell.querySelectorAll('pre')).flatMap((block) => {
        for (const lineBreak of block.querySelectorAll('br')) lineBreak.replaceWith('\n');
        const lines = (block.textContent ?? '').split(/\r?\n/);
        block.replaceWith('\n');
        return lines;
      });
      cell.normalize();
      const prose = cell.innerText.split(/\r?\n/).map((line) => line.trim());
      return [...prose, ...code];
    },
  );
  return visible
    .map(stripUnsafeControls)
    .filter((line) => line.trim())
    .map(redactEmbeddedUrls);
}

function* renderedLines(markdown: string): Generator<{ sourceIndex: number; lines: string[] }> {
  for (const line of markdownBlocks(markdown)) {
    const { sourceIndex } = line;
    if (line.kind === 'html-table') {
      const lines = renderedTableCells(line.content);
      const suffix = line.suffix.trim();
      if (suffix) lines.push(inlineText(suffix));
      yield { sourceIndex, lines };
      continue;
    }
    if (line.kind === 'fence') continue;
    if (line.kind === 'code') {
      yield { sourceIndex, lines: [line.content] };
      continue;
    }
    let content = line.content.trimStart();
    if (/^ {0,3}#{1,6}[\t ]+/.test(line.content))
      content = content.replace(/^#{1,6}[\t ]+/, '').replace(/[\t ]+#+[\t ]*$/, '');
    yield { sourceIndex, lines: [inlineText(content)] };
  }
}

// Scalar widths map offsets without replacing contextual whole-line lowercase matching.
function matchBounds(line: string, index: number, length: number): [number, number] {
  let position = 0;
  let folded = 0;
  let start = 0;
  for (const char of line) {
    const next = folded + char.toLowerCase().length;
    if (folded <= index && index < next) start = position;
    position += char.length;
    if (next >= index + length) return [start, position];
    folded = next;
  }
  return [start, position];
}

function excerpt(line: string, start: number, end: number): string {
  if (line.length <= 200) return line;
  const matchLength = end - start;
  let from = Math.max(0, start - Math.min(80, Math.max(0, 198 - matchLength)));
  let to = from + (from ? 199 : 200);
  if (to < line.length) to--;
  else {
    to = line.length;
    from = Math.max(0, to - 199);
  }
  if (to < end && matchLength <= 200) {
    // The match bounds already follow Unicode scalar boundaries.
    const match = line.slice(start, end);
    if (matchLength === 200) return match;
    return start ? `…${match}` : `${match}…`;
  }
  const first = line.charCodeAt(from);
  if (first >= 0xdc00 && first <= 0xdfff) from++;
  const last = line.charCodeAt(to - 1);
  if (last >= 0xd800 && last <= 0xdbff) to--;
  return `${from ? '…' : ''}${line.slice(from, to)}${to < line.length ? '…' : ''}`;
}

function* markdownSearchLines(markdown: string): Generator<SearchMatch> {
  const headings = markdownHeadings(markdown);
  let section = '0';
  const stack: Array<{ level: number; number: string; children: number }> = [];
  let roots = 0;
  for (const { sourceIndex, lines } of renderedLines(markdown)) {
    const heading = headings.get(sourceIndex);
    if (heading) {
      const { level } = heading;
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      if (stack.length) {
        const parent = stack[stack.length - 1];
        parent.children++;
        section = `${parent.number}.${parent.children}`;
      } else {
        roots++;
        section = String(roots);
      }
      stack.push({ level, number: section, children: 0 });
    }
    for (const line of lines) yield { line, section };
  }
}

function* plainSearchLines(text: string): Generator<SearchMatch> {
  let start = 0;
  for (const separator of text.matchAll(/\r\n?|\n/g)) {
    yield { line: text.slice(start, separator.index), section: '0' };
    start = separator.index + separator[0].length;
  }
  yield { line: text.slice(start), section: '0' };
}

function* sheetSearchLines(markdown: string, needle: string): Generator<SearchLine> {
  const needsPipe = needle.includes('|');
  let row = 0;
  for (const { line } of plainSearchLines(markdown)) {
    if (row++ === 1) continue;
    // Literal pipes are escaped, and ordinary rows can be checked before decoding cells.
    if (needsPipe && !line.includes('\\|')) continue;
    // Escapes, display markers and URL redaction can change the match.
    if (!/[\\<&@]/.test(line) && !line.toLowerCase().includes(needle)) continue;
    const cells = line.slice(2, -2).split(' | ');
    let renderedLine = '| ';
    let cellRanges: TextRange[] = [];
    for (const [column, cell] of cells.entries()) {
      if (column) renderedLine += ' | ';
      const decoded = cell.replace(/\\(.)|<br>|&#(?:9|32);/g, (match, escaped?: string) => {
        if (escaped !== undefined) return escaped;
        if (match === '<br>') return '\n';
        return match === '&#9;' ? '\t' : ' ';
      });
      let first = true;
      for (const { line: cellLine } of plainSearchLines(redactEmbeddedUrls(decoded))) {
        if (!first) {
          yield { line: renderedLine, section: '0', cellRanges };
          renderedLine = '';
          cellRanges = [];
        }
        const start = renderedLine.length;
        renderedLine += cellLine;
        cellRanges.push([start, renderedLine.length]);
        first = false;
      }
    }
    yield { line: `${renderedLine} |`, section: '0', cellRanges };
  }
}

function findInLines(lines: Iterable<SearchLine>, needle: string, limit: number): SearchMatch[] {
  if (!needle) return [];
  const matches: SearchMatch[] = [];
  for (const { line, section, cellRanges = [[0, line.length]] } of lines) {
    for (const [offset, end] of cellRanges) {
      const part = line.slice(offset, end);
      const index = part.toLowerCase().indexOf(needle);
      if (index < 0) continue;
      const [matchStart, matchEnd] = matchBounds(part, index, needle.length);
      matches.push({ line: excerpt(line, offset + matchStart, offset + matchEnd), section });
      if (matches.length >= limit) return matches;
      break;
    }
  }
  return matches;
}

export function findInMarkdown(markdown: string, query: string, limit = 20): SearchMatch[] {
  return findInLines(markdownSearchLines(markdown), query.trim().toLowerCase(), limit);
}

export function findInPlainText(text: string, query: string, limit = 20): SearchMatch[] {
  return findInLines(plainSearchLines(text), query.trim().toLowerCase(), limit);
}

export function findInSheetTable(markdown: string, query: string, limit = 20): SearchMatch[] {
  const needle = query.trim().toLowerCase();
  return findInLines(sheetSearchLines(markdown, needle), needle, limit);
}
