/**
 * Safe RSS 2.0 / Atom / RDF parser.
 *
 * The parser is a hand-written, non-validating scanner: it never resolves entities beyond the
 * fixed XML set, never follows a DOCTYPE and never performs network access, so XXE and
 * entity-expansion ("billion laughs") attacks are impossible by construction rather than by
 * configuration. Unknown markup is skipped instead of raising.
 */

export interface XmlNode {
  /** Local name, lower-cased, with any namespace prefix removed. */
  name: string;
  /** Namespace prefix as written in the document, lower-cased ('' when unprefixed). */
  prefix: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXmlText(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    }
    // Only the five predefined XML entities are honoured; anything else is dropped rather
    // than looked up in a DTD.
    return XML_ENTITIES[body] ?? '';
  });
}

function splitName(qualified: string): { prefix: string; name: string } {
  const i = qualified.indexOf(':');
  if (i < 0) return { prefix: '', name: qualified.toLowerCase() };
  return { prefix: qualified.slice(0, i).toLowerCase(), name: qualified.slice(i + 1).toLowerCase() };
}

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([^\s=/<>]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const value = m[3] ?? m[4] ?? m[5] ?? '';
    out[splitName(m[1]).name] = decodeXmlText(value);
  }
  return out;
}

export class XmlParseError extends Error {}

/** Parse a document into a tree; returns the root element. */
export function parseXml(input: string): XmlNode {
  const root: XmlNode = { name: '#document', prefix: '', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const lt = input.indexOf('<', i);
    if (lt < 0) {
      appendText(stack[stack.length - 1], input.slice(i));
      break;
    }
    if (lt > i) appendText(stack[stack.length - 1], input.slice(i, lt));

    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (input.startsWith('<![CDATA[', lt)) {
      const end = input.indexOf(']]>', lt + 9);
      const body = input.slice(lt + 9, end < 0 ? n : end);
      stack[stack.length - 1].text += body; // CDATA is literal: no entity handling at all
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (input.startsWith('<!', lt)) {
      // DOCTYPE or any other declaration: skipped entirely, together with any internal subset.
      let depth = 0;
      let j = lt + 2;
      for (; j < n; j++) {
        const ch = input[j];
        if (ch === '[') depth++;
        else if (ch === ']') depth--;
        else if (ch === '>' && depth <= 0) break;
      }
      i = Math.min(j + 1, n);
      continue;
    }
    if (input.startsWith('<?', lt)) {
      const end = input.indexOf('?>', lt + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    const gt = findTagEnd(input, lt);
    if (gt < 0) {
      i = n;
      continue;
    }
    const inner = input.slice(lt + 1, gt);
    i = gt + 1;
    if (inner.startsWith('/')) {
      const { name } = splitName(inner.slice(1).trim());
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      continue;
    }
    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const spaceAt = body.search(/[\s]/);
    const qualified = (spaceAt < 0 ? body : body.slice(0, spaceAt)).trim();
    if (!qualified) continue;
    const { prefix, name } = splitName(qualified);
    const node: XmlNode = {
      name,
      prefix,
      attrs: spaceAt < 0 ? {} : parseAttrs(body.slice(spaceAt)),
      children: [],
      text: '',
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  const element = root.children.find((c) => c.name !== '#document');
  if (!element) throw new XmlParseError('unparseable feed');
  return element;
}

function findTagEnd(input: string, from: number): number {
  let quote: string | null = null;
  for (let i = from + 1; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

function appendText(node: XmlNode, chunk: string): void {
  node.text += decodeXmlText(chunk);
}

function child(node: XmlNode, name: string): XmlNode | undefined {
  return node.children.find((c) => c.name === name);
}

function childText(node: XmlNode, name: string): string {
  const c = child(node, name);
  return c ? c.text.trim() : '';
}

function descendants(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    descendants(c, name, out);
  }
  return out;
}

export interface FeedEntry {
  title: string;
  link: string;
  /** ISO-8601 UTC, or null when the publisher gave no usable time. */
  published: string | null;
  summary: string;
  guid: string | null;
}

/** RFC 2822 or ISO-8601; naive feed dates are a documented assumption of UTC. */
export function parseDate(s: string): string | null {
  const raw = String(s ?? '').trim();
  if (!raw) return null;
  let t = Date.parse(raw);
  if (Number.isNaN(t)) t = Date.parse(raw.replace('Z', '+00:00'));
  if (Number.isNaN(t)) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(raw);
    if (!m) return null;
    t = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  }
  if (Number.isNaN(t)) return null;
  // A date with no zone is read as UTC (documented), which Date.parse already does for ISO
  // date-times without an offset only in some engines, so normalise explicitly.
  if (!/[zZ]|[+-]\d{2}:?\d{2}|GMT|UTC|[A-Z]{3,4}$/.test(raw) && /^\d{4}-\d{2}-\d{2}[ T]/.test(raw)) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(raw);
    if (m) t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  }
  return new Date(t).toISOString();
}

export function parseFeed(content: string): FeedEntry[] {
  if (!content || !content.trim()) return [];
  const root = parseXml(content);
  const entries: FeedEntry[] = [];

  if (root.name === 'feed') {
    for (const e of root.children.filter((c) => c.name === 'entry')) {
      let link = '';
      for (const ln of e.children.filter((c) => c.name === 'link')) {
        if ((ln.attrs.rel ?? 'alternate') === 'alternate') {
          link = ln.attrs.href ?? '';
          break;
        }
      }
      entries.push({
        title: childText(e, 'title'),
        link,
        published: parseDate(childText(e, 'published') || childText(e, 'updated')),
        summary: childText(e, 'summary') || childText(e, 'content'),
        guid: childText(e, 'id') || null,
      });
    }
    return entries;
  }

  const channel = child(root, 'channel');
  const items = (channel ? channel.children.filter((c) => c.name === 'item') : []).length
    ? (child(root, 'channel') as XmlNode).children.filter((c) => c.name === 'item')
    : descendants(root, 'item');
  for (const it of items) {
    entries.push({
      title: childText(it, 'title'),
      link: childText(it, 'link') || (child(it, 'link')?.attrs.href ?? ''),
      published: parseDate(childText(it, 'pubdate') || childText(it, 'date')),
      summary: childText(it, 'description') || childText(it, 'encoded') || childText(it, 'summary'),
      guid: childText(it, 'guid') || null,
    });
  }
  return entries;
}
