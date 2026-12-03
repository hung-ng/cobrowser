import { expect, test } from '@playwright/test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { encodeFrame, NativeFrameDecoder } from '../../src/shared/native.js';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;

const pauseRotation = `import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const home = process.env.COBROWSER_HOME;
const browser = process.env.COBROWSER_TEST_READ_LOG_BROWSER;
const log = path.join(home, 'logs/reads.jsonl');
const lock = path.join(home, 'logs/.cb-read-log-lock');
const rename = fsp.rename;
let paused = false;
fsp.rename = async (source, target) => {
  const rotating = source === log && target === log + '.1';
  if (!paused && (rotating || (browser === 'brave' && target === lock))) {
    paused = true;
    await fsp.writeFile(path.join(home, browser + '.ready'), '');
    const release = path.join(home, browser + '.release');
    const deadline = Date.now() + 10_000;
    while (!(await fsp.access(release).then(() => true, () => false))) {
      if (Date.now() >= deadline) throw new Error('The test did not release ' + browser + '.');
      await delay(10);
    }
  }
  return rename(source, target);
};
`;

test('rotating the shared read log keeps records available to the browser that saved them', async () => {
  const home = await mkdtemp('/tmp/cb-read-log-');
  const preload = path.join(home, 'pause-rotation.mjs');
  const env = { ...process.env, COBROWSER_HOME: home };
  const helpers: { child: ChildProcess; closed: Promise<unknown> }[] = [];
  const requests: Promise<unknown>[] = [];
  const guards: { browser: string; urls: string[] }[] = [];
  const deniedUrl = 'https://example.test/prior-chrome';
  let chromeDeniesHistory = false;
  const release = (browser: string) => writeFile(path.join(home, `${browser}.release`), '');
  const exists = (file: string) =>
    access(path.join(home, file)).then(
      () => true,
      () => false,
    );
  const start = async (browser: string, tabId: number) => {
    const child = spawn(
      process.execPath,
      ['--import', preload, path.join(root, 'dist/helper.js'), '--browser', browser],
      {
        env: { ...env, COBROWSER_TEST_READ_LOG_BROWSER: browser },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    const closed = once(child, 'close');
    void closed.catch(() => undefined);
    helpers.push({ child, closed });
    child.stdin.on('error', () => undefined);
    const decoder = new NativeFrameDecoder();
    const replies: Record<string, unknown> = {
      guard: { pauseEpoch: 'pause', access: { policyEpoch: 'policy', tabs: [] } },
      selection: {
        text: `Selection in ${browser}`,
        tabId,
        url: `https://example.test/${browser}`,
        documentEpoch: `document-${browser}`,
      },
      tabs: [],
    };
    let connected = false;
    child.stdout.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk) as {
        id?: number;
        method?: string;
        event?: string;
        params?: { urls?: string[] };
      }[]) {
        if (message.event === 'hello_ack') connected = true;
        if (message.id === undefined) continue;
        if (message.method === 'guard' && message.params?.urls?.length)
          guards.push({ browser, urls: message.params.urls });
        if (
          browser === 'chrome' &&
          chromeDeniesHistory &&
          message.method === 'guard' &&
          message.params?.urls?.includes(deniedUrl)
        ) {
          child.stdin.write(
            encodeFrame({
              id: message.id,
              ok: false,
              error: { code: 'DENIED', message: 'The denylist blocks this tab.' },
            }),
          );
          continue;
        }
        const result = replies[message.method ?? ''];
        child.stdin.write(encodeFrame({ id: message.id, ok: result !== undefined, result }));
      }
    });
    child.stdin.write(encodeFrame({ event: 'hello', data: { version, protocol: 1 } }));
    await expect.poll(async () => connected && (await exists(`run/${browser}.sock`))).toBe(true);
  };
  const run = (browser: string, ...args: string[]) => {
    const result = exec(
      process.execPath,
      [path.join(root, 'dist/cli.js'), '--browser', browser, '--json', ...args],
      { env, timeout: 15_000 },
    ).then(({ stdout }) => JSON.parse(stdout) as unknown);
    void result.catch(() => undefined);
    requests.push(result);
    return result;
  };
  const socketLog = (browser: string) =>
    new Promise<unknown>((resolve, reject) => {
      const req = request(
        { socketPath: path.join(home, 'run', `${browser}.sock`), path: '/v1/log', method: 'POST' },
        (response) => {
          let output = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => (output += chunk));
          response.once('error', reject);
          response.once('end', () => {
            try {
              resolve(JSON.parse(output));
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.once('error', reject);
      req.end(JSON.stringify({ limit: 2 }));
    });
  const mcpLog = async (browser: string) => {
    const call = exec(process.execPath, [path.join(root, 'dist/cli.js'), 'mcp'], {
      env,
      timeout: 15_000,
    });
    call.child.stdin!.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_log', arguments: { browser, limit: 2 } },
      })}\n`,
    );
    return JSON.parse((await call).stdout);
  };

  try {
    await mkdir(path.join(home, 'logs'));
    await writeFile(preload, pauseRotation);
    const prior = {
      time: '2026-01-01T00:00:00.000Z',
      agent: 'fixture',
      command: 'selection',
      chars: 12,
    };
    const line = `${JSON.stringify({ ...prior, browser: 'chrome', tabId: 99, url: deniedUrl })}\n`;
    const otherLines = [
      { ...prior, browser: 'brave', tabId: 98, url: 'https://example.test/prior-brave' },
      { ...prior, tabId: 97, url: 'https://example.test/unattributed' },
      { ...prior, browser: 'chrome\n', tabId: 96, url: 'https://example.test/malformed-browser' },
    ].map((entry) => `${JSON.stringify(entry)}\n`);
    await writeFile(
      path.join(home, 'logs/reads.jsonl'),
      line.repeat(Math.ceil(5_000_001 / Buffer.byteLength(line))) + otherLines.join(''),
    );
    await Promise.all([start('chrome', 10), start('brave', 11)]);

    const chrome = run('chrome', 'selection', '10');
    await expect.poll(() => exists('chrome.ready')).toBe(true);
    const brave = run('brave', 'selection', '11');
    await expect.poll(() => exists('brave.ready')).toBe(true);
    // The first helper must finish before the second can act on its rotation decision.
    await release('chrome');
    expect(await chrome).toMatchObject({ ok: true });
    await release('brave');
    expect(await brave).toMatchObject({ ok: true });

    guards.length = 0;
    expect(await run('chrome', 'log', '--limit', '2')).toMatchObject({
      ok: true,
      data: [
        { browser: 'chrome', tabId: 10 },
        { browser: 'chrome', tabId: 99 },
      ],
    });
    const braveLog = {
      ok: true,
      data: [
        { browser: 'brave', tabId: 11 },
        { browser: 'brave', tabId: 98 },
      ],
    };
    expect(await run('brave', 'log', '--limit', '2')).toMatchObject(braveLog);
    expect(guards).toEqual([
      {
        browser: 'chrome',
        urls: ['https://example.test/chrome', deniedUrl],
      },
      {
        browser: 'brave',
        urls: ['https://example.test/brave', 'https://example.test/prior-brave'],
      },
    ]);

    chromeDeniesHistory = true;
    expect(await socketLog('chrome')).toMatchObject({ ok: false, error: { code: 'DENIED' } });
    expect(await socketLog('brave')).toMatchObject(braveLog);
    expect(await mcpLog('chrome')).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining('DENIED') }] },
    });
    expect(await mcpLog('brave')).toMatchObject({
      result: {
        content: [{ text: expect.stringContaining('https://example.test/prior-brave') }],
        structuredContent: { data: braveLog.data },
      },
    });
  } finally {
    await Promise.allSettled([release('chrome'), release('brave')]);
    for (const { child } of helpers) if (child.exitCode === null) child.kill('SIGKILL');
    await Promise.allSettled([...requests, ...helpers.map(({ closed }) => closed)]);
    await rm(home, { recursive: true, force: true });
  }
});
