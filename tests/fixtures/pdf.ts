import { deflateSync } from 'node:zlib';

export interface PdfOutlineFixture {
  title: string;
  hexTitle?: boolean;
  page: number;
  top?: number;
  action?: boolean;
  indirectDestination?: boolean;
}

export interface PdfPageFixture {
  streams: string[];
  compressed?: boolean;
  filter?: string;
  indirectContents?: boolean;
  indirectStreamLength?: boolean;
  indirectParentKids?: boolean;
  images?: { width: number; height: number; compressedPixels: Buffer }[];
}

export function pdfLiteralText(text: string): string {
  return `(${text.replace(/[\\()]/g, '\\$&')})`;
}

export function pdfFixture(pages: PdfPageFixture[], outline: PdfOutlineFixture[] = []): Buffer {
  const objects = new Map<number, string>();
  const pageIds = pages.map((_, index) => 20 + index);
  let nextId = 100;
  objects.set(1, `<< /Type /Catalog /Pages 2 0 R${outline.length ? ' /Outlines 3 0 R' : ''} >>`);
  const parents = pages.map((page, index) => {
    if (!page.indirectParentKids) return 2;
    const parent = nextId++;
    const kids = nextId++;
    objects.set(parent, `<< /Type /Pages /Parent 2 0 R /Kids ${kids} 0 R /Count 1 >>`);
    objects.set(kids, `% Page children\n[${pageIds[index]} 0 R]`);
    return parent;
  });
  const rootKids = parents.map((parent, index) => (parent === 2 ? pageIds[index] : parent));
  objects.set(
    2,
    `<< /Type /Pages /Kids [${rootKids.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  );
  objects.set(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  // Store leaves in a different order so scanning for page objects cannot reproduce the tree.
  const pageEntries = [...pages.entries()];
  if (parents.some((parent) => parent !== 2)) pageEntries.reverse();
  for (const [index, page] of pageEntries) {
    const imageReferences: string[] = [];
    const drawings: string[] = [];
    for (const [position, image] of (page.images ?? []).entries()) {
      const id = nextId++;
      const name = `/Im${position + 1}`;
      imageReferences.push(`${name} ${id} 0 R`);
      drawings.push(`q 72 0 0 72 ${72 * position} 550 cm ${name} Do Q`);
      objects.set(
        id,
        `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.compressedPixels.length} >>\nstream\n${image.compressedPixels.toString('latin1')}\nendstream`,
      );
    }
    const xObjects = imageReferences.length ? ` /XObject << ${imageReferences.join(' ')} >>` : '';
    const streams = drawings.length ? [drawings.join('\n'), ...page.streams] : page.streams;
    const contents: number[] = [];
    for (const source of streams) {
      const id = nextId++;
      contents.push(id);
      const bytes = page.compressed
        ? deflateSync(Buffer.from(source, 'latin1'))
        : Buffer.from(source, 'latin1');
      const filter = page.filter || (page.compressed ? 'FlateDecode' : undefined);
      const lengthId = page.indirectStreamLength ? nextId++ : undefined;
      const length = lengthId === undefined ? bytes.length : `${lengthId} 0 R`;
      objects.set(
        id,
        `<< /Length ${length}${filter ? ` /Filter /${filter}` : ''} >>\nstream\n${bytes.toString('latin1')}\nendstream`,
      );
      if (lengthId !== undefined) objects.set(lengthId, `${bytes.length} % Content stream bytes`);
    }
    let contentsEntry = `[${contents.map((id) => `${id} 0 R`).join(' ')}]`;
    if (page.indirectContents) {
      const arrayId = nextId++;
      objects.set(arrayId, `% Page content streams\n${contentsEntry}`);
      contentsEntry = `${arrayId} 0 R`;
    }
    objects.set(
      pageIds[index],
      `<< /Type /Page /Parent ${parents[index]} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >>${xObjects} >> /Contents ${contentsEntry} >>`,
    );
  }
  if (outline.length) {
    const firstId = nextId;
    nextId += outline.length;
    objects.set(
      3,
      `<< /Type /Outlines /First ${firstId} 0 R /Last ${firstId + outline.length - 1} 0 R /Count ${outline.length} >>`,
    );
    for (const [index, entry] of outline.entries()) {
      let destination = `[${pageIds[entry.page]} 0 R ${entry.top === undefined ? '/Fit' : `/XYZ 72 ${entry.top} null`}]`;
      if (entry.indirectDestination) {
        const destinationId = nextId++;
        objects.set(destinationId, destination);
        destination = `${destinationId} 0 R`;
      }
      const title = entry.hexTitle
        ? `<${Buffer.from(entry.title, 'latin1').toString('hex')}>`
        : pdfLiteralText(entry.title);
      objects.set(
        firstId + index,
        `<< /Title ${title} /Parent 3 0 R ${entry.action ? `/A << /S /GoTo /D ${destination} >>` : `/Dest ${destination}`}${index + 1 < outline.length ? ` /Next ${firstId + index + 1} 0 R` : ''} >>`,
      );
    }
  }
  let source = '%PDF-1.4\n';
  const offsets = new Map<number, number>();
  for (const [id, body] of objects) {
    offsets.set(id, Buffer.byteLength(source, 'latin1'));
    source += `${id} 0 obj\n${body}\nendobj\n`;
  }
  const xref = Buffer.byteLength(source, 'latin1');
  const size = Math.max(...objects.keys()) + 1;
  source += `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let id = 1; id < size; id++)
    source += offsets.has(id)
      ? `${String(offsets.get(id)).padStart(10, '0')} 00000 n \n`
      : '0000000000 00000 f \n';
  source += `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(source, 'latin1');
}

export function pdfTextPage(text: string): PdfPageFixture {
  return { streams: [`BT /F1 12 Tf 72 720 Td ${pdfLiteralText(text)} Tj ET`] };
}

export function pdfInlineImagePage(
  entries: string,
  data: string,
  separator = '\n',
): PdfPageFixture {
  return {
    streams: [
      'BT /F1 12 Tf 72 720 Td (Caption before image) Tj ET\n' +
        `q 16 0 0 16 72 600 cm\nBI ${entries} ID ${data}${separator}EI Q\n` +
        'BT /F1 12 Tf 72 540 Td (Caption after image) Tj ET',
    ],
  };
}
