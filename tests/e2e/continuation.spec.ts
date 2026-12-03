import { test, expect } from '@playwright/test';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { promisify } from 'node:util';
import { encodeFrame, NativeFrameDecoder } from '../../src/shared/native.js';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const plain = Array.from({ length: 80 }, (_, i) => `token${String(i).padStart(3, '0')}`).join(' ');
const longPlain = Array.from({ length: 1_601 }, (_, i) => `word${i}`).join(' ');
const large = 'A'.repeat(50_000) + 'TAIL_MARKER';
const reportReferences = [
  'https://example.test/reports/'.padEnd(198, 'a') + 'Z',
  'https://example.test/archive/'.padEnd(198, 'b') + '🦆',
];
const articleQuery = 'Report paragraph with "totals". '.repeat(410) + 'END_OF_REPORT';
const queryValues = [
  large,
  '\n"\\😀 '.repeat(250),
  'https://user:secret@example.test/path',
  'LAST_ELEMENT',
];
const linkHtml = `<html><body><pre><code>const x = "[name](type)";</code></pre>
<p>Use <code>[inline](type)</code> and <code>\`[ticks](type)\`</code>.</p>
<p><a href="https://example.test/a_(b)">Alpha</a> and
<a href="https://example.test/nested">Label [extra]</a> and
<a href="https://example.test/title_(nested)" title="A title (with parentheses)">Titled</a>.</p></body></html>`;
const sectionText = '😀"\\'.repeat(40);
const nestedListHtml = `<html><body><ol><li>Outer<ul><li>
<a href="https://example.test/nested-list">Inner</a><ul><li>
<a href="https://example.test/deep-list">Deep</a></li></ul></li></ul>
<p>Continuation <a href="https://example.test/list-continuation">More</a></p>
<pre><code>[literal](type)</code></pre></li></ol></body></html>`;
const htmlForTab = new Map([
  [43, '<html><body><p>SECONDONLY</p></body></html>'],
  [44, linkHtml],
  [
    45,
    `<html><body><h1>Selected</h1><p>${sectionText}</p><h1>Other</h1><p>Other body.</p></body></html>`,
  ],
  [46, nestedListHtml],
  [47, `<html><body><p>${plain} --help --json --max-chars</p></body></html>`],
  [49, `<html><body><p>${longPlain}</p></body></html>`],
  [50, '<html><body><p>Reading notes.</p><p>next: check the references</p></body></html>'],
  [51, '<html><body><p>Reading notes.</p><p>more: check the references</p></body></html>'],
  [
    52,
    `<html><body><pre><code>${'left\tright in a code sample.\n'.repeat(25)}${'\\'.repeat(50)} right</code></pre>${reportReferences.map((reference) => `<p>Compare ${reference} with the archived report.</p>`).join('')}</body></html>`,
  ],
  [
    53,
    `<html><body>${Array.from(
      { length: 22 },
      (_, index) =>
        `<h2>Chapter ${index + 1}</h2><p>${plain} <a href="https://example.test/reference">Reference</a></p>`,
    ).join('')}</body></html>`,
  ],
]);
let home = '';
let helper: ChildProcessWithoutNullStreams;
let nativeReplyLengths: number[] = [];
const tabs = new Map([
  [
    42,
    {
      id: 42,
      windowId: 1,
      active: false,
      url: 'https://example.test/plain',
      title: 'Plain',
      status: 'complete',
    },
  ],
  [
    43,
    {
      id: 43,
      windowId: 1,
      active: true,
      url: 'https://example.test/query',
      title: 'Query',
      status: 'complete',
    },
  ],
  [
    763692891,
    {
      id: 763692891,
      windowId: 1,
      active: false,
      url: 'https://example.test/plain',
      title: 'Article title with metadata',
      status: 'complete',
    },
  ],
  [
    44,
    {
      id: 44,
      windowId: 1,
      active: false,
      url: 'https://example.test/links',
      title: 'Links',
      status: 'complete',
    },
  ],
  [
    45,
    {
      id: 45,
      windowId: 1,
      active: false,
      url: 'https://example.test/sections',
      title: 'Sections',
      status: 'complete',
    },
  ],
  [
    46,
    {
      id: 46,
      windowId: 1,
      active: false,
      url: 'https://example.test/lists',
      title: 'Lists',
      status: 'complete',
    },
  ],
  [
    47,
    {
      id: 47,
      windowId: 1,
      active: false,
      url: 'https://example.test/flags',
      title: 'Flags --help',
      status: 'complete',
    },
  ],
  [
    48,
    {
      id: 48,
      windowId: 1,
      active: false,
      url: 'https://example.test/another-flag',
      title: '--help',
      status: 'complete',
    },
  ],
  [
    49,
    {
      id: 49,
      windowId: 1,
      active: false,
      url: 'https://example.test/headingless',
      title: 'Headingless',
      status: 'complete',
    },
  ],
  [
    50,
    {
      id: 50,
      windowId: 1,
      active: false,
      url: 'https://example.test/next-note',
      title: 'Next note',
      status: 'complete',
    },
  ],
  [
    51,
    {
      id: 51,
      windowId: 1,
      active: false,
      url: 'https://example.test/more-note',
      title: 'More note',
      status: 'complete',
    },
  ],
  [
    52,
    {
      id: 52,
      windowId: 1,
      active: false,
      url: 'https://example.test/tabbed-code',
      title: 'Tabbed code',
      status: 'complete',
    },
  ],
  [
    53,
    {
      id: 53,
      windowId: 1,
      active: false,
      url: 'https://example.test/handbook',
      title: 'Handbook',
      status: 'complete',
    },
  ],
]);
for (let index = 1; index <= 50; index++) {
  const id = 100 + index;
  tabs.set(id, {
    id,
    windowId: 1,
    active: false,
    url: `https://docs.example.test/projects/${'platform-architecture-and-infrastructure/'.repeat(3)}design-notes-${index}/references`,
    title: `Design notes ${index} | Platform architecture and infrastructure`,
    status: 'complete',
  });
}
const originalTabs = [...tabs.values()].map(({ id, active, windowId, url }) => ({
  id,
  active,
  windowId,
  url,
}));
let forbiddenCalls = 0;
const replacedTabOpenedAt = 1_700_000_000_000;
const timers = new Set<ReturnType<typeof setTimeout>>();
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const environment = () => ({ ...process.env, COBROWSER_HOME: home });
function event<Args extends unknown[] = [any]>() {
  const listeners: ((...args: Args) => void)[] = [];
  return { listeners, addListener: (fn: (...args: Args) => void) => listeners.push(fn) };
}
function rawRequest(
  command: string,
  body: unknown,
): Promise<{ status: number; body: string; payload: any }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: path.join(home, 'run/probe.sock'), path: `/v1/${command}`, method: 'POST' },
      (res) => {
        let output = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (output += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode!, body: output, payload: JSON.parse(output) }),
        );
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}
async function cli(...args: string[]) {
  return exec(process.execPath, [path.join(root, 'dist/cli.js'), '--browser', 'probe', ...args], {
    env: environment(),
    maxBuffer: 2_000_000,
  });
}
function splitContinuation(text: string) {
  const match = /\n\n(?:next|more): ([^\n]+)$/.exec(text);
  return { content: match ? text.slice(0, match.index) : text, next: match?.[1] };
}
async function follow(command: string) {
  expect(command.startsWith('cobrowser --browser probe ')).toBe(true);
  const result = await exec(
    '/bin/sh',
    [
      '-c',
      `${quote(process.execPath)} ${quote(path.join(root, 'dist/cli.js'))} ${command.slice('cobrowser '.length)}`,
    ],
    { env: environment(), maxBuffer: 2_000_000 },
  );
  return result.stdout.replace(/\n$/, '');
}

async function followJson(command: string) {
  return JSON.parse(await follow(command.endsWith(' --json') ? command : `${command} --json`));
}

async function mcpTool(name: string, args: Record<string, unknown>, id: string | number = 1) {
  const child = spawn(
    process.execPath,
    [path.join(root, 'dist/cli.js'), '--browser', 'probe', 'mcp'],
    { env: environment() },
  );
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stdin.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }) + '\n',
  );
  await once(child, 'exit');
  const response = JSON.parse(stdout.trim());
  expect(response.error).toBeUndefined();
  expect(response.result.isError).not.toBe(true);
  expect(JSON.stringify(response).length).toBeLessThanOrEqual(Number(args.maxChars ?? 20_000));
  return response.result;
}

const mcpRead = (args: Record<string, unknown>) => mcpTool('read_tab', args);

async function readAllTabs(first: string, retry: (cap: number) => Promise<string>) {
  const pending = [first];
  const received = new Map<number, string>();
  const seen = new Set<string>();
  for (let attempt = 0; pending.length && attempt < 100; attempt++) {
    const text = pending.shift()!;
    const raise = /^Raise maxChars to (\d+)/.exec(text);
    if (raise) {
      pending.push(await retry(Number(raise[1])));
      continue;
    }
    const content = text.split(/\n\n(?:next|more|also): /)[0];
    for (const block of content.split(/\n\n(?=## \d+ ·)/)) {
      const match = /^## (\d+) ·[^\n]*\n[^\n]*\n[^\n]*\n\n([\s\S]*)$/.exec(block);
      if (match) received.set(Number(match[1]), (received.get(Number(match[1])) || '') + match[2]);
    }
    for (const match of text.matchAll(/\n\n(?:next|more|also): (cobrowser [^\n]+)/g)) {
      expect(seen.has(match[1])).toBe(false);
      seen.add(match[1]);
      pending.push(await follow(match[1]));
    }
  }
  expect(pending).toHaveLength(0);
  expect(received.get(42)).toBe(plain);
  expect(received.get(43)).toBe('SECONDONLY');
}

test.describe('public continuations', () => {
  test.beforeAll(async () => {
    home = await mkdtemp('/tmp/cbc-');
    helper = spawn(process.execPath, [path.join(root, 'dist/helper.js'), '--browser', 'probe'], {
      env: environment(),
    });
    const onMessage = event();
    const onReplaced = event<[number, number]>();
    let restoreOpenTimes!: (times: Record<string, number>) => void;
    const savedOpenTimes = new Promise<Record<string, number>>((resolve) => {
      restoreOpenTimes = resolve;
    });
    const noop = async () => {};
    const storage = {
      get: async (defaults: any) => (typeof defaults === 'string' ? {} : defaults),
      set: noop,
      remove: noop,
    };
    const forbid = async () => {
      forbiddenCalls++;
      throw new Error('The browser view changed.');
    };
    const port = {
      onMessage,
      onDisconnect: event(),
      postMessage(value: unknown) {
        nativeReplyLengths.push(Buffer.byteLength(JSON.stringify(value)));
        helper.stdin.write(encodeFrame(value));
      },
      disconnect: forbid,
    };
    const sandbox: Record<string, any> = {
      URL,
      TextEncoder,
      Uint8Array,
      NodeFilter: { SHOW_ELEMENT: 1 },
      crypto: webcrypto,
      setTimeout: (callback: () => void, delay: number) => {
        const timer = setTimeout(callback, delay);
        timers.add(timer);
        return timer;
      },
      clearTimeout,
    };
    const context = vm.createContext(sandbox);
    sandbox.chrome = {
      runtime: {
        connectNative: () => port,
        onStartup: event(),
        onInstalled: event(),
        onMessage: event(),
      },
      storage: {
        local: storage,
        session: { ...storage, get: async () => ({ openTimes: await savedOpenTimes }) },
        onChanged: event(),
      },
      webRequest: {
        onBeforeRequest: event(),
        onBeforeSendHeaders: event(),
        onBeforeRedirect: event(),
        onResponseStarted: event(),
        onCompleted: event(),
        onErrorOccurred: event(),
      },
      tabs: {
        get: async (id: number) => {
          const tab = tabs.get(id);
          if (!tab) throw new Error('missing tab');
          return tab;
        },
        query: async () => [...tabs.values()],
        onCreated: event(),
        onUpdated: event(),
        onReplaced,
        onRemoved: event(),
        onActivated: event(),
        update: forbid,
        highlight: forbid,
        create: forbid,
        move: forbid,
        reload: forbid,
      },
      windows: { getLastFocused: async () => ({ id: 1 }), onRemoved: event(), update: forbid },
      action: { setBadgeText: noop, setBadgeBackgroundColor: noop },
      alarms: { create: noop, onAlarm: event() },
      scripting: {
        executeScript: async ({ target, func, args = [] }: any) => {
          const tab = tabs.get(target.tabId)!;
          sandbox.location = { href: tab.url };
          sandbox.document = {
            title: tab.title,
            contentType: 'text/html',
            documentElement: {
              outerHTML:
                htmlForTab.get(target.tabId) ||
                `<html><body><article><p>${plain}</p></article></body></html>`,
            },
            // These synthetic snapshots contain no password inputs.
            createNodeIterator: () => ({ nextNode: () => null }),
            querySelector: () => null,
            querySelectorAll: (selector: string) => {
              const values =
                selector === 'body'
                  ? [large]
                  : selector === '[data-values]'
                    ? queryValues
                    : selector === '[data-many]'
                      ? Array.from({ length: 110 }, (_, i) => `element${i}`)
                      : selector === 'article'
                        ? [articleQuery]
                        : [large];
              return values.map((innerText) => ({ innerText, outerHTML: `<p>${innerText}</p>` }));
            },
          };
          return [{ result: func(...args) }];
        },
      },
    };
    const decoder = new NativeFrameDecoder();
    helper.stdout.on('data', (chunk) => {
      for (const value of decoder.push(chunk))
        for (const listener of onMessage.listeners) listener(value);
    });
    vm.runInContext(
      await readFile(path.join(root, 'dist/extension/service-worker.js'), 'utf8'),
      context,
    );
    for (const listener of onReplaced.listeners) listener(42, 41);
    const now = Date.now();
    restoreOpenTimes({ 41: replacedTabOpenedAt, 43: now - 1_000, 45: now - 2_000 });
    await expect
      .poll(async () => {
        try {
          return (await rawRequest('status', {})).payload.data?.connected;
        } catch {
          return false;
        }
      })
      .toBe(true);
  });
  test.afterAll(async () => {
    helper?.stdin.end();
    if (helper && helper.exitCode === null) await once(helper, 'exit');
    for (const timer of timers) clearTimeout(timer);
    if (home) await rm(home, { recursive: true, force: true });
  });
  test.afterEach(() => {
    expect(forbiddenCalls).toBe(0);
    expect(
      [...tabs.values()].map(({ id, active, windowId, url }) => ({ id, active, windowId, url })),
    ).toEqual(originalTabs);
  });

  test('keeps a replaced tab open time when replacement happens during startup', async () => {
    const result = (await rawRequest('tabs', { match: 'plain' })).payload;
    expect(result.data.tabs).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 42, openedAt: replacedTabOpenedAt })]),
    );
  });

  test('keeps a socket millisecond filter when following its tab list in the CLI', async () => {
    const first = (await rawRequest('tabs', { sinceMs: 3_600_000, limit: 1 })).payload;
    expect(first.data.tabs).toMatchObject([{ id: 43 }]);
    const { next } = splitContinuation(first.text);
    expect(next).toBeDefined();
    const second = await followJson(next!);
    expect(second.data.tabs).toMatchObject([{ id: 45 }]);
    expect(splitContinuation(second.text).next).toBeUndefined();
  });

  test('keeps every structured tab row reachable at the default cap', async () => {
    const match = 'Design notes';
    const allIds = Array.from({ length: 50 }, (_, index) => 150 - index);
    const socket = await rawRequest('tabs', { match });
    expect(socket.body.length).toBeLessThanOrEqual(20_000);
    const { stdout } = await cli('tabs', '--match', match, '--json');
    expect(stdout.length).toBeLessThanOrEqual(20_000);
    const rpc = await mcpTool('list_tabs', { match });
    const longId = '"'.repeat(100);
    const fullRpc = await mcpTool('list_tabs', { match, maxChars: 40_000 }, longId);
    const exactCap = JSON.stringify({ jsonrpc: '2.0', id: longId, result: fullRpc }).length - 1;
    const nearLimit = await mcpTool('list_tabs', { match, maxChars: exactCap }, longId);
    for (const source of [
      socket.payload,
      JSON.parse(stdout),
      { text: rpc.content[0].text, data: rpc.structuredContent?.data },
      { text: nearLimit.content[0].text, data: nearLimit.structuredContent?.data },
    ]) {
      const ids: number[] = [];
      let page = source;
      expect(splitContinuation(page.text).next).toBeDefined();
      for (let attempt = 0; attempt < 10; attempt++) {
        const text = String(page.text);
        const rows = page.data.tabs.map(({ id }: { id: number }) => id);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows).toEqual(
          [...text.matchAll(/^(\d+)\s+.*docs\.example\.test/gm)].map(([, id]) => Number(id)),
        );
        ids.push(...rows);
        const { next } = splitContinuation(text);
        if (!next) break;
        expect(next).toContain("--match 'Design notes'");
        expect(next).toMatch(/ --json$/);
        expect(next).toMatch(new RegExp(`--offset ${ids.length}( |$)`));
        page = await followJson(next);
      }
      expect(ids).toEqual(allIds);
    }
    const plain = await cli('tabs', '--match', match);
    expect(plain.stdout.trimEnd().split('\n').at(-1)).toBe('50 of 50 tabs');
  });

  test('retries the same structured tab offset when no complete row fits', async () => {
    const args = { match: 'Design notes', offset: 2 };
    const socket = await rawRequest('tabs', { ...args, maxChars: 150 });
    expect(socket.body.length).toBeLessThanOrEqual(150);
    expect(socket.payload.data?.tabs ?? []).toEqual([]);
    const { next } = splitContinuation(socket.payload.text);
    expect(next).toMatch(/--offset 2 --max-chars \d+ --json$/);
    expect((await followJson(next!)).data.tabs[0].id).toBe(148);

    const small = await mcpTool('list_tabs', { ...args, maxChars: 100 });
    const cap = Number(/^Raise maxChars to (\d+)\.$/.exec(small.content[0].text)?.[1]);
    expect(cap).toBeGreaterThan(100);
    const retried = await mcpTool('list_tabs', { ...args, maxChars: cap });
    expect(retried.structuredContent.data.tabs[0].id).toBe(148);
  });

  for (const cap of [64, 90, 100, 110, 120, 180, 350]) {
    test(`retrieves every tab by following continuations at cap ${cap}`, async () => {
      const socket = async (maxChars: number) => {
        const result = await rawRequest('read', { ids: [42, 43], maxChars });
        expect(result.body.length).toBeLessThanOrEqual(maxChars);
        expect(result.payload.ok).toBe(true);
        return result.payload.text;
      };
      await readAllTabs(await socket(cap), socket);
      const command = async (maxChars: number) => {
        const { stdout } = await cli('read', '42', '43', '--max-chars', String(maxChars));
        expect(stdout.length).toBeLessThanOrEqual(maxChars);
        return stdout.replace(/\n$/, '');
      };
      await readAllTabs(await command(cap), command);
    });
  }
  for (const cap of [100, 120, 160, 180, 350]) {
    test(`retrieves every tab through MCP continuations at cap ${cap}`, async () => {
      const call = async (maxChars: number) =>
        (await mcpRead({ ids: [42, 43], maxChars })).content[0].text;
      await readAllTabs(await call(cap), call);
    });
  }

  test('keeps reading later tabs when a page ends with next or more prose', async () => {
    for (const [id, label] of [
      [50, 'next'],
      [51, 'more'],
    ] as const) {
      const params = { ids: [id, 43], full: true };
      const socket = (await rawRequest('read', params)).payload;
      const cliResult = JSON.parse(
        (await cli('read', String(id), '43', '--full', '--json')).stdout,
      );
      const rpc = await mcpRead(params);
      for (const response of [
        socket,
        cliResult,
        { text: rpc.content[0].text, data: rpc.structuredContent.data },
      ]) {
        expect(response.data.map((tab: { tabId: number }) => tab.tabId)).toEqual([id, 43]);
        expect(response.text).toContain(`\n\n${label}: check the references\n\n## 43`);
        expect(response.text).toContain('SECONDONLY');
        expect(response.text).not.toMatch(/\n\n(?:next|more|also): cobrowser /);
      }
    }
  });

  test('keeps the longest complete tab prefix that leaves room for the continuation', async () => {
    const ids = [43, 44, 46];
    const texts = await Promise.all(
      ids.map(async (id) => (await rawRequest('read', { id, full: true })).payload.text as string),
    );
    const socketLength = (text: string) => JSON.stringify({ ok: true, text }).length;
    const maxChars = socketLength(texts.slice(0, 2).join('\n\n'));
    const expected = (cap: number) =>
      `${texts[0]}\n\nnext: cobrowser --browser probe read 44 46 --full --max-chars ${cap}`;
    expect(socketLength(expected(maxChars))).toBeLessThan(maxChars);
    expect(socketLength(texts.join('\n\n'))).toBeGreaterThan(maxChars);

    const socket = await rawRequest('read', { ids, full: true, maxChars });
    const { stdout } = await cli(
      'read',
      ...ids.map(String),
      '--full',
      '--max-chars',
      String(maxChars),
      '--json',
    );
    expect(socket.body.length).toBeLessThanOrEqual(maxChars);
    expect(stdout.length).toBeLessThanOrEqual(maxChars);
    for (const reply of [socket.payload, JSON.parse(stdout)]) {
      expect.soft(reply.text).toBe(expected(maxChars));
      expect.soft(reply.data?.map(({ tabId }: { tabId: number }) => tabId)).toEqual([43]);
    }

    const envelope = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: '' }] },
    }).length;
    const mcpCap = maxChars + envelope - socketLength('');
    const rpc = await mcpRead({ ids, full: true, maxChars: mcpCap });
    expect.soft(rpc.content).toEqual([{ type: 'text', text: expected(mcpCap) }]);
    expect
      .soft(rpc.structuredContent?.data?.map(({ tabId }: { tabId: number }) => tabId))
      .toEqual([43]);

    const delivered: string[] = [];
    let reply = socket.payload.text;
    for (const _id of ids) {
      const { content, next } = splitContinuation(reply);
      delivered.push(content);
      if (!next) break;
      reply = await follow(next);
    }
    expect.soft(delivered.join('\n\n')).toBe(texts.join('\n\n'));

    const tinyCap = socketLength(texts[0]);
    const tiny = await rawRequest('read', { ids, full: true, maxChars: tinyCap });
    expect(tiny.body.length).toBeLessThanOrEqual(tinyCap);
    expect(tiny.payload.text).toBe(
      `\n\nnext: cobrowser --browser probe read 43 44 46 --full --max-chars ${tinyCap * 2}`,
    );
    expect.soft(tiny.payload.data ?? []).toEqual([]);

    const allText = texts.join('\n\n');
    const exact = await rawRequest('read', { ids, full: true, maxChars: socketLength(allText) });
    expect(exact.payload.text).toBe(allText);
  });

  test('keeps both the current tab page and remaining tab commands when they fit', async () => {
    const maxChars = 500;
    const params = { full: true, pageSize: 120, maxChars };
    const firstPage = (await rawRequest('read', { ...params, id: 42 })).payload.text;
    expect(splitContinuation(firstPage).next).toBe(
      'cobrowser --browser probe read 42 --page 2 --page-size 120 --full --max-chars 500',
    );
    const batch = await rawRequest('read', { ...params, ids: [42, 43] });
    expect(batch.body.length).toBeLessThanOrEqual(maxChars);
    expect(batch.payload.text).toBe(
      `${firstPage}\n\nalso: cobrowser --browser probe read 43 --page-size 120 --full --max-chars 500`,
    );
    expect(batch.payload.data.map(({ tabId }: { tabId: number }) => tabId)).toEqual([42]);
  });

  test('preserves code and nested link labels while removing only destinations', async () => {
    const expected =
      '```\nconst x = "[name](type)";\n```\n\nUse `[inline](type)` and `` `[ticks](type)` ``.\n\nAlpha and Label \\[extra\\] and Titled.';
    const socket = await rawRequest('read', { id: 44, full: true });
    const json = JSON.parse((await cli('read', '44', '--full', '--json')).stdout);
    const rpc = await mcpRead({ id: 44, full: true });
    for (const text of [socket.payload.text, json.text, rpc.content[0].text]) {
      expect(text.slice(text.indexOf('\n\n') + 2)).toBe(expected);
    }
    const links = await rawRequest('read', { id: 44, full: true, links: true });
    expect(links.payload.text).toContain('https://example.test/a_\\(b\\)');
    expect(links.payload.text).toContain('https://example.test/nested');
    expect(links.payload.text).toContain('A title (with parentheses)');
  });

  test('removes nested HTML list destinations by default and retains them with links', async () => {
    for (const links of [false, true]) {
      const socket = await rawRequest('read', { id: 46, full: true, links });
      const json = JSON.parse(
        (await cli('read', '46', '--full', '--json', ...(links ? ['--links'] : []))).stdout,
      );
      const rpc = await mcpRead({ id: 46, full: true, links });
      for (const text of [socket.payload.text, json.text, rpc.content[0].text]) {
        for (const label of ['Inner', 'Deep', 'More', '[literal](type)'])
          expect(text).toContain(label);
        for (const destination of ['nested-list', 'deep-list', 'list-continuation']) {
          expect(text.includes(`https://example.test/${destination}`)).toBe(links);
        }
      }
    }
  });

  test('keeps native privacy metadata out of public read, query and tab results', async () => {
    for (const [command, params] of [
      ['read', { id: 46, full: true }],
      ['query', { id: 43, selector: '[data-many]', limit: 1 }],
      ['tabs', {}],
    ] as const) {
      const result = (await rawRequest(command, params)).payload;
      expect(result.ok).toBe(true);
      expect(result.data).toBeDefined();
      expect(JSON.stringify(result)).not.toMatch(
        /"(?:documentEpoch|policyEpoch|pauseEpoch|access)":/,
      );
    }
  });

  test('reports pages for the selected section and JSON-sized body boundaries', async () => {
    const pageSize = 30;
    const params = { id: 45, section: '1', full: true, page: 1, pageSize, maxChars: 10_000 };
    const complete = (await rawRequest('read', { id: 45, section: '1', full: true })).payload.text;
    const expectedBody = complete.slice(complete.indexOf('\n\n') + 2);
    const first = (await rawRequest('read', params)).payload;
    const texts: string[] = [];
    let result = first;
    for (let index = 0; index < 50; index++) {
      expect(result.ok).toBe(true);
      expect(result.data.pages).toBe(first.data.pages);
      const { content, next } = splitContinuation(result.text);
      texts.push(content.slice(content.indexOf('\n\n') + 2));
      if (!next) break;
      result = await followJson(next);
    }
    expect(texts.join('')).toBe(expectedBody);
    expect(first.data.pages).toBe(texts.length);
    expect(texts.length).toBeGreaterThan(1);
    const past = await rawRequest('read', { ...params, page: texts.length + 1 });
    expect(past.payload.error.code).toBe('BAD_REQUEST');
    const json = JSON.parse(
      (
        await cli(
          'read',
          '45',
          '--section',
          '1',
          '--full',
          '--page-size',
          String(pageSize),
          '--json',
        )
      ).stdout,
    );
    expect(json.data.pages).toBe(texts.length);
    const rpc = await mcpRead(params);
    expect(rpc.structuredContent.data.pages).toBe(texts.length);
    expect((await rawRequest('read', { ...params, section: '2' })).payload.data.pages).toBe(1);
  });

  test('keeps the fixed page count when the complete section list exceeds the cap', async () => {
    const params = { id: 53, section: '1', page: 1, pageSize: 120, full: true };
    const readCli = async (maxChars: number) => {
      const { stdout } = await cli(
        'read',
        '53',
        '--section',
        '1',
        '--page',
        '1',
        '--page-size',
        '120',
        '--full',
        '--max-chars',
        String(maxChars),
        '--json',
      );
      expect(stdout.length).toBeLessThanOrEqual(maxChars);
      return JSON.parse(stdout);
    };
    const fullCap = 10_000;
    const full = (await rawRequest('read', { ...params, maxChars: fullCap })).payload;
    const { sections, ...metadata } = full.data;
    expect(sections).toHaveLength(22);
    expect(metadata.pages).toBeGreaterThan(1);
    expect(await readCli(fullCap)).toEqual(full);
    expect((await mcpRead({ ...params, maxChars: fullCap })).structuredContent.data).toEqual(
      full.data,
    );

    const maxChars = 600;
    const socket = await rawRequest('read', { ...params, maxChars });
    const fromCli = await readCli(maxChars);
    const fromMcp = await mcpRead({ ...params, maxChars });
    expect(socket.body.length).toBeLessThanOrEqual(maxChars);
    const text = full.text.replace(/--max-chars 10000$/, '--max-chars 600');
    for (const reply of [socket.payload, fromCli]) {
      expect(reply.text).toBe(text);
      expect.soft(reply.data).toEqual(metadata);
    }
    expect(fromMcp.content).toEqual([{ type: 'text', text }]);
    expect.soft(fromMcp.structuredContent?.data).toEqual(metadata);

    const rpcId = '"\\'.repeat(40);
    const completeRpcResult = (cap: number) => ({
      content: [
        {
          type: 'text',
          text: full.text.replace(/--max-chars 10000$/, `--max-chars ${cap}`),
        },
      ],
      structuredContent: { data: full.data },
    });
    const exactCap = JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId,
      result: completeRpcResult(1_000),
    }).length;
    expect(exactCap).toBeGreaterThanOrEqual(1_000);
    expect(exactCap).toBeLessThan(10_000);
    expect(await mcpTool('read_tab', { ...params, maxChars: exactCap }, rpcId)).toEqual(
      completeRpcResult(exactCap),
    );
    const tightened = await mcpTool('read_tab', { ...params, maxChars: exactCap - 1 }, rpcId);
    expect(tightened).toEqual({
      ...completeRpcResult(exactCap - 1),
      structuredContent: { data: metadata },
    });
  });

  test('returns the last fixed page when only the page itself fits', async () => {
    const params = { id: 43, full: true, page: 2, pageSize: 9 };
    const uncapped = (await rawRequest('read', params)).payload;
    expect(uncapped.data.pages).toBe(2);
    expect(uncapped.text).toMatch(/\n\nY$/);

    const expected = { ok: true, text: uncapped.text };
    const maxChars = JSON.stringify(expected).length;
    const socket = await rawRequest('read', { ...params, maxChars });
    expect(socket.body.length).toBeLessThanOrEqual(maxChars);
    expect(socket.payload).toEqual(expected);

    const { stdout } = await cli(
      'read',
      '43',
      '--full',
      '--page',
      '2',
      '--page-size',
      '9',
      '--max-chars',
      String(maxChars),
      '--json',
    );
    expect(stdout.length).toBeLessThanOrEqual(maxChars);
    expect(JSON.parse(stdout)).toEqual(expected);

    const result = { content: [{ type: 'text', text: uncapped.text }] };
    const mcpCap = JSON.stringify({ jsonrpc: '2.0', id: 1, result }).length;
    expect(await mcpRead({ ...params, maxChars: mcpCap })).toEqual(result);

    const withCount = { ...expected, data: { pages: 2 } };
    const countCap = JSON.stringify(withCount).length;
    expect
      .soft((await rawRequest('read', { ...params, maxChars: countCap })).payload)
      .toEqual(withCount);
    const resultWithCount = { ...result, structuredContent: { data: withCount.data } };
    const mcpCountCap = JSON.stringify({ jsonrpc: '2.0', id: 1, result: resultWithCount }).length;
    expect.soft(await mcpRead({ ...params, maxChars: mcpCountCap })).toEqual(resultWithCount);
  });

  test('counts the pages reached by whole-body and link-preserving continuations', async () => {
    for (const id of [42, 44]) {
      for (const links of [false, true]) {
        const params = { id, full: true, links, pageSize: 90, maxChars: 10_000 };
        const complete = (await rawRequest('read', { id, full: true, links })).payload.text;
        let result = (await rawRequest('read', params)).payload;
        const count = result.data.pages;
        const bodies: string[] = [];
        for (let index = 0; index < 50; index++) {
          expect(result.data.pages).toBe(count);
          const { content, next } = splitContinuation(result.text);
          bodies.push(content.slice(content.indexOf('\n\n') + 2));
          if (!next) break;
          result = await followJson(next);
        }
        expect(bodies.length).toBe(count);
        expect(bodies.join('').replace(/\s+/g, '')).toBe(
          complete.slice(complete.indexOf('\n\n') + 2).replace(/\s+/g, ''),
        );
        const past = await rawRequest('read', { ...params, page: count + 1 });
        expect(past.payload.error.code).toBe('BAD_REQUEST');
      }
    }
  });

  test('keeps the MCP headingless outline page count when reading its pages in the CLI', async () => {
    const rpc = await mcpRead({ id: 49, maxChars: 1_885 });
    const { content, next } = splitContinuation(rpc.content[0].text);
    const pages = rpc.structuredContent.data.pages;
    expect(pages).toBeGreaterThan(1);
    expect(content).toContain(`${pages} pages`);
    let command = next;
    const bodies: string[] = [];
    while (command && bodies.length < pages) {
      const text = await follow(command);
      const result = splitContinuation(text);
      bodies.push(result.content.slice(result.content.indexOf('\n\n') + 2));
      command = result.next;
    }
    expect(command).toBeUndefined();
    expect(bodies.length).toBe(pages);
    expect(bodies.join('')).toBe(longPlain);
    expect(next).toMatch(/--page 1 --page-size \d+/);
  });

  test('raises the cap in the first command when the outline cannot fit a page', async () => {
    const maxChars = 155;
    for (const pageSize of [undefined, 350]) {
      const outline = await rawRequest('read', { id: 49, maxChars, pageSize });
      expect(outline.body.length).toBeLessThanOrEqual(maxChars);
      const { next } = splitContinuation(outline.payload.text);
      expect(next).toMatch(/--page 1/);
      const nextCap = Number(/--max-chars (\d+)$/.exec(next ?? '')?.[1]);
      expect(nextCap).toBeGreaterThan(maxChars);
      if (pageSize === undefined) expect(await follow(next!)).toContain('word0 word1');
      else expect(next).toContain(`--page-size ${pageSize}`);
    }
  });

  test('shows complete heading rows and retries a capped outline before opening a section', async () => {
    const maxChars = 350;
    const args = { id: 53, full: true, links: true, pageSize: 300, maxChars };
    const socket = await rawRequest('read', args);
    expect(socket.body.length).toBeLessThanOrEqual(maxChars);
    const rpc = await mcpRead(args);
    for (const text of [socket.payload.text, rpc.content[0].text]) {
      const { content, next } = splitContinuation(text);
      const rows = content.split('\n\n')[1].split('\n');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThan(22);
      for (const [index, row] of rows.entries()) {
        expect(row).toBe(`${index + 1}. Chapter ${index + 1} (84 words)`);
      }
      expect(next).toMatch(
        /^cobrowser --browser probe read 53 --page-size 300 --full --links --max-chars \d+$/,
      );
      const cap = Number(/--max-chars (\d+)$/.exec(next!)?.[1]);
      expect(cap).toBeGreaterThan(maxChars);
      const complete = splitContinuation(await follow(next!));
      expect(complete.content.split('\n\n')[1].split('\n')).toEqual(
        Array.from({ length: 22 }, (_, index) => `${index + 1}. Chapter ${index + 1} (84 words)`),
      );
      expect(complete.next).toBe(
        `cobrowser --browser probe read 53 --section 1 --page-size 300 --full --links --max-chars ${cap}`,
      );
    }
  });

  test('keeps the remaining tabs reachable when the first outline is capped', async () => {
    const initial = await rawRequest('read', { ids: [53, 43], maxChars: 350 });
    const pending = [initial.payload.text];
    const seen = new Set<string>();
    let hasCompleteOutline = false;
    let hasSecondTab = false;
    for (let attempt = 0; pending.length && attempt < 10; attempt++) {
      const text = pending.shift()!;
      hasCompleteOutline ||= text.includes('22. Chapter 22 (84 words)');
      hasSecondTab ||= text.includes('SECONDONLY');
      for (const [, command] of text.matchAll(/\n\n(?:next|more|also): (cobrowser [^\n]+)/g)) {
        if (command.includes(' --section ')) continue;
        expect(seen.has(command)).toBe(false);
        seen.add(command);
        pending.push(await follow(command));
      }
    }
    expect(pending).toHaveLength(0);
    expect(hasCompleteOutline).toBe(true);
    expect(hasSecondTab).toBe(true);
  });

  test('pins missing-section recovery and only shows a complete command', async () => {
    let alternateRequests = 0;
    const alternate = createServer((_request, reply) => {
      alternateRequests++;
      reply.end(JSON.stringify({ ok: true, text: 'Alternate browser' }));
    });
    await new Promise<void>((resolve, reject) => {
      alternate.once('error', reject);
      alternate.listen(path.join(home, 'run/alternate.sock'), resolve);
    });
    const args = { id: 53, section: '99', page: 2, pageSize: 120, full: true, links: true };
    const socketError = async (maxChars: number) => {
      const response = await rawRequest('read', { ...args, maxChars });
      expect(response.status).toBe(400);
      expect(response.body.length).toBeLessThanOrEqual(maxChars);
      expect(response.payload.error.code).toBe('BAD_REQUEST');
      return response.payload.error.message as string;
    };
    const cliError = async (maxChars: number) => {
      const result = await cli(
        'read',
        '53',
        '--section',
        '99',
        '--page',
        '2',
        '--page-size',
        '120',
        '--full',
        '--links',
        '--max-chars',
        String(maxChars),
        '--json',
      ).catch((error) => error);
      expect(result.code).toBe(1);
      expect(result.stdout.length).toBeLessThanOrEqual(maxChars);
      const reply = JSON.parse(result.stdout);
      expect(reply.error.code).toBe('BAD_REQUEST');
      return reply.error.message as string;
    };
    const mcpError = async (maxChars: number) => {
      const rpc = exec(process.execPath, [path.join(root, 'dist/cli.js'), 'mcp'], {
        env: environment(),
        timeout: 5_000,
      });
      rpc.child.stdin!.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read_tab', arguments: { ...args, browser: 'probe', maxChars } },
        }) + '\n',
      );
      const { stdout } = await rpc;
      const reply = JSON.parse(stdout);
      expect(reply.id).toBe(1);
      expect(JSON.stringify(reply).length).toBeLessThanOrEqual(maxChars);
      expect(reply.result?.isError || reply.error?.code === -32000).toBe(true);
      return (reply.result?.content[0].text ?? reply.error.message) as string;
    };

    try {
      const [socket, command, mcp] = await Promise.all([
        socketError(2_000),
        cliError(2_000),
        mcpError(2_000),
      ]);
      const recovery = 'cobrowser --browser probe read 53 --full --links --max-chars 2000';
      for (const message of [socket, command, mcp])
        expect.soft(message).toContain(`Run ${recovery} to see the outline.`);
      const generated = /Run (cobrowser .+?) to see the outline\./.exec(socket)?.[1];
      expect(generated).toBeDefined();
      const execResult = await exec(
        process.execPath,
        [path.join(root, 'dist/cli.js'), ...generated!.split(' ').slice(1)],
        { env: { ...environment(), FORCE_COLOR: undefined, NO_COLOR: undefined } },
      ).catch((error) => error);
      expect.soft(execResult.stderr).toBe('');
      expect.soft(execResult.stdout).toContain('22. Chapter 22');
      expect(alternateRequests).toBe(0);

      for (const message of await Promise.all([socketError(100), cliError(100), mcpError(100)]))
        expect(message).not.toMatch(/\bRun\b|cobrowser|--browser/);

      const socketBudget = JSON.stringify({
        ok: false,
        error: { code: 'BAD_REQUEST', message: socket },
      }).length;
      expect(await socketError(socketBudget)).toContain('--browser probe');
      expect(await mcpError(socketBudget)).not.toMatch(/\bRun\b|cobrowser|--browser/);
    } finally {
      await new Promise<void>((resolve) => alternate.close(() => resolve()));
    }
  });

  test('pins missing-tab recovery and omits a command that cannot fit', async () => {
    const missing = 888_888;
    const invocations = [
      { command: 'read', tool: 'read_tab', tail: [], params: {} },
      { command: 'find', tool: 'find_in_tab', tail: ['phrase'], params: { query: 'phrase' } },
      { command: 'query', tool: 'query_tab', tail: ['article'], params: { selector: 'article' } },
      { command: 'selection', tool: 'get_selection', tail: [], params: {} },
    ];
    let alternateRequests = 0;
    const alternate = createServer((_request, reply) => {
      alternateRequests++;
      reply.end(JSON.stringify({ ok: true, text: 'Alternate browser' }));
    });
    await new Promise<void>((resolve, reject) => {
      alternate.once('error', reject);
      alternate.listen(path.join(home, 'run/alternate.sock'), resolve);
    });
    const messages = async (maxChars: number) => {
      const helperReplies = await Promise.all(
        invocations.map(async ({ command, tail, params }) => {
          const socket = await rawRequest(command, { id: missing, ...params, maxChars });
          expect(socket.body.length).toBeLessThanOrEqual(maxChars);
          expect(socket.payload.error.code).toBe('TAB_NOT_FOUND');
          const cliError = await cli(
            command,
            String(missing),
            ...tail,
            '--max-chars',
            String(maxChars),
            '--json',
          ).catch((error) => error);
          expect(cliError.code).toBe(1);
          expect(cliError.stdout.length).toBeLessThanOrEqual(maxChars);
          const reply = JSON.parse(cliError.stdout);
          expect(reply.error.code).toBe('TAB_NOT_FOUND');
          return [socket.payload.error.message, reply.error.message] as string[];
        }),
      );
      const rpc = exec(process.execPath, [path.join(root, 'dist/cli.js'), 'mcp'], {
        env: environment(),
        timeout: 5_000,
      });
      rpc.child.stdin!.end(
        invocations
          .map(({ tool, params }, index) =>
            JSON.stringify({
              jsonrpc: '2.0',
              id: index + 1,
              method: 'tools/call',
              params: {
                name: tool,
                arguments: { id: missing, ...params, browser: 'probe', maxChars },
              },
            }),
          )
          .join('\n') + '\n',
      );
      const { stdout } = await rpc;
      const replies = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(replies.map(({ id }) => id).sort()).toEqual([1, 2, 3, 4]);
      const mcpMessages = replies.map((reply) => {
        expect(JSON.stringify(reply).length).toBeLessThanOrEqual(maxChars);
        expect(reply.result?.isError || reply.error?.code === -32000).toBe(true);
        const message = reply.result?.content[0].text ?? reply.error.message;
        expect(message).toContain('TAB_NOT_FOUND');
        return message as string;
      });
      return [...helperReplies.flat(), ...mcpMessages];
    };

    try {
      const recovery = 'cobrowser --browser probe tabs --max-chars 500';
      const full = await messages(500);
      for (const message of full)
        expect.soft(message).toContain(`run ${recovery} and choose an existing tab.`);
      const generated = /run (cobrowser .+?) and choose an existing tab/i.exec(full[0])?.[1];
      expect(generated).toBeDefined();
      const { stdout, stderr } = await exec(
        process.execPath,
        [path.join(root, 'dist/cli.js'), ...generated!.split(' ').slice(1)],
        { env: { ...environment(), FORCE_COLOR: undefined, NO_COLOR: undefined } },
      ).catch((error) => error);
      expect.soft(stderr).toBe('');
      expect.soft(stdout).toMatch(/^43\s/m);
      expect(alternateRequests).toBe(0);

      for (const message of await messages(100))
        expect.soft(message).not.toMatch(/\brun\b|cobrowser|--browser/i);
    } finally {
      await new Promise<void>((resolve) => alternate.close(() => resolve()));
    }
  });

  test('keeps an outline with one page whole across continuation cap changes', async () => {
    const rpc = await mcpRead({ id: 49 });
    expect(rpc.structuredContent.data.pages).toBe(1);
    const { next: first } = splitContinuation(rpc.content[0].text);
    expect(first).toMatch(/--page 1 --page-size \d+/);
    let text = await follow(`${first} --max-chars 1885`);
    for (let attempt = 0; attempt < 6; attempt++) {
      const { next } = splitContinuation(text);
      if (!next) break;
      expect(next).toMatch(/--page 1 --page-size \d+/);
      text = await follow(next);
    }
    expect(splitContinuation(text).next).toBeUndefined();
    expect(text.slice(text.indexOf('\n\n') + 2)).toBe(longPlain);
  });

  test('reconstructs a capped short read by running every continuation', async () => {
    let text = (await rawRequest('read', { id: 42, maxChars: 350 })).payload.text;
    let output = '';
    const seen = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const { content, next } = splitContinuation(text);
      output += content.includes('\n\n') ? content.slice(content.indexOf('\n\n') + 2) : '';
      if (!next) break;
      expect(seen.has(next)).toBe(false);
      seen.add(next);
      text = await follow(next);
    }
    expect(output).toBe(plain);
  });

  test('grows a retry cap before choosing useful page boundaries', async () => {
    let text = (await rawRequest('read', { id: 763692891, maxChars: 100 })).payload.text;
    let receivedBody = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const { content, next } = splitContinuation(text);
      if (content) {
        expect(content).toContain('token000 token001 token002');
        receivedBody = true;
        break;
      }
      expect(next).toBeTruthy();
      expect(next).not.toContain('--page-size');
      text = await follow(next!);
    }
    expect(receivedBody).toBe(true);
    const explicit = await rawRequest('read', {
      id: 763692891,
      page: 1,
      pageSize: 1,
      maxChars: 200,
    });
    expect(splitContinuation(explicit.payload.text).next).toContain('--page-size 1');
  });

  for (const cap of [900, 100_000, 200_000]) {
    test(`reconstructs query text past 50000 characters at cap ${cap}`, async () => {
      let text = (
        await cli('query', '43', '[data-values]', '--max-chars', String(cap))
      ).stdout.replace(/\n$/, '');
      let output = '';
      const seen = new Set<string>();
      for (let page = 0; page < 600; page++) {
        const { content, next } = splitContinuation(text);
        output += content;
        if (!next) break;
        expect(seen.has(next)).toBe(false);
        seen.add(next);
        text = await follow(next);
      }
      expect(output).toBe(
        queryValues
          .map((value, i) => `${i + 1}. ${value.replace('https://user:secret@', 'https://')}`)
          .join('\n\n'),
      );
      expect(output).not.toContain('secret');
      expect(Math.max(...nativeReplyLengths)).toBeLessThan(650_000);
    });
  }

  test('retries long search and selector arguments without cutting commands', async () => {
    const phrase = 'missing phrase '.repeat(30);
    const first = await rawRequest('find', { id: 42, query: phrase, maxChars: 200 });
    expect(first.body.length).toBeLessThanOrEqual(200);
    expect(first.payload.text).not.toMatch(/(?:next|more):/);
    const cap = Number(/Raise maxChars to (\d+)/.exec(first.payload.text)![1]);
    let text = (await rawRequest('find', { id: 42, query: phrase, maxChars: cap })).payload.text;
    for (let count = 0; count < 8; count++) {
      const { next } = splitContinuation(text);
      if (!next) break;
      text = await follow(next);
    }
    expect(text).toBe(`No matches for ${JSON.stringify(phrase.trim())}.`);
    const selector = `[data-label="${'long '.repeat(70)}'quoted'"]`;
    const small = await rawRequest('query', { id: 43, selector, maxChars: 200 });
    expect(small.payload.text).not.toMatch(/(?:next|more):/);
    const larger = Number(/Raise maxChars to (\d+)/.exec(small.payload.text)![1]);
    const queried = await rawRequest('query', { id: 43, selector, maxChars: larger });
    const { next } = splitContinuation(queried.payload.text);
    expect(next).toBeTruthy();
    expect(await follow(next!)).not.toContain('BAD_REQUEST');
  });

  test('includes a reserved response envelope when suggesting a larger cap', async () => {
    const selector = `[data-label="${'long '.repeat(28)}"]`;
    const params = { id: 43, selector, maxChars: 390, responseOverhead: 285 };
    const first = await rawRequest('query', params);
    expect(first.body.length + params.responseOverhead).toBeLessThanOrEqual(params.maxChars);
    const larger = Number(/^Raise maxChars to (\d+) and retry\.$/.exec(first.payload.text)?.[1]);
    expect(larger).toBeGreaterThan(params.maxChars);
    const second = await rawRequest('query', { ...params, maxChars: larger });
    expect(second.body.length + params.responseOverhead).toBeLessThanOrEqual(larger);
    expect(splitContinuation(second.payload.text).next).toContain(selector);
  });

  test('suggests reducing the reserved envelope when no larger cap is valid', async () => {
    const maxChars = Number.MAX_SAFE_INTEGER;
    const result = await rawRequest('query', {
      id: 43,
      selector: 'body',
      maxChars,
      responseOverhead: maxChars - 64,
    });
    expect(result.body.length).toBeLessThanOrEqual(64);
    expect(result.payload.text).toBe('Reduce responseOverhead and retry.');
  });

  test('finds flag-shaped text literally and follows its capped retry', async () => {
    for (const query of ['--help', '--json', '--max-chars']) {
      const result = await cli('find', '47', '--json', '--', query);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.data.matches.length).toBeGreaterThan(0);
      expect(parsed.text).toContain(query);
    }
    let text = (await rawRequest('find', { id: 47, query: '--help', maxChars: 100 })).payload.text;
    expect(splitContinuation(text).next).toBeTruthy();
    for (let count = 0; count < 8; count++) {
      const { next } = splitContinuation(text);
      if (!next) break;
      text = await follow(next);
    }
    expect(splitContinuation(text).next).toBeUndefined();
    expect(text).toContain('--help');
    expect(text).not.toContain('Global options:');
  });

  test('filters flag-shaped text and follows its literal filter continuation', async () => {
    const expected = [47, 48];
    const listed = JSON.parse((await cli('tabs', '--match=--help', '--json')).stdout);
    expect(listed.data.tabs.map((tab: { id: number }) => tab.id).sort()).toEqual(expected);
    let result = (await rawRequest('tabs', { match: '--help', limit: 1, maxChars: 1000 })).payload;
    const ids: number[] = [];
    for (let count = 0; count < 4; count++) {
      ids.push(...result.data.tabs.map((tab: { id: number }) => tab.id));
      const { next } = splitContinuation(result.text);
      if (!next) break;
      expect(next).toContain('--match=--help');
      result = await followJson(next);
    }
    expect(ids.sort()).toEqual(expected);
  });

  test('keeps tabs in literal code searches when following a capped result', async () => {
    const query = 'left\tright';
    const initial = await rawRequest('find', { id: 52, query, maxChars: 140 });
    expect(initial.body.length).toBeLessThanOrEqual(140);
    const { next } = splitContinuation(initial.payload.text);
    expect(next).toBeDefined();
    expect(await follow(next!)).toContain('left\tright in a code sample.');
  });

  test('keeps a full long find match in the middle of an excerpt', async () => {
    for (const query of reportReferences) {
      const args = { id: 52, query };
      const socket = await rawRequest('find', args);
      const { stdout } = await cli('find', '52', query, '--json');
      const rpc = await mcpTool('find_in_tab', args);
      for (const data of [
        socket.payload.data,
        JSON.parse(stdout).data,
        rpc.structuredContent.data,
      ]) {
        expect(data.matches).toHaveLength(1);
        const [{ line }] = data.matches;
        expect(line.length).toBeLessThanOrEqual(200);
        expect.soft(line).toContain(query);
        expect(line).not.toMatch(/[\ud800-\udfff]/u);
      }
    }
  });

  test('does not turn a multiline find into a different search', async () => {
    const query = `${'\\'.repeat(50)}\nright`;
    const maxChars = 220;
    const initial = await rawRequest('find', { id: 52, query, maxChars });
    expect(initial.body.length).toBeLessThanOrEqual(maxChars);
    const { next } = splitContinuation(initial.payload.text);
    const larger = /^Raise maxChars to (\d+) and retry\.$/.exec(initial.payload.text)?.[1];
    if (!next) expect(Number(larger)).toBeGreaterThan(maxChars);
    const result = next
      ? await follow(next)
      : (
          await cli('find', '52', `--query-json=${JSON.stringify(query)}`, '--max-chars', larger!)
        ).stdout.trimEnd();
    expect(result).toBe(`No matches for ${JSON.stringify(query)}.`);
  });

  test('rejects impossible socket caps while the CLI preserves tiny final output', async () => {
    for (const cap of [1, 10, 63]) {
      const result = await rawRequest('read', { id: 42, maxChars: cap });
      expect(result.status).toBe(400);
      expect(result.payload).toMatchObject({
        ok: false,
        error: { code: 'BAD_REQUEST', message: 'Use maxChars of at least 64.' },
      });
    }
    for (const cap of [64, 100]) {
      const result = await rawRequest('read', {
        id: 42,
        maxChars: cap,
        responseOverhead: cap - 12,
      });
      expect(result.status).toBe(200);
      expect(result.body.length).toBeLessThanOrEqual(12);
    }
    for (const cap of [64, 100]) {
      const overhead = await rawRequest('read', {
        id: 42,
        maxChars: cap,
        responseOverhead: cap - 11,
      });
      expect(overhead.status).toBe(400);
      expect(overhead.body.length).toBeLessThanOrEqual(cap);
      expect(overhead.payload).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    }
    for (const cap of [1, 10]) {
      for (const json of [false, true]) {
        const result = await cli(
          'read',
          '42',
          '--max-chars',
          String(cap),
          ...(json ? ['--json'] : []),
        );
        expect(result.stdout.length).toBeLessThanOrEqual(cap);
        if (json) expect(() => JSON.parse(result.stdout)).not.toThrow();
      }
    }
  });

  test('accepts query offsets through MCP and keeps a 100-character response valid', async () => {
    const input = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'continuation-test', version: '1' } },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'query_tab',
          arguments: { id: 43, selector: 'body', offset: 50_003, maxChars: 300 },
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'query_tab', arguments: { id: 43, selector: 'body', maxChars: 100 } },
      },
    ];
    const child = spawn(
      process.execPath,
      [path.join(root, 'dist/cli.js'), '--browser', 'probe', 'mcp'],
      { env: environment() },
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stdin.end(input.map((value) => JSON.stringify(value)).join('\n') + '\n');
    await once(child, 'exit');
    const responses = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(responses.find((value) => value.id === 2).result.content[0].text).toBe('TAIL_MARKER');
    const tiny = responses.find((value) => value.id === 3);
    expect(tiny.error).toBeUndefined();
    expect(tiny.result.isError).not.toBe(true);
    expect(JSON.stringify(tiny).length).toBeLessThanOrEqual(100);
  });

  test('retries for complete query values without advancing the text offset', async () => {
    const args = { id: 43, selector: 'article', html: true, limit: 1 };
    const value = `<p>${articleQuery}</p>`;
    const text = `1. ${value}`;
    const expected = { ok: true, text, data: { values: [value], offset: 0 } };
    const command = ['query', '43', 'article', '--html', '--limit', '1'];
    const exactTextCap = JSON.stringify({ ok: true, text }).length;
    const exactJsonCap = JSON.stringify(expected).length;
    const notice = 'Retry for structured values at the same offset.';
    const id = '"\\'.repeat(30);
    const socket = await rawRequest('query', args);
    const { stdout } = await cli(...command, '--json');
    const rpc = await mcpTool('query_tab', args, id);
    const tight = await rawRequest('query', { ...args, maxChars: exactTextCap });
    expect(socket.body.length).toBeLessThanOrEqual(20_000);
    expect(stdout.length).toBeLessThanOrEqual(20_000);
    expect(tight.body.length).toBeLessThanOrEqual(exactTextCap);
    for (const [response, preview, rpcId] of [
      [socket.payload, text, undefined],
      [JSON.parse(stdout), text, undefined],
      [{ text: rpc.content[0].text, data: rpc.structuredContent?.data }, text, id],
      [tight.payload, '', undefined],
    ]) {
      const { content, next } = splitContinuation(response.text);
      expect(next).toMatch(
        /^cobrowser --browser probe query 43 --html --limit 1 --offset 0 --max-chars \d+ --json -- article$/,
      );
      expect(response.text).toContain(`\n\nmore: ${next}`);
      expect(content).toBe(preview ? `${preview}\n\n${notice}` : notice);
      expect(response.data?.nextOffset).toBeUndefined();
      expect(response.data?.values).toBeUndefined();
      const retryCap = Number(/--max-chars (\d+)/.exec(next!)?.[1]);
      if (rpcId) {
        const retried = await mcpTool('query_tab', { ...args, maxChars: retryCap }, rpcId);
        expect(retried.structuredContent.data).toEqual(expected.data);
        expect(retried.content[0].text).toBe(text);
        expect(JSON.stringify({ jsonrpc: '2.0', id: rpcId, result: retried }).length).toBe(
          retryCap,
        );
      } else expect(retryCap).toBe(exactJsonCap);
      expect(JSON.parse(await follow(next!))).toEqual(expected);
    }
    expect((await cli(...command)).stdout.trimEnd()).toBe(text);
  });

  test('keeps the 100-element limit with query offsets', async () => {
    const result = await rawRequest('query', { id: 43, selector: '[data-many]', limit: 100 });
    expect(result.payload.text).toContain('100. element99');
    expect(result.payload.text).not.toContain('element100');
    const invalid = await rawRequest('query', { id: 43, selector: 'body', limit: 101 });
    expect(invalid.status).toBe(400);
  });
});
