import { test, expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../../dist/cli.js');

interface Install {
  root: string;
  home: string;
  hosts: string;
  env: NodeJS.ProcessEnv;
  run: (...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
}

async function withInstall(check: (install: Install) => Promise<void>) {
  const root = await mkdtemp('/tmp/cb-install-');
  const home = path.join(root, 'home');
  const hosts = path.join(root, 'native hosts');
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const env = {
    ...process.env,
    HOME: path.join(root, 'user'),
    COBROWSER_HOME: home,
    PATH: bin,
    FORCE_COLOR: undefined,
    NO_COLOR: undefined,
  };
  const run: Install['run'] = async (...args) => {
    try {
      const result = await exec(process.execPath, [cli, ...args], {
        env,
        cwd: root,
        timeout: 15_000,
      });
      return { ...result, code: 0 };
    } catch (error: any) {
      if (typeof error.code !== 'number') throw error;
      return { code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' };
    }
  };
  try {
    await check({ root, home, hosts, env, run });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('setup discovers browsers in the user Applications directory on macOS', async () => {
  test.skip(process.platform !== 'darwin', 'The user Applications directory is macOS-specific.');
  await withInstall(async ({ root, home, env, run }) => {
    const user = path.join(root, 'user');
    await mkdir(path.join(user, 'Applications/Google Chrome.app'), { recursive: true });
    const preload = path.join(root, 'hide-system-chrome.cjs');
    await writeFile(
      preload,
      "const fs = require('node:fs');\n" +
        'const exists = fs.existsSync;\n' +
        "fs.existsSync = (file) => file !== '/Applications/Google Chrome.app' && exists(file);\n",
    );

    const result = await exec(process.execPath, ['--require', preload, cli, 'setup'], {
      env,
      timeout: 15_000,
    });
    expect(result.stdout).toContain('chrome native host installed');
    const manifest = path.join(
      user,
      'Library/Application Support/Google/Chrome/NativeMessagingHosts/cobrowser.json',
    );
    expect(JSON.parse(await readFile(manifest, 'utf8')).path).toBe(path.join(home, 'hosts/chrome'));
    expect((await run('doctor', '--json')).code).toBe(0);
  });
});

test('setup finds and remembers the Chrome and Chromium configuration roots on Linux', async () => {
  test.skip(process.platform !== 'linux', 'These configuration overrides are Linux-specific.');
  await withInstall(async ({ root, home, env, run }) => {
    delete env.CHROME_CONFIG_HOME;
    delete env.XDG_CONFIG_HOME;
    expect((await run('setup', '--browser', 'brave')).code).toBe(0);
    const config = path.join(root, 'chrome-config');
    env.CHROME_CONFIG_HOME = config;
    env.XDG_CONFIG_HOME = path.join(root, 'xdg-config');
    expect((await run('doctor', '--json')).code).toBe(0);
    const chrome = path.join(config, 'google-chrome/NativeMessagingHosts/cobrowser.json');
    const chromium = path.join(config, 'chromium/NativeMessagingHosts/cobrowser.json');
    await mkdir(path.dirname(chrome), { recursive: true });
    await mkdir(path.dirname(chromium), { recursive: true });
    const first = await run('setup');
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(await readFile(chrome, 'utf8')).path).toBe(path.join(home, 'hosts/chrome'));
    expect(JSON.parse(await readFile(chromium, 'utf8')).path).toBe(
      path.join(home, 'hosts/chromium'),
    );
    expect((await run('doctor', '--json')).code).toBe(0);

    await rm(chromium);
    delete env.CHROME_CONFIG_HOME;
    expect((await run('doctor', '--json')).code).toBe(1);
    const repaired = await run('setup', '--browser', 'chromium');
    expect(repaired.code, repaired.stderr).toBe(0);
    expect(JSON.parse(await readFile(chromium, 'utf8')).path).toBe(
      path.join(home, 'hosts/chromium'),
    );
    expect((await run('doctor', '--json')).code).toBe(0);
  });
});

test('doctor detects a missing installed extension even when the source build exists', async () => {
  await withInstall(async ({ home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    expect(JSON.parse((await run('doctor', '--json')).stdout).ok).toBe(true);
    await rm(path.join(home, 'extension'), { recursive: true });
    const result = await run('doctor', '--json');
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('restore the extension files');
    expect(result.stdout).not.toContain('ok extension build is present');
  });
});

test('doctor checks the native hosts for its own install root', async () => {
  await withInstall(async ({ root, home, env, run }) => {
    env.CHROME_CONFIG_HOME = path.join(root, 'chrome-config');
    const braveHome = path.join(root, 'brave-home');
    expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
    env.COBROWSER_HOME = braveHome;
    expect((await run('setup', '--browser', 'brave')).code).toBe(0);

    for (const [browser, installRoot] of [
      ['chrome', home],
      ['brave', braveHome],
    ]) {
      env.COBROWSER_HOME = installRoot;
      const result = await run('doctor', '--json');
      expect(result.code, result.stdout).toBe(0);
      expect(result.stdout).toContain(`ok ${browser} native host is installed`);
    }

    env.COBROWSER_HOME = home;
    await rm(path.join(home, 'config.json'));
    await rm(path.join(home, 'hosts/chrome'));
    const broken = await run('doctor', '--json');
    expect(broken.code).toBe(1);
    expect(broken.stdout).toContain('recreate the chrome launcher');
    expect(broken.stdout).not.toContain('cobrowser setup --browser brave');
  });
});

test('setup remembers custom browser directories and can repair them without another option', async () => {
  await withInstall(async ({ root, home, run }) => {
    for (const browser of ['chrome', 'opera']) {
      const hosts = path.join(root, `${browser} custom hosts`);
      expect((await run('setup', '--browser', browser, '--native-hosts-dir', hosts)).code).toBe(0);
      await rm(path.join(hosts, 'cobrowser.json'));
      await rm(path.join(home, 'hosts', browser));
      const broken = await run('doctor', '--json');
      expect(broken.stdout).toContain(`cobrowser setup --browser ${browser}`);
      const repaired = await run('setup', '--browser', browser);
      expect(repaired.code, repaired.stderr).toBe(0);
      const manifest = JSON.parse(await readFile(path.join(hosts, 'cobrowser.json'), 'utf8'));
      expect(manifest.path).toBe(path.join(home, 'hosts', browser));
      const config = JSON.parse(await readFile(path.join(home, 'config.json'), 'utf8'));
      expect(config.nativeHosts).toContainEqual({ browser, directory: hosts });
    }
    expect(JSON.parse((await run('doctor', '--json')).stdout).ok).toBe(true);
  });
});

test('doctor detects a launcher whose recorded Node executable is gone', async () => {
  await withInstall(async ({ root, home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    const launcher = path.join(home, 'hosts', 'chrome');
    const original = await readFile(launcher, 'utf8');
    const quotedNode = `'${process.execPath.replaceAll("'", "'\\''")}'`;
    await writeFile(launcher, original.replace(quotedNode, `'${root}/missing-node'`));
    const result = await run('doctor', '--json');
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('recreate the chrome launcher');
    expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
    expect(JSON.parse((await run('doctor', '--json')).stdout).ok).toBe(true);
  });
});

test('setup updates previously configured launchers when another browser is selected', async () => {
  await withInstall(async ({ root, home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    const version = (await run('--version')).stdout.trim();
    const runtime = path.join(home, 'runtime', version);
    const previousRuntime = path.join(home, 'runtime', '0.0.0');
    await cp(runtime, previousRuntime, { recursive: true });
    const launcher = path.join(home, 'hosts', 'chrome');
    await writeFile(launcher, (await readFile(launcher, 'utf8')).replace(runtime, previousRuntime));
    const result = await run(
      'setup',
      '--browser',
      'opera',
      '--native-hosts-dir',
      path.join(root, 'opera hosts'),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(await readFile(launcher, 'utf8')).toContain(path.join(runtime, 'helper.js'));
    expect(JSON.parse((await run('doctor', '--json')).stdout).ok).toBe(true);
  });
});

test('installed runtime declares ESM without relying on Node syntax detection', async () => {
  await withInstall(async ({ home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    const version = (await run('--version')).stdout.trim();
    const runtime = path.join(home, 'runtime', version);
    const result = await exec(
      process.execPath,
      ['--no-experimental-detect-module', path.join(runtime, 'cli.js'), '--version'],
      { env: { ...process.env, FORCE_COLOR: undefined, NO_COLOR: undefined } },
    );
    expect(result.stdout.trim()).toBe(version);
    expect(result.stderr).toBe('');
  });
});

test('setup rejects shared native-host directories before changing working registrations', async () => {
  await withInstall(async ({ home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    const files = [
      path.join(home, 'config.json'),
      path.join(hosts, 'cobrowser.json'),
      path.join(home, 'hosts/chrome'),
    ];
    const before = await Promise.all(files.map((file) => readFile(file, 'utf8')));
    const result = await run('setup', '--browser', 'opera', '--native-hosts-dir', hosts);
    expect(result.code).toBe(1);
    expect(await Promise.all(files.map((file) => readFile(file, 'utf8')))).toEqual(before);
    expect(JSON.parse((await run('doctor', '--json')).stdout).ok).toBe(true);
  });
});

test('setup restores access to an owned helper run directory', async () => {
  await withInstall(async ({ home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    const directory = path.join(home, 'run');
    await mkdir(directory, { mode: 0o700 });
    const socket = path.join(directory, 'chrome.sock');
    const worker = await readFile(path.join(home, 'extension/service-worker.js'), 'utf8');
    const extensionRevision = /^\/\/ cobrowser-extension-build: ([a-f0-9]{64})\n/.exec(worker)?.[1];
    const version = (await run('--version')).stdout.trim();
    const restarts: unknown[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += String(chunk)));
      request.on('end', () => {
        if (request.url === '/v1/restart') restarts.push(JSON.parse(body));
        const payload =
          request.url === '/v1/status'
            ? { ok: true, data: { connected: true, version, protocol: 1, extensionRevision } }
            : { ok: true, text: 'Fixture tabs.' };
        response.end(JSON.stringify(payload));
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      await chmod(socket, 0o600);
      await chmod(directory, 0);
      const broken = await run('doctor', '--json');
      expect(broken.code, broken.stdout).toBe(1);
      expect(broken.stdout).toContain(
        'cobrowser setup --browser chrome to restore the helper run directory permissions to 700',
      );
      expect(broken.stdout).not.toContain('no helper is running');

      const repair = await run('setup', '--browser', 'chrome');
      expect(repair.code, repair.stderr).toBe(0);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
      expect(restarts).toEqual([{ reloadExtension: false }]);
      expect((await run('tabs', '--browser', 'chrome')).stdout).toContain('Fixture tabs.');
      expect((await run('doctor', '--json')).code).toBe(0);
    } finally {
      await chmod(directory, 0o700);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('setup leaves the permissions of a linked helper run directory alone', async () => {
  await withInstall(async ({ root, home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    const target = path.join(root, 'private run directory');
    await mkdir(target, { mode: 0o700 });
    await symlink(target, path.join(home, 'run'), 'dir');
    expect((await run('doctor', '--json')).code).toBe(0);

    await chmod(target, 0o750);
    const setup = await run('setup', '--browser', 'chrome');
    expect(setup.code, setup.stderr).toBe(0);
    expect(setup.stdout).toContain('Could not prepare the helper run directory');
    expect((await stat(target)).mode & 0o777).toBe(0o750);
    const broken = await run('doctor', '--json');
    expect(broken.code, broken.stdout).toBe(1);
    expect(broken.stdout).toContain('use a directory you own with permissions 700');
  });
});

test('doctor flags a stale extension and setup reloads it while restarting the helper', async () => {
  await withInstall(async ({ home, hosts, run }) => {
    expect((await run('setup', '--browser', 'chrome', '--native-hosts-dir', hosts)).code).toBe(0);
    await mkdir(path.join(home, 'run'), { mode: 0o700 });
    const restarts: unknown[] = [];
    const revision = /^\/\/ cobrowser-extension-build: ([a-f0-9]{64})\n/.exec(
      await readFile(path.join(home, 'extension/service-worker.js'), 'utf8'),
    )?.[1];
    expect(revision).toBeTruthy();
    const version = (await run('--version')).stdout.trim();
    let connected = true;
    let reportedRevision: string | undefined = revision;
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        if (request.url === '/v1/restart') restarts.push(JSON.parse(body));
        response.end(
          JSON.stringify({
            ok: true,
            ...(request.url === '/v1/status'
              ? {
                  data: {
                    connected,
                    version,
                    protocol: 1,
                    extensionRevision: reportedRevision,
                  },
                }
              : {}),
          }),
        );
      });
    });
    const socket = path.join(home, 'run/chrome.sock');
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    try {
      await chmod(socket, 0o600);
      const current = await run('doctor', '--json');
      expect(current.code, current.stdout).toBe(0);
      expect(current.stdout).toContain('ok chrome helper and extension are connected');
      expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
      expect(restarts).toEqual([{ reloadExtension: false }]);
      reportedRevision = '0'.repeat(64);
      const stale = await run('doctor', '--json');
      expect(stale.code, stale.stdout).toBe(1);
      expect(stale.stdout).toContain(
        'cobrowser setup --browser chrome to reload the stale extension',
      );
      expect(stale.stdout).not.toContain('ok chrome helper and extension are connected');
      connected = false;
      const rejected = await run('doctor', '--json');
      expect(rejected.code, rejected.stdout).toBe(1);
      expect(rejected.stdout).toContain(
        'cobrowser setup --browser chrome to reload the stale extension',
      );
      expect(rejected.stdout).not.toContain('check the extension connection in its popup');
      expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
      expect(restarts.at(-1)).toEqual({ reloadExtension: true });
      reportedRevision = undefined;
      const disconnected = await run('doctor', '--json');
      expect(disconnected.code, disconnected.stdout).toBe(1);
      expect(disconnected.stdout).toContain('check the extension connection in its popup');
      connected = true;
      expect((await run('doctor', '--json')).code).toBe(0);
      expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
      expect(restarts.at(-1)).toEqual({ reloadExtension: true });
      reportedRevision = revision;
      expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
      expect(restarts.at(-1)).toEqual({ reloadExtension: false });
      for (const file of ['service-worker.js', 'popup.html', 'options.js']) {
        const installed = path.join(home, 'extension', file);
        await writeFile(installed, `${await readFile(installed, 'utf8')}\n`);
        expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
        expect(restarts.at(-1)).toEqual({ reloadExtension: true });
      }
      await rm(path.join(home, 'extension/options.html'));
      expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
      expect(restarts.at(-1)).toEqual({ reloadExtension: true });
      expect((await run('setup', '--browser', 'chrome')).code).toBe(0);
      expect(restarts.at(-1)).toEqual({ reloadExtension: false });
      expect(restarts).toHaveLength(9);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
