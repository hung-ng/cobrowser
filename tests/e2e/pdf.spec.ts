import { test as base, expect } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { extensionBuildRevision } from '../../src/shared/extension-build.js';
import { PROTOCOL_VERSION, VERSION } from '../../src/shared/constants.js';
import {
  pdfFixture,
  pdfInlineImagePage,
  pdfTextPage,
  type PdfOutlineFixture,
  type PdfPageFixture,
} from '../fixtures/pdf.js';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');

interface PdfHelper {
  add: (pages: PdfPageFixture[], outline?: PdfOutlineFixture[]) => number;
  cli: (...args: string[]) => Promise<string>;
  mcp: (name: string, args: Record<string, unknown>) => Promise<any>;
  request: (command: string, params: Record<string, unknown>) => Promise<any>;
}

const test = base.extend<{ pdf: PdfHelper }>({
  pdf: async ({}, use) => {
    const home = await mkdtemp('/tmp/cb-pdf-');
    const env = {
      ...process.env,
      COBROWSER_HOME: home,
      FORCE_COLOR: undefined,
      NO_COLOR: undefined,
    };
    const child = spawn(process.execPath, [path.join(root, 'dist/helper.js'), '--browser', 'pdf'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const tabs = new Map<
      number,
      {
        id: number;
        windowId: number;
        active: boolean;
        title: string;
        url: string;
        status: string;
        documentEpoch: string;
      }
    >();
    const snapshots = new Map<number, unknown>();
    const methods: string[] = [];
    let pending = Buffer.alloc(0);
    let stderr = '';
    const frame = (message: unknown) => {
      const bytes = Buffer.from(JSON.stringify(message));
      const length = Buffer.alloc(4);
      length.writeUInt32LE(bytes.length);
      return Buffer.concat([length, bytes]);
    };
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const size = pending.readUInt32LE(0);
        if (pending.length < size + 4) break;
        const message = JSON.parse(pending.subarray(4, size + 4).toString('utf8'));
        pending = pending.subarray(size + 4);
        if (message.id === undefined) continue;
        methods.push(message.method);
        let result: unknown;
        if (message.method === 'guard') {
          const checked = new Map<number, { id: number; documentEpoch: string }>();
          for (const { id, documentEpoch } of [
            ...(message.params.access?.tabs ?? []),
            ...(message.params.tabs ?? []),
          ])
            checked.set(id, { id, documentEpoch });
          result = {
            pauseEpoch: 'pdf-fixture',
            access: {
              policyEpoch: 'pdf-fixture-policy',
              tabs: [...checked.values()],
            },
          };
        } else if (message.method === 'tab') result = tabs.get(message.params.id);
        else if (message.method === 'read') result = snapshots.get(message.params.id);
        else {
          child.stdin.write(
            frame({
              id: message.id,
              ok: false,
              error: {
                code: 'BAD_REQUEST',
                message: 'The fixture received an unexpected browser command.',
              },
            }),
          );
          continue;
        }
        child.stdin.write(frame({ id: message.id, ok: true, result }));
      }
    });
    child.stdin.write(
      frame({
        event: 'hello',
        data: {
          version: VERSION,
          protocol: PROTOCOL_VERSION,
          extensionRevision: extensionBuildRevision(path.join(root, 'dist/extension')),
        },
      }),
    );
    const request: PdfHelper['request'] = (command, params) =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          { socketPath: path.join(home, 'run/pdf.sock'), path: `/v1/${command}`, method: 'POST' },
          (response) => {
            let body = '';
            response.on('data', (chunk) => {
              body += String(chunk);
            });
            response.on('end', () => {
              try {
                resolve(JSON.parse(body));
              } catch (error) {
                reject(error);
              }
            });
          },
        );
        req.on('error', reject);
        req.setTimeout(10_000, () => req.destroy(new Error('The fixture helper did not respond.')));
        req.end(JSON.stringify(params));
      });
    const originalTabs: unknown[] = [];
    try {
      await expect
        .poll(async () => {
          try {
            return (await request('read', { id: 999 })).ok === false;
          } catch {
            return false;
          }
        })
        .toBe(true);
      await use({
        add(pages, outline = []) {
          const id = tabs.size + 1;
          const tab = {
            id,
            windowId: 1,
            active: false,
            title: `PDF ${id}`,
            url: `https://example.test/${id}.pdf`,
            status: 'complete',
            documentEpoch: `pdf-document-${id}`,
          };
          tabs.set(id, tab);
          originalTabs.push(structuredClone(tab));
          snapshots.set(id, {
            url: tab.url,
            title: tab.title,
            html: '',
            documentEpoch: tab.documentEpoch,
            special: { kind: 'pdf', base64: pdfFixture(pages, outline).toString('base64') },
          });
          return id;
        },
        async cli(...args) {
          return (
            await exec(
              process.execPath,
              [path.join(root, 'dist/cli.js'), '--browser', 'pdf', ...args],
              { env, timeout: 10_000 },
            )
          ).stdout;
        },
        async mcp(name, args) {
          const server = spawn(
            process.execPath,
            [path.join(root, 'dist/cli.js'), '--browser', 'pdf', 'mcp'],
            { env, timeout: 10_000 },
          );
          let output = '';
          let errors = '';
          server.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
          server.stderr.setEncoding('utf8').on('data', (chunk) => (errors += chunk));
          const exited = once(server, 'close');
          server.stdin.on('error', () => undefined);
          server.stdin.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: args },
            }) + '\n',
          );
          const [status] = await exited;
          if (status !== 0) throw new Error(errors || 'The PDF MCP server did not exit normally.');
          return JSON.parse(output);
        },
        request,
      });
      expect([...tabs.values()]).toEqual(originalTabs);
      expect(methods.every((method) => ['guard', 'tab', 'read'].includes(method))).toBe(true);
      expect(stderr).toBe('');
    } finally {
      child.stdin.end();
      const exited = once(child, 'exit');
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000);
      await exited;
      clearTimeout(timeout);
      await rm(home, { recursive: true, force: true });
    }
  },
});

test('redacts PDF credentials through whole, physical-page, section and search reads', async ({
  pdf,
}) => {
  const id = pdf.add(
    [pdfTextPage('Read https://user:secret@example.test/private'), pdfTextPage('Second page')],
    [{ title: 'https://admin:password@example.test/title', page: 0 }],
  );
  const outputs = await Promise.all([
    pdf.cli('read', String(id), '--json'),
    pdf.cli('read', String(id), '--page', '1', '--json'),
    pdf.request('read', { id, page: 1 }),
    pdf.request('read', { id, section: '1' }),
    pdf.cli('find', String(id), 'private', '--json'),
  ]);
  for (const output of outputs) {
    const serialized = typeof output === 'string' ? output : JSON.stringify(output);
    for (const secret of ['user:', 'secret', 'admin:', 'password'])
      expect(serialized).not.toContain(secret);
    expect(serialized).toContain('https://example.test/private');
  }
});

test('preserves PDF text containing operator and object terminators', async ({ pdf }) => {
  const id = pdf.add([
    pdfTextPage('BETA report, BT and ET, endobj and endstream are literal text.'),
    pdfTextPage('METHODS and results'),
  ]);
  const first = await pdf.request('read', { id, page: 1 });
  expect(first.ok).toBe(true);
  expect(first.data.pages).toBe(2);
  expect(first.text).toContain('BETA report, BT and ET, endobj and endstream are literal text.');
  const second = await pdf.request('read', { id, page: 2 });
  expect(second.text).toContain('METHODS and results');
  expect(second.text).not.toContain('BETA report');
});

test('reads and finds PDF page punctuation as literal text', async ({ pdf }) => {
  const link = 'Example syntax: [API notes](docs/api.md).';
  const styles = 'Style markers *TODO* and _draft_ are literal.';
  const code = 'Use `node --check` in C:\\work.';
  const indented = '[Indented](sandbox/path) *literal*';
  const id = pdf.add(
    [
      pdfTextPage(
        `${link}\n${styles}\n${code}\n\n    ${indented}\n\n` +
          'Read https://reader:synthetic-secret@example.test/private',
      ),
      pdfTextPage('Physical second page.'),
    ],
    [
      { title: 'Guide', page: 0 },
      { title: 'Next chapter', page: 1 },
    ],
  );

  const escaped = [
    String.raw`Example syntax: \[API notes\](docs/api.md).`,
    String.raw`Style markers \*TODO\* and \_draft\_ are literal.`,
    'Use \\`node --check\\` in C:\\\\work.',
  ].join('\n');
  const page = JSON.parse(await pdf.cli('read', String(id), '--page', '1', '--json'));
  expect(page.data.pages).toBe(2);
  expect(page.text).toContain(`# Guide\n\n${escaped}\n\n    ${indented}`);
  const section = await pdf.request('read', { id, section: '1', links: true });
  expect(section.text).toContain(escaped);
  expect(section.text).toContain('https://example.test/private');
  expect(section.text).not.toContain('synthetic-secret');
  expect(section.text).not.toContain('Physical second page.');
  const second = await pdf.request('read', { id, page: 2 });
  expect(second.text).toContain('# Next chapter\n\nPhysical second page.');

  for (const [query, line] of [
    ['[API notes](docs/api.md)', link],
    ['*TODO*', styles],
    ['`node --check`', code],
    [indented, indented],
  ]) {
    const found = await pdf.request('find', { id, query });
    expect(found.data.matches).toEqual([{ section: '1', line }]);
  }
  const mcp = await pdf.mcp('find_in_tab', { id, query: '[API notes](docs/api.md)' });
  expect(mcp.result.isError).not.toBe(true);
  expect(mcp.result.content[0].text).toContain(`[1] ${link}`);
});

test('preserves literal PDF marker lines with direct and indirect stream lengths', async ({
  pdf,
}) => {
  const markers = 'Stream syntax reference:\nendstream\nendobj\n';
  const directText = markers + 'Direct length caption.';
  const indirectText = markers + 'Indirect length caption.';
  const id = pdf.add([
    pdfTextPage(directText),
    { ...pdfTextPage(indirectText), indirectStreamLength: true },
  ]);

  const direct = JSON.parse(await pdf.cli('read', String(id), '--page', '1', '--json'));
  expect(direct.text).toContain(directText);
  const indirect = await pdf.request('read', { id, page: 2 });
  expect(indirect.ok).toBe(true);
  expect(indirect.text).toContain(indirectText);
  expect(indirect.data.note).toBeUndefined();
  const result = await pdf.request('find', { id, query: 'Indirect length caption.' });
  expect(result.data.matches).toEqual([{ line: 'Indirect length caption.', section: '2' }]);
  const mcp = await pdf.mcp('read_tab', { id, page: 2 });
  expect(mcp.error).toBeUndefined();
  expect(mcp.result.isError).not.toBe(true);
  expect(mcp.result.content[0].text).toContain(indirectText);
});

test('reads page content streams through an indirect PDF array in order', async ({ pdf }) => {
  const id = pdf.add([
    pdfTextPage('Title page'),
    {
      streams: ['BT /F1 12 Tf 72 720 Td (First stream) Tj', '0 -20 Td (Second stream) Tj ET'],
      compressed: true,
      indirectContents: true,
    },
  ]);
  const page = JSON.parse(await pdf.cli('read', String(id), '--page', '2', '--json'));
  expect(page.data.pages).toBe(2);
  expect(page.text).toContain('First stream\n\nSecond stream');
  expect(page.text).not.toContain('Title page');
  const found = await pdf.request('find', { id, query: 'Second stream' });
  expect(found.data.matches).toEqual([{ line: 'Second stream', section: '2' }]);
});

test('reads PDF pages in tree order when a nested Kids array is indirect', async ({ pdf }) => {
  const id = pdf.add(
    [
      { ...pdfTextPage('Text from the nested branch'), indirectParentKids: true },
      pdfTextPage('Text from the direct sibling'),
    ],
    [
      { title: 'Nested branch', page: 0 },
      { title: 'Direct sibling', page: 1 },
    ],
  );

  const first = JSON.parse(await pdf.cli('read', String(id), '--page', '1', '--json'));
  expect(first.ok).toBe(true);
  expect(first.data.pages).toBe(2);
  expect(first.text).toContain('# Nested branch\n\nText from the nested branch');
  expect(first.text).not.toContain('Text from the direct sibling');
  const second = await pdf.request('read', { id, page: 2 });
  expect(second.ok).toBe(true);
  expect(second.text).toContain('# Direct sibling\n\nText from the direct sibling');
  const found = await pdf.request('find', { id, query: 'Text from the nested branch' });
  expect(found.data.matches).toEqual([{ line: 'Text from the nested branch', section: '1' }]);
});

test('reads and finds captions after an inline PDF image', async ({ pdf }) => {
  const id = pdf.add([pdfInlineImagePage('/W 1 /H 1 /BPC 8 /CS /G', '(')]);
  const page = JSON.parse(await pdf.cli('read', String(id), '--page', '1', '--json'));
  expect(page.text).toContain('Caption before image\n\nCaption after image');
  expect(page.data.note).toBeUndefined();
  const found = await pdf.request('find', { id, query: 'Caption after image' });
  expect(found.data.matches).toEqual([{ line: 'Caption after image', section: '1' }]);
});

test('extracts captions when PDF image streams exceed the text decode budget', async ({ pdf }) => {
  const width = 2048;
  const height = 4096;
  const image = { width, height, compressedPixels: deflateSync(Buffer.alloc(width * height, 128)) };
  const caption = 'Images with a readable caption';
  const id = pdf.add([{ ...pdfTextPage(caption), images: [image, image, image, image] }]);

  const page = await pdf.request('read', { id, page: 1 });
  expect(page.ok).toBe(true);
  expect(page.text).toContain(caption);
  expect(page.data.note).toBeUndefined();
  const found = await pdf.request('find', { id, query: caption });
  expect(found.data.matches).toEqual([{ line: caption, section: '1' }]);
});

test('makes unoutlined physical pages readable as separate sections', async ({ pdf }) => {
  const id = pdf.add([pdfTextPage('Alpha '.repeat(800)), pdfTextPage('Beta '.repeat(800))]);
  const overview = JSON.parse(await pdf.cli('read', String(id), '--json'));
  expect(overview.data.pages).toBe(2);
  expect(overview.data.sections).toMatchObject([
    { number: '1', title: 'Page 1', words: 803 },
    { number: '2', title: 'Page 2', words: 803 },
  ]);
  expect(overview.text).toContain('1. Page 1 (803 words)');
  expect(overview.text).toContain('2. Page 2 (803 words)');
  const section = await pdf.request('read', { id, section: '1' });
  expect(section.ok).toBe(true);
  expect(section.text).toContain('Alpha');
  expect(section.text).not.toContain('Beta');
  const page = await pdf.request('read', { id, page: 2 });
  expect(page.text).toContain('Beta');
  expect(page.text).not.toContain('Alpha');
});

test('finds PDF phrases drawn by consecutive text operators', async ({ pdf }) => {
  const id = pdf.add([
    {
      streams: [
        'BT /F1 12 Tf 72 720 Td 24 TL (Quarter) Tj (ly) Tj ( ) Tj (results) Tj',
        "[-250 (are ready.)] TJ (Next line) ' ET",
      ],
    },
  ]);
  const page = await pdf.request('read', { id, page: 1 });
  expect(page.text).toContain('Quarterly results are ready.\n\nNext line');
  const found = await pdf.request('find', { id, query: 'Quarterly results' });
  expect(found.data.matches).toEqual([{ line: 'Quarterly results are ready.', section: '1' }]);
});

test('reads distinct XYZ bookmark bodies on one physical page', async ({ pdf }) => {
  const id = pdf.add(
    [{ streams: ['BT /F1 12 Tf 72 720 Td (First ) Tj (body) Tj 0 -300 Td (Second body) Tj ET'] }],
    [
      { title: 'First title', page: 0, top: 720 },
      { title: 'Second title', page: 0, top: 420, action: true, indirectDestination: true },
    ],
  );
  const first = await pdf.request('read', { id, section: '1' });
  expect(first.text).toContain('First body');
  expect(first.text).not.toContain('Second body');
  const second = await pdf.request('read', { id, section: '2' });
  expect(second.text).toContain('Second body');
  expect(second.text).not.toContain('First body');
  const whole = await pdf.cli('read', String(id), '--page', '1');
  expect(whole.match(/First body/g)).toHaveLength(1);
  expect(whole.match(/Second body/g)).toHaveLength(1);
  const found = await pdf.request('find', { id, query: 'Second body' });
  expect(found.ok).toBe(true);
  expect(JSON.stringify(found.data)).toContain('"section":"2"');
});

test('reads and finds PDFDocEncoding and UTF-16BE bookmark titles', async ({ pdf }) => {
  const budget = 'Budget € • Café';
  const quotes = 'Quotes “˝notes”';
  const quoteDetails = 'Quote\xa0details';
  const roadmap = 'Roadmap 雪 🚆';
  const unicode = Buffer.concat([
    Buffer.from([0xfe, 0xff]),
    Buffer.from(roadmap, 'utf16le').swap16(),
  ]).toString('latin1');
  const id = pdf.add(
    [
      pdfTextPage('Budget figures '.repeat(800).trim()),
      pdfTextPage(quoteDetails),
      pdfTextPage('Roadmap details'),
    ],
    [
      { title: 'Budget \xa0 \x80 Café', page: 0 },
      { title: 'Quotes \x8d\x1cnotes\x8e', hexTitle: true, page: 1 },
      { title: unicode, hexTitle: true, page: 2 },
    ],
  );

  const overview = JSON.parse(await pdf.cli('read', String(id), '--json'));
  expect(overview.data.sections).toMatchObject([
    { number: '1', title: budget },
    { number: '2', title: quotes },
    { number: '3', title: roadmap },
  ]);
  expect(overview.text).toContain(`1. ${budget}`);
  const section = await pdf.request('read', { id, section: '2' });
  expect(section.text).toContain(`# ${quotes}\n\n${quoteDetails}`);
  const found = await pdf.request('find', { id, query: budget });
  expect(found.data.matches).toEqual([{ section: '1', line: budget }]);
  const mcp = await pdf.mcp('find_in_tab', { id, query: roadmap });
  expect(mcp.result.isError).not.toBe(true);
  expect(mcp.result.content[0].text).toContain(`[3] ${roadmap}`);
});

test('reads PDF sections beyond the first 65 sibling bookmarks', async ({ pdf }) => {
  const id = pdf.add(
    Array.from({ length: 70 }, (_, index) => pdfTextPage(`Body for page ${index + 1}`)),
    Array.from({ length: 70 }, (_, index) => ({ title: `Bookmark ${index + 1}`, page: index })),
  );

  const penultimate = await pdf.request('read', { id, section: '69' });
  expect(penultimate.ok).toBe(true);
  expect(penultimate.text).toContain('# Bookmark 69\n\nBody for page 69');
  expect(penultimate.text).not.toContain('Body for page 70');

  const last = await pdf.request('read', { id, section: '70' });
  expect(last.ok).toBe(true);
  expect(last.text).toContain('# Bookmark 70\n\nBody for page 70');
});

test('keeps textless physical pages addressable with an extraction note', async ({ pdf }) => {
  const id = pdf.add([{ streams: [] }, { streams: [] }]);
  const overview = JSON.parse(await pdf.cli('read', String(id), '--json'));
  expect(overview.data.pages).toBe(2);
  expect(overview.data.note).toContain('2 of 2 PDF pages');
  for (const page of [1, 2]) {
    const result = await pdf.request('read', { id, page });
    expect(result.ok).toBe(true);
    expect(result.text).toContain(`# Page ${page}`);
    expect(result.text).toContain('PDF text could not be extracted from this page.');
  }
});

test('counts selected PDF section chunks without renumbering physical pages', async ({ pdf }) => {
  const body = 'Alpha '.repeat(20).trim();
  const id = pdf.add([pdfTextPage(body), pdfTextPage('Second page'), { streams: [] }]);
  const params = { id, full: true, pageSize: 30, maxChars: 10_000 };
  for (const page of [1, 2, 3]) {
    const result = await pdf.request('read', { ...params, page });
    expect(result.ok).toBe(true);
    expect(result.data.pages).toBe(3);
    expect(result.text).toContain(`# Page ${page}`);
    if (page === 1) expect(result.text).toContain(body);
  }
  const section = await pdf.request('read', { ...params, section: '1', page: 1 });
  expect(section.data.pages).toBe(5);
  const last = JSON.parse(
    await pdf.cli(
      'read',
      String(id),
      '--section',
      '1',
      '--page',
      '5',
      '--page-size',
      '30',
      '--json',
    ),
  );
  expect(last.ok).toBe(true);
  expect(last.data.pages).toBe(5);
  expect(last.text).not.toContain('next:');
  const past = await pdf.request('read', { ...params, section: '1', page: 6 });
  expect(past.error.code).toBe('BAD_REQUEST');
});
