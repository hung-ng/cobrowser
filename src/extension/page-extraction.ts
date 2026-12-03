import type { URL_CREDENTIAL_REDACTION } from '../shared/url.js';

type ExtractionOptions = { credentialRedaction: typeof URL_CREDENTIAL_REDACTION } & (
  | { kind: 'read' }
  | {
      kind: 'query';
      selector: string;
      html: boolean;
      limit: number;
      maxValueChars: number;
      offset: number;
    }
);

export function extractPage(options: ExtractionOptions) {
  const htmlNamespace = 'http://www.w3.org/1999/xhtml';
  const htmlSyntax = document.contentType === 'text/html';
  const urlAttribute = /^(?:action|cite|data|formaction|href|poster|src)$/i;
  let detachedDocument: Document | undefined;
  let rawNoscript: boolean | undefined;
  const { pattern, flags, hostOrPort } = options.credentialRedaction;
  const authorityCredentials = new RegExp(pattern, flags);
  const possibleAuthority = new RegExp(hostOrPort);

  function redactText(value: string): string {
    if (!value.includes('@')) return value;
    return value.replace(authorityCredentials, (match, prefix: string, authority: string) => {
      let at = authority.lastIndexOf('@');
      const gap = /[ \t\r\n]+/.exec(authority);
      if (gap && gap.index < at) {
        const first = authority.slice(0, gap.index);
        const firstAt = first.lastIndexOf('@');
        const host = first.slice(firstAt + 1);
        const following = authority[gap.index + gap[0].length];
        if (
          following !== ':' &&
          (following !== '@' || gap[0].includes(' ')) &&
          possibleAuthority.test(host)
        )
          at = firstAt;
      }
      return at === -1 ? match : prefix + authority.slice(at + 1);
    });
  }

  function redactUrlTail(value: string): string {
    const start = value.search(/[?#]/);
    return start === -1 ? value : value.slice(0, start) + redactText(value.slice(start));
  }

  function attributeIs(attribute: Attr, name: string): boolean {
    return htmlSyntax
      ? attribute.name.toLowerCase() === name
      : attribute.namespaceURI === null && attribute.name === name;
  }

  function isPasswordInput(element: Element): boolean {
    const name = htmlSyntax ? element.localName.toLowerCase() : element.localName;
    if (element.namespaceURI !== htmlNamespace || name !== 'input') return false;
    if (element.getAttributeNS(null, 'type')?.toLowerCase() === 'password') return true;
    if (htmlSyntax)
      for (const attribute of element.attributes)
        if (attributeIs(attribute, 'type')) return attribute.value.toLowerCase() === 'password';
    return false;
  }

  function templateContents(element: Element): DocumentFragment | undefined {
    if (element.namespaceURI === htmlNamespace && element.localName === 'template')
      return (element as HTMLTemplateElement).content;
  }

  function outputAttributeValue(attribute: Attr, passwordInput: boolean): string | undefined {
    if (passwordInput && attributeIs(attribute, 'value')) return undefined;
    const value = attribute.value;
    if (!value.includes('@')) return value;
    if (!urlAttribute.test(attribute.localName)) return redactText(value);
    // Use the browser's URL parsing rules while keeping unrelated attributes as written.
    const address = value.replace(/[\t\r\n]/g, '').replace(/^[\u0000-\u0020]+/, '');
    const relative = /^[/\\]{2}/.test(address);
    if (!relative && !/^https?:/i.test(address)) return redactUrlTail(value);
    try {
      const element = attribute.ownerElement;
      const baseHref = element instanceof HTMLBaseElement && attributeIs(attribute, 'href');
      // Template contents can have an inert owner document with no usable base URL.
      const base = new URL(
        element?.ownerDocument === document ? element.baseURI : document.baseURI,
      );
      base.username = '';
      base.password = '';
      const url = baseHref ? new URL(element.href) : new URL(value, base);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return value;
      if (!url.username && !url.password) {
        // Resolve ambiguous relative URLs before Markdown loses the document's base URL.
        const relativeToBase = !relative && !/^https?:[/\\]{2}/i.test(address);
        return redactUrlTail(options.kind === 'read' && relativeToBase ? url.href : value);
      }
      url.username = '';
      url.password = '';
      const sanitized = relative ? url.href.slice(url.protocol.length) : url.href;
      return redactUrlTail(sanitized);
    } catch {
      return redactText(value);
    }
  }

  function hasPrivateMarkup(root: Element): boolean {
    const roots: Array<Element | DocumentFragment> = [root];
    while (roots.length) {
      const elements = document.createNodeIterator(roots.pop()!);
      for (let node = elements.nextNode(); node; node = elements.nextNode()) {
        if (node.nodeType !== Node.ELEMENT_NODE) {
          if (node.nodeValue && redactText(node.nodeValue) !== node.nodeValue) return true;
          continue;
        }
        const element = node as Element;
        const passwordInput = isPasswordInput(element);
        for (const attribute of element.attributes)
          if (outputAttributeValue(attribute, passwordInput) !== attribute.value) return true;
        const contents = templateContents(element);
        if (contents) roots.push(contents);
      }
    }
    return false;
  }

  function copyElement(source: Element, target: Document): Element {
    const name = source.prefix ? `${source.prefix}:${source.localName}` : source.localName;
    const copy =
      htmlSyntax &&
      source.namespaceURI === htmlNamespace &&
      !source.prefix &&
      name === name.toLowerCase()
        ? target.createElement(name)
        : target.createElementNS(source.namespaceURI, name);
    const passwordInput = isPasswordInput(source);
    for (const attribute of source.attributes) {
      const value = outputAttributeValue(attribute, passwordInput);
      if (value === undefined) continue;
      const copied = target.importNode(attribute, false);
      if (copied.value !== value) copied.value = value;
      copy.setAttributeNodeNS(copied);
    }
    return copy;
  }

  function hasRawNoscriptText(element: Element): boolean {
    if (
      !htmlSyntax ||
      element.ownerDocument !== document ||
      element.namespaceURI !== htmlNamespace ||
      element.localName !== 'noscript'
    )
      return false;
    if (rawNoscript === undefined) {
      const probe = document.createElement('noscript');
      probe.textContent = '<';
      rawNoscript = probe.innerHTML === '<';
    }
    return rawNoscript;
  }

  function serializeWithRawText(
    root: Element,
    rawText: Array<{ placeholder: Comment; text: string }>,
  ): string {
    if (!rawText.length) return root.outerHTML;
    // The first serialization proves the marker is absent from existing markup.
    const before = root.outerHTML;
    let marker = `cobrowser-${crypto.getRandomValues(new Uint32Array(4)).join('-')}-`;
    while (before.includes(`<!--${marker}`)) marker += 'x';
    for (const [index, { placeholder }] of rawText.entries())
      placeholder.data = `${marker}${index}`;
    return root.outerHTML.replace(
      new RegExp(`<!--${marker}([0-9]+)-->`, 'g'),
      (_, index) => rawText[Number(index)].text,
    );
  }

  function redactedHtml(element: Element): string {
    if (!hasPrivateMarkup(element)) return element.outerHTML;
    const detached = (detachedDocument ??= htmlSyntax
      ? document.implementation.createHTMLDocument()
      : document.implementation.createDocument(null, ''));
    const copy = copyElement(element, detached);
    // Deep cloning can copy scoped shadow registries. outerHTML only needs the light tree.
    const pending: Array<[Element, Element]> = [[element, copy]];
    const rawText: Array<{ placeholder: Comment; text: string }> = [];
    while (pending.length) {
      const [source, target] = pending.pop()!;
      const original = templateContents(source) ?? source;
      const parent = templateContents(target) ?? target;
      const rawNoscriptText = hasRawNoscriptText(source);
      for (const child of original.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const sourceChild = child as Element;
          const targetChild = copyElement(sourceChild, detached);
          parent.appendChild(targetChild);
          pending.push([sourceChild, targetChild]);
        } else if (rawNoscriptText && child.nodeType === Node.TEXT_NODE) {
          // The detached document escapes noscript text, even when the live document does not.
          const placeholder = detached.createComment('');
          parent.appendChild(placeholder);
          rawText.push({ placeholder, text: redactText(child.nodeValue ?? '') });
        } else {
          const copied = detached.importNode(child, false);
          if (copied.nodeValue) copied.nodeValue = redactText(copied.nodeValue);
          parent.appendChild(copied);
        }
      }
    }
    return serializeWithRawText(copy, rawText);
  }

  if (options.kind === 'read') {
    const root = document.documentElement;
    const html = root ? redactedHtml(root) : '';
    const tooLarge =
      html.length > 32 * 1024 * 1024 ||
      new TextEncoder().encode(JSON.stringify({ html })).byteLength > 48 * 1024 * 1024;
    return {
      url: location.href,
      title: document.title,
      html: tooLarge ? '' : html,
      tooLarge,
      contentType: document.contentType,
      scrollHeight: root?.scrollHeight || 0,
      clientHeight: root?.clientHeight || 0,
      feed: Boolean(document.querySelector('[role="feed"]')),
      canvas: Boolean(document.querySelector('canvas')),
    };
  }

  const nodes = document.querySelectorAll(options.selector);
  const count = Math.min(nodes.length, options.limit);
  const values: string[] = [];
  let position = 0;
  let output = '';
  let hasMore = false;
  for (let index = 0; index < count; index++) {
    const node = nodes[index];
    const raw = options.html
      ? redactedHtml(node)
      : typeof (node as HTMLElement).innerText === 'string'
        ? (node as HTMLElement).innerText
        : node.textContent || '';
    // Redact the whole element before a chunk can split a URL or its credentials.
    const clean = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    const text = options.html ? clean : redactText(clean);
    const numbered = `${index ? '\n\n' : ''}${index + 1}. ${text}`;
    const end = position + numbered.length;
    if (options.offset < end) {
      const start = Math.max(0, options.offset - position);
      let take = Math.min(numbered.length - start, options.maxValueChars - output.length);
      const last = numbered.charCodeAt(start + take - 1);
      if (last >= 0xd800 && last <= 0xdbff && start + take < numbered.length) take--;
      output += numbered.slice(start, start + take);
      hasMore = start + take < numbered.length || index + 1 < count;
      if (hasMore && output.length >= options.maxValueChars - 1) break;
    }
    if (options.offset === 0 && end <= options.maxValueChars) values.push(text);
    position = end;
  }
  return {
    url: location.href,
    text: output,
    hasMore,
    values: options.offset === 0 && !hasMore ? values : undefined,
    outOfRange: !output && options.offset > position,
  };
}
