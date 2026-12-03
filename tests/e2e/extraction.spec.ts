import { test, expect, type BrowserContext, type Worker } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const code = 'const message = `alpha\n\n\nomega`;\n\n\nconst literal = "[name](type) a_b *keep*";';
const ordinary = '<p>Ordinary context words.</p>'.repeat(30);
const queryContinuationText = 'Correct node. '.repeat(24).trim();
const edgeMatch = `${'q'.repeat(197)}🐈`;
const outlineSource = `https://example.test/outline-source/${'reference-'.repeat(30)}`;
const exportedSlides =
  'Migration slides\n\n# Previous output\r\nUse [adapter](legacy/package) and *exact* as typed.\n\n' +
  '    Keep\tliteral spacing.\u0007\rOne last line.\n\n' +
  'Stored URL https://operator:synthetic-secret@example.test/access';
const exportedCode = [
  '# Root',
  '',
  'context '.repeat(1600),
  '',
  '- ```md',
  '  # literal heading',
  '  [list-code](type)',
  '  ```',
  '',
  '> ~~~md',
  '> [quoted-code](type)',
  '> ~~~',
  '>',
  '>     [indented-code](type)',
  '>',
  '> [prose link](https://example.test/source)',
  '',
  '<table><tr><td>Cell&#27; text</td></tr></table> [After](https://example.test/after-table) **the table**.',
  '',
  '## Actual ###',
  'Actual answer.',
  '',
  '# Other',
  'Other answer.',
].join('\n');
const quotedCode =
  '<pre><code>*literal* a_b\n&gt; *quoted* ~keep~</code></pre><p>Quoted <em>plain prose</em> remains.</p>';
const quoteFixtures = {
  quoted: `<blockquote>${quotedCode}</blockquote>`,
  nestedQuotes: `<blockquote><blockquote>${quotedCode}</blockquote></blockquote>`,
  listQuote: `<ul><li><blockquote>${quotedCode}</blockquote></li></ul>`,
  quoteList: `<blockquote><ul><li>${quotedCode}</li></ul></blockquote>`,
  nestedListQuote: `<ul><li><ul><li><blockquote>${quotedCode}</blockquote></li></ul></li></ul>`,
  quoteListQuote: `<blockquote><ul><li><blockquote>${quotedCode}</blockquote></li></ul></blockquote>`,
  listQuoteList: `<ol><li><blockquote><ul><li>${quotedCode}</li></ul></blockquote></li></ol>`,
};
const fixtures: Record<string, string> = {
  code: `<h1>Code sample</h1><pre><code>${code}</code></pre>${ordinary}`,
  headingHashes:
    '<h1>Issue #<a href="/empty#retained"><img src="/pixel"></a></h1><p>Incident fields.</p>' +
    '<h2>Order <em>reference</em> ##&#27;</h2>' +
    '<p>Reference details.</p><h3>Ticket <a href="/reference">#</a></h3><p>Linked detail.</p>' +
    '<h1>C# examples</h1><p>Static examples.</p>',
  codeBreaks:
    '<h1>Code lines</h1><pre><code class="language-js"><span>const limit = 8;</span>' +
    '<br><br><span>return limit;</span><br>  ```<br>[example](/sample)</code></pre>' +
    '<h2>After the example</h2><p>Later text.</p>',
  images:
    '<h1>Image examples</h1><p><img alt="Release diagram" src="/release(2026).png"></p>' +
    '<p><img alt="Planning [2026] chart" src="/planning.png"><img alt="" src="/empty.png"></p>' +
    '<p>Inline <code>![Inline sample](inline.png)</code>.</p>' +
    '<pre><code>![Fenced sample](fenced.png)</code></pre>' +
    ordinary,
  imageTable:
    '<h1>Image table</h1><table>\n<tr><td><img alt="Use [Map](stage) &lt;stage&gt; &amp; key" src="/map.png">' +
    '<img src="/decoration.png"></td><td>Other cell</td>\n' +
    '<td>Read <strong>this</strong> first<br>&lt; 100</td>' +
    '<td>Keep <code>`alpha` *beta* [name](type)</code> literal.</td>' +
    '<td>Visible <span hidden>draft</span><span style="display:none">private</span>' +
    '<span style="display: none !important">priorityhidden</span>' +
    '<span style="visibility: hidden">vishidden</span> line</td>' +
    '<td><pre><code>  let value  = 1;<br><br>  done()</code></pre></td>' +
    '<td><a href="https://example.test/table-source" title="Table reference">Source label</a></td>' +
    '<td id="visibility-override"><span style="visibility: hidden">concealed phrase ' +
    '<b style="visibility: visible">Restored phrase</b></span>' +
    '<span style="display: none"><b style="visibility: visible">unrendered phrase</b></span></td>' +
    '</tr>\n</table>' +
    '<h2>After the table</h2><pre><code>&lt;table&gt;literal code&lt;/table&gt;</code></pre>',
  literalTableMarkup:
    '<h1>Table syntax</h1><p>&lt;table&gt;Example from the manual&lt;/table&gt;</p>' +
    '<p>&lt;a href="/literal"&gt;&lt;table&gt;Wrapped syntax&lt;/table&gt;&lt;/a&gt;</p>' +
    '<p><code>&lt;table&gt;Inline example&lt;/table&gt;</code></p>' +
    '<pre><code>&lt;table&gt;Fenced example&lt;/table&gt;</code></pre>' +
    '<h2>Sample values</h2><table><tr><td><a href="/actual-source">Actual table cell</a></td></tr></table>',
  linkedTable:
    '<h1>Linked table</h1><blockquote><a href="https://example.test/wrapped-source">\n' +
    '<table><tr><td>Wrapped source</td><td><img alt="Diagram" src="/wrapped.png"></td></tr></table>\n' +
    '</a></blockquote>',
  mergedTables:
    '<h1>Financial summary</h1>' +
    '<table><thead><tr><th>Region</th><th>Revenue</th><th>Expenses</th></tr></thead>' +
    '<tbody><tr><td rowspan="2">North</td><td><a href="https://example.test/revenue-source">$40</a></td><td>$30</td></tr>' +
    '<tr><td>$55</td><td>$37</td></tr></tbody></table>' +
    '<table><thead><tr><th>Region</th><th colspan="2">Transfers</th></tr></thead>' +
    '<tbody><tr><td>South</td><td>$70</td><td>$90</td></tr></tbody></table>' +
    '<table><thead><tr><th>Adjustment</th><th>Amount</th></tr></thead>' +
    '<tbody><tr><td rowspan="1">Credit</td><td colspan="1">$5</td></tr></tbody></table>',
  linkedBlocks:
    '<a href="/linked-card" title="Card title"><h2>Linked card</h2>' +
    '<p>Read details</p><p>Open report</p></a><p>Outside the card.</p>' +
    '<a href="/linked-code"><pre><code>literal [x](y)\n    keep spacing</code></pre></a>',
  linkDelimiters:
    '<h1>Link examples</h1><p><a href="/file-reference" title="Folder C:\\">File reference</a></p>' +
    '<p><a href="/browser&#9;guide">Browser guide</a></p>' +
    '<p><a href="/team&#160;reference">Team reference</a></p>' +
    '<p><a href="/training&#8195;guide">Training guide</a></p>' +
    '<p><a href="/linked-diagram"><img alt="Roadmap diagram" src="/diagram.png"></a></p>' +
    '<p><code>[literal](/code-source)</code></p>',
  search: `<h1>Literal punctuation</h1><p>Literal a_b and a*b.</p><p>Please <em>do not</em> enter.</p><p>Use <strong>bold and <em>nested</em></strong> labels.</p><p>Inline <code>a_b *keep* [name](type)</code> stays literal.</p>${ordinary}`,
  backticks:
    '<h1>Inline delimiters</h1><p>Use <code>x\\</code> here.</p><p>Keep <code>x\\*</code> literal.</p><p>Prose `<em>styled</em>` stays plain.</p><p>Escaped ` then <code>y\\</code> and <em>styled</em>.</p>' +
    ordinary,
  adjacentTicks: '<h1>Adjacent ticks</h1><p>`<code>[name](type)</code> remains.</p>' + ordinary,
  deleted: `<h1>Deleted prose</h1><p>Before <del>old</del> after.</p><p>Code <code>~literal~</code> remains.</p><p>Unpaired ~home and ~user.</p>${ordinary}`,
  ...Object.fromEntries(
    Object.entries(quoteFixtures).map(([name, html]) => [
      name,
      `<h1>Quoted code</h1>${html}${ordinary}`,
    ]),
  ),
  unicode: `<h1>Turkish notes</h1><p>${'İstanbul '.repeat(150)}NEEDLETARGET ${'tail '.repeat(50)}</p><p>${'🐈'.repeat(91)}SCALARMATCH${'🐈'.repeat(100)}</p><p>${'İstanbul '.repeat(150)}ΟΣ ${'tail '.repeat(50)}</p><p>${edgeMatch} and more text</p><p>Several words before ${edgeMatch}</p>${ordinary}`,
  sections:
    '<h1>Costs</h1><p>Plans.</p><h2>Monthly price</h2><p>$10</p><h2>Yearly price</h2><p>$100</p><h3>Cancellation is free</h3><p>Terms.</p><h1>Unselected sibling</h1><p>Other plan.</p>',
  outline: `<h1>Outline root</h1><p>Root intro.</p><h2><del>~</del> Outline child <a href="${outlineSource}">source</a></h2><p>${'content '.repeat(1550)}</p><h1>Outline sibling</h1><p>Sibling only.</p>`,
  query:
    '<h1>Query controls</h1><div id="first" class="pick">First<br>line two<span hidden>Hidden extra</span></div><div id="empty" class="pick"><span style="display:none">Unavailable option</span></div><svg><text id="svg-text">Vector text</text></svg>' +
    `<div data-key="bird's nest">${queryContinuationText}</div>` +
    `<div data-key="bird 's nest">${'Wrong node. '.repeat(30).trim()}</div>`,
};
type Seam = 'cli' | 'socket' | 'mcp';
const seams: Seam[] = ['cli', 'socket', 'mcp'];
let home = '';
let profile = '';
let context: BrowserContext;
let worker: Worker;
let server: Server;
const ids: Record<string, number> = {};

function raw(command: string, body: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: path.join(home, 'run/chromium.sock'), path: `/v1/${command}`, method: 'POST' },
      (res) => {
        let output = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (output += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(output));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function state() {
  const browser = await worker.evaluate(async () => ({
    tabs: (await chrome.tabs.query({}))
      .map(({ id, windowId, active, highlighted, url }) => ({
        id,
        windowId,
        active,
        highlighted,
        url,
      }))
      .sort((left, right) => left.id! - right.id!),
    focused: (await chrome.windows.getLastFocused({ windowTypes: ['normal'] })).id,
  }));
  const pages = await Promise.all(
    context
      .pages()
      .map((page) => page.evaluate(() => ({ url: location.href, x: scrollX, y: scrollY }))),
  );
  pages.sort((left, right) => left.url.localeCompare(right.url));
  return { browser, pages };
}

async function call(seam: Seam, command: string, params: Record<string, any>) {
  const before = await state();
  try {
    if (seam === 'socket') return await raw(command, params);
    const env = { ...process.env, COBROWSER_HOME: home };
    if (seam === 'cli') {
      const args = [command, String(params.id)];
      if (command === 'find') args.push(params.query);
      if (command === 'query') args.push(params.selector);
      for (const name of ['full', 'links', 'html']) if (params[name]) args.push(`--${name}`);
      for (const name of ['section', 'page', 'pageSize', 'maxChars', 'limit', 'offset'])
        if (params[name] !== undefined)
          args.push(
            `--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
            String(params[name]),
          );
      const result = await exec(
        process.execPath,
        [path.join(root, 'dist/cli.js'), '--browser', 'chromium', ...args, '--json'],
        { env },
      );
      return JSON.parse(result.stdout);
    }
    return await new Promise<any>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(root, 'dist/cli.js'), '--browser', 'chromium', 'mcp'],
        { env },
      );
      let output = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code) return reject(new Error(stderr));
        try {
          const response = JSON.parse(output.trim());
          expect(response.error).toBeUndefined();
          expect(response.result.isError).not.toBe(true);
          resolve({
            ok: true,
            text: response.result.content[0].text,
            data: response.result.structuredContent?.data,
          });
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: { read: 'read_tab', find: 'find_in_tab', query: 'query_tab' }[command],
            arguments: params,
          },
        }) + '\n',
      );
    });
  } finally {
    expect(await state()).toEqual(before);
  }
}

function body(text: string): string {
  return text.slice(text.indexOf('\n\n') + 2);
}

test.describe('extraction correctness', () => {
  test.beforeAll(async () => {
    home = await mkdtemp('/tmp/cb-extract-');
    profile = await mkdtemp('/tmp/cb-extract-profile-');
    server = createServer((req, res) => {
      const name = req.url?.slice(1) || 'control';
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Extraction ${name}</title></head><body>${fixtures[name] || '<p>Foreground control</p>'}<div style="height:2000px"></div></body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const launcher = path.join(home, 'host.sh');
    await writeFile(
      launcher,
      `#!/bin/sh\nexport COBROWSER_HOME='${home}'\nexec '${process.execPath}' '${path.join(root, 'dist/helper.js')}' --browser chromium\n`,
    );
    await chmod(launcher, 0o755);
    await mkdir(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
    await writeFile(
      path.join(profile, 'NativeMessagingHosts/cobrowser.json'),
      JSON.stringify({
        name: 'cobrowser',
        description: 'Extraction tests',
        path: launcher,
        type: 'stdio',
        allowed_origins: ['chrome-extension://laeencopealhcofijafpfkicblippbnp/'],
      }),
    );
    const extension = path.join(root, 'dist/extension');
    const { chromium } = await import('@playwright/test');
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      headless: process.env.HEADED !== '1',
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    await context.route('https://docs.google.com/document/d/markdown-review/**', async (route) => {
      const exporting = new URL(route.request().url()).pathname.endsWith('/export');
      await route.fulfill({
        contentType: exporting ? 'text/markdown' : 'text/html',
        body: exporting ? exportedCode : '<html><body>Exported code document.</body></html>',
      });
    });
    await context.route(
      'https://docs.google.com/spreadsheets/d/spacing-review/**',
      async (route) => {
        const exporting = new URL(route.request().url()).pathname.endsWith('/export');
        await route.fulfill({
          contentType: exporting ? 'text/csv' : 'text/html',
          body: exporting
            ? 'Code,Notes,Owner,Status\r\n' +
              '"\r\n    repeat task\r\n\r\n","  retain spaces  ",,\r\n' +
              'Plain,,Keep column,\r\nWhitespace,"\t  ",,\r\nEmpty,"",,\r\n' +
              'Last," a "\r\nLiteral,<br> &#32; &#9;\r\n' +
              'Ordinary,Note,Owner\r\n'.repeat(25) +
              'Pipe,label | literal,Reviewer'
            : '<html><body>Sheet viewer fixture.</body></html>',
        });
      },
    );
    await context.route('https://docs.google.com/presentation/d/*-review/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const exporting = pathname.endsWith('/export/txt');
      await route.fulfill({
        contentType: exporting ? 'text/plain' : 'text/html',
        body: exporting
          ? pathname.includes('/empty-review/')
            ? ''
            : exportedSlides
          : '<html><body>Slides viewer fixture.</body></html>',
      });
    });
    await expect
      .poll(() => context.serviceWorkers().find((item) => item.url().includes('service-worker')))
      .toBeTruthy();
    worker = context.serviceWorkers().find((item) => item.url().includes('service-worker'))!;
    const foreground = context.pages()[0];
    await foreground.goto(`${url}/control`);
    for (const name of Object.keys(fixtures)) {
      const page = await context.newPage();
      await page.goto(`${url}/${name}`);
      await page.evaluate(() => window.scrollTo(0, 75));
      ids[name] = await worker.evaluate(
        async (href) => (await chrome.tabs.query({ url: href }))[0].id!,
        page.url(),
      );
    }
    const exported = await context.newPage();
    await exported.goto('https://docs.google.com/document/d/markdown-review/edit');
    ids.exported = await worker.evaluate(
      async (href) => (await chrome.tabs.query({ url: href }))[0].id!,
      exported.url(),
    );
    const sheet = await context.newPage();
    await sheet.goto('https://docs.google.com/spreadsheets/d/spacing-review/edit?gid=37');
    ids.sheet = await worker.evaluate(
      async (href) => (await chrome.tabs.query({ url: href }))[0].id!,
      sheet.url(),
    );
    for (const [name, deck] of [
      ['slides', 'literal-review'],
      ['emptySlides', 'empty-review'],
    ]) {
      const page = await context.newPage();
      await page.goto(`https://docs.google.com/presentation/d/${deck}/edit`);
      ids[name] = await worker.evaluate(
        async (href) => (await chrome.tabs.query({ url: href }))[0].id!,
        page.url(),
      );
    }
    await foreground.bringToFront();
    await foreground.evaluate(() => window.scrollTo(0, 125));
    await expect
      .poll(async () => {
        try {
          const before = await state();
          const result = await raw('status', {});
          expect(await state()).toEqual(before);
          return result.data?.connected;
        } catch {
          return false;
        }
      })
      .toBe(true);
  });

  test.afterAll(async () => {
    await context?.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (home) await rm(home, { recursive: true, force: true });
    if (profile) await rm(profile, { recursive: true, force: true });
  });

  test('reads, searches and pages Slides as literal exported text', async () => {
    const id = ids.slides;
    const expected = exportedSlides.replace('\u0007', '').replace('operator:synthetic-secret@', '');
    const read = await call('socket', 'read', { id });
    expect(body(read.text)).toBe(expected);
    expect(read.data.sections).toMatchObject([{ number: '0', title: 'Introduction' }]);
    expect(read.data.pages).toBe(1);
    const linked = await call('cli', 'read', { id, section: '0', links: true });
    expect(body(linked.text)).toBe(expected);

    for (const [query, line] of [
      ['# Previous output', '# Previous output'],
      [
        '[adapter](legacy/package) and *exact*',
        'Use [adapter](legacy/package) and *exact* as typed.',
      ],
      ['Keep\tliteral spacing.', '    Keep\tliteral spacing.'],
      ['One last line.', 'One last line.'],
    ]) {
      const found = await call('mcp', 'find', { id, query });
      expect(found.data.matches).toEqual([{ section: '0', line }]);
    }

    const pageSize = 72;
    let maxChars = 320;
    let page = 1;
    const pieces: string[] = [];
    for (let attempt = 0; attempt < 10; attempt++) {
      const result = await call(attempt === 0 ? 'socket' : 'cli', 'read', {
        id,
        page,
        pageSize,
        maxChars,
      });
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(maxChars);
      const next =
        /\n\n(next|more): cobrowser --browser chromium read (\d+) --page (\d+) --page-size (\d+) --max-chars (\d+)$/.exec(
          result.text,
        );
      if (!next) {
        pieces.push(body(result.text));
        break;
      }
      const [, label, nextId, nextPage, nextPageSize, nextCap] = next;
      expect(Number(nextId)).toBe(id);
      expect(Number(nextPageSize)).toBe(pageSize);
      if (label === 'next') {
        pieces.push(body(result.text.slice(0, next.index)));
        expect(Number(nextPage)).toBe(page + 1);
        expect(Number(nextCap)).toBe(maxChars);
      } else {
        expect(next.index).toBe(0);
        expect(Number(nextPage)).toBe(page);
        expect(Number(nextCap)).toBeGreaterThan(maxChars);
      }
      page = Number(nextPage);
      maxChars = Number(nextCap);
    }
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join('')).toBe(expected);

    const empty = await call('socket', 'read', { id: ids.emptySlides });
    expect(body(empty.text)).toBe('The exported document was empty.');
  });

  for (const seam of seams) {
    test(`${seam} keeps literal whitespace at the edges of quoted sheet cells`, async () => {
      const read = await call(seam, 'read', { id: ids.sheet });
      expect(body(read.text).trimEnd()).toBe(
        [
          '| Code | Notes | Owner | Status |',
          '| --- | --- | --- | --- |',
          '| <br>    repeat task<br><br> | &#32;&#32;retain spaces&#32;&#32; |',
          '| Plain |  | Keep column |',
          '| Whitespace | &#9;&#32;&#32; |',
          '| Empty |',
          '| Last | &#32;a&#32; |',
          String.raw`| Literal | \<br\> \&#32; \&#9; |`,
          ...Array<string>(25).fill('| Ordinary | Note | Owner |'),
          String.raw`| Pipe | label \| literal | Reviewer |`,
        ].join('\n'),
      );
      for (const query of ['<br>', '&#32;', '&#9;']) {
        const found = await call(seam, 'find', { id: ids.sheet, query });
        expect
          .soft(found.data.matches)
          .toEqual([{ line: '| Literal | <br> &#32; &#9; |', section: '0' }]);
      }
      const code = await call(seam, 'find', { id: ids.sheet, query: 'repeat task' });
      expect.soft(code.data.matches).toEqual([{ line: '    repeat task', section: '0' }]);
      const spaces = await call(seam, 'find', { id: ids.sheet, query: 'retain spaces' });
      expect.soft(spaces.data.matches).toEqual([{ line: ' |   retain spaces   |', section: '0' }]);
    });

    test(`${seam} matches literal pipes inside cells and returns the surrounding row`, async () => {
      for (const query of ['|', 'label | literal']) {
        const found = await call(seam, 'find', { id: ids.sheet, query });
        expect
          .soft(found.data.matches)
          .toEqual([{ line: '| Pipe | label | literal | Reviewer |', section: '0' }]);
      }
      const separateCells = await call(seam, 'find', { id: ids.sheet, query: 'Note | Owner' });
      expect(separateCells.data.matches).toEqual([]);
    });

    test(`${seam} keeps block links out of plain reads and search`, async () => {
      const id = ids.linkedBlocks;
      const plain = await call(seam, 'read', { id });
      expect(body(plain.text).trimEnd()).toBe(
        '## Linked card\n\nRead details\n\nOpen report\n\nOutside the card.\n\n' +
          '```\nliteral [x](y)\n    keep spacing\n```',
      );
      expect(plain.data.sections.map(({ number, title }: any) => ({ number, title }))).toEqual([
        { number: '1', title: 'Linked card' },
      ]);
      const found = await call(seam, 'find', { id, query: 'Open report' });
      expect(found.data.matches).toEqual([{ line: 'Open report', section: '1' }]);
      const destination = await call(seam, 'find', { id, query: '/linked-card' });
      expect(destination.data.matches).toEqual([]);
      const linked = await call(seam, 'read', { id, section: '1', links: true });
      expect(linked.text).toContain('/linked-card "Card title"');
      expect(linked.text).toContain('```\n\n[](/linked-code)');
    });

    test(`${seam} keeps HTML link delimiters out of plain reads and search`, async () => {
      const id = ids.linkDelimiters;
      const plain = await call(seam, 'read', { id });
      expect(body(plain.text)).toBe(
        [
          '# Link examples',
          'File reference',
          'Browser guide',
          'Team reference',
          'Training guide',
          '[image: Roadmap diagram]',
          '`[literal](/code-source)`',
        ].join('\n\n'),
      );
      for (const [label, target] of [
        ['File reference', '/file-reference'],
        ['Browser guide', '/browser'],
        ['Team reference', '/team'],
        ['Training guide', '/training'],
      ]) {
        const found = await call(seam, 'find', { id, query: label });
        expect(found.data.matches).toEqual([{ line: label, section: '1' }]);
        const destination = await call(seam, 'find', { id, query: target });
        expect(destination.data.matches).toEqual([]);
      }
      const linked = await call(seam, 'read', { id, links: true });
      expect(linked.text).toContain(String.raw`[File reference](/file-reference "Folder C:\\")`);
      expect(linked.text).toContain('[Browser guide](/browserguide)');
      expect(linked.text).toContain('[Team reference](</team\u00a0reference>)');
      expect(linked.text).toContain('[Training guide](</training\u2003guide>)');
      expect(linked.text).toContain('[[image: Roadmap diagram]](/linked-diagram)');
      expect(linked.text).toContain('`[literal](/code-source)`');
    });

    test(`${seam} preserves inline code next to an escaped prose tick`, async () => {
      const read = await call(seam, 'read', { id: ids.adjacentTicks, full: true });
      expect(read.text).toContain('[name](type)');
      const found = await call(seam, 'find', { id: ids.adjacentTicks, query: '[name](type)' });
      expect(found.data.matches).toEqual([{ line: '`[name](type) remains.', section: '1' }]);
    });

    test(`${seam} keeps exported code literal and section numbers consistent`, async () => {
      const outline = await call(seam, 'read', { id: ids.exported });
      expect(outline.text).toContain('1.1. Actual');
      expect(outline.text).not.toContain('literal heading');
      expect(outline.data.sections.map(({ number, title }: any) => ({ number, title }))).toEqual([
        { number: '1', title: 'Root' },
        { number: '1.1', title: 'Actual' },
        { number: '2', title: 'Other' },
      ]);
      const read = await call(seam, 'read', { id: ids.exported, section: '1' });
      expect(read.text).toContain('  # literal heading');
      expect(read.text).toContain('> prose link');
      expect(read.text).not.toContain('https://example.test/source');
      expect(read.text).not.toContain('https://example.test/after-table');
      const afterTable = await call(seam, 'find', { id: ids.exported, query: 'After the table' });
      expect(afterTable.data.matches).toEqual([{ line: 'After the table.', section: '1' }]);
      const cell = await call(seam, 'find', { id: ids.exported, query: 'Cell text' });
      expect(cell.data.matches).toEqual([{ line: 'Cell text', section: '1' }]);
      expect(read.text).not.toContain('Other answer.');
      for (const literal of ['[list-code](type)', '[quoted-code](type)', '[indented-code](type)']) {
        expect(read.text).toContain(literal);
        const found = await call(seam, 'find', { id: ids.exported, query: literal });
        expect(found.data.matches).toEqual([{ line: literal, section: '1' }]);
      }
      const found = await call(seam, 'find', { id: ids.exported, query: 'Actual answer.' });
      expect(found.data.matches).toEqual([{ line: 'Actual answer.', section: '1.1' }]);
      const selected = await call(seam, 'read', { id: ids.exported, section: '1.1' });
      expect(selected.text).toContain('## Actual ###\nActual answer.');
      expect(selected.text).not.toContain('literal heading');
      expect(selected.text).not.toContain('Other answer.');
    });

    test(`${seam} preserves literal final hashes in HTML headings`, async () => {
      const id = ids.headingHashes;
      const plain = await call(seam, 'read', { id });
      expect(plain.text).toContain(String.raw`# Issue \#`);
      expect(plain.text).toContain(String.raw`## Order _reference_ \##`);
      expect(plain.text).toContain(String.raw`### Ticket \#`);
      expect(plain.data.sections).toMatchObject([
        { number: '1', title: String.raw`Issue \#` },
        { number: '1.1', title: String.raw`Order _reference_ \##` },
        { number: '1.1.1', title: String.raw`Ticket \#` },
        { number: '2', title: 'C# examples' },
      ]);
      const linked = await call(seam, 'read', { id, full: true, links: true });
      expect(linked.text).toContain(String.raw`# Issue \#[](/empty#retained)`);
      expect(linked.text).toContain(String.raw`### Ticket [\#](/reference)`);

      for (const [line, section] of [
        ['Issue #', '1'],
        ['Order reference ##', '1.1'],
        ['Ticket #', '1.1.1'],
        ['C# examples', '2'],
      ]) {
        const found = await call(seam, 'find', { id, query: line });
        expect(found.data.matches).toEqual([{ line, section }]);
      }
    });

    test(`${seam} preserves code whitespace and literal Markdown`, async () => {
      for (const links of [false, true]) {
        const result = await call(seam, 'read', { id: ids.code, full: true, links });
        expect(result.ok).toBe(true);
        expect(body(result.text)).toContain(`\n${code}\n`);
      }
    });

    test(`${seam} preserves HTML line breaks in language-marked code`, async () => {
      const id = ids.codeBreaks;
      const expected = [
        '# Code lines',
        '',
        '````js',
        'const limit = 8;',
        '',
        'return limit;',
        '  ```',
        '[example](/sample)',
        '````',
        '',
        '## After the example',
        '',
        'Later text.',
      ].join('\n');
      for (const links of [false, true]) {
        const read = await call(seam, 'read', { id, links });
        expect(body(read.text)).toBe(expected);
      }
      for (const [line, section] of [
        ['return limit;', '1'],
        ['[example](/sample)', '1'],
        ['After the example', '1.1'],
      ]) {
        const found = await call(seam, 'find', { id, query: line });
        expect(found.data.matches).toEqual([{ line, section }]);
      }
    });

    test(`${seam} describes HTML images and preserves image syntax in code`, async () => {
      for (const options of [{}, { full: true, links: true }]) {
        const result = await call(seam, 'read', { id: ids.images, ...options });
        const content = body(result.text);
        expect(content).toContain('[image: Release diagram]\n');
        expect(content).toContain('[image: Planning \\[2026\\] chart]\n');
        expect(content).toContain('![Inline sample](inline.png)');
        expect(content).toContain('![Fenced sample](fenced.png)');
        expect(content).not.toMatch(/release\\?\(2026|planning\.png|empty\.png/);
        expect(content.match(/\[image:/g)).toHaveLength(2);
      }
      const alt = await call(seam, 'find', { id: ids.images, query: 'Planning [2026] chart' });
      expect(alt.data.matches).toEqual([{ line: '[image: Planning [2026] chart]', section: '1' }]);
      const fenced = await call(seam, 'find', {
        id: ids.images,
        query: '![Fenced sample](fenced.png)',
      });
      expect(fenced.data.matches).toEqual([{ line: '![Fenced sample](fenced.png)', section: '1' }]);
    });

    test(`${seam} describes images in tables without header rows`, async () => {
      const result = await call(seam, 'read', { id: ids.imageTable, full: true });
      const content = body(result.text);
      expect(content).toContain('<td>[image: Use [Map](stage) &lt;stage&gt; &amp; key]</td>');
      expect(content).toContain('<code>`alpha` *beta* [name](type)</code>');
      expect(content).toContain('<td>Other cell</td>');
      expect(content).not.toMatch(/<img|map\.png|decoration\.png/);
    });

    test(`${seam} keeps merged table cells associated with their headings`, async () => {
      const id = ids.mergedTables;
      const plain = await call(seam, 'read', { id, full: true });
      const content = body(plain.text);
      expect(content).toContain('<th>Region</th><th>Revenue</th><th>Expenses</th>');
      expect(content).toContain(
        '<tr><td rowspan="2">North</td><td><a>$40</a></td><td>$30</td></tr><tr><td>$55</td><td>$37</td></tr>',
      );
      expect(content).toContain('<th>Region</th><th colspan="2">Transfers</th>');
      expect(content).toContain('<tr><td>South</td><td>$70</td><td>$90</td></tr>');
      expect(content).toContain('| Adjustment | Amount |\n| --- | --- |\n| Credit | $5 |');
      expect(content).not.toContain('https://example.test/revenue-source');
      const linked = await call(seam, 'read', { id, full: true, links: true });
      expect(linked.text).toContain('<a href="https://example.test/revenue-source">$40</a>');
      const found = await call(seam, 'find', { id, query: '$55' });
      expect(found.data.matches).toEqual([{ line: '$55', section: '1' }]);
    });

    test(`${seam} keeps literal table markup searchable alongside real tables`, async () => {
      const id = ids.literalTableMarkup;
      const plain = await call(seam, 'read', { id });
      expect(plain.text).toContain(String.raw`\<table>Example from the manual\</table>`);
      expect(plain.text).toContain(
        String.raw`\<a href="/literal">\<table>Wrapped syntax\</table>\</a>`,
      );
      expect(plain.text).toContain('`<table>Inline example</table>`');
      expect(plain.text).toContain('```\n<table>Fenced example</table>\n```');
      expect(plain.text).toContain('<td><a>Actual table cell</a></td>');
      const linked = await call(seam, 'read', { id, full: true, links: true });
      expect(linked.text).toContain(String.raw`\<table>Example from the manual\</table>`);
      expect(linked.text).toContain('<td><a href="/actual-source">Actual table cell</a></td>');

      for (const [query, line, section] of [
        ['Example from the manual', '<table>Example from the manual</table>', '1'],
        ['Wrapped syntax', '<a href="/literal"><table>Wrapped syntax</table></a>', '1'],
        ['Inline example', '<table>Inline example</table>', '1'],
        ['Fenced example', '<table>Fenced example</table>', '1'],
        ['Actual table cell', 'Actual table cell', '1.1'],
      ]) {
        const result = await call(seam, 'find', { id, query });
        expect(result.data.matches).toEqual([{ line, section }]);
      }
    });

    test(`${seam} searches rendered cells in a retained HTML table`, async () => {
      const visible = await call(seam, 'query', {
        id: ids.imageTable,
        selector: '#visibility-override',
      });
      expect(visible.data.values).toEqual(['Restored phrase']);
      for (const [query, line, section] of [
        ['Read this first', 'Read this first', '1'],
        ['< 100', '< 100', '1'],
        ['`alpha` *beta* [name](type)', 'Keep `alpha` *beta* [name](type) literal.', '1'],
        ['Visible line', 'Visible line', '1'],
        ['Restored phrase', 'Restored phrase', '1'],
        ['value  =', '  let value  = 1;', '1'],
        ['done()', '  done()', '1'],
        ['literal code', '<table>literal code</table>', '1.1'],
      ]) {
        const result = await call(seam, 'find', { id: ids.imageTable, query });
        expect(result.data.matches).toEqual([{ line, section }]);
      }
      const alt = await call(seam, 'find', { id: ids.imageTable, query: '[Map](stage)' });
      expect(alt.data.matches).toEqual([
        { line: '[image: Use [Map](stage) <stage> & key]', section: '1' },
      ]);
      for (const query of [
        'draft',
        'private',
        'priorityhidden',
        'vishidden',
        'concealed phrase',
        'unrendered phrase',
        '1;  done()',
      ]) {
        const hidden = await call(seam, 'find', { id: ids.imageTable, query });
        expect(hidden.data.matches).toEqual([]);
      }
    });

    test(`${seam} keeps HTML table link destinations only with links`, async () => {
      const plain = await call(seam, 'read', { id: ids.imageTable, full: true });
      expect(plain.text).toContain('Source label');
      expect(plain.text).not.toContain('https://example.test/table-source');
      expect(plain.text).toContain('<code>`alpha` *beta* [name](type)</code>');
      const linked = await call(seam, 'read', { id: ids.imageTable, full: true, links: true });
      expect(linked.text).toContain('href="https://example.test/table-source"');
    });

    test(`${seam} keeps a link around a table only with links`, async () => {
      const plain = await call(seam, 'read', { id: ids.linkedTable, full: true });
      expect(plain.text).toContain('Wrapped source');
      expect(plain.text).toContain('[image: Diagram]');
      expect(plain.text).not.toContain('https://example.test/wrapped-source');
      const linked = await call(seam, 'read', { id: ids.linkedTable, full: true, links: true });
      expect(linked.text).toContain('href="https://example.test/wrapped-source"');
      const found = await call(seam, 'find', { id: ids.linkedTable, query: 'Wrapped source' });
      expect(found.data.matches).toEqual([{ line: 'Wrapped source', section: '1' }]);
    });

    test(`${seam} searches rendered prose and literal code`, async () => {
      for (const query of [
        'a_b',
        'a*b',
        'Please do not enter.',
        'bold and nested',
        'a_b *keep* [name](type)',
      ]) {
        const result = await call(seam, 'find', { id: ids.search, query });
        expect(result.ok).toBe(true);
        expect(result.data.matches.length).toBeGreaterThan(0);
        expect(
          result.data.matches.some((match: { line: string }) => match.line.includes(query)),
        ).toBe(true);
      }
      const missing = await call(seam, 'find', { id: ids.search, query: 'absent phrase' });
      expect(missing.data.matches).toEqual([]);
    });

    test(`${seam} keeps Unicode matches and scalar boundaries in excerpts`, async () => {
      for (const [query, expected] of [
        ['NEEDLETARGET', 'NEEDLETARGET'],
        ['SCALARMATCH', 'SCALARMATCH'],
        ['ος', 'ΟΣ'],
        ['i\u0307', 'İ'],
      ]) {
        const result = await call(seam, 'find', { id: ids.unicode, query });
        expect(result.ok).toBe(true);
        const line = result.data.matches[0].line;
        expect(line).toContain(expected);
        expect(line.length).toBeLessThanOrEqual(200);
        expect(line).not.toMatch(/[\ud800-\udfff]/u);
      }
    });

    test(`${seam} keeps a 199-character match at either line edge entirely in view`, async () => {
      const result = await call(seam, 'find', { id: ids.unicode, query: edgeMatch });
      expect(result.data.matches).toEqual([
        { line: `${edgeMatch}…`, section: '1' },
        { line: `…${edgeMatch}`, section: '1' },
      ]);
    });

    test(`${seam} finds inline code with trailing backslashes and escaped prose ticks`, async () => {
      const candidate = await call(seam, 'find', { id: ids.backticks, query: 'x\\' });
      expect(
        candidate.data.matches.some((match: { line: string }) => match.line === 'Use x\\ here.'),
      ).toBe(true);
      for (const query of [
        'x\\ here.',
        'x\\* literal.',
        '`styled` stays plain.',
        'y\\ and styled.',
      ]) {
        const result = await call(seam, 'find', { id: ids.backticks, query });
        expect(result.ok).toBe(true);
        expect(result.data.matches.length).toBeGreaterThan(0);
        expect(
          result.data.matches.some((match: { line: string }) => match.line.includes(query)),
        ).toBe(true);
      }
    });

    test(`${seam} preserves code in blockquote and list containers`, async () => {
      for (const name of Object.keys(quoteFixtures)) {
        const read = await call(seam, 'read', { id: ids[name], full: true });
        expect(read.text).toContain('*literal* a_b');
        for (const query of ['*literal* a_b', '> *quoted* ~keep~', 'Quoted plain prose remains.']) {
          const found = await call(seam, 'find', { id: ids[name], query });
          expect(found.data.matches.some((match: { line: string }) => match.line === query)).toBe(
            true,
          );
        }
        const altered = await call(seam, 'find', { id: ids[name], query: 'literal a_b' });
        expect(altered.data.matches).toEqual([]);
      }
    });

    test(`${seam} searches converter strikethrough while preserving code and literal tildes`, async () => {
      const read = await call(seam, 'read', { id: ids.deleted, full: true });
      expect(read.text).toContain('Before ~old~ after.');
      for (const query of [
        'Before old after.',
        'Code ~literal~ remains.',
        'Unpaired ~home and ~user.',
      ]) {
        const found = await call(seam, 'find', { id: ids.deleted, query });
        expect(found.data.matches.some((match: { line: string }) => match.line === query)).toBe(
          true,
        );
      }
    });

    test(`${seam} retains selected headings and excludes sibling sections`, async () => {
      const result = await call(seam, 'read', { id: ids.sections, full: true, section: '1' });
      expect(result.ok).toBe(true);
      expect(body(result.text)).toBe(
        '# Costs\n\nPlans.\n\n## Monthly price\n\n$10\n\n## Yearly price\n\n$100\n\n### Cancellation is free\n\nTerms.',
      );
      expect(result.data.sections.map((section: { number: string }) => section.number)).toEqual([
        '1',
        '1.1',
        '1.2',
        '1.2.1',
        '2',
      ]);
      const child = await call(seam, 'read', { id: ids.sections, full: true, section: '1.2' });
      expect(body(child.text)).toBe(
        '## Yearly price\n\n$100\n\n### Cancellation is free\n\nTerms.',
      );
      const found = await call(seam, 'find', { id: ids.sections, query: 'Cancellation is free' });
      expect(found.data.matches[0].section).toBe('1.2.1');
      const outline = await call(seam, 'read', { id: ids.outline });
      const heading = outline.data.sections.find((section: { title: string }) =>
        section.title.includes('Outline child'),
      );
      expect(heading).toMatchObject({ title: '~~~ Outline child source' });
      expect(outline.text).toContain(`${heading.number}. ~~~ Outline child source`);
      expect(outline.text).not.toContain('outline-source');
      const withLinks = await call(seam, 'read', { id: ids.outline, links: true });
      const linkedTitle = `~~~ Outline child [source](${outlineSource})`;
      expect(withLinks.text).toContain(`${heading.number}. ${linkedTitle}`);
      expect(withLinks.data.sections).toContainEqual({ ...heading, title: linkedTitle });
      const sized = await call(seam, 'read', { id: ids.outline, pageSize: 120 });
      expect(sized.text).toContain(
        `next: cobrowser --browser chromium read ${ids.outline} --section ${sized.data.sections[0].number} --page-size 120`,
      );
      const selected = await call(seam, 'read', { id: ids.outline, section: heading.number });
      expect(body(selected.text)).toContain('## ~~~ Outline child source');
      expect(body(selected.text)).not.toContain('Sibling only.');
      expect(selected.data.sections).toContainEqual(heading);
      const located = await call(seam, 'find', { id: ids.outline, query: 'Outline child' });
      expect(located.data.matches[0].section).toBe(heading.number);
    });

    test(`${seam} keeps empty rendered query text and SVG fallback`, async () => {
      const empty = await call(seam, 'query', { id: ids.query, selector: '#empty' });
      expect(empty.text).toBe('1. ');
      expect(empty.data.values).toEqual(['']);
      const ordered = await call(seam, 'query', { id: ids.query, selector: '#empty, #first' });
      expect(ordered.data.values).toEqual(['First\nline two', '']);
      const svg = await call(seam, 'query', { id: ids.query, selector: '#svg-text' });
      expect(svg.data.values).toEqual(['Vector text']);
      const html = await call(seam, 'query', { id: ids.query, selector: '#empty', html: true });
      expect(html.text).toContain('Unavailable option');
    });
  }

  test('preserves an escaped newline in a query continuation', async () => {
    const selector = ['[data-key="bird\\', '\'s nest"]'].join('\n');
    const maxChars = 220;
    const initial = await call('socket', 'query', { id: ids.query, selector, maxChars });
    expect(initial.text).toContain('1. Correct node.');
    expect(initial.text).toContain('\n\nnext: ');

    const before = await state();
    let text: string = initial.text;
    let output = '';
    for (let page = 0; page < 10; page++) {
      const continuation = /\n\nnext: ([^\n]+)$/.exec(text);
      if (!continuation) {
        output += text;
        break;
      }
      output += text.slice(0, continuation.index);
      const command = continuation[1];
      expect(command).toMatch(/^cobrowser --browser chromium query /);
      const { stdout } = await exec(
        '/bin/sh',
        [
          '-c',
          `"$1" "$2" --json ${command.slice('cobrowser '.length)}`,
          'follow-test',
          process.execPath,
          path.join(root, 'dist/cli.js'),
        ],
        { env: { ...process.env, COBROWSER_HOME: home } },
      );
      expect(stdout.length).toBeLessThanOrEqual(maxChars);
      text = JSON.parse(stdout).text;
    }
    expect(await state()).toEqual(before);
    expect(output).toBe(`1. ${queryContinuationText}`);
  });
});
