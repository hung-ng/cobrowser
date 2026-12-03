export function redactUrl(value: unknown, maxLength = 2_000): string {
  let text = String(value ?? '');
  try {
    const address = text.replace(/[\t\r\n]/g, '').replace(/^[\u0000-\u0020]+/, '');
    const relative = /^[/\\]{2}/.test(address);
    const parsed = new URL(relative ? `https:${address}` : text);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      text = relative ? parsed.toString().slice('https:'.length) : parsed.toString();
    }
  } catch {
    /* Keep browser URLs with schemes this parser does not understand. */
  }
  return text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

const httpScheme = /(?<![a-z\d+.-])https?:/.source;
const separators = /[/\\\t\r\n]*/.source;
const relativeAuthority = `${/(?<![a-z\d.+:/\\-])\/\//.source}${separators}`;
const httpAuthority = `${httpScheme}${separators}`;
const nextUrl = `(?:${httpScheme}[/\\\\]|(?<=[ \\t\\r\\n])https?:)`;
const authorityCharacter = `(?!${nextUrl})${/(?:[^\s/\\?#<>]|[\t\r\n])/.source}`;
const markdownEscape = /\\[\\<>()`*_[\]~|&]/.source;
const hostOrPort = /^(?:[^:\s]+|\[[\dA-Fa-f:.]+\])(?::\d*)?$/;

function authorityToken(character: string): string {
  // Browser titles and Markdown conversion can turn a tab inside userinfo into a space.
  return `${character}*(?: +(?=${character}*@)${character}*)?`;
}

// Consume the authority even without an at sign so repeated schemes do not rescan a long token.
export const URL_CREDENTIAL_REDACTION = {
  pattern: `(${httpAuthority}|${relativeAuthority})(${authorityToken(`(?:${authorityCharacter})`)})`,
  flags: 'gi',
  hostOrPort: hostOrPort.source,
};
const authorityCredentials = new RegExp(
  URL_CREDENTIAL_REDACTION.pattern,
  URL_CREDENTIAL_REDACTION.flags,
);
const markdownCredentials = new RegExp(
  `(${httpAuthority}|${relativeAuthority})(${authorityToken(`(?:${authorityCharacter}|${markdownEscape})`)})`,
  'gi',
);

function redactCredentials(text: string, pattern: RegExp): string {
  if (!text.includes('@')) return text;
  return text.replace(pattern, (match, prefix: string, authority: string) => {
    let at = authority.lastIndexOf('@');
    const gap = /[ \t\r\n]+/.exec(authority);
    if (gap && gap.index < at) {
      const first = authority.slice(0, gap.index);
      const firstAt = first.lastIndexOf('@');
      const host = first.slice(firstAt + 1);
      const following = authority[gap.index + gap[0].length];
      // A complete URL can be followed by an email or a separate mention.
      if (following !== ':' && (following !== '@' || gap[0].includes(' ')) && hostOrPort.test(host))
        at = firstAt;
    }
    return at === -1 ? match : prefix + authority.slice(at + 1);
  });
}

export function redactEmbeddedUrls(value: unknown): string {
  return redactCredentials(String(value ?? ''), authorityCredentials);
}

export function redactMarkdownUrls(markdown: string): string {
  return redactCredentials(markdown, markdownCredentials);
}

export function redactUrlLine(value: unknown): string {
  return redactEmbeddedUrls(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
