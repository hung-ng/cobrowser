type ExtractionOptions =
  | { kind: 'read' }
  | {
      kind: 'query';
      selector: string;
      html: boolean;
      limit: number;
      maxValueChars: number;
      offset: number;
    };

export function extractPage(options: ExtractionOptions) {
  const htmlNamespace = 'http://www.w3.org/1999/xhtml';
  const htmlSyntax = document.contentType === 'text/html';
  let detachedDocument: Document | undefined;
  let rawNoscript: boolean | undefined;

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

  function hasPasswordValue(root: Element): boolean {
    const roots: Array<Element | DocumentFragment> = [root];
    while (roots.length) {
      const elements = document.createNodeIterator(roots.pop()!, NodeFilter.SHOW_ELEMENT);
      for (let node = elements.nextNode(); node; node = elements.nextNode()) {
        const element = node as Element;
        if (
          isPasswordInput(element) &&
          Array.from(element.attributes).some((attribute) => attributeIs(attribute, 'value'))
        )
          return true;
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
    const redactValue = isPasswordInput(source);
    for (const attribute of source.attributes)
      if (!redactValue || !attributeIs(attribute, 'value'))
        copy.setAttributeNodeNS(target.importNode(attribute, false));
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
    if (!hasPasswordValue(element)) return element.outerHTML;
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
          rawText.push({ placeholder, text: child.nodeValue ?? '' });
        } else {
          parent.appendChild(detached.importNode(child, false));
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
    const text = raw
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/(https?:\/\/|(?<!:)\/\/)[^/\s?#<>]*@/gi, '$1')
      .replace(/https?:\/\/[^\s<>"']+/gi, (candidate) => {
        try {
          const parsed = new URL(candidate);
          if (!parsed.username && !parsed.password) return candidate;
          parsed.username = '';
          parsed.password = '';
          return parsed.toString();
        } catch {
          return candidate;
        }
      });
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
