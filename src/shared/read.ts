import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { plainInlineLinks } from './links.js';
import { buildSectionTree, type SectionNode } from './sections.js';
import { splitPages } from './paging.js';
import type { SpecialKind } from './special.js';
import { redactEmbeddedUrls, redactMarkdownUrls } from './url.js';
import { extractPdfDocument } from './pdf.js';
import { stripUnsafeControls } from './text.js';

export interface PageSnapshot {
  url: string;
  title: string;
  html: string;
  contentType?: string;
  scrollHeight?: number;
  clientHeight?: number;
  feed?: boolean;
  canvas?: boolean;
  reloaded?: boolean;
  special?: {
    kind: SpecialKind;
    text?: string;
    plainText?: boolean;
    base64?: string;
    sourceUrls?: string[];
  };
}

export interface ConvertedPage {
  url: string;
  title: string;
  markdown: string;
  plainText?: boolean;
  sheetTable?: boolean;
  words: number;
  sections: SectionNode[];
  pages: string[];
  pagesAreDocumentPages?: boolean;
  note?: string;
}

const FEED_HOSTS =
  /(^|\.)((x|twitter|reddit|linkedin|facebook|instagram)\.com|threads\.net|bsky\.app)$/i;
const LINK_BLOCKS =
  'address, article, aside, blockquote, dd, div, dl, dt, fieldset, figcaption, figure, footer, ' +
  'form, h1, h2, h3, h4, h5, h6, header, hgroup, hr, li, main, menu, nav, ol, p, pre, section, summary, table, ul';
const HTML_HEADINGS = [
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
] satisfies (keyof HTMLElementTagNameMap)[];
const HTML_HEADING_SELECTOR = HTML_HEADINGS.join(', ');

function escapeHeadingEnd(content: string): string {
  const text = stripUnsafeControls(content);
  const escaped = text.replace(/(^|[ \t])(?=#+[ \t]*$)/, '$1\\');
  if (escaped !== text || !text.includes('[](')) return escaped;

  // Track the hash position while testing what remains after empty links are removed.
  const marked = text.replace(
    /#+(?=[ \t]*(?:\[\]\(|$))/g,
    (hashes, offset: number) => `\0${offset}\0${hashes}`,
  );
  const closing = /(?:^|[ \t])\0(\d+)\0#+[ \t]*$/.exec(plainInlineLinks(marked));
  if (!closing) return text;
  const offset = Number(closing[1]);
  return `${text.slice(0, offset)}\\${text.slice(offset)}`;
}

export function convertSnapshot(snapshot: PageSnapshot, full = false): ConvertedPage {
  const { document } = parseHTML(snapshot.html);
  for (const selector of ['script', 'style', 'noscript', 'svg', 'iframe'])
    document.querySelectorAll(selector).forEach((node) => node.remove());
  for (const lineBreak of document.querySelectorAll(`:is(${HTML_HEADING_SELECTOR}) br`))
    lineBreak.replaceWith(' ');
  let content = document.body?.innerHTML ?? snapshot.html;
  if (!full) {
    try {
      const article = new Readability(document as unknown as Document).parse();
      if (article?.textContent && article.textContent.trim().length >= 200)
        content = article.content ?? content;
    } catch {
      /* malformed pages still get the body text */
    }
  }
  const turndown = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    // GFM keeps tables without header rows as HTML.
    keepReplacement: preserveTable,
  });
  const escapeText = turndown.escape.bind(turndown);
  // Literal tags in text would otherwise be read as HTML table markup.
  turndown.escape = (value) =>
    escapeText(value).replace(/<(?=\/?(?:table|a)(?:[\s/>]|$))/gi, '\\<');
  function preserveTable(_content: string, node: HTMLElement): string {
    if (node.nodeName === 'A')
      for (const child of Array.from(node.childNodes))
        if (child.nodeType !== 1) node.removeChild(child);
    for (const image of Array.from(node.querySelectorAll('img')))
      image.replaceWith(describeImage(image));
    return `\n\n${node.outerHTML}\n\n`;
  }
  function describeImage(image: HTMLElement, formatAlt: (alt: string) => string = String): string {
    const alt = (image.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim();
    return alt ? `[image: ${formatAlt(alt)}]` : '';
  }
  turndown.use(gfm);
  turndown.addRule('heading', {
    filter: HTML_HEADINGS,
    replacement: (content, node) => {
      const marker = '#'.repeat(Number(node.nodeName.slice(1)));
      return `\n\n${marker} ${escapeHeadingEnd(content)}\n\n`;
    },
  });
  turndown.addRule('disclosureSummary', {
    filter: (node) => node.nodeName === 'SUMMARY' && node.parentElement?.nodeName === 'DETAILS',
    replacement: (content) => `\n\n${content}\n\n`,
  });
  turndown.addRule('preformattedText', {
    filter: 'pre',
    replacement: (_content, node) => {
      const code = node.firstChild?.nodeName === 'CODE' ? node.firstElementChild : null;
      const language = code?.getAttribute('class')?.match(/language-(\S+)/)?.[1] ?? '';
      let source = code ?? node;
      if (source.querySelector('br')) {
        source = source.cloneNode(true) as typeof source;
        for (const lineBreak of Array.from(source.querySelectorAll('br')))
          lineBreak.replaceWith('\n');
      }
      const text = source.textContent ?? '';
      let fenceLength = 3;
      for (const match of text.matchAll(/^ {0,3}(`{3,})/gm))
        fenceLength = Math.max(fenceLength, match[1].length + 1);
      const fence = '`'.repeat(fenceLength);
      return `\n\n${fence}${language}\n${text.replace(/\n$/, '')}\n${fence}\n\n`;
    },
  });
  turndown.addRule('retainedTable', {
    filter: (node) =>
      node.nodeName === 'TABLE' &&
      (Boolean(node.querySelector(`br, ${LINK_BLOCKS}, img[alt*="|"]`)) ||
        Array.from(
          node.querySelectorAll<HTMLTableCellElement>(
            'td[rowspan], th[rowspan], td[colspan], th[colspan]',
          ),
        ).some((cell) => cell.rowSpan !== 1 || cell.colSpan !== 1) ||
        Boolean(node.textContent?.includes('|')) ||
        Array.from(node.querySelectorAll('a[href]')).some((link) =>
          /[|\r\n]/.test(`${link.getAttribute('href')}${link.getAttribute('title') ?? ''}`),
        )),
    replacement: preserveTable,
  });
  turndown.addRule('link', {
    filter: (node) => node.nodeName === 'A' && Boolean(node.getAttribute('href')),
    replacement: (content, node) => {
      // Browsers remove tabs and line breaks when parsing a link's URL.
      const href = (node.getAttribute('href') ?? '')
        .replace(/[\t\r\n]/g, '')
        .replace(/[\\<>()]/g, '\\$&');
      const destination = /\s/.test(href) ? `<${href}>` : href;
      const title = (node.getAttribute('title') ?? '')
        .replace(/\n\s*/g, '\n')
        .replace(/[\\"]/g, '\\$&');
      const target = title ? `${destination} "${title}"` : destination;
      const label =
        content.includes('#') && node.closest(HTML_HEADING_SELECTOR)
          ? escapeHeadingEnd(content)
          : content;
      return node.querySelector(LINK_BLOCKS)
        ? `\n\n${content.trim()}\n\n[](${target})\n\n`
        : `[${label}](${target})`;
    },
  });
  turndown.addRule('linkedTable', {
    filter: (node) =>
      node.nodeName === 'A' &&
      node.hasAttribute('href') &&
      node.children.length === 1 &&
      node.firstElementChild?.nodeName === 'TABLE' &&
      Array.from(node.childNodes).every(
        (child) => child.nodeType !== 3 || !child.textContent?.trim(),
      ),
    replacement: preserveTable,
  });
  turndown.addRule('imageDescription', {
    filter: 'img',
    replacement: (_content, node) => describeImage(node, (alt) => turndown.escape(alt)),
  });
  const markdown = redactMarkdownUrls(stripUnsafeControls(turndown.turndown(content).trim()), true);
  const words = markdown ? markdown.split(/\s+/).length : 0;
  const sections = buildSectionTree(markdown);
  let host = '';
  try {
    host = new URL(snapshot.url).hostname;
  } catch {
    /* the browser normally supplies a valid URL */
  }
  const notes = [
    FEED_HOSTS.test(host) || snapshot.feed ? 'more may load on scroll' : undefined,
    snapshot.canvas && words < 100
      ? 'page has little readable text; try screenshot if the tab is visible'
      : undefined,
  ].filter(Boolean) as string[];
  return {
    url: snapshot.url,
    title: snapshot.title,
    markdown,
    words,
    sections,
    pages: splitPages(markdown, 20_000),
    note: notes.length ? notes.join('\n') : undefined,
  };
}

function csvToMarkdown(csv: string): string {
  csv = csv.replace(/^\uFEFF/, '');
  if (!csv.trim()) return '';
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  let wasQuoted = false;
  const finishCell = () => {
    row.push(wasQuoted ? value : value.trim());
    value = '';
    wasQuoted = false;
  };
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (char === '"' && quoted && csv[i + 1] === '"') {
      value += '"';
      i++;
    } else if (char === '"') {
      quoted = !quoted;
      wasQuoted = true;
    } else if (char === ',' && !quoted) finishCell();
    else if ((char === '\n' || char === '\r') && !quoted) {
      finishCell();
      if (row.some((cell) => cell)) rows.push(row);
      row = [];
      if (char === '\r' && csv[i + 1] === '\n') i++;
    } else value += char;
  }
  finishCell();
  if (row.some((cell) => cell) || rows.length === 0) rows.push(row);
  if (!rows.length) return '';
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const cell = (value: string) =>
    value
      .replace(/[\\`*_[\]~|<>&]/g, '\\$&')
      // Markdown tables trim outer spaces and tabs before interpreting character references.
      .replace(/^[ \t]+|(?<![ \t])[ \t]+$/g, (space) =>
        space.replace(/[ \t]/g, (char) => `&#${char.charCodeAt(0)};`),
      )
      .replace(/\r\n?|\n/g, '<br>');
  const renderRow = (cells: string[]) => `| ${cells.map(cell).join(' | ')} |`;
  const [header, ...body] = rows;
  const paddedHeader = [...header, ...Array<string>(width - header.length).fill('')];
  const divider = `|${' --- |'.repeat(width)}`;
  const data = body.map((cells) => {
    // GFM fills missing trailing cells to match the header.
    while (cells.at(-1) === '') cells.pop();
    return renderRow(cells);
  });
  return [renderRow(paddedHeader), divider, ...data].join('\n');
}

export function convertSpecialSnapshot(snapshot: PageSnapshot): ConvertedPage {
  const special = snapshot.special;
  if (!special) return convertSnapshot(snapshot);
  const plainText = special.kind === 'google-slide' || special.plainText === true;
  let markdown = '';
  let documentPages: string[] | undefined;
  let extractionNote: string | undefined;
  if (special.kind === 'pdf') {
    const extracted = extractPdfDocument(special.base64 || '');
    markdown = extracted.markdown;
    documentPages = extracted.pages.map((page) => redactEmbeddedUrls(stripUnsafeControls(page)));
    extractionNote = extracted.note;
  } else if (special.kind === 'google-sheet') markdown = csvToMarkdown(special.text || '');
  else markdown = (special.text || '').trim();
  markdown = stripUnsafeControls(markdown);
  markdown = plainText ? redactEmbeddedUrls(markdown) : redactMarkdownUrls(markdown);
  const sheetTable = special.kind === 'google-sheet' && Boolean(markdown);
  if (!markdown)
    markdown =
      special.kind === 'pdf'
        ? 'PDF text could not be extracted. Use a screenshot of the visible tab.'
        : 'The exported document was empty.';
  const words = markdown.split(/\s+/).filter(Boolean).length;
  const sections = plainText
    ? [{ number: '0', title: 'Introduction', level: 0, text: markdown, words, children: [] }]
    : buildSectionTree(markdown);
  return {
    url: snapshot.url,
    title: snapshot.title,
    markdown,
    plainText,
    sheetTable,
    words,
    sections,
    pages: documentPages?.length ? documentPages : splitPages(markdown, 20_000),
    pagesAreDocumentPages: special.kind === 'pdf' && Boolean(documentPages?.length),
    note:
      extractionNote ||
      (special.kind === 'pdf' && markdown.startsWith('PDF text could not')
        ? 'try screenshot for this visual document'
        : undefined),
  };
}

export { plainLinks } from './links.js';
