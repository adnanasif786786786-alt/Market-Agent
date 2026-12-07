/**
 * Page primitives: cards, tables, pills, key/value lists and the SVG charts.
 *
 * Everything here returns `Safe` HTML built with the `html` tag, so values are escaped unless they
 * are explicitly wrapped. No inline `style` attribute and no `on*` handler appears anywhere — the
 * CSP forbids both — so state is carried in classes and `data-` attributes.
 */

import { type Safe, html, join, raw } from '../lib/html.js';
import { icon } from './icons.js';

export interface Column<T> {
  label: string;
  /** Plain field name, escaped. */
  key?: keyof T & string;
  /** Cell renderer for anything else. */
  cell?: (row: T) => Safe | string | number | null | undefined;
  num?: boolean;
}

export function table<T extends Record<string, unknown>>(
  cols: Array<Column<T>>,
  rows: readonly T[] | null | undefined,
  emptyMessage = 'No data.',
): Safe {
  if (!rows || !rows.length) return empty(emptyMessage);
  const head = join(
    cols.map((c) => html`<th class="${c.num ? 'num' : ''}">${c.label}</th>`),
  );
  const body = join(
    rows.map(
      (r) =>
        html`<tr>${join(
          cols.map(
            (c) =>
              /*
               * data-label carries the column heading into the cell so that narrow screens can
               * stack each row as a label/value list (see the max-width rules for .table-wrap in
               * bp.css). It is styling data only: nothing reads it in JavaScript, and the table
               * markup, classes and column API are unchanged.
               */
              html`<td class="${c.num ? 'num' : ''}" data-label="${c.label}">${c.cell ? c.cell(r) : (r[c.key as string] as never)}</td>`,
          ),
        )}</tr>`,
    ),
  );
  return html`<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

export function card(
  title: Safe | string,
  body: Safe | string,
  extra: Safe | string = '',
  cls = '',
): Safe {
  return html`<section class="card ${cls}">
<h3><span>${title}</span><span class="muted small">${extra}</span></h3>
${body}
</section>`;
}

export function empty(message: string): Safe {
  return html`<div class="empty">${message}</div>`;
}

export function pill(text: unknown, variant?: string): Safe {
  const v = String(variant ?? text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-');
  return html`<span class="pill p-${raw(v)}">${text}</span>`;
}

export function kv(pairs: Array<[string, Safe | string | number | null | undefined]>): Safe {
  return html`<div class="kv">${join(
    pairs.map(([k, v]) => html`<div class="kv-k">${k}</div><div class="kv-v">${v ?? '–'}</div>`),
  )}</div>`;
}

export function stat(label: string, value: Safe | string | number, note: Safe | string = ''): Safe {
  return html`<div class="card stat"><div class="l">${label}</div><div class="v">${value}</div><div class="muted small">${note}</div></div>`;
}

export function bullets(items: readonly unknown[], none = 'None recorded.'): Safe {
  if (!items.length) return empty(none);
  return html`<ul class="bullets">${join(items.map((x) => html`<li>${x as never}</li>`))}</ul>`;
}

export function grid(cls: string, parts: Array<Safe | string>): Safe {
  return html`<div class="grid ${cls}">${join(parts)}</div>`;
}

export function num(v: unknown, digits = 2): string {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return '–';
  return n.toFixed(digits);
}

export function price(v: unknown, pair?: string | null): string {
  const n = Number(v);
  if (v === null || v === undefined || !Number.isFinite(n)) return '–';
  return n.toFixed(pair && pair.includes('JPY') ? 3 : 5);
}

export function pct(v: unknown, digits = 2): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return '–';
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

/**
 * A timestamp the browser re-renders in the chosen display timezone.
 *
 * The server writes the ISO value and a UTC fallback; `app.js` replaces the text with a localised
 * one. Without JavaScript the UTC value is still readable.
 */
export function ts(iso: unknown, withDate = true): Safe {
  if (iso === null || iso === undefined || iso === '') return html`–`;
  const s = String(iso);
  const t = Date.parse(s);
  if (Number.isNaN(t)) return html`${s}`;
  const u = new Date(t).toISOString();
  const text = withDate ? `${u.slice(0, 10)} ${u.slice(11, 16)}` : u.slice(11, 16);
  return html`<time datetime="${u}" data-ts="${withDate ? 'full' : 'time'}">${text}</time>`;
}

export function ago(iso: unknown): Safe {
  if (!iso) return html`never`;
  const t = Date.parse(String(iso));
  if (Number.isNaN(t)) return html`${String(iso)}`;
  return html`<time datetime="${new Date(t).toISOString()}" data-ts="ago">${relative(t)}</time>`;
}

function relative(t: number, now = Date.now()): string {
  const sec = Math.max(0, Math.round((now - t) / 1000));
  if (sec < 90) return `${sec}s ago`;
  if (sec < 5400) return `${Math.round(sec / 60)}m ago`;
  if (sec < 172_800) return `${Math.round(sec / 3600)}h ago`;
  return `${Math.round(sec / 86_400)}d ago`;
}

export function link(href: string, text: Safe | string, cls = ''): Safe {
  return html`<a class="${cls}" href="${href}">${text}</a>`;
}

/**
 * A link that leaves the app, for charting and calendar sites the analyst reads alongside it.
 *
 * `rel="noreferrer noopener"` on purpose: the target gets neither a handle on this window nor the
 * referring URL, which can carry a pair and a timeframe.
 */
export function externalLink(href: string, text: Safe | string, cls = 'ext'): Safe {
  return html`<a class="${cls}" href="${href}" target="_blank" rel="noreferrer noopener">${text}</a>`;
}

/**
 * The reference links for one instrument: the chart on TradingView and the instrument or calendar
 * page on ForexFactory. Both are read-only destinations — nothing is fetched from them, because a
 * saved TradingView layout needs that user's own session and ForexFactory does not publish a feed
 * for its market pages. The economic calendar itself comes from the Fair Economy feed, not from here.
 */
export function referenceLinks(pair: string): Safe {
  const flat = pair.replace('/', '');
  const tvSymbol = pair === 'XAU/USD' ? 'OANDA:XAUUSD' : `FX:${flat}`;
  const ff =
    pair === 'XAU/USD'
      ? 'https://www.forexfactory.com/market/goldusd'
      : `https://www.forexfactory.com/market/${flat.toLowerCase()}`;
  return html`<p class="ref-links small">
${externalLink(`https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSymbol)}`, 'TradingView chart')}
${externalLink(ff, 'ForexFactory')}
${externalLink('https://www.forexfactory.com/calendar', 'ForexFactory calendar')}
</p>`;
}

export function directionIcon(direction: unknown): Safe {
  const d = String(direction ?? '').toLowerCase();
  if (d === 'bullish' || d === 'buy' || d === 'long' || d === 'up') return icon('trending-up', 'up');
  if (d === 'bearish' || d === 'sell' || d === 'short' || d === 'down') return icon('trending-down', 'down');
  return icon('minus', 'flat');
}

export function selectField(
  name: string,
  options: readonly string[],
  selected?: string | null,
  label?: string,
): Safe {
  const opts = join(
    options.map((o) => html`<option value="${o}"${raw(o === selected ? ' selected' : '')}>${o}</option>`),
  );
  const field = html`<select name="${name}">${opts}</select>`;
  return label ? html`<label>${label} ${field}</label>` : field;
}

export function textField(
  name: string,
  label: string,
  type = 'text',
  value: string | number | null = null,
  extra: Record<string, string> = {},
): Safe {
  const attrs = join(
    Object.entries(extra).map(([k, v]) => html` ${raw(k)}="${v}"`),
  );
  return html`<label>${label} <input name="${name}" type="${type}" value="${value ?? ''}"${attrs}></label>`;
}

export function button(text: Safe | string, cls = 'btn', type = 'submit'): Safe {
  return html`<button class="${cls}" type="${type}">${text}</button>`;
}

// ------------------------------------------------------------------ charts (inline SVG, no library)

export interface Candle {
  ts: string;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface Overlay {
  name: string;
  values: Array<number | null>;
  cls: string;
}

/** Candlestick chart with optional line overlays. Classes carry the colours, never a style attribute. */
export function candleChart(candles: readonly Candle[], overlays: readonly Overlay[] = []): Safe {
  if (!candles.length) return empty('No stored candles for this selection yet.');
  const W = 1000;
  const H = 340;
  const L = 8;
  const R = 70;
  const T = 10;
  const B = 24;
  const n = candles.length;
  const overlayValues = overlays.flatMap((o) => o.values.filter((v): v is number => v !== null));
  const lo = Math.min(...candles.map((c) => c.l), ...overlayValues);
  const hi = Math.max(...candles.map((c) => c.h), ...overlayValues);
  const span = hi - lo || 1;
  const y = (v: number): number => T + ((hi - v) / span) * (H - T - B);
  const cw = (W - L - R) / n;
  const x = (i: number): number => L + i * cw + cw / 2;
  const r = (v: number): string => v.toFixed(2);
  const parts: string[] = [];
  for (let k = 0; k <= 4; k++) {
    const v = lo + (span * k) / 4;
    parts.push(
      `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${r(y(v))}" y2="${r(y(v))}"/>` +
        `<text class="axis" x="${W - R + 6}" y="${r(y(v) + 3)}">${v.toFixed(hi > 20 ? 3 : 5)}</text>`,
    );
  }
  candles.forEach((c, i) => {
    const up = c.c >= c.o;
    const cls = up ? 'candle up' : 'candle down';
    const bodyTop = y(Math.max(c.o, c.c));
    const bodyH = Math.max(1, Math.abs(y(c.o) - y(c.c)));
    const bw = Math.max(1, cw * 0.6);
    parts.push(
      `<line class="${cls} wick" x1="${r(x(i))}" x2="${r(x(i))}" y1="${r(y(c.h))}" y2="${r(y(c.l))}"/>` +
        `<rect class="${cls}" x="${r(x(i) - bw / 2)}" y="${r(bodyTop)}" width="${r(bw)}" height="${r(bodyH)}"/>`,
    );
  });
  for (const o of overlays) {
    let d = '';
    let open = false;
    o.values.forEach((v, i) => {
      if (v === null) {
        open = false;
        return;
      }
      d += `${open ? 'L' : 'M'}${r(x(i))},${r(y(v))} `;
      open = true;
    });
    if (d) parts.push(`<path class="overlay ${o.cls}" d="${d.trim()}"/>`);
  }
  const legend = overlays.length
    ? html`<div class="legend">${join(
        overlays.map((o) => html`<span class="lg ${o.cls}">${o.name}</span>`),
      )}</div>`
    : raw('');
  return html`<div class="chart-wrap"><svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Candlestick chart">${raw(parts.join(''))}</svg>${legend}</div>`;
}

/** Simple line chart for equity curves and indicator panels. */
export function lineChart(
  points: Array<[string, number]>,
  options: { height?: number; cls?: string; label?: string } = {},
): Safe {
  if (points.length < 2) return empty('Not enough points to plot yet.');
  const W = 1000;
  const H = options.height ?? 200;
  const L = 8;
  const R = 70;
  const T = 10;
  const B = 20;
  const values = points.map((p) => p[1]);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const y = (v: number): string => (T + ((hi - v) / span) * (H - T - B)).toFixed(2);
  const x = (i: number): string => (L + (i / (points.length - 1)) * (W - L - R)).toFixed(2);
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p[1])}`).join(' ');
  const gridLines: string[] = [];
  for (let k = 0; k <= 3; k++) {
    const v = lo + (span * k) / 3;
    gridLines.push(
      `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>` +
        `<text class="axis" x="${W - R + 6}" y="${(Number(y(v)) + 3).toFixed(2)}">${v.toFixed(2)}</text>`,
    );
  }
  return html`<div class="chart-wrap"><svg class="chart line ${options.cls ?? ''}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${options.label ?? 'Line chart'}">${raw(gridLines.join(''))}<path class="series" d="${raw(d)}"/></svg></div>`;
}

export { icon };
