import { chromium, test, expect, type Worker } from '@playwright/test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { createConnection } from 'node:net';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { CobrowserClient } from '../../src/client.js';
import { extensionBuildRevision } from '../../src/shared/extension-build.js';

const exec = promisify(execFile);
const project = path.resolve(import.meta.dirname, '../..');
let sources: string;
let previousSource: string;
let currentSource: string;
let previousVersion: string;
let currentVersion: string;

test.beforeAll(async () => {
  sources = await mkdtemp('/tmp/cb-setup-source-');
  previousSource = path.join(sources, 'previous');
  currentSource = path.join(sources, 'current');
  for (const source of [previousSource, currentSource]) {
    await mkdir(source);
    for (const name of ['src', 'scripts', 'skills', 'package.json'])
      await cp(path.join(project, name), path.join(source, name), { recursive: true });
    await symlink(path.join(project, 'node_modules'), path.join(source, 'node_modules'));
  }
  const metadata = JSON.parse(await readFile(path.join(previousSource, 'package.json'), 'utf8'));
  previousVersion = metadata.version;
  const parts = previousVersion.split('.');
  parts[2] = String(Number(parts[2]) + 1);
  currentVersion = parts.join('.');
  await writeFile(
    path.join(currentSource, 'package.json'),
    JSON.stringify({ ...metadata, version: currentVersion }),
  );
  for (const source of [previousSource, currentSource])
    await exec(process.execPath, ['scripts/build.mjs'], { cwd: source, timeout: 30_000 });
});

test.afterAll(async () => {
  if (sources) await rm(sources, { recursive: true, force: true });
});

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface Install {
  root: string;
  home: string;
  operaHosts: string;
  run: (source: string, args: string[], preload?: string) => Promise<CommandResult>;
  runInstalled: (version: string, args: string[]) => Promise<CommandResult>;
}

async function withInstall(check: (install: Install) => Promise<void>) {
  const root = await mkdtemp('/tmp/cb-txn-');
  const home = path.join(root, 'home');
  const operaHosts = path.join(root, 'opera native hosts');
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const env = {
    ...process.env,
    HOME: path.join(root, 'user'),
    COBROWSER_HOME: home,
    PATH: bin,
    NODE_OPTIONS: '',
    FORCE_COLOR: undefined,
    NO_COLOR: undefined,
  };
  const runCli = async (file: string, args: string[], preload?: string): Promise<CommandResult> => {
    try {
      const result = await exec(
        process.execPath,
        [...(preload ? ['--import', preload] : []), file, ...args],
        { env, cwd: root, timeout: 15_000 },
      );
      return { ...result, code: 0 };
    } catch (error: any) {
      if (typeof error.code !== 'number') throw error;
      return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
    }
  };
  const run: Install['run'] = (source, args, preload) =>
    runCli(path.join(source, 'dist/cli.js'), args, preload);
  const runInstalled: Install['runInstalled'] = (version, args) =>
    runCli(path.join(home, 'runtime', version, 'cli.js'), args);
  try {
    const installed = await run(previousSource, [
      'setup',
      '--browser',
      'opera',
      '--native-hosts-dir',
      operaHosts,
    ]);
    expect(installed.code, installed.stderr).toBe(0);
    expect(JSON.parse((await run(previousSource, ['doctor', '--json'])).stdout).ok).toBe(true);
    await check({ root, home, operaHosts, run, runInstalled });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function filesUnder(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [relative, contents] of Object.entries(await filesUnder(file)))
        files[path.join(entry.name, relative)] = contents;
    } else {
      const digest = createHash('sha256')
        .update(await readFile(file))
        .digest('hex');
      files[entry.name] = `${(await lstat(file)).mode & 0o777}:${digest}`;
    }
  }
  return files;
}

test('a failed upgrade leaves the working browser and extension unchanged', async () => {
  await withInstall(async ({ root, home, operaHosts, run }) => {
    const before = await filesUnder(home);
    const nativeHost = await readFile(path.join(operaHosts, 'cobrowser.json'), 'utf8');
    const invalidHosts = path.join(root, 'regular file');
    await writeFile(invalidHosts, 'keep this file');
    const result = await run(currentSource, [
      'setup',
      '--browser',
      'chrome',
      '--native-hosts-dir',
      invalidHosts,
    ]);
    expect(result.code).toBe(1);
    expect(await filesUnder(home)).toEqual(before);
    expect(await readFile(path.join(operaHosts, 'cobrowser.json'), 'utf8')).toBe(nativeHost);
    expect(await readFile(invalidHosts, 'utf8')).toBe('keep this file');
    expect(JSON.parse((await run(previousSource, ['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('an incomplete source build cannot replace a healthy installation', async () => {
  await withInstall(async ({ root, home, run }) => {
    const brokenSource = path.join(root, 'incomplete source');
    await cp(previousSource, brokenSource, { recursive: true, verbatimSymlinks: true });
    await rm(path.join(brokenSource, 'dist/extension/service-worker.js'));
    const before = await filesUnder(home);
    const result = await run(brokenSource, ['setup', '--browser', 'opera']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('service-worker.js');
    expect(await filesUnder(home)).toEqual(before);
    expect(JSON.parse((await run(previousSource, ['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('a missing runtime bundle cannot replace a healthy installation', async () => {
  await withInstall(async ({ root, home, run }) => {
    const brokenSource = path.join(root, 'incomplete runtime');
    await cp(currentSource, brokenSource, { recursive: true, verbatimSymlinks: true });
    await rm(path.join(brokenSource, 'dist/helper.js'));
    const before = await filesUnder(home);
    const result = await run(brokenSource, ['setup', '--browser', 'opera']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('helper.js');
    expect(await filesUnder(home)).toEqual(before);
  });
});

test('native-host directory symlink aliases cannot share one manifest', async () => {
  await withInstall(async ({ root, home, operaHosts, run }) => {
    const alias = path.join(root, 'native hosts alias');
    await symlink(operaHosts, alias, 'dir');
    const before = await filesUnder(home);
    const nativeHost = await readFile(path.join(operaHosts, 'cobrowser.json'), 'utf8');
    const result = await run(currentSource, [
      'setup',
      '--browser',
      'chrome',
      '--native-hosts-dir',
      alias,
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('native-host');
    expect(await filesUnder(home)).toEqual(before);
    expect(await readFile(path.join(operaHosts, 'cobrowser.json'), 'utf8')).toBe(nativeHost);
  });
});

async function installFault(root: string, target: string, failRollback = false): Promise<string> {
  const preload = path.join(root, 'install-fault.mjs');
  await writeFile(
    preload,
    `import fsp from 'node:fs/promises';
     import { syncBuiltinESMExports } from 'node:module';
     const rename = fsp.rename;
     const target = ${JSON.stringify(target)};
     let failed = false;
     fsp.rename = async (from, to) => {
       if (to === target && (!failed || ${failRollback})) {
         failed = true;
         throw Object.assign(new Error('synthetic-private-failure'), { code: 'EACCES' });
       }
       return rename(from, to);
     };
     syncBuiltinESMExports();\n`,
  );
  return preload;
}

test('a late config replacement failure rolls back all browser files', async () => {
  await withInstall(async ({ root, home, operaHosts, run }) => {
    const before = await filesUnder(home);
    const nativeHost = await readFile(path.join(operaHosts, 'cobrowser.json'), 'utf8');
    const chromeHosts = path.join(root, 'chrome hosts');
    const preload = await installFault(root, path.join(home, 'config.json'));
    const result = await run(
      currentSource,
      ['setup', '--browser', 'chrome', '--native-hosts-dir', chromeHosts],
      preload,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('synthetic-private-failure');
    expect(await filesUnder(home)).toEqual(before);
    expect(await readFile(path.join(operaHosts, 'cobrowser.json'), 'utf8')).toBe(nativeHost);
    expect(await readdir(chromeHosts)).toEqual([]);
    expect(JSON.parse((await run(previousSource, ['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('setup retries an interrupted registry replacement without losing custom browsers', async () => {
  await withInstall(async ({ root, home, run }) => {
    const otherHosts = path.join(root, 'other native hosts');
    const installed = await run(previousSource, [
      'setup',
      '--browser',
      'other',
      '--native-hosts-dir',
      otherHosts,
    ]);
    expect(installed.code, installed.stderr).toBe(0);

    const configFile = path.join(home, 'config.json');
    const fault = path.join(root, 'interrupt-registry-replacement.mjs');
    await writeFile(
      fault,
      `import fs from 'node:fs/promises';
import path from 'node:path';
const rename = fs.rename;
fs.rename = async (from, to) => {
  if (to === ${JSON.stringify(configFile)} && path.basename(from) === 'staged')
    process.kill(process.pid, 'SIGKILL');
  return rename(from, to);
};`,
    );
    await expect(run(currentSource, ['setup', '--browser', 'opera'], fault)).rejects.toMatchObject({
      signal: 'SIGKILL',
    });

    const retried = await run(currentSource, ['setup', '--browser', 'opera']);
    expect(retried.code, retried.stderr).toBe(0);
    const config = JSON.parse(await readFile(configFile, 'utf8'));
    expect(config.configuredBrowsers).toEqual(['opera', 'other']);
    expect(config.nativeHosts).toContainEqual({ browser: 'other', directory: otherHosts });
    for (const browser of ['opera', 'other'])
      expect(await readFile(path.join(home, 'hosts', browser), 'utf8')).toContain(
        `/runtime/${currentVersion}/helper.js`,
      );
    const doctor = await run(currentSource, ['doctor', '--json']);
    expect(doctor.code, doctor.stdout).toBe(0);
  });
});

test('failed rollback retains the previous file and reports recovery instructions', async () => {
  await withInstall(async ({ root, home, operaHosts, run }) => {
    const manifest = path.join(operaHosts, 'cobrowser.json');
    const original = await readFile(manifest, 'utf8');
    const preload = await installFault(root, manifest, true);
    const result = await run(currentSource, ['setup', '--browser', 'opera'], preload);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('restore');
    expect(result.stderr).not.toContain('synthetic-private-failure');
    const files = await filesUnder(home);
    const recovery = Object.keys(files).find((file) => file.endsWith('recovery.json'));
    expect(recovery).toBeDefined();
    const recoveryFile = path.join(home, recovery!);
    expect(result.stderr).toContain(recoveryFile);
    const journal = JSON.parse(await readFile(recoveryFile, 'utf8'));
    const saved = journal.files.find((file: { target: string }) => file.target === manifest);
    expect(await readFile(saved.backup, 'utf8')).toBe(original);
    expect(
      JSON.parse(await readFile(path.join(home, 'extension/manifest.json'), 'utf8')).version,
    ).toBe(previousVersion);
    expect(await readFile(path.join(home, 'hosts/opera'), 'utf8')).toContain(previousVersion);
  });
});

test('failed runtime restoration retains a runnable copy of the previous runtime', async () => {
  await withInstall(async ({ root, home, run }) => {
    const runtime = path.join(home, 'runtime', previousVersion);
    const original = await filesUnder(runtime);
    const preload = await installFault(root, runtime, true);
    const result = await run(previousSource, ['setup', '--browser', 'opera'], preload);
    expect(result.code).toBe(1);
    const files = await filesUnder(home);
    const recovery = Object.keys(files).find((file) => file.endsWith('recovery.json'));
    expect(recovery).toBeDefined();
    const recoveryFile = path.join(home, recovery!);
    expect(result.stderr).toContain(recoveryFile);
    const journal = JSON.parse(await readFile(recoveryFile, 'utf8'));
    const backup = journal.files.find((file: { target: string }) => file.target === runtime).backup;
    expect(await filesUnder(backup)).toEqual(original);
    const launched = await exec(process.execPath, [
      '--no-experimental-detect-module',
      path.join(backup, 'cli.js'),
      '--version',
    ]);
    expect(launched.stdout.trim()).toBe(previousVersion);
  });
});

for (const target of ['launcher', 'native manifest', 'config']) {
  test(`a directory at the ${target} path cannot replace working files`, async () => {
    await withInstall(async ({ home, operaHosts, run }) => {
      const file =
        target === 'launcher'
          ? path.join(home, 'hosts/opera')
          : target === 'native manifest'
            ? path.join(operaHosts, 'cobrowser.json')
            : path.join(home, 'config.json');
      await rm(file);
      await mkdir(file);
      await writeFile(path.join(file, 'keep'), 'keep this directory');
      const before = await filesUnder(home);
      const result = await run(currentSource, [
        'setup',
        '--browser',
        'opera',
        '--native-hosts-dir',
        operaHosts,
      ]);
      expect(result.code).toBe(1);
      expect(await filesUnder(home)).toEqual(before);
      expect(await readFile(path.join(file, 'keep'), 'utf8')).toBe('keep this directory');
    });
  });
}

test('a failed core install never restarts helpers or invokes agent registration', async () => {
  await withInstall(async ({ root, home, run }) => {
    const marker = path.join(root, 'agent-called');
    await writeFile(
      path.join(root, 'bin/claude'),
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');\n`,
      { mode: 0o755 },
    );
    await mkdir(path.join(home, 'run'));
    let restarts = 0;
    const server = http.createServer((request, response) => {
      if (request.url === '/v1/restart') restarts++;
      response.end('{}');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path.join(home, 'run/opera.sock'), resolve);
    });
    try {
      const preload = await installFault(root, path.join(home, 'config.json'));
      const result = await run(currentSource, ['setup', '--browser', 'opera'], preload);
      expect(result.code).toBe(1);
      expect(restarts).toBe(0);
      expect(await lstat(marker).catch(() => undefined)).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('a successful upgrade updates every configured browser and keeps ESM metadata', async () => {
  await withInstall(async ({ root, home, operaHosts, run }) => {
    const chromeHosts = path.join(root, 'chrome native hosts');
    const result = await run(currentSource, [
      'setup',
      '--browser',
      'chrome',
      '--native-hosts-dir',
      chromeHosts,
    ]);
    expect(result.code, result.stderr).toBe(0);
    for (const [browser, directory] of [
      ['chrome', chromeHosts],
      ['opera', operaHosts],
    ]) {
      const launcher = path.join(home, 'hosts', browser);
      expect(await readFile(launcher, 'utf8')).toContain(`/runtime/${currentVersion}/helper.js`);
      expect(JSON.parse(await readFile(path.join(directory, 'cobrowser.json'), 'utf8')).path).toBe(
        launcher,
      );
    }
    const runtime = path.join(home, 'runtime', currentVersion);
    expect(JSON.parse(await readFile(path.join(runtime, 'package.json'), 'utf8'))).toEqual({
      private: true,
      type: 'module',
      version: currentVersion,
    });
    expect(JSON.parse((await run(currentSource, ['doctor', '--json'])).stdout).ok).toBe(true);
    expect(await lstat(path.join(home, 'runtime', previousVersion))).toBeDefined();
    expect(Object.keys(await filesUnder(home)).some((file) => file.includes('.cb-'))).toBe(false);
  });
});

test('setup upgrades a running installed extension and keeps its rules and pause setting', async () => {
  await withInstall(async ({ root, home, run, runInstalled }) => {
    const profile = path.join(root, 'chromium-profile');
    const install = await run(previousSource, [
      'setup',
      '--browser',
      'chromium',
      '--native-hosts-dir',
      path.join(profile, 'NativeMessagingHosts'),
    ]);
    expect(install.code, install.stderr).toBe(0);
    const extension = path.join(home, 'extension');
    const launch = () =>
      chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: process.env.HEADED !== '1',
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      });
    const client = new CobrowserClient({
      home,
      browser: 'chromium',
      timeoutMs: 500,
      responseTimeoutMs: 500,
    });
    const priorRevision = extensionBuildRevision(path.join(previousSource, 'dist/extension'));
    const nextRevision = extensionBuildRevision(path.join(currentSource, 'dist/extension'));
    expect(priorRevision).toBeTruthy();
    expect(nextRevision).toBeTruthy();
    expect(nextRevision).not.toBe(priorRevision);
    async function expectConnected(version: string, revision: string | undefined) {
      await expect
        .poll(() => client.request('status').catch(() => undefined), { timeout: 10_000 })
        .toMatchObject({
          ok: true,
          data: { connected: true, version, extensionRevision: revision },
        });
    }
    const socketPath = path.join(home, 'run/chromium.sock');
    async function expectSocketRemoved() {
      await expect.poll(() => lstat(socketPath).catch(() => undefined)).toBeUndefined();
    }
    const read = (version: string, id: number) =>
      runInstalled(version, ['--browser', 'chromium', 'read', String(id), '--json']);
    const setPaused = (worker: Worker, paused: boolean) =>
      worker.evaluate((value) => chrome.storage.local.set({ paused: value }), paused);
    async function expectBlocked(version: string, id: number, code: 'DENIED' | 'PAUSED') {
      const result = await read(version, id);
      expect(result.code, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code } });
    }
    const privateUrl = 'http://upgrade.test/private';
    const denylist = ['upgrade.test/private'];
    let continuation: string[] = [];
    const context = await launch();
    try {
      const extensions = await context.newPage();
      await extensions.goto('chrome://extensions');
      const developerMode = extensions.locator('#devMode');
      if (!(await developerMode.evaluate((toggle: any) => toggle.checked)))
        await developerMode.click();
      await extensions.close();

      await expectConnected(previousVersion, priorRevision);
      const beforeWorker = context
        .serviceWorkers()
        .find((worker) => worker.url().endsWith('/service-worker.js'))!;
      expect(beforeWorker).toBeDefined();

      await context.route('http://upgrade.test/**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<title>Upgrade fixture</title><body style="min-height:2000px"><p>Installed background content.</p></body>',
        }),
      );
      const background = context.pages()[0] ?? (await context.newPage());
      const foreground = await context.newPage();
      await background.goto('http://upgrade.test/article');
      await foreground.goto(privateUrl);
      await background.evaluate(() => window.scrollTo(0, 125));
      await foreground.evaluate(() => window.scrollTo(0, 250));
      await foreground.bringToFront();
      await beforeWorker.evaluate((denylist) => chrome.storage.local.set({ denylist }), denylist);

      const state = async (worker: Worker) => {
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
        const scroll = await Promise.all(
          [background, foreground].map((page) => page.evaluate(() => scrollY)),
        );
        return { ...browser, scroll };
      };
      const before = await state(beforeWorker);
      expect(before.scroll).toEqual([125, 250]);
      const privateTab = before.tabs.find((tab) => tab.url === foreground.url());
      const articleTab = before.tabs.find((tab) => tab.url === background.url());
      expect(privateTab).toMatchObject({ active: true });
      expect(articleTab).toMatchObject({ active: false });
      await expectBlocked(previousVersion, privateTab!.id!, 'DENIED');
      await setPaused(beforeWorker, true);
      await expectBlocked(previousVersion, articleTab!.id!, 'PAUSED');
      expect(await state(beforeWorker)).toEqual(before);

      const upgrade = await run(currentSource, ['setup', '--browser', 'chromium']);
      expect(upgrade.code, upgrade.stderr).toBe(0);
      expect(upgrade.stdout).toContain('chromium helper restart requested');
      await expectConnected(currentVersion, nextRevision);
      const afterWorker = context
        .serviceWorkers()
        .find((worker) => worker !== beforeWorker && worker.url().endsWith('/service-worker.js'))!;
      expect(afterWorker).toBeDefined();
      expect(await state(afterWorker)).toEqual(before);
      await expectBlocked(currentVersion, articleTab!.id!, 'PAUSED');
      await setPaused(afterWorker, false);
      await expectBlocked(currentVersion, privateTab!.id!, 'DENIED');
      const allowed = await read(currentVersion, articleTab!.id!);
      expect(allowed.code, allowed.stderr).toBe(0);
      expect(JSON.parse(allowed.stdout).text).toContain('Installed background content.');
      const paged = await runInstalled(currentVersion, [
        '--browser',
        'chromium',
        'read',
        String(articleTab!.id),
        '--full',
        '--page-size',
        '10',
        '--json',
      ]);
      expect(paged.code, paged.stderr).toBe(0);
      const next = /\n\nnext: cobrowser (.+)$/.exec(JSON.parse(paged.stdout).text)?.[1];
      expect(next).toBeDefined();
      continuation = next!.split(' ');
      expect(await state(afterWorker)).toEqual(before);

      const options = await context.newPage();
      await options.goto(new URL('options.html', afterWorker.url()).href);
      await options.bringToFront();
      await setPaused(afterWorker, true);
      const beforeRerun = await state(afterWorker);
      expect(beforeRerun.tabs).toContainEqual(
        expect.objectContaining({ url: options.url(), active: true }),
      );
      const oldSocket = createConnection(socketPath);
      try {
        await once(oldSocket, 'connect');
        oldSocket.resume();
        const rerun = await run(currentSource, ['setup', '--browser', 'chromium']);
        expect(rerun.code, rerun.stderr).toBe(0);
        expect(rerun.stdout).toContain('chromium helper restart requested');
        await expect.poll(() => oldSocket.destroyed).toBe(true);
      } finally {
        oldSocket.destroy();
      }
      await expectConnected(currentVersion, nextRevision);
      expect(context.serviceWorkers()).toContain(afterWorker);
      expect(await options.title()).toBe('cobrowser options');
      await expectBlocked(currentVersion, articleTab!.id!, 'PAUSED');
      expect(await state(afterWorker)).toEqual(beforeRerun);
    } finally {
      await context.close();
    }
    await expectSocketRemoved();

    let alternateConnections = 0;
    const alternate = http.createServer((_request, response) => {
      response.end(JSON.stringify({ ok: true, text: 'Alternate browser content' }));
    });
    alternate.on('connection', () => alternateConnections++);
    await new Promise<void>((resolve) =>
      alternate.listen(path.join(home, 'run/other.sock'), resolve),
    );
    try {
      const offline = await runInstalled(currentVersion, [...continuation, '--json']);
      expect(offline.code, offline.stdout).toBe(1);
      expect(JSON.parse(offline.stdout)).toMatchObject({
        ok: false,
        error: { code: 'BROWSER_OFFLINE' },
      });
      expect(alternateConnections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => alternate.close(() => resolve()));
    }

    const reopened = await launch();
    try {
      await expectConnected(currentVersion, nextRevision);
      const worker = reopened
        .serviceWorkers()
        .find((candidate) => candidate.url().endsWith('/service-worker.js'))!;
      expect(worker).toBeDefined();
      const privatePage = await reopened.newPage();
      await privatePage.route(privateUrl, (route) => route.fulfill({ body: 'Private fixture' }));
      await privatePage.goto(privateUrl);
      const tabId = await worker.evaluate(
        async (url) => (await chrome.tabs.query({ url }))[0]?.id,
        privateUrl,
      );
      expect(tabId).toBeDefined();
      await expectBlocked(currentVersion, tabId!, 'PAUSED');
      await setPaused(worker, false);
      await expectBlocked(currentVersion, tabId!, 'DENIED');
    } finally {
      await reopened.close();
    }
    await expectSocketRemoved();
  });
});
