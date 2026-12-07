/**
 * Minimal numeric-series toolkit: the pandas/NumPy replacement.
 *
 * A Series is a plain array where `null` stands for "not available" (pandas' NaN). Every helper
 * here is causal — the value at index i is computed from indices <= i — except the explicitly
 * centred window used for swing pivots, which the price-action module shifts before use.
 */

export type Series = Array<number | null>;
export type BoolSeries = boolean[];

/** OHLCV frame in column form, indexed by bar-start timestamps in epoch millis. */
export interface Candles {
  ts: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: Array<number | null>;
  /** Per-row data provider, when loaded from storage. */
  provider?: string[];
}

export function emptyCandles(): Candles {
  return { ts: [], open: [], high: [], low: [], close: [], volume: [], provider: [] };
}

export function candleCount(c: Candles): number {
  return c.ts.length;
}

/** Rows [from, to) as a new frame. Negative `from` counts back from the end, like df.iloc[-n:]. */
export function slice(c: Candles, from: number, to?: number): Candles {
  const n = c.ts.length;
  const a = from < 0 ? Math.max(0, n + from) : Math.min(from, n);
  const b = to === undefined ? n : to < 0 ? Math.max(0, n + to) : Math.min(to, n);
  const out: Candles = {
    ts: c.ts.slice(a, b),
    open: c.open.slice(a, b),
    high: c.high.slice(a, b),
    low: c.low.slice(a, b),
    close: c.close.slice(a, b),
    volume: c.volume.slice(a, b),
  };
  if (c.provider) out.provider = c.provider.slice(a, b);
  return out;
}

export function tail<T>(arr: T[], n: number): T[] {
  return n >= arr.length ? arr.slice() : arr.slice(arr.length - n);
}

export function last<T>(arr: T[]): T | undefined {
  return arr.length ? arr[arr.length - 1] : undefined;
}

/** Finite number or null — the single gate every reading passes through before it is reported. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function filled(n: number, v: number | null = null): Series {
  return new Array<number | null>(n).fill(v);
}

export function mapSeries(s: Series, fn: (v: number, i: number) => number | null): Series {
  return s.map((v, i) => (v === null ? null : fn(v, i)));
}

export function shift(s: Series, k = 1): Series {
  const out = filled(s.length);
  for (let i = k; i < s.length; i++) out[i] = s[i - k] ?? null;
  return out;
}

export function shiftBool(s: BoolSeries, k = 1, fill = false): BoolSeries {
  const out = new Array<boolean>(s.length).fill(fill);
  for (let i = k; i < s.length; i++) out[i] = s[i - k];
  return out;
}

export function diff(s: Series, k = 1): Series {
  const out = filled(s.length);
  for (let i = k; i < s.length; i++) {
    const a = s[i];
    const b = s[i - k];
    out[i] = a === null || b === null ? null : a - b;
  }
  return out;
}

export function forwardFill(s: Series): Series {
  const out = filled(s.length);
  let carry: number | null = null;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== null) carry = s[i];
    out[i] = carry;
  }
  return out;
}

export function rollingMean(s: Series, n: number): Series {
  const out = filled(s.length);
  if (n <= 0) return out;
  let sum = 0;
  let bad = 0;
  for (let i = 0; i < s.length; i++) {
    const v = s[i];
    if (v === null) bad++;
    else sum += v;
    if (i >= n) {
      const drop = s[i - n];
      if (drop === null) bad--;
      else sum -= drop;
    }
    if (i >= n - 1 && bad === 0) out[i] = sum / n;
  }
  return out;
}

/** Population standard deviation (ddof = 0), matching pandas' `.std(ddof=0)`. */
export function rollingStd(s: Series, n: number): Series {
  const out = filled(s.length);
  for (let i = n - 1; i < s.length; i++) {
    let sum = 0;
    let ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      const v = s[j];
      if (v === null) {
        ok = false;
        break;
      }
      sum += v;
    }
    if (!ok) continue;
    const mean = sum / n;
    let acc = 0;
    for (let j = i - n + 1; j <= i; j++) acc += ((s[j] as number) - mean) ** 2;
    out[i] = Math.sqrt(acc / n);
  }
  return out;
}

export function rollingMin(s: Series, n: number): Series {
  return rollingExtreme(s, n, Math.min);
}

export function rollingMax(s: Series, n: number): Series {
  return rollingExtreme(s, n, Math.max);
}

function rollingExtreme(s: Series, n: number, pick: (a: number, b: number) => number): Series {
  const out = filled(s.length);
  for (let i = n - 1; i < s.length; i++) {
    let acc: number | null = null;
    let ok = true;
    for (let j = i - n + 1; j <= i; j++) {
      const v = s[j];
      if (v === null) {
        ok = false;
        break;
      }
      acc = acc === null ? v : pick(acc, v);
    }
    if (ok) out[i] = acc;
  }
  return out;
}

/** Centred rolling extreme (window 2k+1): NOT causal, used only for pivot detection. */
export function centredMax(s: readonly number[], k: number): Series {
  const n = s.length;
  const out = filled(n);
  for (let i = k; i < n - k; i++) {
    let m = s[i - k];
    for (let j = i - k + 1; j <= i + k; j++) m = Math.max(m, s[j]);
    out[i] = m;
  }
  return out;
}

export function centredMin(s: readonly number[], k: number): Series {
  const n = s.length;
  const out = filled(n);
  for (let i = k; i < n - k; i++) {
    let m = s[i - k];
    for (let j = i - k + 1; j <= i + k; j++) m = Math.min(m, s[j]);
    out[i] = m;
  }
  return out;
}

export function cumsum(s: Series): Series {
  const out = filled(s.length);
  let acc = 0;
  for (let i = 0; i < s.length; i++) {
    acc += s[i] ?? 0;
    out[i] = acc;
  }
  return out;
}

export function sign(v: number | null): number | null {
  if (v === null) return null;
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function mean(values: readonly number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : Number.NaN;
}

export function dropNull(s: Series): number[] {
  const out: number[] = [];
  for (const v of s) if (v !== null) out.push(v);
  return out;
}

/** Fraction of the last `window` non-null values that are <= the final value (a percentile rank). */
export function percentileOfLast(s: Series, window: number): number | null {
  const vals = dropNull(s);
  if (!vals.length) return null;
  const recent = tail(vals, window);
  const current = vals[vals.length - 1];
  let n = 0;
  for (const v of recent) if (v <= current) n++;
  return recent.length ? n / recent.length : null;
}

export function round(v: number | null | undefined, digits = 2): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** Element-wise comparison helpers, kept as named functions so strategy rules read like the docs. */
export function crossAbove(a: Series, b: Series | number): BoolSeries {
  const bs = typeof b === 'number' ? filled(a.length, b) : b;
  const bPrev = typeof b === 'number' ? filled(a.length, b) : shift(bs);
  const aPrev = shift(a);
  return a.map((v, i) => {
    const bv = bs[i];
    const ap = aPrev[i];
    const bp = bPrev[i];
    if (v === null || bv === null || ap === null || bp === null) return false;
    return v > bv && ap <= bp;
  });
}

export function crossBelow(a: Series, b: Series | number): BoolSeries {
  const bs = typeof b === 'number' ? filled(a.length, b) : b;
  const bPrev = typeof b === 'number' ? filled(a.length, b) : shift(bs);
  const aPrev = shift(a);
  return a.map((v, i) => {
    const bv = bs[i];
    const ap = aPrev[i];
    const bp = bPrev[i];
    if (v === null || bv === null || ap === null || bp === null) return false;
    return v < bv && ap >= bp;
  });
}

export function gt(a: Series, b: Series | number): BoolSeries {
  const bs = typeof b === 'number' ? filled(a.length, b) : b;
  return a.map((v, i) => v !== null && bs[i] !== null && v > (bs[i] as number));
}

export function lt(a: Series, b: Series | number): BoolSeries {
  const bs = typeof b === 'number' ? filled(a.length, b) : b;
  return a.map((v, i) => v !== null && bs[i] !== null && v < (bs[i] as number));
}

export function gte(a: Series, b: Series | number): BoolSeries {
  const bs = typeof b === 'number' ? filled(a.length, b) : b;
  return a.map((v, i) => v !== null && bs[i] !== null && v >= (bs[i] as number));
}

export function lte(a: Series, b: Series | number): BoolSeries {
  const bs = typeof b === 'number' ? filled(a.length, b) : b;
  return a.map((v, i) => v !== null && bs[i] !== null && v <= (bs[i] as number));
}

export function and(...xs: BoolSeries[]): BoolSeries {
  const n = xs[0]?.length ?? 0;
  const out = new Array<boolean>(n).fill(true);
  for (let i = 0; i < n; i++) for (const x of xs) if (!x[i]) { out[i] = false; break; }
  return out;
}

export function or(...xs: BoolSeries[]): BoolSeries {
  const n = xs[0]?.length ?? 0;
  const out = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) for (const x of xs) if (x[i]) { out[i] = true; break; }
  return out;
}

export function not(x: BoolSeries): BoolSeries {
  return x.map((v) => !v);
}

export function anyTrue(x: BoolSeries): boolean {
  return x.some(Boolean);
}

/** Numbers as a plain series (no nulls), for OHLC columns. */
export function asSeries(values: readonly number[]): Series {
  return values.slice();
}
