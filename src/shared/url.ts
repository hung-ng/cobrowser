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
// Chromium can replace tabs in page titles with spaces before reporting the title.
const plainUserinfo = /(?:[^\s/\\?#<>]|[\t\r\n]| +(?=@))*/.source;
const markdownUserinfo = /(?:[^\s/\\?#<>]|[\t\r\n]|\\[\\<>()`*_[\]~|&])*/.source;

// Consume the authority even without an at sign so repeated schemes do not rescan a long token.
export const URL_CREDENTIAL_REDACTION = {
  pattern: `(${httpAuthority}|${relativeAuthority})(${plainUserinfo})`,
  flags: 'gi',
};
const authorityCredentials = new RegExp(
  URL_CREDENTIAL_REDACTION.pattern,
  URL_CREDENTIAL_REDACTION.flags,
);
const markdownCredentials = new RegExp(
  `(${httpAuthority}|${relativeAuthority})(${markdownUserinfo})`,
  'gi',
);
// Browser HTML already resolves and redacts URL attributes before Markdown conversion.
const browserMarkdownCredentials = new RegExp(
  `(${httpScheme}//${separators}|${relativeAuthority})(${markdownUserinfo})`,
  'gi',
);

function redactCredentials(text: string, pattern: RegExp): string {
  if (!text.includes('@')) return text;
  return text.replace(pattern, (match, prefix: string, authority: string) => {
    const at = authority.lastIndexOf('@');
    if (at === -1) return match;
    const userinfo = authority.slice(0, at);
    if (userinfo.includes(' ') && !userinfo.includes(':')) return match;
    return prefix + authority.slice(at + 1);
  });
}

export function redactEmbeddedUrls(value: unknown): string {
  return redactCredentials(String(value ?? ''), authorityCredentials);
}

export function redactMarkdownUrls(markdown: string, fromBrowserHtml = false): string {
  return redactCredentials(
    markdown,
    fromBrowserHtml ? browserMarkdownCredentials : markdownCredentials,
  );
}

export function redactUrlLine(value: unknown): string {
  return redactEmbeddedUrls(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
