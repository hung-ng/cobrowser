type TextSize = (text: string) => number;
const characterCount: TextSize = (text) => text.length;

export const jsonTextSize: TextSize = (text) => JSON.stringify(text).length - 2;

export function remainingReadSuffix(
  remaining: string,
  next: string | undefined,
  availableChars: number,
): string | undefined {
  if (remaining === next) return '';
  const suffix = `\n\n${next ? 'also' : 'next'}: ${remaining}`;
  return jsonTextSize(suffix) <= availableChars ? suffix : undefined;
}

function boundedPrefix(text: string, limit: number, size: TextSize): string {
  let length = 0;
  let used = 0;
  for (const character of text) {
    const cost = size(character);
    if (used + cost > limit) break;
    used += cost;
    length += character.length;
  }
  return text.slice(0, length);
}

export function splitPages(text: string, maxChars: number, size = characterCount): string[] {
  const limit = Number.isFinite(maxChars) && maxChars >= 1 ? Math.floor(maxChars) : 1;
  if (size(text) <= limit) return [text];
  const pages: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let part =
      boundedPrefix(text.slice(offset), limit, size) ||
      String.fromCodePoint(text.codePointAt(offset)!);
    if (offset + part.length < text.length) {
      let boundary = 0;
      for (const match of part.matchAll(/\n\s*\n/g))
        if (part.slice(0, match.index).trim()) boundary = match.index + match[0].length;
      if (boundary) part = part.slice(0, boundary);
    }
    pages.push(part);
    offset += part.length;
  }
  return pages.length ? pages : [''];
}

export function capText(
  text: string,
  maxChars: number,
  nextCommand?: string,
  label = 'more',
  size = characterCount,
  responseOverhead = 0,
): { text: string; truncated: boolean } {
  if (size(text) <= maxChars) return { text, truncated: false };
  const suffix = nextCommand ? `\n\n${label}: ${nextCommand}` : '';
  const suffixLength = size(suffix);
  if (suffixLength > maxChars) {
    const minimumCap = suffixLength + responseOverhead;
    const retryCap = Math.min(Number.MAX_SAFE_INTEGER, minimumCap + 128);
    const advice =
      minimumCap > Number.MAX_SAFE_INTEGER
        ? 'Reduce responseOverhead and retry.'
        : `Raise maxChars to ${retryCap} and retry.`;
    return {
      text: boundedPrefix(advice, Math.max(0, maxChars), size),
      truncated: true,
    };
  }
  const take = Math.max(0, maxChars - suffixLength);
  return { text: `${boundedPrefix(text, take, size)}${suffix}`, truncated: true };
}

export function capContinuationText(
  text: string,
  maxChars: number,
  size = characterCount,
  responseOverhead = 0,
): string {
  if (size(text) <= maxChars) return text;
  const continuation = /\n\n(next|more): ([^\n]+(?:\n\nalso: [^\n]+)?)$/.exec(text);
  if (!continuation) return boundedPrefix(text, maxChars, size);
  return capText(text, maxChars, continuation[2], continuation[1], size, responseOverhead).text;
}

/** Keep structured responses within the same cap as their human-readable text. */
export function capResponse(
  payload: Record<string, unknown>,
  maxChars: number,
): Record<string, unknown> {
  const fits = (value: Record<string, unknown>) => JSON.stringify(value).length <= maxChars;
  if (fits(payload)) return payload;

  const withoutData = { ...payload };
  delete withoutData.data;
  if (fits(withoutData)) return withoutData;

  if (typeof withoutData.text === 'string') {
    const original = withoutData.text;
    let low = 0;
    let high = original.length;
    let best: Record<string, unknown> | undefined;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = { ...withoutData, text: capContinuationText(original, middle) };
      if (fits(candidate)) {
        best = candidate;
        low = middle + 1;
      } else high = middle - 1;
    }
    if (best) return best;
  }

  if (
    withoutData.error &&
    typeof withoutData.error === 'object' &&
    !Array.isArray(withoutData.error)
  ) {
    const error = withoutData.error as Record<string, unknown>;
    const message = typeof error.message === 'string' ? error.message : '';
    const candidate = { ...withoutData, error: { ...error, message: '' } };
    const budget = maxChars - JSON.stringify(candidate).length;
    if (budget >= 0) {
      candidate.error.message = boundedPrefix(message, budget, jsonTextSize);
      return candidate;
    }
  }

  const minimal: Record<string, unknown> = {};
  if ('ok' in payload) minimal.ok = payload.ok;
  if ('error' in payload) minimal.error = payload.error;
  if (fits(minimal)) return minimal;
  const status = 'ok' in payload ? { ok: payload.ok } : {};
  if (fits(status)) return status;
  if (fits({})) return {};
  throw new RangeError('A JSON object needs at least two characters.');
}
