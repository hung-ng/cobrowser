import { execFile, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import {
  inspectAgentRegistration,
  updateAgentRegistration,
  type AgentCommand,
} from './agent-registration.js';
import { readResponseBody, shortPhysicalSocketHome, socketAddressFits } from './client.js';
import { InstallTransaction, physicalPath } from './install-transaction.js';
import { SETUP_LOCK_NAME, withSetupLock } from './setup-lock.js';
import {
  EXTENSION_ID,
  PROTOCOL_VERSION,
  PUBLIC_KEY,
  READ_LOG_LOCK_NAME,
  VERSION,
} from './shared/constants.js';
import { extensionBuildRevision } from './shared/extension-build.js';

const SKILL_MARKER = '.cobrowser-managed';
const SKILL_MARKER_CONTENT = 'cobrowser\n';
const RUN_DIRECTORY_MODE = 0o700;
const RUNTIME_SCRIPTS = ['cli.js', 'client.js', 'helper.js'];
export const SUPPORTED_BROWSERS = [
  'arc',
  'chrome',
  'chromium',
  'brave',
  'edge',
  'vivaldi',
] as const;
export type SupportedBrowser = (typeof SUPPORTED_BROWSERS)[number];

interface NativeHostRecord {
  browser: string;
  directory: string;
}

export function isSimpleBrowserName(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(value);
}

function userHome(): string {
  return path.resolve(process.env.HOME || os.homedir());
}

export function browserHostDirectory(
  browser: SupportedBrowser,
  homeDirectory = userHome(),
  platform: NodeJS.Platform = process.platform,
  environment = process.env,
): string {
  if (platform === 'darwin') {
    if (browser === 'arc')
      return path.join(
        homeDirectory,
        'Library/Application Support/Arc/User Data/NativeMessagingHosts',
      );
    const appDir = {
      chrome: 'Google/Chrome',
      chromium: 'Chromium',
      brave: 'BraveSoftware/Brave-Browser',
      edge: 'Microsoft Edge',
      vivaldi: 'Vivaldi',
    }[browser as Exclude<SupportedBrowser, 'arc'>];
    return path.join(homeDirectory, `Library/Application Support/${appDir}/NativeMessagingHosts`);
  }
  if (browser === 'arc') return path.join(homeDirectory, '.config/arc/NativeMessagingHosts');
  const configDir = {
    chrome: 'google-chrome',
    chromium: 'chromium',
    brave: 'BraveSoftware/Brave-Browser',
    edge: 'microsoft-edge',
    vivaldi: 'vivaldi',
  }[browser as Exclude<SupportedBrowser, 'arc'>];
  const override =
    platform === 'linux' && (browser === 'chrome' || browser === 'chromium')
      ? [environment.CHROME_CONFIG_HOME, environment.XDG_CONFIG_HOME].find(
          (directory) => directory && path.isAbsolute(directory),
        )
      : undefined;
  return path.join(
    override ?? path.join(homeDirectory, '.config'),
    configDir,
    'NativeMessagingHosts',
  );
}

export function detectBrowsers(): SupportedBrowser[] {
  const candidates = SUPPORTED_BROWSERS.filter((browser) => {
    if (process.platform === 'darwin') {
      const application = {
        arc: 'Arc.app',
        chrome: 'Google Chrome.app',
        chromium: 'Chromium.app',
        brave: 'Brave Browser.app',
        edge: 'Microsoft Edge.app',
        vivaldi: 'Vivaldi.app',
      }[browser];
      return (
        fs.existsSync(path.join('/Applications', application)) ||
        fs.existsSync(path.join(userHome(), 'Applications', application)) ||
        fs.existsSync(browserHostDirectory(browser))
      );
    }
    if (browser === 'arc') return false;
    const executableNames = {
      chrome: ['google-chrome', 'google-chrome-stable', 'chrome'],
      chromium: ['chromium', 'chromium-browser'],
      brave: ['brave', 'brave-browser'],
      edge: ['microsoft-edge', 'microsoft-edge-stable'],
      vivaldi: ['vivaldi'],
    }[browser as Exclude<SupportedBrowser, 'arc'>];
    return fs.existsSync(browserHostDirectory(browser)) || commandExists(executableNames);
  });
  return candidates.length ? candidates : process.platform === 'darwin' ? ['arc'] : ['chromium'];
}

function home(): string {
  return path.resolve(process.env.COBROWSER_HOME || path.join(userHome(), '.cobrowser'));
}

function socketPathsFit(root: string, browsers: Iterable<string>): boolean {
  for (const browser of browsers)
    if (!socketAddressFits(path.join(root, 'run', `${browser}.sock`))) return false;
  return true;
}

function stableInstallRoot(
  requestedRoot: string,
  physicalRoot: string,
  browsers: Iterable<string>,
): string {
  const stableRoot = shortPhysicalSocketHome(physicalRoot);
  return socketPathsFit(stableRoot, browsers) ? stableRoot : requestedRoot;
}

function setupConfigPath(root: string): string {
  return path.join(root, 'config.json');
}

function relativeWithin(directory: string, file: string): string | undefined {
  const relative = path.relative(directory, file);
  return relative === '..' || relative.startsWith(`..${path.sep}`) ? undefined : relative;
}

export function isCobrowserSkill(file: string): boolean {
  try {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(
      fs.readFileSync(file, 'utf8'),
    )?.[1];
    return Boolean(frontmatter?.split(/\r?\n/).some((line) => line.trim() === 'name: cobrowser'));
  } catch {
    return false;
  }
}

function explicitNativeHostBrowsers(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  return new Set(
    value
      .filter(
        (browser): browser is string => typeof browser === 'string' && isSimpleBrowserName(browser),
      )
      .map((browser) => browser.toLowerCase()),
  );
}

function legacyNativeHostRoot({ browser, directory }: NativeHostRecord): string | undefined {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(directory, 'cobrowser.json'), 'utf8'),
    ) as { path?: unknown } | null;
    const launcher = manifest?.path;
    if (
      typeof launcher !== 'string' ||
      !path.isAbsolute(launcher) ||
      !isNativeHostManifest(manifest, launcher)
    )
      return undefined;
    const physicalLauncher = fs.realpathSync(launcher);
    const owner = path.dirname(path.dirname(physicalLauncher));
    if (physicalLauncher === path.join(owner, 'hosts', browser) && fs.statSync(launcher).isFile())
      return owner;
  } catch {
    return undefined;
  }
  return undefined;
}

function configuredNativeHostBrowsers(root: string): Set<string> {
  let physicalRoot = root;
  try {
    physicalRoot = fs.realpathSync(root);
    const parsed = JSON.parse(fs.readFileSync(setupConfigPath(physicalRoot), 'utf8')) as {
      configuredBrowsers?: unknown;
    };
    const explicit = explicitNativeHostBrowsers(parsed.configuredBrowsers);
    if (explicit) return explicit;
  } catch {
    /* Older installs may have no registry. */
  }
  const configured = new Set<string>();
  for (const record of nativeHostRecords(physicalRoot)) {
    const { browser, directory } = record;
    const builtIn = SUPPORTED_BROWSERS.find((name) => name === browser);
    if (!builtIn) {
      configured.add(browser);
      continue;
    }
    const owner = legacyNativeHostRoot(record);
    if (owner !== undefined) {
      if (owner === physicalRoot) configured.add(browser);
      continue;
    }
    // Legacy registries listed default paths even for browsers setup had never registered.
    const savedPath = path.resolve(directory);
    if (
      savedPath !== browserHostDirectory(builtIn) &&
      savedPath !== browserHostDirectory(builtIn, userHome(), process.platform, {})
    )
      configured.add(browser);
  }
  return configured;
}

async function writeFileAtomic(file: string, data: string, mode: number) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await fsp.writeFile(temporary, data, { mode });
    await fsp.chmod(temporary, mode);
    await fsp.rename(temporary, file);
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function replaceDirectory(source: string, target: string) {
  const previous = `${target}.previous-${process.pid}`;
  await fsp.rm(previous, { recursive: true, force: true });
  let hadTarget = false;
  try {
    await fsp.rename(target, previous);
    hadTarget = true;
  } catch (error) {
    if (!error || typeof error !== 'object' || (error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error;
  }
  try {
    await fsp.rename(source, target);
  } catch (error) {
    if (hadTarget) await fsp.rename(previous, target).catch(() => undefined);
    throw error;
  }
  await fsp.rm(previous, { recursive: true, force: true });
}

function nativeHostRecords(root: string): NativeHostRecord[] {
  const records = new Map<string, NativeHostRecord>();
  try {
    const parsed = JSON.parse(fs.readFileSync(setupConfigPath(root), 'utf8')) as {
      nativeHosts?: unknown;
      configuredBrowsers?: unknown;
    };
    const configured = explicitNativeHostBrowsers(parsed.configuredBrowsers);
    if (Array.isArray(parsed.nativeHosts))
      for (const value of parsed.nativeHosts) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const browser = (value as { browser?: unknown }).browser;
        const directory = (value as { directory?: unknown }).directory;
        if (
          typeof browser === 'string' &&
          isSimpleBrowserName(browser) &&
          (!configured || configured.has(browser.toLowerCase())) &&
          typeof directory === 'string' &&
          path.isAbsolute(directory)
        )
          records.set(browser.toLowerCase(), {
            browser: browser.toLowerCase(),
            directory,
          });
      }
  } catch {
    /* A missing or malformed config falls back to built-in browser paths. */
  }
  for (const browser of SUPPORTED_BROWSERS)
    if (!records.has(browser))
      records.set(browser, { browser, directory: browserHostDirectory(browser) });
  return [...records.values()];
}

function nativeHostConfig(records: NativeHostRecord[], configuredBrowsers: Set<string>): string {
  return `${JSON.stringify(
    { version: 1, nativeHosts: records, configuredBrowsers: [...configuredBrowsers].sort() },
    null,
    2,
  )}\n`;
}

function commandExists(names: string[]): boolean {
  const pathValue = process.env.PATH || '';
  return names.some((name) =>
    pathValue.split(path.delimiter).some((directory) => {
      try {
        return Boolean(directory) && (fs.statSync(path.join(directory, name)).mode & 0o111) !== 0;
      } catch {
        return false;
      }
    }),
  );
}
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
export function launcherScript(
  runtime: string,
  browser: string,
  nodePath = process.execPath,
): string {
  const root = path.dirname(path.dirname(runtime));
  return `#!/bin/sh\nexport COBROWSER_HOME=${shellQuote(root)}\nexec ${shellQuote(nodePath)} ${shellQuote(path.join(runtime, 'helper.js'))} --browser ${shellQuote(browser)}\n`;
}

export function launcherNodePath(
  value: unknown,
  runtime: string,
  browser: string,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const root = path.dirname(path.dirname(runtime));
  const helper = `${shellQuote(path.join(runtime, 'helper.js'))} --browser ${shellQuote(browser)}`;
  const lines = value.split('\n');
  if (lines.length !== 4 || lines[3] !== '') return undefined;
  const execLine = lines[2];
  const prefix = 'exec ';
  const suffix = ` ${helper}`;
  if (!execLine.startsWith(prefix) || !execLine.endsWith(suffix)) return undefined;
  const nodePath = execLine.slice(prefix.length, execLine.length - suffix.length);
  if (
    lines[0] !== '#!/bin/sh' ||
    lines[1] !== `export COBROWSER_HOME=${shellQuote(root)}` ||
    !/^'(?:[^']|'\\'')+'$/.test(nodePath)
  )
    return undefined;
  const decoded = nodePath.slice(1, -1).replaceAll("'\\''", "'");
  return path.isAbsolute(decoded) ? decoded : undefined;
}

export function isLauncherScript(value: unknown, runtime: string, browser: string): boolean {
  return launcherNodePath(value, runtime, browser) !== undefined;
}

export function nativeHostManifest(launcher: string) {
  return {
    name: 'cobrowser',
    description: 'cobrowser helper',
    path: launcher,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  };
}

export function isNativeHostManifest(value: unknown, launcher: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const manifest = value as {
    name?: unknown;
    type?: unknown;
    path?: unknown;
    allowed_origins?: unknown;
  };
  return (
    manifest.name === 'cobrowser' &&
    manifest.type === 'stdio' &&
    manifest.path === launcher &&
    Array.isArray(manifest.allowed_origins) &&
    manifest.allowed_origins.length === 1 &&
    manifest.allowed_origins[0] === `chrome-extension://${EXTENSION_ID}/`
  );
}
function sourceDist(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

async function validateBuildFiles(directory: string, files: string[]): Promise<void> {
  for (const file of files) {
    const target = path.join(directory, file);
    try {
      const stat = await fsp.stat(target);
      if (!stat.isFile() || stat.size === 0) throw new Error('Missing build asset.');
    } catch {
      throw new Error(
        `The cobrowser build is missing ${file}; reinstall cobrowser and run setup again.`,
      );
    }
    try {
      await fsp.access(target, fs.constants.R_OK);
    } catch {
      throw new Error(
        `The cobrowser build cannot read ${file}; check its permissions and run setup again.`,
      );
    }
  }
}

async function validateSourceBuild(directory: string): Promise<void> {
  await validateBuildFiles(directory, RUNTIME_SCRIPTS);
  await validateExtensionBuild(path.join(directory, 'extension'));
}

async function validateRuntimeScripts(directory: string): Promise<void> {
  for (const script of RUNTIME_SCRIPTS) {
    try {
      const input = await fsp.open(path.join(directory, script), 'r');
      try {
        // Node checks the ESM syntax without executing the runtime or resolving its imports.
        const valid = await new Promise<boolean>((resolve) => {
          const child = spawn(process.execPath, ['--input-type=module', '--check', '-'], {
            env: { ...process.env, NODE_OPTIONS: '' },
            stdio: [input.fd, 'ignore', 'ignore'],
          });
          child.once('error', () => resolve(false));
          child.once('close', (code) => resolve(code === 0));
        });
        if (!valid) throw new Error('Invalid runtime syntax.');
      } finally {
        await input.close();
      }
    } catch {
      throw new Error(
        `The cobrowser runtime script ${script} is invalid, so reinstall cobrowser and run setup again.`,
      );
    }
  }
}

function validExtensionManifest(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const manifest = value as Record<string, any>;
  const permissions = ['tabs', 'scripting', 'nativeMessaging', 'storage', 'alarms', 'webRequest'];
  const sameStrings = (values: unknown, expected: string[]) =>
    Array.isArray(values) &&
    values.length === expected.length &&
    new Set(values).size === values.length &&
    values.every((item) => typeof item === 'string' && expected.includes(item));
  return (
    manifest.manifest_version === 3 &&
    manifest.name === 'cobrowser' &&
    manifest.version === VERSION &&
    manifest.key === PUBLIC_KEY &&
    manifest.incognito === 'not_allowed' &&
    sameStrings(manifest.permissions, permissions) &&
    sameStrings(manifest.host_permissions, ['<all_urls>']) &&
    (manifest.optional_permissions === undefined ||
      sameStrings(manifest.optional_permissions, [])) &&
    (manifest.optional_host_permissions === undefined ||
      sameStrings(manifest.optional_host_permissions, [])) &&
    manifest.background?.service_worker === 'service-worker.js' &&
    Object.keys(manifest.background).every((key) => key === 'service_worker') &&
    manifest.action?.default_popup === 'popup.html' &&
    manifest.options_page === 'options.html'
  );
}

async function validateExtensionBuild(directory: string): Promise<void> {
  const scripts = ['service-worker.js', 'popup.js', 'options.js'];
  await validateBuildFiles(directory, ['manifest.json', ...scripts, 'popup.html', 'options.html']);
  try {
    const manifest = JSON.parse(await fsp.readFile(path.join(directory, 'manifest.json'), 'utf8'));
    if (!validExtensionManifest(manifest)) throw new Error('Invalid extension build.');
    // The generated bundles are classic scripts and need browser APIs only when executed.
    for (const script of scripts) {
      const filename = path.join(directory, script);
      new Script(await fsp.readFile(filename, 'utf8'), { filename });
    }
  } catch {
    throw new Error(
      'The cobrowser extension build is invalid; reinstall cobrowser and run setup again.',
    );
  }
}

async function sameDirectoryFiles(first: string, second: string): Promise<boolean> {
  try {
    const previous = await fsp.readdir(first, { withFileTypes: true });
    const current = await fsp.readdir(second, { withFileTypes: true });
    if (previous.length !== current.length) return false;
    const entries = new Map(previous.map((entry) => [entry.name, entry]));
    for (const entry of current) {
      const existing = entries.get(entry.name);
      if (!existing) return false;
      const left = path.join(first, entry.name);
      const right = path.join(second, entry.name);
      if (entry.isDirectory() && existing.isDirectory()) {
        if (!(await sameDirectoryFiles(left, right))) return false;
      } else if (entry.isFile() && existing.isFile()) {
        if (!(await fsp.readFile(left)).equals(await fsp.readFile(right))) return false;
      } else return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function resolveNativeHostDirectories(
  root: string,
  records: NativeHostRecord[],
): Promise<NativeHostRecord[]> {
  const directories = new Map<string, string>();
  const physicalRoot = await physicalPath(root);
  const lock = path.join(physicalRoot, SETUP_LOCK_NAME);
  const logs = path.join(physicalRoot, 'logs');
  const physicalLogs = await physicalPath(logs, 'directory').catch(() => logs);
  const readLogLock = path.join(physicalLogs, READ_LOG_LOCK_NAME);
  const run = path.join(physicalRoot, 'run');
  const physicalRun = await physicalPath(run, 'directory').catch(() => run);
  const sockets = new Set(records.map(({ browser }) => `${browser}.sock`));
  const resolved: NativeHostRecord[] = [];
  for (const { browser, directory } of records) {
    let physical: string;
    try {
      const existing = await fsp.stat(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (existing && !existing.isDirectory()) throw new Error('Not a directory.');
      physical = await physicalPath(directory);
    } catch {
      throw new Error(
        `Could not prepare the ${browser} native-host directory at ${directory}; choose a writable directory and run setup again.`,
      );
    }
    const foldedPath = physical.toLowerCase();
    if (relativeWithin(lock.toLowerCase(), foldedPath) !== undefined)
      throw new Error(
        `The ${browser} native-host directory overlaps the setup lock; choose a directory outside ${lock} and run setup again.`,
      );
    if (relativeWithin(readLogLock.toLowerCase(), foldedPath) !== undefined)
      throw new Error(
        `The ${browser} native-host directory overlaps the read log lock at ${readLogLock}, so run cobrowser setup --browser ${browser} with --native-hosts-dir pointing to another directory.`,
      );
    const runEntry = relativeWithin(physicalRun.toLowerCase(), foldedPath)?.split(path.sep, 1)[0];
    if (runEntry && sockets.has(runEntry))
      throw new Error(
        `The ${browser} native-host directory overlaps the helper socket at ${path.join(physicalRun, runEntry)}, so run cobrowser setup --browser ${browser} with --native-hosts-dir pointing to another directory.`,
      );
    const otherBrowser = directories.get(physical);
    if (otherBrowser)
      throw new Error(
        `The ${browser} and ${otherBrowser} native-host directories are the same; choose a separate directory for each browser and run setup again.`,
      );
    directories.set(physical, browser);
    const relative = relativeWithin(physicalRoot, physical);
    resolved.push({
      browser,
      directory: relative === undefined ? directory : path.join(root, relative),
    });
  }
  return resolved;
}

export async function setup(
  browsers: string[],
  options: { nativeHostsDir?: string } = {},
): Promise<string[]> {
  browsers = [...new Set(browsers.map((browser) => browser.trim().toLowerCase()))];
  if (!browsers.length) throw new Error('Choose at least one browser.');
  const invalid = browsers.filter((browser) => !isSimpleBrowserName(browser));
  if (invalid.length) throw new Error(`Use simple browser names: ${invalid.join(', ')}.`);
  if (options.nativeHostsDir && browsers.length !== 1)
    throw new Error('Use --native-hosts-dir with one browser.');
  const root = home();
  return withSetupLock(root, (physicalRoot) => installSetup(root, physicalRoot, browsers, options));
}

async function installSetup(
  requestedRoot: string,
  physicalRoot: string,
  browsers: string[],
  options: { nativeHostsDir?: string },
): Promise<string[]> {
  const savedHosts = nativeHostRecords(physicalRoot);
  const directories = new Map(savedHosts.map((record) => [record.browser, record.directory]));
  const unsupported = browsers.filter((browser) => !directories.has(browser));
  if (unsupported.length && !options.nativeHostsDir)
    throw Object.assign(
      new Error(`Use --native-hosts-dir to configure ${unsupported.join(', ')}.`),
      { code: 'BAD_REQUEST' },
    );
  if (process.platform !== 'darwin' && browsers.includes('arc'))
    throw new Error('Arc setup is supported only on macOS.');
  const nativeHostsDir = options.nativeHostsDir ? path.resolve(options.nativeHostsDir) : undefined;
  const requestedBrowsers = new Set(browsers);
  const configuredBrowsers = configuredNativeHostBrowsers(physicalRoot);
  for (const browser of browsers) configuredBrowsers.add(browser);
  // All configured browsers load the same extension folder, so their helpers must upgrade together.
  browsers = [
    ...new Set(
      [...browsers, ...configuredBrowsers].filter(
        (browser) =>
          (requestedBrowsers.has(browser) || directories.has(browser)) &&
          (browser !== 'arc' || process.platform === 'darwin'),
      ),
    ),
  ];
  const root = stableInstallRoot(requestedRoot, physicalRoot, browsers);
  if (!socketPathsFit(root, browsers))
    throw new Error(
      'The cobrowser home path is too long for a Unix socket. Set COBROWSER_HOME to a shorter path and try again.',
    );
  const runtimeRoot = path.join(root, 'runtime');
  const runtime = path.join(runtimeRoot, VERSION);
  const extension = path.join(root, 'extension');
  const plannedHosts = browsers.map((browser) => {
    const directory =
      nativeHostsDir && requestedBrowsers.has(browser) ? nativeHostsDir : directories.get(browser)!;
    const relative = relativeWithin(requestedRoot, directory);
    return { browser, directory: relative === undefined ? directory : path.join(root, relative) };
  });
  await validateSourceBuild(sourceDist());
  const nativeHosts = await resolveNativeHostDirectories(root, plannedHosts);
  const mergedNativeHosts = new Map(savedHosts.map((record) => [record.browser, record] as const));
  for (const record of nativeHosts) mergedNativeHosts.set(record.browser, record);
  const config = setupConfigPath(root);
  const transaction = new InstallTransaction(root, [
    { path: runtime, kind: 'directory' },
    { path: extension, kind: 'directory' },
    ...nativeHosts.flatMap(({ browser, directory }) => [
      { path: path.join(root, 'hosts', browser), kind: 'file' as const },
      { path: path.join(directory, 'cobrowser.json'), kind: 'file' as const },
    ]),
    // A retry needs the saved browser directories even if this setup is interrupted.
    { path: config, kind: 'file', keepUntilReplaced: true },
  ]);
  const messages: string[] = [];
  let reloadExtension = true;
  try {
    await transaction.prepare();
    const runtimeStaging = transaction.staged(runtime);
    try {
      await fsp.cp(sourceDist(), runtimeStaging, { recursive: true, force: true });
      await writeFileAtomic(
        path.join(runtimeStaging, 'package.json'),
        `${JSON.stringify({ private: true, type: 'module', version: VERSION })}\n`,
        0o600,
      );
      const sourceSkills = path.join(sourceDist(), '..', 'skills');
      if (fs.existsSync(sourceSkills))
        await fsp.cp(sourceSkills, path.join(runtimeStaging, 'skills'), {
          recursive: true,
          force: true,
        });
      await fsp.cp(path.join(runtimeStaging, 'extension'), transaction.staged(extension), {
        recursive: true,
        force: true,
      });
      for (const { browser, directory } of nativeHosts) {
        const launcher = path.join(root, 'hosts', browser);
        await writeFileAtomic(
          transaction.staged(launcher),
          launcherScript(runtime, browser),
          0o755,
        );
        await writeFileAtomic(
          transaction.staged(path.join(directory, 'cobrowser.json')),
          `${JSON.stringify(nativeHostManifest(launcher), null, 2)}\n`,
          0o644,
        );
      }
      await writeFileAtomic(
        transaction.staged(config),
        nativeHostConfig([...mergedNativeHosts.values()], configuredBrowsers),
        0o600,
      );
    } catch {
      throw new Error(
        'Could not prepare the cobrowser installation; check the source build and directory permissions, then run setup again.',
      );
    }
    await validateSourceBuild(runtimeStaging);
    await validateRuntimeScripts(runtimeStaging);
    await validateExtensionBuild(transaction.staged(extension));
    await resolveNativeHostDirectories(root, nativeHosts);
    // A helper restart can keep open options and popup tabs when the worker files match.
    reloadExtension = !(await sameDirectoryFiles(extension, transaction.staged(extension)));
    await transaction.commit();
  } finally {
    messages.push(...(await transaction.cleanup()));
  }
  await fsp.chmod(root, 0o700).catch(() => undefined);
  messages.unshift(`runtime installed at ${runtime}`);
  await installSkill(messages);
  for (const browser of browsers) messages.push(`${browser} native host installed`);
  if (await prepareRunDirectory(path.join(root, 'run'), messages)) {
    const revision = extensionBuildRevision(extension);
    for (const browser of browsers) {
      const status = !reloadExtension && revision ? await helperStatus(root, browser) : undefined;
      const needsReload =
        reloadExtension || !status?.connected || status.extensionRevision !== revision;
      const restart = await restartHelper(root, browser, needsReload);
      if (restart === 'requested') messages.push(`${browser} helper restart requested`);
      else if (restart === 'unconfirmed')
        messages.push(
          `Could not confirm the ${browser} helper restart, so run cobrowser doctor to check its status.`,
        );
    }
  }
  await registerMcp('claude', runtime, messages);
  await registerMcp('codex', runtime, messages);
  messages.push(
    `MCP config for other clients:\n${JSON.stringify(
      {
        mcpServers: {
          cobrowser: {
            command: process.execPath,
            args: [path.join(runtime, 'cli.js'), 'mcp'],
            env: { COBROWSER_HOME: root },
          },
        },
      },
      null,
      2,
    )}`,
  );
  if (process.platform === 'darwin' && (await copyToClipboard(extension)))
    messages.push(`extension path copied to the clipboard: ${extension}`);
  messages.push(
    `load the extension once from ${extension}: open the browser extensions page, turn on Developer mode, choose Load unpacked, paste the path, and pin cobrowser`,
  );
  return messages;
}

async function copyToClipboard(value: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = execFile('pbcopy', [], { timeout: 2_000 }, (error) => resolve(!error));
    child.once('error', () => resolve(false));
    child.stdin?.end(`${value}\n`);
  });
}

type RunDirectoryState = 'absent' | 'ready' | 'permissions' | 'invalid';

async function helperLogsAvailable(directory: string): Promise<boolean> {
  const entry = await fsp.lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!entry)
    return fsp.access(path.dirname(directory), fs.constants.W_OK | fs.constants.X_OK).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
  const stat = entry.isSymbolicLink() ? await fsp.stat(directory) : entry;
  const uid = process.geteuid?.();
  if (!stat.isDirectory() || (uid !== 0 && stat.uid !== uid)) return false;
  // The helper can chmod an owned directory when access fails with EACCES.
  return fsp.access(directory, fs.constants.W_OK).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code === 'EACCES',
  );
}

async function inspectRunDirectory(directory: string): Promise<RunDirectoryState> {
  const entry = await fsp.lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!entry) return 'absent';
  const linked = entry.isSymbolicLink();
  const stat = linked ? await fsp.stat(directory).catch(() => undefined) : entry;
  if (!stat?.isDirectory() || stat.uid !== process.geteuid?.()) return 'invalid';
  if ((stat.mode & 0o7777) === RUN_DIRECTORY_MODE) return 'ready';
  // An existing alias can be used when its target is already safe to use.
  return linked ? 'invalid' : 'permissions';
}

async function prepareRunDirectory(directory: string, messages: string[]): Promise<boolean> {
  try {
    const state = await inspectRunDirectory(directory);
    if (state === 'permissions') await fsp.chmod(directory, RUN_DIRECTORY_MODE);
    if (state !== 'invalid') return state !== 'absent';
  } catch {
    /* A failed inspection or repair also leaves restarts unavailable. */
  }
  messages.push(
    `Could not prepare the helper run directory at ${directory}, so check its ownership and permissions and run setup again.`,
  );
  return false;
}

type HelperRestart = 'offline' | 'requested' | 'unconfirmed';

async function restartHelper(
  root: string,
  browser: string,
  reloadExtension: boolean,
): Promise<HelperRestart> {
  const socketPath = path.join(root, 'run', `${browser}.sock`);
  if (!fs.existsSync(socketPath)) return 'offline';
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: HelperRestart) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const request = http.request(
      { socketPath, path: '/v1/restart', method: 'POST' },
      (response) => {
        response.resume();
        response.once('end', () =>
          finish(response.statusCode === 200 ? 'requested' : 'unconfirmed'),
        );
        response.once('aborted', () => finish('unconfirmed'));
        response.once('error', () => finish('unconfirmed'));
      },
    );
    timer = setTimeout(() => {
      finish('unconfirmed');
      request.destroy();
    }, 2_000);
    request.once('error', (error: NodeJS.ErrnoException) =>
      finish(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'offline' : 'unconfirmed'),
    );
    request.end(JSON.stringify({ reloadExtension }));
  });
}

async function helperStatus(
  root: string,
  browser: string,
): Promise<
  | {
      connected: boolean;
      version?: string;
      protocol?: number;
      extensionRevision?: string;
    }
  | undefined
> {
  const socketPath = path.join(root, 'run', `${browser}.sock`);
  if (!fs.existsSync(socketPath)) return undefined;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (
      value:
        | {
            connected: boolean;
            version?: string;
            protocol?: number;
            extensionRevision?: string;
          }
        | undefined,
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const request = http.request({ socketPath, path: '/v1/status', method: 'POST' }, (response) => {
      void readResponseBody(response, 1_000_000).then(
        (body) => {
          try {
            const parsed = JSON.parse(body.toString('utf8')) as {
              ok?: boolean;
              data?: {
                connected?: boolean;
                version?: unknown;
                protocol?: unknown;
                extensionRevision?: unknown;
              };
            };
            finish(
              parsed.ok && parsed.data
                ? {
                    connected: Boolean(parsed.data.connected),
                    version:
                      typeof parsed.data.version === 'string' ? parsed.data.version : undefined,
                    protocol:
                      typeof parsed.data.protocol === 'number' &&
                      Number.isSafeInteger(parsed.data.protocol)
                        ? parsed.data.protocol
                        : undefined,
                    extensionRevision:
                      typeof parsed.data.extensionRevision === 'string' &&
                      /^[a-f0-9]{64}$/.test(parsed.data.extensionRevision)
                        ? parsed.data.extensionRevision
                        : undefined,
                  }
                : undefined,
            );
          } catch {
            finish(undefined);
          }
        },
        () => finish(undefined),
      );
    });
    timer = setTimeout(() => {
      request.destroy();
      finish(undefined);
    }, 2_000);
    request.once('error', () => finish(undefined));
    request.end('{}');
  });
}

async function installSkill(messages: string[]) {
  const packagedSource = path.join(sourceDist(), '..', 'skills', 'cobrowser');
  const bundledSource = path.join(sourceDist(), 'skills', 'cobrowser');
  const source = fs.existsSync(packagedSource) ? packagedSource : bundledSource;
  if (!fs.existsSync(source)) return;
  const { canonical, claude, codex } = skillDirectories();
  const canonicalRoot = path.dirname(canonical);
  try {
    await fsp.mkdir(canonicalRoot, { recursive: true });
    let existing: fs.Stats | undefined;
    try {
      existing = await fsp.lstat(canonical);
    } catch {
      existing = undefined;
    }
    if (existing && !(await isManagedSkill(canonical, existing))) {
      messages.push(`left the existing skill at ${canonical}`);
    } else {
      const staging = path.join(canonicalRoot, `.cobrowser-staging-${VERSION}-${process.pid}`);
      await fsp.rm(staging, { recursive: true, force: true });
      try {
        await fsp.cp(source, staging, { recursive: true, force: true });
        if (isCobrowserSkill(path.join(staging, 'SKILL.md'))) {
          await writeFileAtomic(path.join(staging, SKILL_MARKER), SKILL_MARKER_CONTENT, 0o600);
          await replaceDirectory(staging, canonical);
          messages.push(`cobrowser skill installed in ${canonicalRoot}`);
        } else {
          messages.push(
            `The packaged cobrowser agent skill at ${source} is invalid, so reinstall cobrowser and run setup again.`,
          );
          if (!isCobrowserSkill(path.join(canonical, 'SKILL.md'))) return;
        }
      } finally {
        await fsp.rm(staging, { recursive: true, force: true });
      }
    }
  } catch {
    return;
  }
  for (const target of [claude, codex]) {
    const agentRoot = path.dirname(target);
    try {
      await fsp.mkdir(agentRoot, { recursive: true });
      let existing: fs.Stats | undefined;
      try {
        existing = await fsp.lstat(target);
      } catch {
        existing = undefined;
      }
      if (existing) {
        if (
          existing.isSymbolicLink() &&
          (await fsp.realpath(target).catch(() => undefined)) === canonical
        )
          messages.push(`cobrowser skill already linked in ${agentRoot}`);
        else messages.push(`left the existing skill at ${target}`);
        continue;
      }
      await fsp.symlink(canonical, target, 'dir');
      messages.push(`cobrowser skill linked in ${agentRoot}`);
    } catch {
      /* A missing agent home should not prevent browser setup. */
    }
  }
}

function skillDirectories() {
  const home = userHome();
  return {
    canonical: path.join(home, '.agents/skills/cobrowser'),
    claude: path.join(home, '.claude/skills/cobrowser'),
    codex: path.join(home, '.codex/skills/cobrowser'),
  };
}

async function isManagedSkill(directory: string, existing: fs.Stats): Promise<boolean> {
  return (
    existing.isDirectory() &&
    (await fsp.readFile(path.join(directory, SKILL_MARKER), 'utf8').catch(() => undefined)) ===
      SKILL_MARKER_CONTENT
  );
}

async function skillRepair(
  directory: string,
  kind: 'canonical' | 'claude',
  setupCommand: string,
): Promise<string> {
  const action = kind === 'canonical' ? 'install the agent skill' : 'link the Claude agent skill';
  const repair = `run ${setupCommand} to ${action}`;
  try {
    const existing = await fsp.lstat(directory);
    if (kind !== 'canonical' || !(await isManagedSkill(directory, existing)))
      return `fix move the existing skill at ${directory} aside, then ${repair}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      return `fix check access to the skill at ${directory}`;
  }
  return `fix ${repair}`;
}

async function registerMcp(command: AgentCommand, runtime: string, messages: string[]) {
  await updateAgentRegistration(command, runtime, messages);
}

export interface DoctorResult {
  ok: boolean;
  lines: string[];
}

async function doctorInstallRoot(requestedRoot: string): Promise<string> {
  const physicalRoot = await fsp.realpath(requestedRoot).catch(() => requestedRoot);
  const browsers = configuredNativeHostBrowsers(physicalRoot);
  const stableRoot = stableInstallRoot(requestedRoot, physicalRoot, browsers);
  let aliasRoot: string | undefined;
  for (const { browser, directory } of nativeHostRecords(physicalRoot)) {
    try {
      const manifest = JSON.parse(
        await fsp.readFile(path.join(directory, 'cobrowser.json'), 'utf8'),
      ) as { path?: unknown } | null;
      const launcher = manifest?.path;
      if (
        typeof launcher !== 'string' ||
        !path.isAbsolute(launcher) ||
        !isNativeHostManifest(manifest, launcher)
      )
        continue;
      const registeredRoot = path.dirname(path.dirname(launcher));
      if (launcher !== path.join(registeredRoot, 'hosts', browser)) continue;
      if (registeredRoot === stableRoot) return stableRoot;
      if (registeredRoot === requestedRoot) aliasRoot = requestedRoot;
      else if (
        !aliasRoot &&
        (await fsp.realpath(registeredRoot)) === physicalRoot &&
        (await fsp.realpath(launcher)) === path.join(physicalRoot, 'hosts', browser)
      )
        aliasRoot = registeredRoot;
    } catch {
      // Doctor reports missing and invalid manifests below.
    }
  }
  return aliasRoot ?? stableRoot;
}

function diagnoseNativeHosts(root: string, runtime: string) {
  const configured = configuredNativeHostBrowsers(root);
  const browsers: string[] = [];
  const lines: string[] = [];
  let ok = true;
  for (const { browser, directory } of nativeHostRecords(root)) {
    const manifest = path.join(directory, 'cobrowser.json');
    const launcher = path.join(root, 'hosts', browser);
    let belongsToRoot = configured.has(browser) || fs.existsSync(launcher);
    if (!fs.existsSync(manifest)) {
      if (!belongsToRoot) continue;
      browsers.push(browser);
      lines.push(
        `fix reinstall the ${browser} native host with cobrowser setup --browser ${browser}`,
      );
      ok = false;
      continue;
    }
    let valid = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as { path?: unknown } | null;
      belongsToRoot ||= parsed?.path === launcher;
      if (isNativeHostManifest(parsed, launcher) && fs.statSync(launcher).isFile()) {
        fs.accessSync(launcher, fs.constants.X_OK);
        const launcherSource = fs.readFileSync(launcher, 'utf8');
        const nodePath = launcherNodePath(launcherSource, runtime, browser);
        if (nodePath) {
          fs.accessSync(nodePath, fs.constants.X_OK);
          valid = fs.statSync(nodePath).isFile();
        }
      }
    } catch {
      valid = false;
    }
    if (!belongsToRoot) continue;
    browsers.push(browser);
    if (valid) lines.push(`ok ${browser} native host is installed`);
    else {
      lines.push(`fix recreate the ${browser} launcher with cobrowser setup --browser ${browser}`);
      ok = false;
    }
  }
  if (!browsers.length) {
    lines.push('fix run cobrowser setup --browser <browser> to install a native host');
    ok = false;
  }
  return { ok, lines, browsers };
}

export async function doctor(): Promise<DoctorResult> {
  const lines: string[] = [];
  let ok = true;
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor >= 20) lines.push(`ok Node ${process.versions.node}`);
  else {
    lines.push(`fix Node 20 or newer is required, found ${process.versions.node}`);
    ok = false;
  }
  const root = await doctorInstallRoot(home());
  const runtime = path.join(root, 'runtime', VERSION);
  const nativeHosts = diagnoseNativeHosts(root, runtime);
  const repairBrowsers = nativeHosts.browsers
    .filter((browser) => browser !== 'arc' || process.platform === 'darwin')
    .sort();
  const setupCommand = `cobrowser setup --browser ${repairBrowsers.join(',') || '<browser>'}`;
  let runtimeReady = false;
  try {
    await validateBuildFiles(runtime, ['package.json']);
    await validateSourceBuild(runtime);
    await validateRuntimeScripts(runtime);
    const metadata = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8'));
    runtimeReady = metadata?.type === 'module' && metadata.version === VERSION;
  } catch {
    runtimeReady = false;
  }
  if (runtimeReady) lines.push(`ok runtime ${VERSION} is installed`);
  else {
    lines.push(`fix run ${setupCommand} to install runtime ${VERSION}`);
    ok = false;
  }
  lines.push(...nativeHosts.lines);
  if (!nativeHosts.ok) ok = false;
  const extension = path.join(root, 'extension', 'manifest.json');
  let extensionReady = false;
  try {
    await validateExtensionBuild(path.dirname(extension));
    extensionReady = true;
  } catch {
    extensionReady = false;
  }
  let extensionVersion: string | undefined;
  let extensionKey: string | undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(extension, 'utf8')) as {
      version?: string;
      key?: string;
    };
    extensionVersion = parsed.version;
    extensionKey = parsed.key;
  } catch {
    extensionVersion = undefined;
    extensionKey = undefined;
  }
  if (extensionReady) lines.push(`ok extension build is present at ${path.dirname(extension)}`);
  else if (extensionVersion && extensionVersion !== VERSION) {
    lines.push(`fix run ${setupCommand} to update the extension to version ${VERSION}`);
    ok = false;
  } else if (extensionKey && extensionKey !== PUBLIC_KEY) {
    lines.push(`fix run ${setupCommand} and reload the extension with its stable key`);
    ok = false;
  } else {
    lines.push(`fix run ${setupCommand} to restore the extension files`);
    ok = false;
  }
  const { canonical, claude } = skillDirectories();
  if (!isCobrowserSkill(path.join(canonical, 'SKILL.md'))) {
    lines.push(await skillRepair(canonical, 'canonical', setupCommand));
    ok = false;
  } else {
    lines.push('ok cobrowser agent skill is installed');
    if (!isCobrowserSkill(path.join(claude, 'SKILL.md'))) {
      lines.push(await skillRepair(claude, 'claude', setupCommand));
      ok = false;
    }
  }
  if (!(await inspectAgentRegistration('claude', runtime, setupCommand, lines))) ok = false;
  if (!(await inspectAgentRegistration('codex', runtime, setupCommand, lines))) ok = false;
  const logs = path.join(root, 'logs');
  const logsAvailable = await helperLogsAvailable(logs).catch(() => false);
  if (!logsAvailable) {
    lines.push(`fix restore a directory you own at ${logs} so browser helpers can start`);
    ok = false;
  }
  const installedRevision = extensionReady
    ? extensionBuildRevision(path.dirname(extension))
    : undefined;
  const run = path.join(root, 'run');
  try {
    const state = await inspectRunDirectory(run);
    if (state === 'invalid') {
      lines.push(`fix use a directory you own with permissions 700 at ${run} for browser helpers`);
      return { ok: false, lines };
    }
    if (state === 'permissions') {
      lines.push(`fix run ${setupCommand} to restore the helper run directory permissions to 700`);
      return { ok: false, lines };
    }
    const sockets =
      state === 'absent'
        ? []
        : (await fsp.readdir(run)).filter(
            (file) => file.endsWith('.sock') && isSimpleBrowserName(file.slice(0, -5)),
          );
    if (!sockets.length) {
      if (logsAvailable) lines.push('info no helper is running, open a configured browser');
    } else {
      for (const socket of sockets) {
        const browser = socket.slice(0, -5);
        const socketPath = path.join(run, socket);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(socketPath);
        } catch {
          lines.push(`fix ${browser} helper socket could not be inspected`);
          ok = false;
          continue;
        }
        if (!stat.isSocket()) {
          lines.push(
            `fix move the entry at ${socketPath} aside so the ${browser} helper can create its socket`,
          );
          ok = false;
          continue;
        }
        if ((stat.mode & 0o777) !== 0o600) {
          lines.push(`fix restrict ${browser} socket permissions to 600`);
          ok = false;
        }
        const status = await helperStatus(root, browser);
        if (!status) {
          lines.push(`fix ${browser} helper did not answer a status check`);
          ok = false;
        } else if (status.version !== VERSION || status.protocol !== PROTOCOL_VERSION) {
          lines.push(
            `fix run cobrowser setup --browser ${browser} to update the ${browser} helper`,
          );
          ok = false;
        } else if (
          installedRevision &&
          status.extensionRevision &&
          installedRevision !== status.extensionRevision
        ) {
          lines.push(`fix run cobrowser setup --browser ${browser} to reload the stale extension`);
          ok = false;
        } else if (!status.connected) {
          lines.push(`fix open ${browser} and check the extension connection in its popup`);
          ok = false;
        } else lines.push(`ok ${browser} helper and extension are connected`);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (logsAvailable) lines.push('info no helper is running, open a configured browser');
    } else {
      lines.push(`fix check access to the helper run directory at ${run}`);
      ok = false;
    }
  }
  return { ok, lines };
}
