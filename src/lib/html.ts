/**
 * HTML templating: tiny tagged-template helpers with escaping on by default.
 *
 * Pages are built on the server from these functions — there is no SPA framework, and the
 * Content-Security-Policy forbids inline styles and inline event handlers, so markup here
 * carries classes and data attributes only.
 */

export function esc(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Marks a string as already-safe HTML so `html` will not escape it again. */
export class Safe {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

export function raw(s: string): Safe {
  return new Safe(s);
}

function render(v: unknown): string {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Safe) return v.value;
  if (Array.isArray(v)) return v.map(render).join('');
  return esc(v);
}

/** Interpolates values with escaping; nest with `html` or wrap with `raw` for trusted markup. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Safe {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new Safe(out);
}

export function join(parts: unknown[], sep = ''): Safe {
  return new Safe(parts.map(render).join(sep));
}

/** Attribute value for data-* payloads that the browser script reads back as JSON. */
export function attrJson(value: unknown): string {
  return esc(JSON.stringify(value ?? null));
}

export function classes(...xs: Array<string | false | null | undefined>): string {
  return xs.filter(Boolean).join(' ');
}
