import { test, expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = path.resolve(import.meta.dirname, '../../dist/cli.js');
const env = { ...process.env, FORCE_COLOR: undefined, NO_COLOR: undefined };

const isolatedEnv = (home: string) => ({
  ...env,
  HOME: home,
  CLAUDE_CONFIG_DIR: home,
  CODEX_HOME: home,
  COBROWSER_HOME: home,
  CHROME_CONFIG_HOME: home,
  XDG_CONFIG_HOME: home,
  PATH: '',
});

test('uses compact JSON when it fits more complete browser rows and doctor lines', async () => {
  const home = await mkdtemp('/tmp/cb-cli-json-');
  const fixtureEnv = isolatedEnv(home);
  try {
    const browsers = ['arc', 'brave'];
    await writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({ configuredBrowsers: browsers }),
    );
    const all = browsers.map((browser) => ({ browser, running: false }));
    const first = all.slice(0, 1);
    for (const expected of [all, first]) {
      const cap = JSON.stringify(expected).length;
      const { stdout } = await exec(
        process.execPath,
        [cli, 'browsers', '--json', '--max-chars', String(cap)],
        { env: fixtureEnv },
      );
      expect(stdout.length).toBeLessThanOrEqual(cap);
      expect(JSON.parse(stdout)).toEqual(expected);
    }
    const pretty = JSON.stringify(first, null, 2);
    const { stdout } = await exec(
      process.execPath,
      [cli, 'browsers', '--json', '--max-chars', String(pretty.length)],
      { env: fixtureEnv },
    );
    expect(stdout).toBe(pretty);

    const doctor = (...args: string[]) =>
      exec(process.execPath, [cli, 'doctor', '--json', ...args], { env: fixtureEnv }).catch(
        (error) => error,
      );
    const uncapped = await doctor();
    expect(uncapped.code).toBe(1);
    const report = JSON.parse(uncapped.stdout) as { ok: boolean; lines: string[] };
    expect(report.lines.length).toBeGreaterThan(1);
    for (const expected of [report, { ...report, lines: report.lines.slice(0, 1) }]) {
      const cap = JSON.stringify(expected).length;
      const capped = await doctor('--max-chars', String(cap));
      expect(capped.code).toBe(1);
      expect(capped.stdout.length).toBeLessThanOrEqual(cap);
      expect(JSON.parse(capped.stdout)).toEqual(expected);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('keeps an actionable doctor repair when the full report exceeds the cap', async () => {
  const home = await mkdtemp('/tmp/cb-cli-doctor-');
  const fixtureEnv = isolatedEnv(home);
  try {
    await exec(
      process.execPath,
      [cli, 'setup', '--browser', 'fixture', '--native-hosts-dir', path.join(home, 'native')],
      { env: fixtureEnv },
    );
    const run = path.join(home, 'run');
    await mkdir(run, { recursive: true });
    await chmod(run, 0o755);
    const doctor = (...args: string[]) =>
      exec(process.execPath, [cli, 'doctor', ...args], { env: fixtureEnv }).catch((error) => error);
    const repair =
      'fix run cobrowser setup --browser fixture to restore the helper run directory permissions to 700';
    const full = await doctor('--json');
    expect(full.code).toBe(1);
    const report = JSON.parse(full.stdout);
    expect(report.ok).toBe(false);
    expect(report.lines[0]).toMatch(/^ok Node /);
    expect(report.lines.at(-1)).toBe(repair);

    const plain = await doctor('--max-chars', String(repair.length));
    expect(plain.code).toBe(1);
    expect.soft(plain.stdout).toBe(repair);
    const expected = { ok: false, lines: [repair] };
    const json = await doctor('--json', '--max-chars', String(JSON.stringify(expected).length));
    expect(json.code).toBe(1);
    expect.soft(json.stdout).toBe(JSON.stringify(expected));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('caps early argument errors regardless of global option order', async () => {
  for (const cap of [1, 10, 64]) {
    for (const json of [false, true]) {
      for (const browserFirst of [false, true]) {
        const args = browserFirst
          ? ['tabs', '--browser', '--max-chars', String(cap)]
          : ['tabs', '--max-chars', String(cap), '--browser'];
        if (json) args.push('--json');
        const failure = await exec(process.execPath, [cli, ...args], { env }).catch(
          (error) => error,
        );
        expect(failure.code).toBe(1);
        const output = json ? failure.stdout : failure.stderr;
        expect(output.length).toBeGreaterThan(0);
        expect(output.length).toBeLessThanOrEqual(cap);
        expect(json ? failure.stderr : failure.stdout).toBe('');
        if (json) {
          const value = JSON.parse(output);
          if (value && typeof value === 'object' && 'ok' in value) expect(value.ok).toBe(false);
          if (cap >= 64) expect(value.error.code).toBe('BAD_REQUEST');
        }
      }
    }
  }
});

test('keeps actionable argument diagnostics when capacity permits', async () => {
  for (const json of [false, true]) {
    const args = ['tabs', '--browser', '--max-chars', '200'];
    if (json) args.push('--json');
    const failure = await exec(process.execPath, [cli, ...args], { env }).catch((error) => error);
    expect(failure.code).toBe(1);
    const output = json ? failure.stdout : failure.stderr;
    expect(output.length).toBeLessThanOrEqual(200);
    if (json)
      expect(JSON.parse(output)).toMatchObject({
        ok: false,
        error: { code: 'BAD_REQUEST', message: 'Use --browser with a value.' },
      });
    else expect(output).toContain('BAD_REQUEST: Use --browser with a value.');
  }
});

test('keeps the relevant option in a capped JSON diagnostic', async () => {
  const cap = 75;
  const failure = await exec(
    process.execPath,
    [cli, 'tabs', '--browser', '--max-chars', String(cap), '--json'],
    { env },
  ).catch((error) => error);
  expect(failure.code).toBe(1);
  expect(failure.stdout.length).toBeLessThanOrEqual(cap);
  expect(JSON.parse(failure.stdout)).toMatchObject({
    ok: false,
    error: { code: 'BAD_REQUEST', message: expect.stringContaining('Use --browser') },
  });
});

test('fits a whole Unicode character in a capped JSON diagnostic', async () => {
  const cap = 78;
  const failure = await exec(
    process.execPath,
    [cli, 'tabs', '--max-chars', String(cap), '--json', '--🦆xxx'],
    { env },
  ).catch((error) => error);
  expect(failure.code).toBe(1);
  expect(failure.stdout.length).toBeLessThanOrEqual(cap);
  expect(JSON.parse(failure.stdout)).toMatchObject({
    ok: false,
    error: { code: 'BAD_REQUEST', message: 'Unknown argument: --🦆' },
  });
});
