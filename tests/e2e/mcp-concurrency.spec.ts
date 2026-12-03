import { test, expect } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { encodeFrame, NativeFrameDecoder } from '../../src/shared/native.js';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../../dist/cli.js');
const clientUrl = pathToFileURL(path.resolve(import.meta.dirname, '../../dist/client.js')).href;
const screenshotPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP9sAAAAASUVORK5CYII=';
type Rpc = Record<string, any>;
interface Received {
  browser: string;
  agent?: string | string[];
  command: string;
  body: Rpc;
  response: ServerResponse;
  socket: Socket;
  closed: boolean;
}

async function fixture({
  browsers = ['fixture'],
  pinnedBrowser = 'fixture',
  screenshot,
  tabsText = 'Fast tab list.',
}: {
  browsers?: string[];
  pinnedBrowser?: string | null;
  screenshot?: Rpc;
  tabsText?: string;
} = {}) {
  const home = await mkdtemp('/tmp/cb-mcp-');
  await mkdir(path.join(home, 'run'));
  const requests: Received[] = [];
  const servers = await Promise.all(
    browsers.map(async (browser) => {
      const server = createServer((request, response) => {
        let body = '';
        request.setEncoding('utf8');
        request.on('data', (chunk) => {
          body += chunk;
        });
        request.on('error', () => undefined);
        request.on('end', () => {
          const received = {
            browser,
            agent: request.headers['x-cobrowser-agent'],
            command: request.url?.split('/').at(-1) || '',
            body: JSON.parse(body),
            response,
            socket: request.socket,
            closed: false,
          };
          requests.push(received);
          response.on('close', () => {
            received.closed = true;
          });
          if (received.command === 'screenshot' && screenshot)
            response.end(JSON.stringify({ ok: true, text: '', data: screenshot }));
          else if (received.command !== 'read')
            response.end(JSON.stringify({ ok: true, text: tabsText }));
        });
      });
      server.listen(path.join(home, 'run', `${browser}.sock`));
      await once(server, 'listening');
      return server;
    }),
  );
  const browserArgs = pinnedBrowser === null ? [] : ['--browser', pinnedBrowser];
  const child = spawn(process.execPath, [cli, ...browserArgs, 'mcp'], {
    env: { ...process.env, COBROWSER_HOME: home, FORCE_COLOR: undefined, NO_COLOR: undefined },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const messages: Rpc[] = [];
  const waiters = new Set<{
    match: (message: Rpc) => boolean;
    resolve: (message: Rpc) => void;
  }>();
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    for (;;) {
      const end = stdout.indexOf('\n');
      if (end < 0) break;
      const line = stdout.slice(0, end);
      stdout = stdout.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line) as Rpc;
      messages.push(message);
      for (const waiter of waiters) if (waiter.match(message)) waiter.resolve(message);
    }
  });
  const next = (match: (message: Rpc) => boolean, timeout = 1_500) => {
    const existing = messages.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise<Rpc>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error(`MCP did not respond in time: ${stderr}`));
      }, timeout);
      const waiter = {
        match,
        resolve: (message: Rpc) => {
          clearTimeout(timer);
          waiters.delete(waiter);
          resolve(message);
        },
      };
      waiters.add(waiter);
    });
  };
  const release = () => {
    for (const request of requests)
      if (!request.response.destroyed && !request.response.writableEnded)
        request.response.end(
          JSON.stringify({ ok: true, text: `Completed read ${request.body.id}.` }),
        );
  };
  return {
    home,
    child,
    exited,
    messages,
    requests,
    next,
    release,
    send: (request: Rpc) => child.stdin.write(`${JSON.stringify(request)}\n`),
    received: async (id: number) => {
      await expect
        .poll(() =>
          requests.some((request) => request.command === 'read' && request.body.id === id),
        )
        .toBe(true);
      return requests.find((request) => request.command === 'read' && request.body.id === id)!;
    },
    close: async () => {
      release();
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 2_000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
      await Promise.all(
        servers.map((server) => {
          const closed = new Promise<void>((resolve) => server.close(() => resolve()));
          server.closeAllConnections();
          return closed;
        }),
      );
      await rm(home, { recursive: true, force: true });
    },
  };
}

function tool(id: string | number, name: string, args: Rpc = {}): Rpc {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
}

test('MCP selects distinct browsers for concurrent calls and guides ambiguous requests', async () => {
  const f = await fixture({ browsers: ['arc', 'chrome'], pinnedBrowser: null });
  try {
    f.send({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: { clientInfo: { name: 'agent-é', version: '1' } },
    });
    await f.next((message) => message.id === 'init');
    f.send(tool('ambiguous', 'list_tabs'));
    const ambiguous = await f.next((message) => message.id === 'ambiguous');
    expect(ambiguous.error.message).toContain('Set the browser tool argument');
    expect(ambiguous.error.message).toContain('arc');
    expect(ambiguous.error.message).toContain('chrome');
    expect(f.requests).toHaveLength(0);

    f.send({ jsonrpc: '2.0', id: 'tools', method: 'tools/list' });
    const tools = (await f.next((message) => message.id === 'tools')).result.tools;
    expect(tools).toHaveLength(7);
    for (const item of tools) {
      expect(item.inputSchema.properties.browser).toMatchObject({ type: 'string' });
      expect(item.inputSchema.required ?? []).not.toContain('browser');
    }

    f.send(tool('arc', 'read_tab', { id: 11, browser: 'Arc' }));
    f.send(tool('chrome', 'read_tab', { id: 22, browser: 'chrome' }));
    const [arc, chrome] = await Promise.all([f.received(11), f.received(22)]);
    expect(arc.browser).toBe('arc');
    expect(chrome.browser).toBe('chrome');
    for (const request of [arc, chrome]) {
      expect(request.body).not.toHaveProperty('browser');
      expect(request.agent).toBe(encodeURIComponent('agent-é'));
    }

    f.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'arc' } });
    await expect.poll(() => arc.closed).toBe(true);
    expect(chrome.closed).toBe(false);
    f.release();
    expect((await f.next((message) => message.id === 'chrome')).result.content[0].text).toBe(
      'Completed read 22.',
    );
    expect(f.messages.some((message) => message.id === 'arc')).toBe(false);

    f.send(tool('offline', 'list_tabs', { browser: 'brave' }));
    expect((await f.next((message) => message.id === 'offline')).error.message).toContain(
      'BROWSER_OFFLINE',
    );
    expect(f.requests).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('MCP validates browser arguments and respects a server browser pin', async () => {
  const png = 'Zml4dHVyZQ==';
  const f = await fixture({
    browsers: ['arc', 'chrome'],
    pinnedBrowser: 'ARC',
    screenshot: { dataUrl: `data:image/png;base64,${png}` },
  });
  try {
    f.send(tool('invalid', 'list_tabs', { browser: '../arc' }));
    expect((await f.next((message) => message.id === 'invalid')).error).toEqual({
      code: -32602,
      message: 'MCP tool argument browser has an invalid format.',
    });
    f.send(tool('conflict', 'list_tabs', { browser: 'chrome' }));
    expect((await f.next((message) => message.id === 'conflict')).error).toMatchObject({
      code: -32602,
      message: expect.stringContaining('pinned'),
    });
    expect(f.requests).toHaveLength(0);

    f.send(tool('same', 'screenshot', { browser: 'Arc' }));
    expect((await f.next((message) => message.id === 'same')).result.content).toEqual([
      { type: 'image', mimeType: 'image/png', data: png },
    ]);
    f.send(tool('default', 'list_tabs'));
    expect((await f.next((message) => message.id === 'default')).result.content[0].text).toBe(
      'Fast tab list.',
    );
    expect(f.requests.map(({ browser, command }) => [browser, command])).toEqual([
      ['arc', 'screenshot'],
      ['arc', 'tabs'],
    ]);
    for (const request of f.requests) expect(request.body).not.toHaveProperty('browser');
  } finally {
    await f.close();
  }
});

test('MCP answers health checks and independent tools while a read is stalled', async () => {
  const f = await fixture();
  try {
    f.send(tool(1, 'read_tab', { id: 1 }));
    await f.received(1);
    f.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    f.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    f.send(tool(4, 'list_tabs'));
    expect(await f.next((message) => message.id === 2)).toMatchObject({ result: {} });
    expect((await f.next((message) => message.id === 3)).result.tools).toHaveLength(7);
    expect((await f.next((message) => message.id === 4)).result.content[0].text).toBe(
      'Fast tab list.',
    );
    expect(f.messages.some((message) => message.id === 1)).toBe(false);
    f.release();
    expect((await f.next((message) => message.id === 1)).result.content[0].text).toBe(
      'Completed read 1.',
    );
  } finally {
    await f.close();
  }
});

test('client response deadlines also apply to a reused HTTP connection', async () => {
  const f = await fixture();
  try {
    const { CobrowserClient } = await import(clientUrl);
    const client = new CobrowserClient({
      home: f.home,
      browser: 'fixture',
      timeoutMs: 1_000,
      responseTimeoutMs: 80,
    });
    expect((await client.request('tabs')).ok).toBe(true);
    const started = performance.now();
    await expect(client.request('read', { id: 1 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(f.requests[0].socket).toBe(f.requests[1].socket);
    expect(performance.now() - started).toBeLessThan(600);
  } finally {
    await f.close();
  }
});

test('read and find have time beyond the ordinary client response deadline', async () => {
  const home = await mkdtemp('/tmp/cb-client-deadline-');
  try {
    await mkdir(path.join(home, 'run'));
    const script = `
      import { once } from 'node:events';
      import { createServer } from 'node:http';
      import path from 'node:path';
      import { mock } from 'node:test';
      import { CobrowserClient } from ${JSON.stringify(clientUrl)};

      const server = createServer((request, response) => {
        request.resume();
        request.once('end', () => {
          mock.timers.tick(31_000);
          response.end(JSON.stringify({ ok: true, text: 'Document.' }));
        });
      });
      server.listen(path.join(process.env.COBROWSER_HOME, 'run/fixture.sock'));
      await once(server, 'listening');
      try {
        mock.timers.enable({ apis: ['setTimeout'] });
        const client = new CobrowserClient({ browser: 'fixture' });
        const results = [];
        for (const command of ['read', 'find', 'tabs']) {
          results.push(await client.request(command).then((result) => result.text, (error) => error.code));
        }
        console.log(JSON.stringify(results));
      } finally {
        mock.timers.reset();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    `;
    const { stdout } = await exec(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, COBROWSER_HOME: home },
      timeout: 5_000,
    });
    expect(JSON.parse(stdout)).toEqual(['Document.', 'Document.', 'TIMEOUT']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('completed client requests do not retain error listeners on a reused connection', async () => {
  const f = await fixture();
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => {
    if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning);
  };
  process.on('warning', onWarning);
  try {
    const { CobrowserClient } = await import(clientUrl);
    const client = new CobrowserClient({ home: f.home, browser: 'fixture' });
    for (let index = 0; index < 20; index++) expect((await client.request('tabs')).ok).toBe(true);
    expect(f.requests.every((request) => request.socket === f.requests[0].socket)).toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(warnings.map((warning) => warning.message)).toEqual([]);
  } finally {
    process.removeListener('warning', onWarning);
    await f.close();
  }
});

test('MCP cancellation closes its helper request and suppresses the response', async () => {
  const f = await fixture();
  try {
    f.send(tool('cancel-me', 'read_tab', { id: 1 }));
    const pending = await f.received(1);
    f.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'cancel-me', reason: 'No longer needed.' },
    });
    await expect.poll(() => pending.closed).toBe(true);
    f.send(tool('after-cancel', 'list_tabs'));
    expect((await f.next((message) => message.id === 'after-cancel')).result.content[0].text).toBe(
      'Fast tab list.',
    );
    expect(f.messages.some((message) => message.id === 'cancel-me')).toBe(false);
  } finally {
    await f.close();
  }
});

test('MCP keeps numeric and string request ids separate and rejects duplicates', async () => {
  const f = await fixture();
  try {
    f.send(tool(1, 'read_tab', { id: 1 }));
    f.send(tool('1', 'read_tab', { id: 2 }));
    const first = await f.received(1);
    const second = await f.received(2);
    f.send(tool(1, 'list_tabs', { maxChars: 100 }));
    const duplicate = await f.next((message) => message.id === 1 && message.error);
    expect(duplicate.error.code).toBe(-32600);
    expect(JSON.stringify(duplicate).length).toBeLessThanOrEqual(100);
    f.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: '1' },
    });
    await expect.poll(() => second.closed).toBe(true);
    expect(first.closed).toBe(false);
    f.release();
    expect(
      (await f.next((message) => message.id === 1 && message.result)).result.content[0].text,
    ).toBe('Completed read 1.');
    expect(f.messages.some((message) => message.id === '1')).toBe(false);
  } finally {
    await f.close();
  }
});

test('MCP bounds active tools while keeping ping and cancellation available', async () => {
  const f = await fixture();
  try {
    for (let id = 1; id <= 16; id++) f.send(tool(id, 'read_tab', { id }));
    await expect.poll(() => f.requests.length).toBe(16);
    f.send(tool(17, 'read_tab', { id: 17, maxChars: 100 }));
    const overloaded = await f.next((message) => message.id === 17);
    expect(overloaded.error.code).toBe(-32000);
    expect(JSON.stringify(overloaded).length).toBeLessThanOrEqual(100);
    expect(f.requests.length).toBe(16);
    f.send({ jsonrpc: '2.0', id: 18, method: 'ping' });
    expect(await f.next((message) => message.id === 18)).toMatchObject({ result: {} });
    f.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1 },
    });
    await expect.poll(() => f.requests[0].closed).toBe(true);
    f.send(tool(19, 'list_tabs'));
    expect((await f.next((message) => message.id === 19)).result.content[0].text).toBe(
      'Fast tab list.',
    );
  } finally {
    await f.close();
  }
});

test('MCP preserves the original request id when the tool response cannot fit the cap', async () => {
  const f = await fixture();
  try {
    const maxChars = 100;
    const emptyEnvelope = JSON.stringify({
      jsonrpc: '2.0',
      id: '',
      result: { content: [{ type: 'text', text: '' }] },
    }).length;
    for (const length of [maxChars - emptyEnvelope, 30]) {
      const boundedId = 'request-'.padEnd(length, 'x');
      f.send(tool(boundedId, 'list_tabs', { maxChars }));
      const bounded = await f.next((message) => message.id === boundedId);
      expect(bounded).toEqual({
        jsonrpc: '2.0',
        id: boundedId,
        error: { code: -32602, message: expect.stringContaining('Raise') },
      });
      expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(maxChars);
    }

    const id = '"'.repeat(40);
    f.send(tool(id, 'list_tabs', { maxChars }));
    const reply = await f.next((message) => message.id === id);
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: 'Raise maxChars and retry.' },
    });
    expect(JSON.stringify(reply).length).toBeGreaterThan(maxChars);
    expect(f.requests).toHaveLength(0);
    f.send(tool(id, 'list_tabs', { maxChars: 200 }));
    const retried = await f.next((message) => message.result);
    expect(retried).toEqual({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: 'Fast tab list.' }] },
    });
    expect(JSON.stringify(retried).length).toBeLessThanOrEqual(200);
    expect(f.requests.map((request) => request.command)).toEqual(['tabs']);
  } finally {
    await f.close();
  }
});

test('MCP fits a protocol error when the cap has no room for a tool error', async () => {
  const f = await fixture();
  try {
    const id = 'request-'.padEnd(24, 'x');
    f.send(tool(id, 'read_tab', { id: 1, maxChars: 100 }));
    const read = await f.received(1);
    read.response.end(JSON.stringify({ ok: false, error: { code: 'DENIED', message: 'Denied.' } }));
    const reply = await f.next(() => true);
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: expect.stringContaining('DENIED') },
    });
    expect(JSON.stringify(reply).length).toBeLessThanOrEqual(100);
  } finally {
    await f.close();
  }
});

test('MCP preserves the real browser error code under a tight cap', async () => {
  const home = await mkdtemp('/tmp/cb-error-cap-');
  const env = { ...process.env, COBROWSER_HOME: home, FORCE_COLOR: undefined, NO_COLOR: undefined };
  const browserArgs = ['--browser', 'fixture'];
  const helper = spawn(
    process.execPath,
    [path.join(path.dirname(cli), 'helper.js'), ...browserArgs],
    { env },
  );
  const closed = once(helper, 'close');
  helper.stdout.resume();
  helper.stderr.resume();
  try {
    await expect
      .poll(async () => {
        const { stdout } = await exec(process.execPath, [cli, 'browsers', '--json'], { env });
        return JSON.parse(stdout);
      })
      .toEqual([{ browser: 'fixture', running: true, connected: false }]);

    const code = 'EXTENSION_DISCONNECTED';
    const cliError = await exec(
      process.execPath,
      [cli, ...browserArgs, 'tabs', '--json', '--max-chars', '100'],
      { env },
    ).catch((error) => error);
    expect(cliError.code).toBe(1);
    expect(JSON.parse(cliError.stdout).error.code).toBe(code);

    const codeOnly = {
      jsonrpc: '2.0',
      id: 2,
      result: { isError: true, content: [{ type: 'text', text: code }] },
    };
    const cases = [
      tool(1, 'list_tabs', { maxChars: 100 }),
      tool(2, 'list_tabs', { maxChars: JSON.stringify(codeOnly).length }),
      tool(3, 'list_tabs', { maxChars: 400 }),
    ];
    const rpc = exec(process.execPath, [cli, ...browserArgs, 'mcp'], { env, timeout: 5_000 });
    rpc.child.stdin!.end(cases.map((input) => JSON.stringify(input)).join('\n') + '\n');
    const { stdout } = await rpc;
    const messages = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const lookup = (id: number) => messages.find((message) => message.id === id);
    for (const input of cases)
      expect(JSON.stringify(lookup(input.id)).length).toBeLessThanOrEqual(
        input.params.arguments.maxChars,
      );
    expect(lookup(1)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32000, message: expect.stringContaining(code) },
    });
    expect(lookup(2)).toEqual(codeOnly);
    expect(lookup(3).result).toMatchObject({
      isError: true,
      content: [
        { type: 'text', text: expect.stringContaining(`${code}: The extension disconnected.`) },
      ],
    });
  } finally {
    helper.stdin.end();
    await closed;
    await rm(home, { recursive: true, force: true });
  }
});

test('keeps the selection source when only the duplicate text exceeds the cap', async () => {
  const home = await mkdtemp('/tmp/cb-selection-source-');
  const env = { ...process.env, COBROWSER_HOME: home, FORCE_COLOR: undefined, NO_COLOR: undefined };
  const browserArgs = ['--browser', 'fixture'];
  const helper = spawn(
    process.execPath,
    [path.join(path.dirname(cli), 'helper.js'), ...browserArgs],
    { env },
  );
  const closed = once(helper, 'close');
  helper.stderr.resume();
  helper.stdin.on('error', () => undefined);

  const text = 'Selected report "summary". '.repeat(500) + 'END_OF_SELECTION';
  const source = { tabId: 73, url: 'https://example.test/selected-report' };
  const full = { ...source, text };
  const decoder = new NativeFrameDecoder();
  helper.stdout.on('data', (chunk) => {
    for (const message of decoder.push(chunk) as Rpc[]) {
      if (message.id === undefined) continue;
      const result =
        message.method === 'guard'
          ? { pauseEpoch: 'fixture', access: { policyEpoch: 'fixture', tabs: [] } }
          : message.method === 'selection'
            ? { ...full, documentEpoch: 'fixture-document' }
            : undefined;
      helper.stdin.write(encodeFrame({ id: message.id, ok: result !== undefined, result }));
    }
  });

  try {
    const { version } = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
    );
    helper.stdin.write(encodeFrame({ event: 'hello', data: { version, protocol: 1 } }));
    await expect
      .poll(async () => {
        const { stdout } = await exec(process.execPath, [cli, 'browsers', '--json'], { env });
        return JSON.parse(stdout);
      })
      .toEqual([{ browser: 'fixture', running: true, connected: true }]);

    const { CobrowserClient } = await import(clientUrl);
    const client = new CobrowserClient({ home, browser: 'fixture' });
    const socket = await client.request('selection');
    const { stdout } = await exec(process.execPath, [cli, ...browserArgs, 'selection', '--json'], {
      env,
    });
    expect(stdout.length).toBeLessThanOrEqual(20_000);
    const fromCli = JSON.parse(stdout);
    for (const result of [socket, fromCli]) {
      expect(result.text).toBe(text);
      expect.soft(result.data).toEqual(source);
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(20_000);
    }
    expect((await client.request('selection', { maxChars: 40_000 })).data).toEqual(full);
    const paged = await client.request('selection', { maxChars: 400 });
    expect(paged.text).toMatch(
      /\n\nnext: cobrowser --browser fixture selection 73 --max-chars 800$/,
    );

    const mcpSelection = async (id: string | number, maxChars?: number) => {
      const rpc = exec(process.execPath, [cli, ...browserArgs, 'mcp'], { env, timeout: 5_000 });
      rpc.child.stdin!.end(JSON.stringify(tool(id, 'get_selection', { maxChars })) + '\n');
      const { stdout } = await rpc;
      const reply = JSON.parse(stdout);
      expect(reply.id).toBe(id);
      expect(JSON.stringify(reply).length).toBeLessThanOrEqual(maxChars ?? 20_000);
      expect(reply.result.content).toEqual([{ type: 'text', text }]);
      return reply;
    };
    expect.soft((await mcpSelection(1)).result.structuredContent?.data).toEqual(source);
    const id = '"\\'.repeat(30);
    const legacy = {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text }], structuredContent: { data: full } },
    };
    const exactMcpCap = JSON.stringify(legacy).length;
    expect
      .soft((await mcpSelection(id, exactMcpCap - 1)).result.structuredContent?.data)
      .toEqual(source);
    expect(await mcpSelection(id, exactMcpCap)).toEqual(legacy);
  } finally {
    helper.stdin.end();
    await closed;
    await rm(home, { recursive: true, force: true });
  }
});

test('MCP keeps the screenshot when only its metadata exceeds the cap', async () => {
  const metadata = { tabId: 17, url: 'https://example.test/screenshot' };
  const f = await fixture({
    screenshot: { ...metadata, dataUrl: `data:image/png;base64,${screenshotPng}` },
  });
  try {
    const result = { content: [{ type: 'image', data: screenshotPng, mimeType: 'image/png' }] };
    const imageOnly = { jsonrpc: '2.0', id: 2, result };
    const imageLength = JSON.stringify(imageOnly).length;
    f.send(tool(1, 'screenshot', { maxChars: 500 }));
    expect(await f.next((message) => message.id === 1)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { ...result, structuredContent: { data: metadata } },
    });
    f.send(tool(2, 'screenshot', { maxChars: imageLength }));
    expect(await f.next((message) => message.id === 2)).toEqual(imageOnly);
    f.send(tool(3, 'screenshot', { maxChars: imageLength - 1 }));
    const omitted = await f.next((message) => message.id === 3);
    expect(omitted.result.content).toEqual([
      { type: 'text', text: expect.stringContaining('screenshot was omitted') },
    ]);
    expect(omitted.result.content[0].text).toContain(String(imageLength));
    expect(JSON.stringify(omitted).length).toBeLessThan(imageLength);
  } finally {
    await f.close();
  }
});

test('MCP gives a sufficient screenshot retry cap with the original request ID', async () => {
  const f = await fixture({ screenshot: { dataUrl: `data:image/png;base64,${screenshotPng}` } });
  try {
    const escapedId = '"\\'.repeat(40);
    const empty = { result: { content: [{ type: 'text', text: '' }] } };
    const escapedEnvelope = JSON.stringify({ jsonrpc: '2.0', id: escapedId, ...empty }).length;
    for (const [id, maxChars] of [
      [1, 100],
      [escapedId, escapedEnvelope + 14],
    ] as const) {
      f.send(tool(id, 'screenshot', { maxChars }));
      const omitted = await f.next((message) => message.id === id);
      expect(JSON.stringify(omitted).length).toBeLessThanOrEqual(maxChars);
      const match = /maxChars(?: to |=)(\d+)/.exec(omitted.result.content[0].text);
      const retryCap = Number(match?.[1]);
      const image = {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'image', data: screenshotPng, mimeType: 'image/png' }] },
      };
      expect(retryCap).toEqual(JSON.stringify(image).length);
      f.send(tool(id, 'screenshot', { maxChars: retryCap }));
      const retried = await f.next(
        (message) => message.id === id && message.result?.content[0]?.type === 'image',
      );
      expect(retried).toEqual(image);
    }
  } finally {
    await f.close();
  }
});

test('CLI checks the full screenshot path against the cap before capturing', async () => {
  const f = await fixture({ screenshot: { dataUrl: `data:image/png;base64,${screenshotPng}` } });
  try {
    const file = path.join(f.home, `${'captured-screen-'.repeat(6)}"frame".png`);
    const expected = { ok: true, text: file };
    const jsonCap = JSON.stringify(expected).length;
    const plainCap = file.length;
    const capture = (cap: number, json: boolean) =>
      exec(
        process.execPath,
        [
          cli,
          '--browser',
          'fixture',
          'screenshot',
          '--out',
          file,
          '--max-chars',
          String(cap),
          ...(json ? ['--json'] : []),
        ],
        {
          env: {
            ...process.env,
            COBROWSER_HOME: f.home,
            FORCE_COLOR: undefined,
            NO_COLOR: undefined,
          },
        },
      );
    const plainError = await capture(plainCap - 1, false).catch((error) => error);
    expect(plainError.code).toBe(1);
    expect(plainError.stderr).toContain(`--max-chars ${plainCap} `);
    expect(plainError.stderr.length).toBeLessThan(plainCap);
    const jsonError = await capture(jsonCap - 1, true).catch((error) => error);
    expect(jsonError.code).toBe(1);
    expect(JSON.parse(jsonError.stdout)).toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST', message: expect.stringContaining(`--max-chars ${jsonCap} `) },
    });
    expect(jsonError.stdout.length).toBeLessThan(jsonCap);
    const plainHint = `BAD_REQUEST: --max-chars ${plainCap}`;
    const briefPlainError = await capture(plainHint.length, false).catch((error) => error);
    expect(briefPlainError).toMatchObject({ code: 1, stderr: plainHint });
    const jsonHint = JSON.stringify({
      ok: false,
      error: { code: 'BAD_REQUEST', message: `--max-chars ${jsonCap}` },
    });
    const briefJsonError = await capture(jsonHint.length, true).catch((error) => error);
    expect(briefJsonError).toMatchObject({ code: 1, stdout: jsonHint });
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.requests).toHaveLength(0);

    expect((await capture(plainCap, false)).stdout).toBe(file);
    expect(await readFile(file)).toEqual(Buffer.from(screenshotPng, 'base64'));
    await rm(file);
    const { stdout } = await capture(jsonCap, true);
    expect(stdout.length).toBe(jsonCap);
    expect(JSON.parse(stdout)).toEqual(expected);
    expect(await readFile(file)).toEqual(Buffer.from(screenshotPng, 'base64'));
  } finally {
    await f.close();
  }
});

test('MCP keeps a complete continuation when shortening helper output', async () => {
  const next = '\n\nmore: cobrowser tabs --offset 3';
  const f = await fixture({ tabsText: `A short page 😀 with one row.${next}` });
  try {
    const maxChars = 125;
    f.send(tool(1, 'list_tabs', { maxChars }));
    const reply = await f.next(() => true);
    expect(JSON.stringify(reply).length).toBeLessThanOrEqual(maxChars);
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: expect.stringContaining(next) }] },
    });
    expect(reply.result?.content[0].text).toMatch(/^A short page 😀/u);
  } finally {
    await f.close();
  }
});

test('MCP includes a long serialized request id in its retry cap', async () => {
  const suffix = '\n\nnext: cobrowser read 4 --page 2\n\nalso: cobrowser read 5';
  const f = await fixture({ tabsText: `Page content.${suffix}` });
  try {
    const id = '"'.repeat(100);
    const maxChars = 310;
    f.send(tool(id, 'list_tabs', { maxChars }));
    const reply = await f.next((message) => message.id === id);
    expect(JSON.stringify(reply).length).toBeLessThanOrEqual(maxChars);
    const larger = Number(
      /^Raise maxChars to (\d+) and retry\.$/.exec(reply.result.content[0].text)?.[1],
    );
    expect(larger).toBeGreaterThan(maxChars);
    f.send(tool(id, 'list_tabs', { maxChars: larger }));
    const next = await f.next((message) => message.result?.content[0].text.endsWith(suffix));
    expect(next.id).toBe(id);
    expect(JSON.stringify(next).length).toBeLessThanOrEqual(larger);
  } finally {
    await f.close();
  }
});

test('MCP finishes active tools after its input ends', async () => {
  const f = await fixture();
  try {
    f.send(tool(1, 'read_tab', { id: 1 }));
    await f.received(1);
    f.child.stdin.end();
    f.release();
    expect((await f.next((message) => message.id === 1)).result.content[0].text).toBe(
      'Completed read 1.',
    );
    expect((await f.exited)[0]).toBe(0);
  } finally {
    await f.close();
  }
});

test('MCP cancels helper work when an output write detects a closed receiver', async () => {
  const f = await fixture();
  try {
    f.send(tool(1, 'read_tab', { id: 1 }));
    const pending = await f.received(1);
    f.child.stdout.destroy();
    f.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
    await expect.poll(() => pending.closed).toBe(true);
    expect((await f.exited)[0]).toBe(0);
  } finally {
    await f.close();
  }
});

test('a cancelled client request never reaches the helper', async () => {
  const f = await fixture();
  try {
    const { CobrowserClient } = await import(clientUrl);
    const client = new CobrowserClient({ home: f.home, browser: 'fixture' });
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.request('read', { id: 1 }, { signal: controller.signal }),
    ).rejects.toMatchObject({
      name: 'AbortError',
      code: 'CANCELLED',
    });
    expect(f.requests).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test('a request cancelled during browser discovery reports cancellation', async () => {
  const home = await mkdtemp('/tmp/cb-cancel-discovery-');
  try {
    const { CobrowserClient } = await import(clientUrl);
    const client = new CobrowserClient({ home });
    const controller = new AbortController();
    const pending = client.request('tabs', {}, { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError', code: 'CANCELLED' });
    await expect(client.request('tabs')).rejects.toMatchObject({ code: 'BROWSER_OFFLINE' });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
