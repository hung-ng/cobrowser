import { test, expect } from '@playwright/test';
import { execFile, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  access,
  chmod,
  constants,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { READ_LOG_LOCK_NAME } from '../../src/shared/constants.js';
import { browserHostDirectory, type SupportedBrowser } from '../../src/setup.js';

const exec = promisify(execFile);
const project = path.resolve(import.meta.dirname, '../..');
const lockName = '.cb-setup-lock';
let sources: string;
let currentSource: string;
let nextSource: string;
let currentVersion: string;
let nextVersion: string;

test.beforeAll(async () => {
  sources = await mkdtemp('/tmp/cb-safe-source-');
  currentSource = path.join(sources, 'current');
  nextSource = path.join(sources, 'next');
  await mkdir(currentSource);
  for (const name of ['dist', 'skills', 'package.json'])
    await cp(path.join(project, name), path.join(currentSource, name), { recursive: true });
  const metadata = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
  currentVersion = metadata.version;
  const parts = currentVersion.split('.');
  parts[2] = String(Number(parts[2]) + 1);
  nextVersion = parts.join('.');
  await mkdir(nextSource);
  for (const name of ['src', 'scripts', 'skills'])
    await cp(path.join(project, name), path.join(nextSource, name), { recursive: true });
  await writeFile(
    path.join(nextSource, 'package.json'),
    JSON.stringify({ ...metadata, version: nextVersion }),
  );
  await symlink(path.join(project, 'node_modules'), path.join(nextSource, 'node_modules'));
  await exec(process.execPath, ['scripts/build.mjs'], { cwd: nextSource, timeout: 30_000 });
});

test.afterAll(async () => {
  if (sources) await rm(sources, { recursive: true, force: true });
});

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface RunningCommand {
  child: ChildProcess;
  done: Promise<CommandResult>;
}

interface CommandOptions {
  source?: string;
  preload?: string;
  home?: string;
}

interface Install {
  root: string;
  home: string;
  hosts: string;
  start: (args: string[], options?: CommandOptions) => RunningCommand;
  run: (args: string[], options?: CommandOptions) => Promise<CommandResult>;
}

async function withInstall(check: (install: Install) => Promise<void>) {
  const root = await mkdtemp('/tmp/cb-safe-');
  const home = path.join(root, 'home');
  const hosts = path.join(root, 'original native hosts');
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const children: RunningCommand[] = [];
  const env = {
    ...process.env,
    HOME: path.join(root, 'user'),
    COBROWSER_HOME: home,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    CODEX_HOME: path.join(root, 'codex'),
    CHROME_CONFIG_HOME: undefined,
    XDG_CONFIG_HOME: undefined,
    PATH: bin,
    NODE_OPTIONS: '',
    FORCE_COLOR: undefined,
    NO_COLOR: undefined,
  };
  const start: Install['start'] = (args, options = {}) => {
    let child: ChildProcess;
    const done = new Promise<CommandResult>((resolve) => {
      child = execFile(
        process.execPath,
        [
          ...(options.preload ? ['--import', options.preload] : []),
          path.join(options.source ?? currentSource, 'dist/cli.js'),
          ...args,
        ],
        {
          env: { ...env, COBROWSER_HOME: options.home ?? home },
          cwd: root,
          timeout: 40_000,
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
            stdout,
            stderr,
          }),
      );
    });
    const command = { child: child!, done };
    children.push(command);
    return command;
  };
  const run: Install['run'] = (args, options) => start(args, options).done;
  try {
    const installed = await run(['setup', '--browser', 'original', '--native-hosts-dir', hosts]);
    expect(installed.code, installed.stderr).toBe(0);
    await check({ root, home, hosts, start, run });
  } finally {
    for (const { child } of children)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(children.map(({ done }) => done));
    await rm(root, { recursive: true, force: true });
  }
}

async function exists(file: string): Promise<boolean> {
  return Boolean(await lstat(file).catch(() => undefined));
}

async function waitFor(file: string) {
  await expect.poll(() => exists(file)).toBe(true);
}

async function preload(root: string, body: string): Promise<string> {
  const file = path.join(root, `${randomUUID()}.mjs`);
  await writeFile(file, `import fs from 'node:fs/promises';\n${body}\n`);
  return file;
}

async function pauseCopy(root: string, name: string, postCommit = false) {
  const ready = path.join(root, `${name}-ready`);
  const release = path.join(root, `${name}-release`);
  const file = await preload(
    root,
    `const original = fs.cp;
let paused = false;
fs.cp = async function(source, target, ...rest) {
  if (!paused && ${postCommit ? "String(source).endsWith('/skills/cobrowser')" : 'true'}) {
    paused = true;
    await fs.writeFile(${JSON.stringify(ready)}, 'ready');
    while (!(await fs.stat(${JSON.stringify(release)}).catch(() => undefined)))
      await new Promise(resolve => setTimeout(resolve, 10));
  }
  return original.call(this, source, target, ...rest);
};`,
  );
  return { file, ready, release };
}

function setupArgs(root: string, browser: string): string[] {
  return ['setup', '--browser', browser, '--native-hosts-dir', path.join(root, `${browser} hosts`)];
}

async function assertRegistrations(install: Install, browsers: string[], version: string) {
  const config = JSON.parse(await readFile(path.join(install.home, 'config.json'), 'utf8'));
  expect(config.configuredBrowsers).toEqual([...browsers].sort());
  for (const browser of browsers) {
    expect(config.nativeHosts).toContainEqual({
      browser,
      directory:
        browser === 'original' ? install.hosts : path.join(install.root, `${browser} hosts`),
    });
    expect(await readFile(path.join(install.home, 'hosts', browser), 'utf8')).toContain(
      `/runtime/${version}/helper.js`,
    );
  }
  expect(
    JSON.parse(await readFile(path.join(install.home, 'extension/manifest.json'), 'utf8')).version,
  ).toBe(version);
  expect(await exists(path.join(install.home, lockName))).toBe(false);
  expect((await readdir(install.home)).some((file) => file.startsWith('.cb-setup-waiter-'))).toBe(
    false,
  );
}

test('concurrent setup reads the registry after the preceding installation finishes', async () => {
  await withInstall(async (install) => {
    const owner = await pauseCopy(install.root, 'owner');
    const first = install.start(setupArgs(install.root, 'alpha'), { preload: owner.file });
    await waitFor(owner.ready);
    const second = install.start(setupArgs(install.root, 'beta'), { source: nextSource });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await writeFile(owner.release, 'release');
    for (const result of await Promise.all([first.done, second.done]))
      expect(result.code, result.stderr).toBe(0);
    await assertRegistrations(install, ['original', 'alpha', 'beta'], nextVersion);
    expect(
      JSON.parse((await install.run(['doctor', '--json'], { source: nextSource })).stdout).ok,
    ).toBe(true);
  });
});

test('setup holds its lock through poststeps before another build can stage files', async () => {
  await withInstall(async (install) => {
    const owner = await pauseCopy(install.root, 'owner-post', true);
    const waiter = await pauseCopy(install.root, 'waiter');
    const first = install.start(setupArgs(install.root, 'alpha'), { preload: owner.file });
    await waitFor(owner.ready);
    const second = install.start(setupArgs(install.root, 'beta'), {
      source: nextSource,
      preload: waiter.file,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await exists(waiter.ready)).toBe(false);
    await writeFile(owner.release, 'release');
    await waitFor(waiter.ready);
    expect((await first.done).code).toBe(0);
    await writeFile(waiter.release, 'release');
    const result = await second.done;
    expect(result.code, result.stderr).toBe(0);
    await assertRegistrations(install, ['original', 'alpha', 'beta'], nextVersion);
  });
});

test('simultaneous waiters recover a dead owner without removing the replacement lock', async () => {
  await withInstall(async (install) => {
    const owner = await pauseCopy(install.root, 'dead-owner');
    const original = install.start(setupArgs(install.root, 'unfinished'), { preload: owner.file });
    await waitFor(owner.ready);
    original.child.kill('SIGKILL');
    await original.done;
    const lock = path.join(install.home, lockName);
    const [deadMarker] = await readdir(lock);
    const reclaimReady = path.join(install.root, 'reclaim-ready');
    const reclaimRelease = path.join(install.root, 'reclaim-release');
    const reclaim = await preload(
      install.root,
      `const original = fs.unlink;
let paused = false;
fs.unlink = async function(file) {
  if (!paused && String(file).endsWith(${JSON.stringify(`/${deadMarker}`)})) {
    paused = true;
    await fs.writeFile(${JSON.stringify(reclaimReady)}, 'ready');
    while (!(await fs.stat(${JSON.stringify(reclaimRelease)}).catch(() => undefined)))
      await new Promise(resolve => setTimeout(resolve, 10));
  }
  return original.call(this, file);
};`,
    );
    const first = install.start(setupArgs(install.root, 'alpha'), {
      preload: reclaim,
      source: nextSource,
    });
    await waitFor(reclaimReady);
    const replacement = await pauseCopy(install.root, 'replacement');
    const second = install.start(setupArgs(install.root, 'beta'), {
      preload: replacement.file,
      source: nextSource,
    });
    await waitFor(replacement.ready);
    const replacementMarkers = await readdir(lock);
    expect(replacementMarkers).not.toContain(deadMarker);
    await writeFile(reclaimRelease, 'release');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await readdir(lock)).toEqual(replacementMarkers);
    await writeFile(replacement.release, 'release');
    for (const result of await Promise.all([first.done, second.done]))
      expect(result.code, result.stderr).toBe(0);
    await assertRegistrations(install, ['original', 'alpha', 'beta'], nextVersion);
  });
});

test('a live owner times out with a repair action and keeps its lock', async () => {
  await withInstall(async (install) => {
    const owner = await pauseCopy(install.root, 'live-owner');
    const first = install.start(setupArgs(install.root, 'alpha'), { preload: owner.file });
    await waitFor(owner.ready);
    const lock = path.join(install.home, lockName);
    const markers = await readdir(lock);
    const registry = await readFile(path.join(install.home, 'config.json'), 'utf8');
    const clock = await preload(
      install.root,
      `import { performance } from 'node:perf_hooks';
const original = performance.now.bind(performance);
let reads = 0;
Object.defineProperty(performance, 'now', { value: () => original() + reads++ * 31_000 });`,
    );
    const result = await install.run(setupArgs(install.root, 'beta'), { preload: clock });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Another cobrowser setup is still running');
    expect(result.stderr).toContain('wait for it to finish');
    expect(await readdir(lock)).toEqual(markers);
    expect(await readFile(path.join(install.home, 'config.json'), 'utf8')).toBe(registry);
    expect(() => process.kill(first.child.pid!, 0)).not.toThrow();
    await writeFile(owner.release, 'release');
    expect((await first.done).code).toBe(0);
    await assertRegistrations(install, ['original', 'alpha'], currentVersion);
  });
});

test('release leaves a replacement directory and its owner marker intact', async () => {
  await withInstall(async (install) => {
    const owner = await pauseCopy(install.root, 'replaced-owner');
    const first = install.start(setupArgs(install.root, 'alpha'), { preload: owner.file });
    await waitFor(owner.ready);
    const lock = path.join(install.home, lockName);
    await rename(lock, path.join(install.root, 'retired-lock'));
    const candidate = await mkdtemp(path.join(install.root, 'replacement-'));
    const marker = `owner-${process.pid}-${randomUUID()}`;
    await writeFile(path.join(candidate, marker), '');
    await rename(candidate, lock);
    const identity = await lstat(lock);
    await writeFile(owner.release, 'release');
    const result = await first.done;
    expect(result.code, result.stderr).toBe(0);
    expect(await readdir(lock)).toEqual([marker]);
    const after = await lstat(lock);
    expect([after.dev, after.ino]).toEqual([identity.dev, identity.ino]);
  });
});

test('a new owner can acquire between the old owner unlink and rmdir', async () => {
  await withInstall(async (install) => {
    const ready = path.join(install.root, 'release-ready');
    const release = path.join(install.root, 'release-continue');
    const fault = await preload(
      install.root,
      `const original = fs.rmdir;
let paused = false;
fs.rmdir = async function(directory, ...rest) {
  if (!paused && String(directory).endsWith('/${lockName}')) {
    paused = true;
    await fs.writeFile(${JSON.stringify(ready)}, 'ready');
    while (!(await fs.stat(${JSON.stringify(release)}).catch(() => undefined)))
      await new Promise(resolve => setTimeout(resolve, 10));
  }
  return original.call(this, directory, ...rest);
};`,
    );
    const first = install.start(setupArgs(install.root, 'alpha'), { preload: fault });
    await waitFor(ready);
    const lock = path.join(install.home, lockName);
    expect(await readdir(lock)).toEqual([]);
    const replacement = await pauseCopy(install.root, 'during-release');
    const second = install.start(setupArgs(install.root, 'beta'), {
      preload: replacement.file,
      source: nextSource,
    });
    await waitFor(replacement.ready);
    const markers = await readdir(lock);
    expect(markers).toHaveLength(1);
    await writeFile(release, 'release');
    const firstResult = await first.done;
    expect(firstResult.code, firstResult.stderr).toBe(0);
    expect(await readdir(lock)).toEqual(markers);
    await writeFile(replacement.release, 'release');
    const secondResult = await second.done;
    expect(secondResult.code, secondResult.stderr).toBe(0);
    await assertRegistrations(install, ['original', 'alpha', 'beta'], nextVersion);
  });
});

for (const kind of [
  'foreign file',
  'directory symlink',
  'marker symlink',
  'invalid pid',
  'unverifiable owner',
]) {
  test(`setup preserves ${kind} at the lock path`, async () => {
    await withInstall(async (install) => {
      const lock = path.join(install.home, lockName);
      const foreign = path.join(install.root, 'foreign');
      await mkdir(foreign);
      await writeFile(path.join(foreign, 'keep'), 'keep this file');
      const marker = `owner-${kind === 'invalid pid' ? '0' : process.pid}-${randomUUID()}`;
      if (kind === 'foreign file') await writeFile(lock, 'keep this lock path');
      else if (kind === 'directory symlink') await symlink(foreign, lock, 'dir');
      else {
        await mkdir(lock);
        if (kind === 'marker symlink')
          await symlink(path.join(foreign, 'keep'), path.join(lock, marker));
        else await writeFile(path.join(lock, marker), '');
      }
      const identity = await lstat(lock);
      const invalidCall = path.join(install.root, 'invalid-pid-called');
      const clock = await preload(
        install.root,
        `import { performance } from 'node:perf_hooks';
const original = performance.now.bind(performance);
let reads = 0;
Object.defineProperty(performance, 'now', { value: () => original() + reads++ * 31_000 });
const kill = process.kill;
process.kill = function(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0)
    void fs.writeFile(${JSON.stringify(invalidCall)}, 'called');
  ${kind === 'unverifiable owner' ? "throw Object.assign(new Error('unverifiable'), { code: 'EPERM' });" : 'return kill.call(this, pid, signal);'}
};`,
      );
      const result = await install.run(setupArgs(install.root, 'alpha'), { preload: clock });
      expect(result.code).toBe(1);
      const after = await lstat(lock);
      expect([after.dev, after.ino]).toEqual([identity.dev, identity.ino]);
      expect(await readFile(path.join(foreign, 'keep'), 'utf8')).toBe('keep this file');
      expect(await exists(invalidCall)).toBe(false);
      if (kind === 'foreign file') expect(await readFile(lock, 'utf8')).toBe('keep this lock path');
      else if (kind !== 'directory symlink') expect(await readdir(lock)).toEqual([marker]);
    });
  });
}

test('physical home aliases wait on the same setup lock', async () => {
  await withInstall(async (install) => {
    const alias = path.join(install.root, 'alias');
    await symlink(install.home, alias, 'dir');
    const owner = await pauseCopy(install.root, 'alias-owner');
    const waiter = await pauseCopy(install.root, 'alias-waiter');
    const first = install.start(setupArgs(install.root, 'alpha'), { preload: owner.file });
    await waitFor(owner.ready);
    const second = install.start(setupArgs(install.root, 'beta'), {
      home: alias,
      preload: waiter.file,
      source: nextSource,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await exists(waiter.ready)).toBe(false);
    await writeFile(owner.release, 'release');
    await waitFor(waiter.ready);
    await writeFile(waiter.release, 'release');
    for (const result of await Promise.all([first.done, second.done]))
      expect(result.code, result.stderr).toBe(0);
    await assertRegistrations(install, ['original', 'alpha', 'beta'], nextVersion);
    const manifest = JSON.parse(
      await readFile(path.join(install.root, 'beta hosts/cobrowser.json'), 'utf8'),
    );
    expect(manifest.path).toBe(path.join(install.home, 'hosts/beta'));
    const installed = await second.done;
    expect(installed.stdout).toContain(path.join(install.home, 'runtime', nextVersion, 'cli.js'));
    expect(installed.stdout).toContain(`"COBROWSER_HOME": "${install.home}"`);
    for (const home of [install.home, alias])
      expect((await install.run(['doctor', '--json'], { source: nextSource, home })).code).toBe(0);
    await rm(alias);
    expect((await install.run(['doctor', '--json'], { source: nextSource })).code).toBe(0);
    expect(await exists(manifest.path)).toBe(true);
  });
});

test('doctor recognizes and setup repairs an older registration through an alias', async () => {
  await withInstall(async (install) => {
    const alias = path.join(install.root, 'old-alias');
    await symlink(install.home, alias, 'dir');
    const manifestFile = path.join(install.hosts, 'cobrowser.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    const launcher = manifest.path;
    await writeFile(
      manifestFile,
      JSON.stringify({ ...manifest, path: path.join(alias, 'hosts/original') }),
    );
    await writeFile(launcher, (await readFile(launcher, 'utf8')).replaceAll(install.home, alias));
    for (const home of [alias, install.home]) {
      const doctor = await install.run(['doctor', '--json'], { home });
      expect(doctor.code, doctor.stdout).toBe(0);
    }

    const repaired = await install.run(['setup', '--browser', 'original'], { home: alias });
    expect(repaired.code, repaired.stderr).toBe(0);
    expect(JSON.parse(await readFile(manifestFile, 'utf8')).path).toBe(launcher);
    await rm(alias);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);
  });
});

test('doctor recognizes a built-in alias registration without a saved browser registry', async () => {
  await withInstall(async (install) => {
    const alias = path.join(install.root, 'legacy-chrome');
    await symlink(install.home, alias, 'dir');
    const setup = await install.run(['setup', '--browser', 'chrome']);
    expect(setup.code, setup.stderr).toBe(0);
    const hostDirectory =
      process.platform === 'darwin'
        ? 'Library/Application Support/Google/Chrome/NativeMessagingHosts'
        : '.config/google-chrome/NativeMessagingHosts';
    const manifestFile = path.join(install.root, 'user', hostDirectory, 'cobrowser.json');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    await writeFile(
      manifestFile,
      JSON.stringify({ ...manifest, path: path.join(alias, 'hosts/chrome') }),
    );
    const launcher = path.join(install.home, 'hosts/chrome');
    await writeFile(launcher, (await readFile(launcher, 'utf8')).replaceAll(install.home, alias));
    await rm(path.join(install.home, 'config.json'));

    const doctor = await install.run(['doctor', '--json'], { home: alias });
    expect(doctor.code, doctor.stdout).toBe(0);
    expect(doctor.stdout).toContain('ok chrome native host is installed');
  });
});

for (const hasRegistry of [true, false]) {
  const legacy = hasRegistry ? 'a legacy registry' : 'no browser registry';
  test(`targeted setup refreshes its built-in browsers with ${legacy}`, async () => {
    await withInstall(async (install) => {
      const manifestFile = (browser: SupportedBrowser) =>
        path.join(
          browserHostDirectory(browser, path.join(install.root, 'user'), process.platform, {}),
          'cobrowser.json',
        );
      const foreignRoot = path.join(install.root, 'other install');
      const foreign = await install.run(['setup', '--browser', 'brave'], { home: foreignRoot });
      expect(foreign.code, foreign.stderr).toBe(0);
      const foreignManifest = await readFile(manifestFile('brave'), 'utf8');

      const setup = await install.run(['setup', '--browser', 'chrome,chromium']);
      expect(setup.code, setup.stderr).toBe(0);
      const configFile = path.join(install.home, 'config.json');
      const saved = JSON.parse(await readFile(configFile, 'utf8'));
      if (hasRegistry)
        await writeFile(
          configFile,
          JSON.stringify({ version: saved.version, nativeHosts: saved.nativeHosts }),
        );
      else await rm(configFile);

      const alias = path.join(install.root, 'legacy install');
      await symlink(install.home, alias, 'dir');
      const legacyVersion = `${currentVersion}-legacy`;
      const runtimeRoot = path.join(install.home, 'runtime');
      await cp(path.join(runtimeRoot, currentVersion), path.join(runtimeRoot, legacyVersion), {
        recursive: true,
      });
      for (const browser of ['chrome', 'chromium'] as const) {
        const launcher = path.join(install.home, 'hosts', browser);
        const original = await readFile(launcher, 'utf8');
        await writeFile(
          launcher,
          original.replace(`/runtime/${currentVersion}/`, `/runtime/${legacyVersion}/`),
        );
      }
      const chromiumManifest = JSON.parse(await readFile(manifestFile('chromium'), 'utf8'));
      await writeFile(
        manifestFile('chromium'),
        JSON.stringify({ ...chromiumManifest, path: path.join(alias, 'hosts/chromium') }),
      );

      const upgraded = await install.run(['setup', '--browser', 'chrome']);
      expect(upgraded.code, upgraded.stderr).toBe(0);
      const config = JSON.parse(await readFile(configFile, 'utf8'));
      expect(config.configuredBrowsers).toEqual(
        hasRegistry ? ['chrome', 'chromium', 'original'] : ['chrome', 'chromium'],
      );
      for (const browser of ['chrome', 'chromium'])
        expect(await readFile(path.join(install.home, 'hosts', browser), 'utf8')).toContain(
          `/runtime/${currentVersion}/helper.js`,
        );
      expect(await readFile(manifestFile('brave'), 'utf8')).toBe(foreignManifest);
      const doctor = await install.run(['doctor', '--json']);
      expect(doctor.code, doctor.stdout).toBe(0);
    });
  });
}

for (const separateAlias of [false, true]) {
  const aliasKind = separateAlias ? 'a separate alias' : 'the install alias';
  test(`setup keeps a custom host directory after removing ${aliasKind}`, async () => {
    await withInstall(async (install) => {
      const alias = path.join(install.root, 'alias');
      const hostAlias = separateAlias ? path.join(install.root, 'host-alias') : alias;
      await symlink(install.home, alias, 'dir');
      if (separateAlias) await symlink(install.home, hostAlias, 'dir');
      const hostDirectory = 'profile/NativeMessagingHosts';
      const setup = await install.run(
        [
          'setup',
          '--browser',
          'profile',
          '--native-hosts-dir',
          path.join(hostAlias, hostDirectory),
        ],
        { home: alias },
      );
      expect(setup.code, setup.stderr).toBe(0);
      await rm(alias);
      if (separateAlias) await rm(hostAlias);
      const doctor = await install.run(['doctor', '--json']);
      expect(doctor.code, doctor.stdout).toBe(0);
      const manifest = path.join(install.home, hostDirectory, 'cobrowser.json');
      await rm(manifest);
      const repaired = await install.run(['setup', '--browser', 'profile']);
      expect(repaired.code, repaired.stderr).toBe(0);
      expect(JSON.parse(await readFile(manifest, 'utf8')).path).toBe(
        path.join(install.home, 'hosts/profile'),
      );
      expect(await exists(hostAlias)).toBe(false);
    });
  });
}

for (const previousOverride of [false, true]) {
  const legacyRoot = previousOverride ? 'a former XDG override' : 'the original Linux default';
  test(`legacy setup preserves a foreign browser registered in ${legacyRoot}`, async () => {
    await withInstall(async (install) => {
      const user = path.join(install.root, 'user');
      const oldConfig = path.join(install.root, 'old-config');
      const setXdg = (directory: string) =>
        preload(
          install.root,
          `Object.defineProperty(process, 'platform', { value: 'linux' });
process.env.XDG_CONFIG_HOME = ${JSON.stringify(directory)};`,
        );
      const oldEnvironment = { preload: await setXdg(previousOverride ? oldConfig : '') };
      const newEnvironment = { preload: await setXdg(path.join(install.root, 'new-config')) };
      const foreign = await install.run(['setup', '--browser', 'chrome'], {
        ...oldEnvironment,
        home: path.join(install.root, 'foreign-install'),
      });
      expect(foreign.code, foreign.stderr).toBe(0);
      const oldDefault = previousOverride ? oldConfig : path.join(user, '.config');
      const chrome = path.join(oldDefault, 'google-chrome/NativeMessagingHosts/cobrowser.json');
      const oldChrome = await readFile(chrome, 'utf8');

      if (previousOverride) {
        const chromium = await install.run(['setup', '--browser', 'chromium'], oldEnvironment);
        expect(chromium.code, chromium.stderr).toBe(0);
      }
      const edge = await install.run(setupArgs(install.root, 'edge'), oldEnvironment);
      expect(edge.code, edge.stderr).toBe(0);
      const edgeManifest = path.join(install.root, 'edge hosts/cobrowser.json');
      await rm(edgeManifest);
      const registry = path.join(install.home, 'config.json');
      const { version, nativeHosts } = JSON.parse(await readFile(registry, 'utf8'));
      await writeFile(registry, JSON.stringify({ version, nativeHosts }));

      const diagnosis = await install.run(['doctor', '--json'], newEnvironment);
      const upgraded = await install.run(['setup', '--browser', 'original'], {
        ...newEnvironment,
        source: nextSource,
      });
      expect(upgraded.code, upgraded.stderr).toBe(0);
      expect(await readFile(chrome, 'utf8')).toBe(oldChrome);
      expect(await exists(path.join(install.home, 'hosts/chrome'))).toBe(false);
      const owned = previousOverride ? ['chromium', 'edge', 'original'] : ['edge', 'original'];
      expect(JSON.parse(await readFile(registry, 'utf8')).configuredBrowsers).toEqual(owned);
      for (const browser of owned)
        expect(await readFile(path.join(install.home, 'hosts', browser), 'utf8')).toContain(
          `/runtime/${nextVersion}/helper.js`,
        );
      expect(await exists(edgeManifest)).toBe(true);
      expect(diagnosis.code).toBe(1);
      expect(diagnosis.stdout).not.toContain('cobrowser setup --browser chrome');
      expect(diagnosis.stdout).toContain('fix reinstall the edge native host');
      const doctor = await install.run(['doctor', '--json'], {
        ...newEnvironment,
        source: nextSource,
      });
      expect(doctor.code, doctor.stdout).toBe(0);
    });
  });
}

test('setup keeps a short alias when the physical socket path is too long', async () => {
  await withInstall(async (install) => {
    const alias = path.join(install.root, 'short');
    const alternate = path.join(install.root, 'alternate');
    const physicalHome = path.join(install.root, 'deep'.repeat(30));
    await mkdir(physicalHome);
    await symlink(physicalHome, alias, 'dir');
    await symlink(physicalHome, alternate, 'dir');
    const result = await install.run(setupArgs(install.root, 'short'), { home: alias });
    expect(result.code, result.stderr).toBe(0);
    const manifest = JSON.parse(
      await readFile(path.join(install.root, 'short hosts/cobrowser.json'), 'utf8'),
    );
    expect(manifest.path).toBe(path.join(alias, 'hosts/short'));
    const claude = path.join(install.root, 'claude');
    await mkdir(claude);
    await writeFile(path.join(install.root, 'bin/claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await writeFile(
      path.join(claude, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          cobrowser: {
            type: 'stdio',
            command: process.execPath,
            args: [path.join(alias, 'runtime', currentVersion, 'cli.js'), 'mcp'],
            env: { COBROWSER_HOME: alias },
          },
        },
      }),
    );
    for (const home of [alias, alternate]) {
      const doctor = await install.run(['doctor', '--json'], { home });
      expect(doctor.code, doctor.stdout).toBe(0);
      expect(JSON.parse(doctor.stdout).lines).toContain('ok claude MCP registration is current');
    }
  });
});

test('setup and clients use the short physical root for an overlong alias', async () => {
  await withInstall(async (install) => {
    const directory = path.join(install.root, 'long'.repeat(32));
    const alias = path.join(directory, 'alias');
    await mkdir(directory);
    await symlink(install.home, alias, 'dir');
    const viaAlias = { home: alias };
    const result = await install.run(['setup', '--browser', 'original'], viaAlias);
    expect(result.code, result.stderr).toBe(0);
    const manifest = JSON.parse(await readFile(path.join(install.hosts, 'cobrowser.json'), 'utf8'));
    expect(manifest.path).toBe(path.join(install.home, 'hosts/original'));

    const socketPath = path.join(install.home, 'run/original.sock');
    await mkdir(path.dirname(socketPath), { mode: 0o700 });
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        const payload =
          request.url === '/v1/status'
            ? { ok: true, data: { version: currentVersion, protocol: 1, connected: true } }
            : { ok: true, text: 'Private fixture tabs.' };
        response.end(JSON.stringify(payload));
      });
    });
    try {
      server.listen(socketPath);
      await once(server, 'listening');
      await chmod(socketPath, 0o600);

      const doctor = await install.run(['doctor', '--json'], viaAlias);
      expect(doctor.code, doctor.stdout).toBe(0);
      const browsers = await install.run(['browsers', '--json'], viaAlias);
      expect(JSON.parse(browsers.stdout)).toEqual([
        { browser: 'original', running: true, connected: true },
      ]);
      for (const args of [[], ['--browser', 'original']]) {
        const tabs = await install.run(['tabs', '--json', ...args], viaAlias);
        expect(tabs.code, tabs.stderr).toBe(0);
        expect(JSON.parse(tabs.stdout)).toEqual({ ok: true, text: 'Private fixture tabs.' });
      }
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  });
});

for (const legacy of [false, true]) {
  const registry = legacy ? 'without a registry' : 'with a registry';
  test(`doctor repair advice keeps the native host registered to another install ${registry}`, async () => {
    await withInstall(async (install) => {
      const foreignHome = path.join(install.root, 'foreign install');
      const chrome = await install.run(['setup', '--browser', 'chrome']);
      expect(chrome.code, chrome.stderr).toBe(0);
      const brave = await install.run(['setup', '--browser', 'brave'], { home: foreignHome });
      expect(brave.code, brave.stderr).toBe(0);
      const user = path.join(install.root, 'user');
      const manifest = (browser: SupportedBrowser) =>
        path.join(browserHostDirectory(browser, user, process.platform, {}), 'cobrowser.json');
      const foreignManifest = manifest('brave');
      const before = await readFile(foreignManifest, 'utf8');
      const preloadFile = await preload(
        install.root,
        `import syncFs from 'node:fs';
const exists = syncFs.existsSync;
syncFs.existsSync = (file) => typeof file === 'string' && file.startsWith('/Applications/') ? false : exists(file);`,
      );
      const damaged = [
        path.join(install.home, 'runtime', currentVersion, 'client.js'),
        path.join(install.home, 'extension/options.js'),
        path.join(user, '.agents/skills/cobrowser/SKILL.md'),
      ];
      if (legacy) damaged.push(path.join(install.home, 'config.json'), manifest('chrome'));
      await Promise.all(damaged.map((file) => rm(file)));

      const doctor = await install.run(['doctor', '--json']);
      expect(doctor.code, doctor.stdout).toBe(1);
      const fixes = (JSON.parse(doctor.stdout).lines as string[]).filter((line) =>
        line.startsWith('fix '),
      );
      const extensionFix = fixes.find((line) => line.endsWith('to restore the extension files'));
      const suggestedArgs =
        /^fix run cobrowser (setup(?: --browser [a-z0-9.,_-]+)?) to restore the extension files$/.exec(
          extensionFix ?? '',
        )?.[1];
      expect(suggestedArgs).toBeDefined();
      const repaired = await install.run(suggestedArgs!.split(' '), { preload: preloadFile });
      expect(repaired.code, repaired.stderr).toBe(0);

      expect(await readFile(foreignManifest, 'utf8')).toBe(before);
      const setup = `cobrowser setup --browser ${legacy ? 'chrome' : 'chrome,original'}`;
      expect(fixes).toEqual([
        `fix run ${setup} to install runtime ${currentVersion}`,
        ...(legacy
          ? ['fix reinstall the chrome native host with cobrowser setup --browser chrome']
          : []),
        `fix run ${setup} to restore the extension files`,
        `fix run ${setup} to install the agent skill`,
      ]);
      for (const home of [install.home, foreignHome]) {
        const check = await install.run(['doctor', '--json'], { home });
        expect(check.code, check.stdout).toBe(0);
      }
    });
  });
}

test('doctor asks for a browser when the install owns no native hosts', async () => {
  await withInstall(async (install) => {
    const check = await install.run(['doctor', '--json'], {
      home: path.join(install.root, 'unconfigured'),
    });
    expect(check.code).toBe(1);
    expect(JSON.parse(check.stdout).lines).toEqual(
      expect.arrayContaining([
        `fix run cobrowser setup --browser <browser> to install runtime ${currentVersion}`,
        'fix run cobrowser setup --browser <browser> to install a native host',
        'fix run cobrowser setup --browser <browser> to restore the extension files',
      ]),
    );
  });
});

test('doctor detects when the native host launcher is not executable by the owner', async () => {
  test.skip(process.getuid?.() === 0, 'Root can execute files without the owner execute bit.');
  await withInstall(async (install) => {
    const launcher = path.join(install.home, 'hosts/original');
    await chmod(launcher, 0o655);
    await expect(access(launcher, constants.X_OK)).rejects.toMatchObject({ code: 'EACCES' });

    const doctor = await install.run(['doctor', '--json']);
    expect(doctor.code).toBe(1);
    expect(JSON.parse(doctor.stdout).lines).toContain(
      'fix recreate the original launcher with cobrowser setup --browser original',
    );

    const repaired = await install.run(['setup', '--browser', 'original']);
    expect(repaired.code, repaired.stderr).toBe(0);
    await access(launcher, constants.X_OK);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);
  });
});

test('setup leaves a helper run directory owned by another user alone', async () => {
  await withInstall(async (install) => {
    const directory = path.join(install.home, 'run');
    await mkdir(directory);
    await chmod(directory, 0o750);
    const otherOwner = await preload(
      install.root,
      `const lstat = fs.lstat;
fs.lstat = async (file, ...args) => {
  const result = await lstat(file, ...args);
  if (file === ${JSON.stringify(directory)}) result.uid = process.geteuid() + 1;
  return result;
};`,
    );
    const setup = await install.run(['setup', '--browser', 'original'], { preload: otherOwner });
    expect(setup.code, setup.stderr).toBe(0);
    expect(setup.stdout).toContain('Could not prepare the helper run directory');
    expect((await lstat(directory)).mode & 0o777).toBe(0o750);
  });
});

test('setup reports unacknowledged helper restarts after installing the runtime', async () => {
  await withInstall(async (install) => {
    const socket = path.join(install.home, 'run/original.sock');
    const staleSocket = path.join(install.root, 'stale-helper.sock');
    await mkdir(path.dirname(socket), { mode: 0o700 });
    const restarts: string[] = [];
    let acknowledgement: 'reject' | 'disconnect' | 'accept' = 'reject';
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        if (request.url === '/v1/status') {
          response.end(JSON.stringify({ ok: true, data: { connected: true } }));
          return;
        }
        if (request.url !== '/v1/restart') {
          response.writeHead(404).end();
          return;
        }
        restarts.push(acknowledgement);
        if (acknowledgement === 'disconnect') request.socket.destroy();
        else response.writeHead(acknowledgement === 'reject' ? 503 : 200).end('{}');
      });
    });
    const warning = 'Could not confirm the original helper restart';
    const success = 'original helper restart requested';
    const upgrade = () => install.run(['setup', '--browser', 'original'], { source: nextSource });
    try {
      server.listen(socket);
      await once(server, 'listening');
      await chmod(socket, 0o600);
      for (const outcome of ['reject', 'disconnect', 'accept'] as const) {
        acknowledgement = outcome;
        const result = await upgrade();
        expect(result.code, result.stderr).toBe(0);
        if (outcome === 'accept') {
          expect(result.stdout).toContain(success);
          expect(result.stdout).not.toContain(warning);
        } else {
          expect(result.stdout).toContain(warning);
          expect(result.stdout).not.toContain(success);
        }
        await assertRegistrations(install, ['original'], nextVersion);
      }
      expect(restarts).toEqual(['reject', 'disconnect', 'accept']);
      await rename(socket, staleSocket);
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    const offline = await upgrade();
    expect(offline.code, offline.stderr).toBe(0);
    expect(offline.stdout).not.toContain(warning);
    expect(offline.stdout).not.toContain(success);

    await rename(staleSocket, socket);
    const stale = await upgrade();
    expect(stale.code, stale.stderr).toBe(0);
    expect(stale.stdout).not.toContain(warning);
    expect(stale.stdout).not.toContain(success);
  });
});

async function filesUnder(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [name, digest] of Object.entries(await filesUnder(file)))
        files[path.join(entry.name, name)] = digest;
    } else if (entry.isFile()) {
      files[entry.name] = createHash('sha256')
        .update(await readFile(file))
        .digest('hex');
    }
  }
  return files;
}

for (const kind of ['lock directory', 'lock descendant', 'lock symlink', 'lock case variant']) {
  test(`setup rejects a native-host destination in the ${kind}`, async () => {
    await withInstall(async (install) => {
      const lock = path.join(install.home, lockName);
      let directory = kind === 'lock descendant' ? path.join(lock, 'hosts') : lock;
      if (kind === 'lock symlink') {
        directory = path.join(install.root, 'lock-alias');
        await symlink(lock, directory, 'dir');
      }
      if (kind === 'lock case variant') directory = path.join(install.home, lockName.toUpperCase());
      const before = await filesUnder(install.home);
      const result = await install.run([
        'setup',
        '--browser',
        'alpha',
        '--native-hosts-dir',
        directory,
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('native-host directory overlaps the setup lock');
      expect(await filesUnder(install.home)).toEqual(before);
      expect(await exists(lock)).toBe(false);
      expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
    });
  });
}

test('setup rejects native-host destinations in the read log lock', async () => {
  await withInstall(async (install) => {
    const logs = path.join(install.root, 'logs');
    const alias = path.join(install.home, 'logs');
    const lock = path.join(logs, READ_LOG_LOCK_NAME);
    await mkdir(logs);
    await symlink(logs, alias, 'dir');
    const before = await filesUnder(install.home);
    const setup = (directory: string) =>
      install.run(['setup', '--browser', 'alpha', '--native-hosts-dir', directory]);

    for (const directory of [
      lock,
      path.join(alias, READ_LOG_LOCK_NAME, 'hosts'),
      path.join(logs, READ_LOG_LOCK_NAME.toUpperCase()),
    ]) {
      const result = await setup(directory);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('native-host directory overlaps the read log lock');
      expect(result.stderr).toContain('cobrowser setup --browser alpha with --native-hosts-dir');
      expect(await filesUnder(install.home)).toEqual(before);
      expect(await exists(lock)).toBe(false);
    }

    const otherDirectory = path.join(alias, 'native hosts');
    const result = await setup(otherDirectory);
    expect(result.code, result.stderr).toBe(0);
    expect(await exists(path.join(otherDirectory, 'cobrowser.json'))).toBe(true);
    expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('setup rejects native-host destinations in planned helper socket paths', async () => {
  await withInstall(async (install) => {
    const run = path.join(install.root, 'helper run');
    const alias = path.join(install.home, 'run');
    await mkdir(run, { mode: 0o700 });
    await symlink(run, alias, 'dir');
    const before = await filesUnder(install.home);
    const setup = (directory: string) =>
      install.run(['setup', '--browser', 'alpha', '--native-hosts-dir', directory]);

    for (const directory of [
      path.join(run, 'alpha.sock'),
      path.join(alias, 'alpha.sock', 'NativeMessagingHosts'),
      path.join(alias, 'original.sock', 'NativeMessagingHosts'),
    ]) {
      const result = await setup(directory);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('native-host directory overlaps the helper socket');
      expect(result.stderr).toContain('cobrowser setup --browser alpha with --native-hosts-dir');
      expect(await filesUnder(install.home)).toEqual(before);
      expect(await readdir(run)).toEqual([]);
    }

    const otherDirectory = path.join(alias, 'native hosts');
    const result = await setup(otherDirectory);
    expect(result.code, result.stderr).toBe(0);
    expect(await exists(path.join(otherDirectory, 'cobrowser.json'))).toBe(true);
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);
  });
});

test('doctor reports non-socket entries at helper socket paths', async () => {
  await withInstall(async (install) => {
    const run = path.join(install.home, 'run');
    const obstructed = path.join(run, 'original.sock');
    const dangling = path.join(run, 'dangling.sock');
    await mkdir(run, { mode: 0o700 });
    await mkdir(obstructed, { mode: 0o700 });
    await writeFile(path.join(obstructed, 'user-file'), 'Keep this file.');
    await symlink(path.join(run, 'missing'), dangling);

    const doctor = await install.run(['doctor', '--json']);
    expect(doctor.code).toBe(1);
    const { lines } = JSON.parse(doctor.stdout);
    for (const [file, browser] of [
      [obstructed, 'original'],
      [dangling, 'dangling'],
    ])
      expect(lines).toContain(
        `fix move the entry at ${file} aside so the ${browser} helper can create its socket`,
      );
    expect(doctor.stdout).not.toContain('socket permissions');
    expect(doctor.stdout).not.toContain('did not answer a status check');
    expect(await readFile(path.join(obstructed, 'user-file'), 'utf8')).toBe('Keep this file.');
    expect((await lstat(dangling)).isSymbolicLink()).toBe(true);
  });
});

test('doctor diagnoses when the log path prevents the installed helper from starting', async () => {
  await withInstall(async (install) => {
    const logs = path.join(install.home, 'logs');
    const archive = path.join(install.root, 'archive', 'logs');
    const launch = () => {
      const helper = exec(path.join(install.home, 'hosts/original'), [], {
        cwd: install.root,
        env: { ...process.env, HOME: path.join(install.root, 'user'), NODE_OPTIONS: '' },
        timeout: 5_000,
      });
      helper.child.stdin?.end();
      return helper;
    };
    const assertObstruction = async () => {
      await expect(launch()).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(logs),
      });
      const doctor = await install.run(['doctor', '--json']);
      expect(doctor.code, doctor.stdout).toBe(1);
      expect(JSON.parse(doctor.stdout).lines).toContain(
        `fix restore a directory you own at ${logs} so browser helpers can start`,
      );
      expect(doctor.stdout).not.toContain('open a configured browser');
    };

    expect(await exists(logs)).toBe(false);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);

    if (process.getuid?.() !== 0) {
      await mkdir(path.join(install.home, 'run'), { mode: 0o700 });
      await chmod(install.home, 0o500);
      try {
        await assertObstruction();
      } finally {
        await chmod(install.home, 0o700);
      }
      expect(await exists(logs)).toBe(false);
    }

    await symlink(archive, logs, 'dir');
    await assertObstruction();
    expect((await lstat(logs)).isSymbolicLink()).toBe(true);
    expect(await exists(archive)).toBe(false);

    await mkdir(archive, { recursive: true, mode: 0o700 });
    await chmod(archive, 0);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);
    await expect(launch()).resolves.toMatchObject({ stdout: '' });
    expect(await readFile(path.join(archive, 'helper-original.log'), 'utf8')).toContain(
      'listening on',
    );

    await rm(logs);
    await writeFile(logs, 'Keep this file.');
    await assertObstruction();
    expect(await readFile(logs, 'utf8')).toBe('Keep this file.');
  });
});

const corruptions: [string, (manifest: any) => void][] = [
  [
    'missing extension name',
    (manifest) => {
      delete manifest.name;
    },
  ],
  [
    'empty extension name',
    (manifest) => {
      manifest.name = '';
    },
  ],
  ...['tabs', 'scripting', 'nativeMessaging', 'storage', 'alarms', 'webRequest'].map(
    (permission): [string, (manifest: any) => void] => [
      `missing ${permission}`,
      (manifest) => {
        manifest.permissions = manifest.permissions.filter((value: string) => value !== permission);
      },
    ],
  ),
  [
    'debugger permission',
    (manifest) => {
      manifest.permissions.push('debugger');
    },
  ],
  [
    'unapproved permission',
    (manifest) => {
      manifest.permissions.push('downloads');
    },
  ],
  [
    'optional debugger permission',
    (manifest) => {
      manifest.optional_permissions = ['debugger'];
    },
  ],
  [
    'wrong manifest version',
    (manifest) => {
      manifest.manifest_version = 2;
    },
  ],
  [
    'incognito access',
    (manifest) => {
      manifest.incognito = 'spanning';
    },
  ],
  [
    'missing host permissions',
    (manifest) => {
      delete manifest.host_permissions;
    },
  ],
  [
    'wrong background worker',
    (manifest) => {
      manifest.background.service_worker = 'missing.js';
    },
  ],
  [
    'background page',
    (manifest) => {
      manifest.background.page = 'popup.html';
    },
  ],
  [
    'wrong stable key',
    (manifest) => {
      manifest.key = 'invalid';
    },
  ],
];

for (const [name, corrupt] of corruptions) {
  test(`setup rejects ${name} and doctor detects it in the installed extension`, async () => {
    await withInstall(async (install) => {
      const broken = path.join(install.root, 'broken-source');
      await cp(currentSource, broken, { recursive: true });
      const sourceManifest = path.join(broken, 'dist/extension/manifest.json');
      const manifest = JSON.parse(await readFile(sourceManifest, 'utf8'));
      corrupt(manifest);
      await writeFile(sourceManifest, JSON.stringify(manifest));
      const before = await filesUnder(install.home);
      const result = await install.run(['setup', '--browser', 'original'], { source: broken });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('extension build is invalid');
      expect(await filesUnder(install.home)).toEqual(before);
      await writeFile(path.join(install.home, 'extension/manifest.json'), JSON.stringify(manifest));
      const doctor = await install.run(['doctor', '--json']);
      expect(doctor.code).toBe(1);
      expect(JSON.parse(doctor.stdout).ok).toBe(false);
      expect(doctor.stdout).toContain('fix run cobrowser setup');
      expect(doctor.stdout).not.toContain('ok extension build is present');
      expect((await install.run(['setup', '--browser', 'original'])).code).toBe(0);
      expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
    });
  });
}

test('setup keeps the working runtime when the source helper has a syntax error', async () => {
  await withInstall(async (install) => {
    const helper = path.join(install.home, 'runtime', currentVersion, 'helper.js');
    const original = await readFile(helper, 'utf8');
    const truncated = 'import {\n';
    const broken = path.join(install.root, 'broken-source');
    await cp(currentSource, broken, { recursive: true });
    await writeFile(path.join(broken, 'dist/helper.js'), truncated);

    const before = await filesUnder(install.home);
    const rejected = await install.run(['setup', '--browser', 'original'], { source: broken });
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain('runtime script helper.js is invalid');
    expect(await filesUnder(install.home)).toEqual(before);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);

    await writeFile(helper, truncated);
    const doctor = await install.run(['doctor', '--json']);
    expect(doctor.code).toBe(1);
    expect(doctor.stdout).toContain(
      `fix run cobrowser setup --browser original to install runtime ${currentVersion}`,
    );
    expect(doctor.stdout).not.toContain(`ok runtime ${currentVersion} is installed`);

    const repaired = await install.run(['setup', '--browser', 'original']);
    expect(repaired.code, repaired.stderr).toBe(0);
    expect(await readFile(helper, 'utf8')).toBe(original);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);
  });
});

test('setup keeps the working extension when the source worker has a syntax error', async () => {
  await withInstall(async (install) => {
    const worker = path.join(install.home, 'extension/service-worker.js');
    const original = await readFile(worker, 'utf8');
    const [revision] = original.split('\n', 1);
    expect(revision).toMatch(/^\/\/ cobrowser-extension-build: [a-f0-9]{64}$/);
    const truncated = `${revision}\n(() => {\n`;
    const broken = path.join(install.root, 'broken-source');
    await cp(currentSource, broken, { recursive: true });
    await writeFile(path.join(broken, 'dist/extension/service-worker.js'), truncated);

    const before = await filesUnder(install.home);
    const rejected = await install.run(['setup', '--browser', 'original'], { source: broken });
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain('extension build is invalid');
    expect(await filesUnder(install.home)).toEqual(before);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);

    await writeFile(worker, truncated);
    const doctor = await install.run(['doctor', '--json']);
    expect(doctor.code).toBe(1);
    expect(doctor.stdout).toContain(
      'fix run cobrowser setup --browser original to restore the extension files',
    );
    expect(doctor.stdout).not.toContain('ok extension build is present');

    const repaired = await install.run(['setup', '--browser', 'original']);
    expect(repaired.code, repaired.stderr).toBe(0);
    expect(await readFile(worker, 'utf8')).toBe(original);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);
  });
});

for (const ownership of ['managed', 'user-owned']) {
  test(`setup keeps the ${ownership} skill when the packaged skill is invalid`, async () => {
    await withInstall(async (install) => {
      const user = path.join(install.root, 'user');
      const skill = path.join(user, '.agents/skills/cobrowser');
      if (ownership === 'user-owned') {
        await rm(path.join(skill, '.cobrowser-managed'));
        await writeFile(path.join(skill, 'SKILL.md'), '---\nname: cobrowser\n---\nUser skill.\n');
      }
      const before = await filesUnder(skill);
      const broken = path.join(install.root, 'broken-source');
      await cp(currentSource, broken, { recursive: true });
      await writeFile(
        path.join(broken, 'skills/cobrowser/SKILL.md'),
        '---\nname: wrong-skill\n---\n',
      );
      const claudeLink = path.join(user, '.claude/skills/cobrowser');
      await rm(claudeLink);

      const result = await install.run(setupArgs(install.root, 'second'), { source: broken });
      expect(result.code, result.stderr).toBe(0);
      expect(await filesUnder(skill)).toEqual(before);
      expect(result.stdout).toContain(
        ownership === 'managed' ? 'packaged cobrowser agent skill' : 'left the existing skill',
      );
      expect(result.stdout).not.toContain('cobrowser skill installed');
      expect((await lstat(claudeLink)).isSymbolicLink()).toBe(true);
      await assertRegistrations(install, ['original', 'second'], currentVersion);
      expect((await install.run(['doctor', '--json'])).code).toBe(0);
    });
  });
}

test('doctor reports a missing Claude skill link and setup restores it', async () => {
  await withInstall(async (install) => {
    const link = path.join(install.root, 'user/.claude/skills/cobrowser');
    await rm(link);

    const doctor = await install.run(['doctor', '--json']);
    expect(doctor.code).toBe(1);
    expect(JSON.parse(doctor.stdout).lines).toContain(
      'fix run cobrowser setup --browser original to link the Claude agent skill',
    );

    const repaired = await install.run(['setup', '--browser', 'original']);
    expect(repaired.code, repaired.stderr).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect((await install.run(['doctor', '--json'])).code).toBe(0);
  });
});

for (const [agentRoot, repair] of [
  ['.agents', 'install the agent skill'],
  ['.claude', 'link the Claude agent skill'],
]) {
  test(`doctor reports a user-owned skill blocking setup in ${agentRoot}`, async () => {
    await withInstall(async (install) => {
      const skill = path.join(install.root, 'user', agentRoot, 'skills/cobrowser');
      await rm(skill, { recursive: true });
      await mkdir(skill);
      const metadata = path.join(skill, 'SKILL.md');
      const otherSkill = '---\nname: other-skill\n---\nUser skill.\n';
      await writeFile(metadata, otherSkill);

      const doctor = await install.run(['doctor', '--json']);
      expect(doctor.code).toBe(1);
      expect(JSON.parse(doctor.stdout).lines).toContain(
        `fix move the existing skill at ${skill} aside, then run cobrowser setup --browser original to ${repair}`,
      );

      const setup = await install.run(['setup', '--browser', 'original']);
      expect(setup.code, setup.stderr).toBe(0);
      expect(setup.stdout).toContain(`left the existing skill at ${skill}`);
      expect(await readFile(metadata, 'utf8')).toBe(otherSkill);

      await writeFile(metadata, otherSkill.replace('other-skill', 'cobrowser'));
      expect((await install.run(['doctor', '--json'])).code).toBe(0);
    });
  });
}

test('staged manifest validation rejects corruption before core replacement', async () => {
  await withInstall(async (install) => {
    const before = await filesUnder(install.home);
    const fault = await preload(
      install.root,
      `const original = fs.cp;
let changed = false;
fs.cp = async function(source, target, ...rest) {
  await original.call(this, source, target, ...rest);
  if (!changed) {
    changed = true;
    const file = String(target) + '/extension/manifest.json';
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    manifest.permissions = manifest.permissions.filter(value => value !== 'nativeMessaging');
    await fs.writeFile(file, JSON.stringify(manifest));
  }
};`,
    );
    const result = await install.run(['setup', '--browser', 'original'], { preload: fault });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('extension build is invalid');
    expect(await filesUnder(install.home)).toEqual(before);
    expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('doctor rejects empty required installed runtime files', async () => {
  await withInstall(async (install) => {
    for (const name of [
      'package.json',
      'cli.js',
      'client.js',
      'helper.js',
      'extension/options.js',
    ]) {
      const file = path.join(install.home, 'runtime', currentVersion, name);
      const original = await readFile(file);
      await writeFile(file, '');
      const result = await install.run(['doctor', '--json']);
      expect(result.code, name).toBe(1);
      expect(result.stdout).toContain(
        `fix run cobrowser setup --browser original to install runtime ${currentVersion}`,
      );
      expect(result.stdout).not.toContain(`ok runtime ${currentVersion} is installed`);
      await writeFile(file, original);
    }
    expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('doctor rejects empty required installed extension files', async () => {
  await withInstall(async (install) => {
    for (const name of [
      'manifest.json',
      'service-worker.js',
      'popup.html',
      'popup.js',
      'options.html',
      'options.js',
    ]) {
      const file = path.join(install.home, 'extension', name);
      const original = await readFile(file);
      await writeFile(file, '');
      const result = await install.run(['doctor', '--json']);
      expect(result.code, name).toBe(1);
      expect(result.stdout).toContain(
        'fix run cobrowser setup --browser original to restore the extension files',
      );
      expect(result.stdout).not.toContain('ok extension build is present');
      await writeFile(file, original);
    }
    expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('doctor rejects unreadable required assets and setup repairs them', async () => {
  test.skip(process.getuid?.() === 0, 'Root can read files without mode read bits.');
  await withInstall(async (install) => {
    for (const relative of [
      `runtime/${currentVersion}/helper.js`,
      `runtime/${currentVersion}/client.js`,
      'extension/service-worker.js',
      'extension/options.js',
    ]) {
      const file = path.join(install.home, relative);
      const original = await readFile(file);
      const mode = (await lstat(file)).mode & 0o777;
      try {
        await chmod(file, 0);
        const result = await install.run(['doctor', '--json']);
        expect(result.code, relative).toBe(1);
        expect(JSON.parse(result.stdout).ok).toBe(false);
        expect(result.stdout).toContain('fix run cobrowser setup');
        const repaired = await install.run(['setup', '--browser', 'original']);
        expect(repaired.code, repaired.stderr).toBe(0);
        expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
      } finally {
        await chmod(file, mode);
      }
      expect(await readFile(file)).toEqual(original);
    }
    expect(JSON.parse((await install.run(['doctor', '--json'])).stdout).ok).toBe(true);
  });
});

test('doctor checks the manifest in the copied runtime too', async () => {
  await withInstall(async (install) => {
    const file = path.join(install.home, 'runtime', currentVersion, 'extension/manifest.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    manifest.permissions = manifest.permissions.filter(
      (value: string) => value !== 'nativeMessaging',
    );
    await writeFile(file, JSON.stringify(manifest));
    const result = await install.run(['doctor', '--json']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      `fix run cobrowser setup --browser original to install runtime ${currentVersion}`,
    );
    expect(result.stdout).toContain('ok extension build is present');
  });
});
