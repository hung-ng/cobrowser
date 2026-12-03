import fsp from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { CobrowserClient, browserStatuses } from './client.js';
import {
  MAX_CHARS,
  MAX_SCREENSHOT_CHARS,
  MIN_SOCKET_CHARS,
  normalizeErrorCode,
  VERSION,
} from './shared/constants.js';
import { hasFlag, parseMaxChars, splitCommandArgs, takeFlag } from './shared/command.js';
import { capContinuationText, capResponse, capText } from './shared/paging.js';
import { parseDuration } from './shared/duration.js';
import { redactEmbeddedUrls } from './shared/url.js';
import { runMcp } from './mcp.js';
import { isSectionNumber } from './shared/sections.js';
import {
  detectBrowsers,
  doctor,
  isSimpleBrowserName,
  setup,
  SUPPORTED_BROWSERS,
  type DoctorResult,
} from './setup.js';

let jsonRequested = false;
let jsonMaxChars = MAX_CHARS;

function ensureNoArgs(args: string[]) {
  if (args.length)
    throw Object.assign(new Error(`Unknown argument: ${args[0]}.`), { code: 'BAD_REQUEST' });
}
function takeJsonString(args: string[], name: string): string | undefined {
  const value = takeFlag(args, name);
  if (value === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    /* Report the same error for malformed JSON and other types. */
  }
  if (typeof parsed !== 'string')
    throw Object.assign(new Error(`Use ${name} with a JSON string.`), { code: 'BAD_REQUEST' });
  return parsed;
}
function minimalJson(maxChars: number, array = false, ok?: boolean): string {
  const status = ok === undefined ? '' : JSON.stringify({ ok });
  if (status && status.length <= maxChars) return status;
  const empty = array ? '[]' : '{}';
  return empty.length <= maxChars ? empty : '0';
}

function capCliResponseText(text: string, budget: number, maxChars: number): string {
  // The helper turns generated continuations into retry advice at its minimum cap.
  return maxChars < MIN_SOCKET_CHARS
    ? capText(text, budget).text
    : capContinuationText(text, budget);
}

function jsonOutput(result: any, maxChars: number): string {
  const full = JSON.stringify(result, null, 2);
  if (full.length <= maxChars) return full;
  const compactFull = JSON.stringify(result);
  if (compactFull.length <= maxChars) return compactFull;
  if (result?.data !== undefined) {
    const withoutData = { ...result };
    delete withoutData.data;
    const pretty = JSON.stringify(withoutData, null, 2);
    if (pretty.length <= maxChars) return pretty;
    const compact = JSON.stringify(withoutData);
    if (compact.length <= maxChars) return compact;
    result = withoutData;
  }
  const text = typeof result?.text === 'string' ? result.text : '';
  if (!text) {
    return maxChars < 2 ? '0' : JSON.stringify(capResponse(result, maxChars));
  }
  let low = 0;
  let high = text.length;
  let best = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = JSON.stringify(
      { ...result, text: capCliResponseText(text, middle, maxChars) },
      null,
      2,
    );
    if (candidate.length <= maxChars) {
      best = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  return best || minimalJson(maxChars, false, Boolean(result?.ok));
}

function boundedJson(value: unknown, maxChars: number): string {
  const stringify = (candidate: unknown) => {
    const pretty = JSON.stringify(candidate, null, 2);
    return pretty.length <= maxChars ? pretty : JSON.stringify(candidate);
  };
  const full = stringify(value);
  if (full.length <= maxChars) return full;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      const candidate = [...items, item];
      if (JSON.stringify(candidate).length > maxChars) break;
      items.push(item);
    }
    const empty = stringify(items);
    return empty.length <= maxChars ? empty : minimalJson(maxChars, true);
  }
  if (value && typeof value === 'object') {
    const reduced = { ...(value as Record<string, unknown>) };
    for (const [key, item] of Object.entries(reduced)) {
      if (!Array.isArray(item)) continue;
      const kept: unknown[] = [];
      for (const entry of item) {
        const candidate = { ...reduced, [key]: [...kept, entry] };
        if (JSON.stringify(candidate).length > maxChars) break;
        kept.push(entry);
      }
      reduced[key] = kept;
    }
    const formatted = stringify(reduced);
    if (formatted.length <= maxChars) return formatted;
    for (const key of Object.keys(reduced).reverse()) {
      delete reduced[key];
      const output = stringify(reduced);
      if (output.length <= maxChars) return output;
    }
    return stringify({}).length <= maxChars
      ? stringify({})
      : minimalJson(
          maxChars,
          false,
          typeof (value as { ok?: unknown }).ok === 'boolean'
            ? (value as { ok: boolean }).ok
            : undefined,
        );
  }
  const empty = stringify(null);
  return empty.length <= maxChars ? empty : '0';
}

function doctorLines(result: DoctorResult, json: boolean, maxChars: number): string[] {
  const fits = (lines: string[]) =>
    (json ? JSON.stringify({ ...result, lines }).length : lines.join('\n').length) <= maxChars;
  if (result.ok || fits(result.lines)) return result.lines;

  const isRepair = (line: string) => line.startsWith('fix ');
  const repairs = result.lines.filter(isRepair);
  const kept: string[] = [];
  for (const line of repairs) if (fits([...kept, line])) kept.push(line);
  if (!kept.length) return result.lines;

  for (const line of result.lines) if (!isRepair(line) && fits([...kept, line])) kept.push(line);
  return kept;
}

function safeTerminalText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\r\u000e-\u001f\u007f]/g, ' ');
}

function writeBoundedText(value: string, maxChars: number) {
  const output = capText(safeTerminalText(value), maxChars).text;
  process.stdout.write(output.length < maxChars ? `${output}\n` : output);
}

function print(result: any, json: boolean, maxChars = MAX_CHARS) {
  if (json) {
    const output = jsonOutput(result, maxChars);
    process.stdout.write(output.length < maxChars ? `${output}\n` : output);
    if (!result.ok) process.exitCode = 1;
  } else if (result.ok) {
    const output = capCliResponseText(safeTerminalText(result.text || ''), maxChars, maxChars);
    process.stdout.write(output.length < maxChars ? `${output}\n` : output);
  } else
    throw Object.assign(new Error(result.error?.message || 'The request failed. Try again.'), {
      code: result.error?.code,
    });
}

const USAGE = `cobrowser tabs [options]
cobrowser read <id...> [options]
cobrowser find <id> "text"
cobrowser query <id> "selector" [--html] [--limit N] [--offset N]
cobrowser selection [id]
cobrowser screenshot [--out path]
cobrowser log [--limit N]
cobrowser browsers
cobrowser setup [--browser name[,name...]] [--native-hosts-dir dir]
cobrowser doctor
cobrowser mcp

Global options: --browser name, --json, --max-chars N, --help, --version
Use -- before positional arguments that start with --.
`;

async function main() {
  const { args: commandArgs, literal } = splitCommandArgs(process.argv.slice(2));
  const args = commandArgs.filter((arg) => arg !== '--json');
  const json = args.length !== commandArgs.length;
  jsonRequested = json;
  const help = hasFlag(args, '--help');
  const version = hasFlag(args, '--version');
  const maxChars = takeFlag(args, '--max-chars');
  const maxCharsValue = maxChars === undefined ? undefined : parseMaxChars(maxChars);
  const outputMaxChars = maxCharsValue ?? MAX_CHARS;
  jsonMaxChars = maxCharsValue ?? MAX_CHARS;
  const browser = takeFlag(args, '--browser');
  const command = args.shift() ?? literal.shift();
  if (literal.length && !['read', 'find', 'query', 'selection'].includes(command || ''))
    throw Object.assign(new Error(`Unknown argument: ${literal[0]}.`), { code: 'BAD_REQUEST' });
  if (help) {
    writeBoundedText(USAGE, outputMaxChars);
    return;
  }
  if (version) {
    writeBoundedText(VERSION, outputMaxChars);
    return;
  }
  if (!command || command === 'help' || command === '--help') {
    writeBoundedText(USAGE, outputMaxChars);
    return;
  }
  if (command === 'version' || command === '--version') {
    writeBoundedText(VERSION, outputMaxChars);
    return;
  }
  if (command === 'browsers') {
    ensureNoArgs(args);
    const result = await browserStatuses();
    if (json) {
      const output = boundedJson(result, maxCharsValue ?? MAX_CHARS);
      process.stdout.write(output.length < (maxCharsValue ?? MAX_CHARS) ? `${output}\n` : output);
    } else if (!result.length)
      writeBoundedText(
        'No browser helpers are configured. Run cobrowser setup.',
        maxCharsValue ?? MAX_CHARS,
      );
    else
      writeBoundedText(
        result
          .map(
            (item) =>
              `${item.browser}\t${item.running ? 'running' : 'offline'}${item.connected === undefined ? '' : `\t${item.connected ? 'connected' : 'extension offline'}`}`,
          )
          .join('\n'),
        maxCharsValue ?? MAX_CHARS,
      );
    return;
  }
  if (command === 'mcp') {
    ensureNoArgs(args);
    await runMcp(browser);
    return;
  }
  if (command === 'setup') {
    const requested = browser || takeFlag(args, '--browser');
    const nativeHostsDir = takeFlag(args, '--native-hosts-dir');
    ensureNoArgs(args);
    const requestedNames = requested
      ? [
          ...new Set(
            requested
              .split(',')
              .map((name) => name.trim().toLowerCase())
              .filter(Boolean),
          ),
        ]
      : detectBrowsers();
    const invalid = requestedNames.filter((name) => !isSimpleBrowserName(name));
    if (invalid.length)
      throw Object.assign(new Error(`Use simple browser names: ${invalid.join(', ')}.`), {
        code: 'BAD_REQUEST',
      });
    if (nativeHostsDir && requestedNames.length !== 1)
      throw Object.assign(new Error('Use --native-hosts-dir with one browser.'), {
        code: 'BAD_REQUEST',
      });
    if (!requestedNames.length)
      throw Object.assign(new Error(`Use a supported browser: ${SUPPORTED_BROWSERS.join(', ')}.`), {
        code: 'BAD_REQUEST',
      });
    const lines = await setup(requestedNames, { nativeHostsDir });
    if (json) {
      const output = boundedJson({ ok: true, lines }, maxCharsValue ?? MAX_CHARS);
      process.stdout.write(output.length < (maxCharsValue ?? MAX_CHARS) ? `${output}\n` : output);
    } else writeBoundedText(lines.join('\n'), maxCharsValue ?? MAX_CHARS);
    return;
  }
  if (command === 'doctor') {
    ensureNoArgs(args);
    const result = await doctor();
    const lines = doctorLines(result, json, outputMaxChars);
    if (json) {
      const output = boundedJson({ ...result, lines }, outputMaxChars);
      process.stdout.write(output.length < outputMaxChars ? `${output}\n` : output);
    } else writeBoundedText(lines.join('\n'), outputMaxChars);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'tabs') {
    const body: Record<string, unknown> = json ? {} : { textOnly: true };
    body.match = takeFlag(args, '--match');
    const since = takeFlag(args, '--since');
    if (since) {
      validateDuration(since);
      body.since = since;
    }
    const window = takeFlag(args, '--window');
    if (window) {
      if (window !== 'front' && (!Number.isSafeInteger(Number(window)) || Number(window) < 0))
        throw Object.assign(new Error('Use --window front or a numeric window id.'), {
          code: 'BAD_REQUEST',
        });
      body.window = window === 'front' ? 'front' : Number(window);
    }
    if (hasFlag(args, '--active')) body.active = true;
    const limit = takeFlag(args, '--limit');
    if (limit !== undefined) body.limit = parseIntegerFlag(limit, '--limit');
    const offset = takeFlag(args, '--offset');
    if (offset !== undefined) body.offset = parseIntegerFlag(offset, '--offset', 0);
    if (maxCharsValue !== undefined) body.maxChars = Math.max(MIN_SOCKET_CHARS, maxCharsValue);
    ensureNoArgs(args);
    print(
      await new CobrowserClient({ browser }).request('tabs', body),
      json,
      maxCharsValue ?? MAX_CHARS,
    );
    return;
  }
  if (command === 'read') {
    const ids: number[] = [];
    while (args.length && !args[0].startsWith('-')) ids.push(Number(args.shift()));
    ids.push(...literal.map(Number));
    if (!ids.length || ids.some((id) => !Number.isSafeInteger(id)))
      throw Object.assign(new Error('Usage: cobrowser read <id>.'), { code: 'BAD_REQUEST' });
    const body: Record<string, unknown> = ids.length === 1 ? { id: ids[0] } : { ids };
    const section = takeFlag(args, '--section');
    if (section !== undefined) {
      if (!isSectionNumber(section))
        throw Object.assign(new Error('Use a non-negative section number.'), {
          code: 'BAD_REQUEST',
        });
      body.section = section;
    }
    const page = takeFlag(args, '--page');
    if (page) body.page = parseIntegerFlag(page, '--page');
    const pageSize = takeFlag(args, '--page-size');
    if (pageSize !== undefined) body.pageSize = parseIntegerFlag(pageSize, '--page-size');
    if (hasFlag(args, '--full')) body.full = true;
    if (hasFlag(args, '--links')) body.links = true;
    if (maxCharsValue !== undefined) body.maxChars = Math.max(MIN_SOCKET_CHARS, maxCharsValue);
    ensureNoArgs(args);
    print(
      await new CobrowserClient({ browser }).request('read', body),
      json,
      maxCharsValue ?? MAX_CHARS,
    );
    return;
  }
  if (command === 'find') {
    const jsonQuery = takeJsonString(args, '--query-json');
    const id = Number(args.shift() ?? literal.shift());
    const unknown = args.find((value) => value.startsWith('--'));
    if (unknown)
      throw Object.assign(new Error(`Unknown argument: ${unknown}.`), { code: 'BAD_REQUEST' });
    const words = [...args, ...literal];
    if (jsonQuery !== undefined) ensureNoArgs(words);
    const query = (jsonQuery ?? words.join(' ')).trim();
    if (!Number.isSafeInteger(id) || !query)
      throw Object.assign(new Error('Usage: cobrowser find <id> "text".'), { code: 'BAD_REQUEST' });
    const body: Record<string, unknown> = { id, query };
    if (maxCharsValue !== undefined) body.maxChars = Math.max(MIN_SOCKET_CHARS, maxCharsValue);
    print(
      await new CobrowserClient({ browser }).request('find', body),
      json,
      maxCharsValue ?? MAX_CHARS,
    );
    return;
  }
  if (command === 'query') {
    const html = hasFlag(args, '--html');
    const offset = takeFlag(args, '--offset');
    const limit = takeFlag(args, '--limit');
    const jsonSelector = takeJsonString(args, '--selector-json');
    const id = Number(args.shift() ?? literal.shift());
    const selector = jsonSelector ?? args.shift() ?? literal.shift();
    if (!Number.isSafeInteger(id) || !selector)
      throw Object.assign(new Error('Usage: cobrowser query <id> "css selector".'), {
        code: 'BAD_REQUEST',
      });
    const body: Record<string, unknown> = { id, selector };
    if (!json) body.textOnly = true;
    if (html) body.html = true;
    if (offset !== undefined) body.offset = parseIntegerFlag(offset, '--offset', 0);
    if (limit !== undefined) body.limit = parseIntegerFlag(limit, '--limit');
    if (maxCharsValue !== undefined) body.maxChars = Math.max(MIN_SOCKET_CHARS, maxCharsValue);
    ensureNoArgs([...args, ...literal]);
    print(
      await new CobrowserClient({ browser }).request('query', body),
      json,
      maxCharsValue ?? MAX_CHARS,
    );
    return;
  }
  if (command === 'selection') {
    const idText = args.length
      ? args[0].startsWith('-')
        ? undefined
        : args.shift()
      : literal.shift();
    const body: Record<string, unknown> = {};
    if (idText !== undefined) {
      const id = Number(idText);
      if (!Number.isSafeInteger(id))
        throw Object.assign(new Error('Usage: cobrowser selection [id].'), { code: 'BAD_REQUEST' });
      body.id = id;
    }
    if (maxCharsValue !== undefined) body.maxChars = Math.max(MIN_SOCKET_CHARS, maxCharsValue);
    ensureNoArgs([...args, ...literal]);
    print(
      await new CobrowserClient({ browser }).request('selection', body),
      json,
      maxCharsValue ?? MAX_CHARS,
    );
    return;
  }
  if (command === 'screenshot') {
    const windowId = takeFlag(args, '--window');
    const out = takeFlag(args, '--out');
    const body: Record<string, unknown> = {};
    if (windowId !== undefined) {
      body.windowId = parseIntegerFlag(windowId, '--window', 0);
    }
    body.maxChars = MAX_SCREENSHOT_CHARS;
    ensureNoArgs(args);
    const target = out || path.join(os.tmpdir(), `cobrowser-${randomUUID()}.png`);
    const saved = { ok: true, text: target };
    if (!json && safeTerminalText(target) !== target)
      throw Object.assign(new Error('Use --json to return the screenshot path.'), {
        code: 'BAD_REQUEST',
      });
    const requiredCap = json ? JSON.stringify(saved).length : target.length;
    if (requiredCap > outputMaxChars) {
      const code = 'BAD_REQUEST';
      const hint = `--max-chars ${requiredCap}`;
      const hintLength = json
        ? JSON.stringify({ ok: false, error: { code, message: hint } }).length
        : `${code}: ${hint}`.length;
      const message =
        hintLength <= outputMaxChars
          ? `${hint} is needed to return the screenshot path.`
          : 'The screenshot path exceeds the character cap.';
      throw Object.assign(new Error(message), { code });
    }
    const result = await new CobrowserClient({ browser }).request('screenshot', body);
    if (!result.ok) return print(result, json, outputMaxChars);
    const dataUrl = result.data?.dataUrl;
    const match = typeof dataUrl === 'string' && /^data:image\/png;base64,(.+)$/.exec(dataUrl);
    if (!match)
      throw Object.assign(new Error('The browser returned no PNG screenshot.'), {
        code: 'UNREADABLE',
      });
    try {
      await fsp.writeFile(target, Buffer.from(match[1], 'base64'));
      await fsp.chmod(target, 0o600);
    } catch {
      throw Object.assign(new Error(`The screenshot could not be saved to ${target}.`), {
        code: 'BAD_REQUEST',
      });
    }
    if (json) {
      print(
        {
          ...saved,
          data: {
            path: target,
            windowId: result.data.windowId,
            tabId: result.data.tabId,
            title: result.data.title,
          },
        },
        true,
        outputMaxChars,
      );
      return;
    }
    writeBoundedText(target, outputMaxChars);
    return;
  }
  if (command === 'log') {
    const limit = takeFlag(args, '--limit');
    const body: Record<string, unknown> = {};
    if (limit !== undefined) body.limit = parseIntegerFlag(limit, '--limit');
    if (maxCharsValue !== undefined) body.maxChars = Math.max(MIN_SOCKET_CHARS, maxCharsValue);
    ensureNoArgs(args);
    print(
      await new CobrowserClient({ browser }).request('log', body),
      json,
      maxCharsValue ?? MAX_CHARS,
    );
    return;
  }
  throw Object.assign(
    new Error(
      'Usage: cobrowser tabs, read, find, query, selection, screenshot, log, browsers, setup, doctor, or mcp.',
    ),
    { code: 'BAD_REQUEST' },
  );
}
function validateDuration(value: string): void {
  try {
    parseDuration(value);
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      code: 'BAD_REQUEST',
    });
  }
}
function parseIntegerFlag(value: string, name: string, minimum = 1): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < minimum)
    throw Object.assign(new Error(`Use a whole number of at least ${minimum} for ${name}.`), {
      code: 'BAD_REQUEST',
    });
  return result;
}
main().catch((error: any) => {
  const code = normalizeErrorCode(error?.code);
  const message = redactEmbeddedUrls(
    String(error?.message || 'The command failed.')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ).slice(0, 500);
  if (jsonRequested) {
    const output = jsonOutput({ ok: false, error: { code, message } }, jsonMaxChars);
    process.stdout.write(output.length < jsonMaxChars ? `${output}\n` : output);
  } else {
    const output = capText(`${code}: ${message}`, jsonMaxChars).text;
    process.stderr.write(output.length < jsonMaxChars ? `${output}\n` : output);
  }
  process.exitCode = 1;
});
