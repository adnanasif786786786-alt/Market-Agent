/**
 * Candle normalisation, validation, gap detection, freshness and resampling.
 *
 * Rules that are enforced here:
 *  * Timestamps are normalised to UTC; each timestamp marks the *start* of the bar.
 *  * Rows that violate OHLC consistency are removed and reported — never repaired by guessing.
 *  * Duplicates are removed (exact duplicates silently, conflicting duplicates keep the latest
 *    ingested row and are counted).
 *  * Missing candles are *detected and reported*, never filled with synthetic data.
 */

import { type Candles, asSeries, diff, emptyCandles, filled, rollingStd, shift } from '../lib/series.js';
import { DAY, MINUTE, startOfUtcWeekSunday, zonedTimeToUtc } from '../lib/time.js';
import { BARS_PER_YEAR, type Timeframe, tfMillis, tfMinutes } from './timeframes.js';
import { NY, isMarketOpen } from './sessions.js';

export interface RawCandle {
  ts: unknown;
  open: unknown;
  high: unknown;
  low: unknown;
  close: unknown;
  volume?: unknown;
}

export interface Gap {
  from: string;
  to: string;
  missing: number;
  possible_holiday?: boolean;
}

export interface ValidationReport {
  rows_in: number;
  rows_out: number;
  exact_duplicates: number;
  conflicting_duplicates: number;
  invalid_rows: number;
  invalid_examples: string[];
  missing_candles: number;
  gaps: Gap[];
  first_ts: string | null;
  last_ts: string | null;
}

function emptyReport(rowsIn = 0): ValidationReport {
  return {
    rows_in: rowsIn,
    rows_out: 0,
    exact_duplicates: 0,
    conflicting_duplicates: 0,
    invalid_rows: 0,
    invalid_examples: [],
    missing_candles: 0,
    gaps: [],
    first_ts: null,
    last_ts: null,
  };
}

const HAS_OFFSET = /([zZ]|[+-]\d{2}:?\d{2})$/;

/** Parse a provider timestamp; naive values are interpreted in `sourceTz` (documented per adapter). */
export function parseTs(value: unknown, sourceTz = 'UTC'): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const s = String(value).trim();
  if (HAS_OFFSET.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m;
  if (sourceTz === 'UTC') return Date.UTC(+y, +mo - 1, +d, +h, +mi, +se);
  return zonedTimeToUtc(sourceTz, +y, +mo, +d, +h, +mi, +se);
}

function numeric(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  return Number.isFinite(n) ? n : null;
}

/** Return a clean, UTC-indexed OHLCV frame plus a validation report. */
export function normalizeCandles(raw: RawCandle[], sourceTz = 'UTC'): { candles: Candles; report: ValidationReport } {
  const report = emptyReport(raw.length);
  if (!raw.length) return { candles: emptyCandles(), report };

  interface Parsed {
    ts: number;
    open: number | null;
    high: number | null;
    low: number | null;
    close: number | null;
    volume: number | null;
    order: number;
  }
  const parsed: Parsed[] = [];
  let unparseableTs = 0;
  raw.forEach((r, order) => {
    const ts = parseTs(r.ts, sourceTz);
    if (ts === null) {
      unparseableTs++;
      return;
    }
    parsed.push({
      ts,
      open: numeric(r.open),
      high: numeric(r.high),
      low: numeric(r.low),
      close: numeric(r.close),
      volume: numeric(r.volume),
      order,
    });
  });

  // exact duplicates: same timestamp and same values — drop silently, keeping the last
  const exactSeen = new Map<string, number>();
  const afterExact: Parsed[] = [];
  for (const p of parsed) {
    const key = `${p.ts}|${p.open}|${p.high}|${p.low}|${p.close}|${p.volume}`;
    const at = exactSeen.get(key);
    if (at === undefined) {
      exactSeen.set(key, afterExact.length);
      afterExact.push(p);
    } else {
      afterExact[at] = p;
      report.exact_duplicates++;
    }
  }

  // conflicting duplicates: same timestamp, different values — keep the latest row, count it
  const byTs = new Map<number, Parsed>();
  for (const p of afterExact) {
    if (byTs.has(p.ts)) report.conflicting_duplicates++;
    byTs.set(p.ts, p);
  }

  const kept: Parsed[] = [];
  for (const p of byTs.values()) {
    const bad =
      p.open === null ||
      p.high === null ||
      p.low === null ||
      p.close === null ||
      p.open <= 0 ||
      p.high <= 0 ||
      p.low <= 0 ||
      p.close <= 0 ||
      p.high < Math.max(p.open, p.close, p.low) ||
      p.low > Math.min(p.open, p.close, p.high) ||
      (p.volume !== null && p.volume < 0);
    if (bad) {
      report.invalid_rows++;
      if (report.invalid_examples.length < 5) report.invalid_examples.push(new Date(p.ts).toISOString());
      continue;
    }
    kept.push(p);
  }
  report.invalid_rows += unparseableTs;
  kept.sort((a, b) => a.ts - b.ts);

  const candles: Candles = {
    ts: kept.map((p) => p.ts),
    open: kept.map((p) => p.open as number),
    high: kept.map((p) => p.high as number),
    low: kept.map((p) => p.low as number),
    close: kept.map((p) => p.close as number),
    volume: kept.map((p) => p.volume),
  };
  report.rows_out = kept.length;
  if (kept.length) {
    report.first_ts = new Date(candles.ts[0]).toISOString();
    report.last_ts = new Date(candles.ts[kept.length - 1]).toISOString();
  }
  return { candles, report };
}

/** Vectorised isMarketOpen for a list of instants. */
export function marketOpenMask(ts: readonly number[]): boolean[] {
  return ts.map((t) => isMarketOpen(t));
}

function gapEntry(start: number, end: number, count: number): Gap {
  const sd = new Date(start);
  const ed = new Date(end);
  const isHoliday = (d: Date): boolean => {
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    return (m === 12 && day === 25) || (m === 1 && day === 1);
  };
  return {
    from: sd.toISOString(),
    to: ed.toISOString(),
    missing: count,
    possible_holiday: isHoliday(sd) || isHoliday(ed),
  };
}

/** Count candles missing during market hours. Returns [missingCount, gapRanges]. */
export function detectGaps(c: Candles, tf: Timeframe, maxListed = 50): [number, Gap[]] {
  const n = c.ts.length;
  if (n < 2) return [0, []];
  const first = c.ts[0];
  const lastTs = c.ts[n - 1];

  if (tf === '1d' || tf === '1w') {
    const limit = tf === '1d' ? 4 * DAY : 8 * DAY;
    const unit = tf === '1d' ? DAY : 7 * DAY;
    const gaps: Gap[] = [];
    let missing = 0;
    for (let i = 0; i < n - 1; i++) {
      const delta = c.ts[i + 1] - c.ts[i];
      if (delta <= limit) continue;
      const count = Math.max(Math.floor(delta / unit) - 1, 1);
      missing += count;
      if (gaps.length < maxListed) gaps.push(gapEntry(c.ts[i], c.ts[i + 1], count));
    }
    return [missing, gaps];
  }

  const step = tfMillis(tf);
  const have = new Set(c.ts);
  const missingTs: number[] = [];
  for (let t = first; t <= lastTs; t += step) {
    if (have.has(t)) continue;
    if (!isMarketOpen(t)) continue;
    missingTs.push(t);
  }
  if (!missingTs.length) return [0, []];
  const gaps: Gap[] = [];
  let start = missingTs[0];
  let prev = missingTs[0];
  let count = 1;
  for (let i = 1; i < missingTs.length; i++) {
    const t = missingTs[i];
    if (t - prev === step) {
      prev = t;
      count++;
      continue;
    }
    gaps.push(gapEntry(start, prev, count));
    start = t;
    prev = t;
    count = 1;
  }
  gaps.push(gapEntry(start, prev, count));
  return [missingTs.length, gaps.slice(0, maxListed)];
}

export function validate(
  raw: RawCandle[],
  tf: Timeframe,
  sourceTz = 'UTC',
): { candles: Candles; report: ValidationReport } {
  const { candles, report } = normalizeCandles(raw, sourceTz);
  const [missing, gaps] = detectGaps(candles, tf);
  report.missing_candles = missing;
  report.gaps = gaps;
  return { candles, report };
}

export type FreshnessStatus = 'fresh' | 'stale' | 'market_closed' | 'no_data';

export interface Freshness {
  status: FreshnessStatus;
  lag_seconds: number | null;
}

/** Classify how current the latest stored candle is. */
export function freshness(lastTs: number | string | null | undefined, tf: Timeframe, now = Date.now()): Freshness {
  const t = lastTs === null || lastTs === undefined || lastTs === '' ? null : typeof lastTs === 'number' ? lastTs : Date.parse(String(lastTs));
  if (t === null || Number.isNaN(t)) return { status: 'no_data', lag_seconds: null };
  const barEnd = t + tfMillis(tf);
  const lag = (now - barEnd) / 1000;
  if (!isMarketOpen(now)) return { status: 'market_closed', lag_seconds: Math.max(lag, 0) };
  const seconds = tfMinutes(tf) * 60;
  const grace = Math.max(120, seconds * 0.5);
  const allowed = seconds + grace; // the in-progress bar is never stored
  return { status: lag <= allowed ? 'fresh' : 'stale', lag_seconds: Math.max(lag, 0) };
}

/** Annualised close-to-close volatility (std of log returns, ddof = 1 equivalent window). */
export function historicalVolatility(close: readonly number[], window: number, barsPerYear: number) {
  const logs = diff(asSeries(close).map((v) => (v === null || v <= 0 ? null : Math.log(v))));
  const sd = rollingStd(logs, window);
  // rollingStd is population (ddof 0); rescale to the sample estimator used by pandas' default.
  const adj = window > 1 ? Math.sqrt(window / (window - 1)) : 1;
  return sd.map((v) => (v === null ? null : v * adj * Math.sqrt(barsPerYear)));
}

export function barsPerYear(tf: Timeframe): number {
  return BARS_PER_YEAR[tf];
}

function bucketStart(t: number, tf: Timeframe): number {
  if (tf === '1w') return startOfUtcWeekSunday(t);
  const step = tfMillis(tf);
  return Math.floor(t / step) * step;
}

/**
 * Aggregate lower-timeframe candles into higher-timeframe bars, emitting only *complete* bars.
 *
 * A target bar is complete when the source data extends to the end of the target period. Bars are
 * labelled by their start time (UTC alignment; daily bars use the UTC day, weekly bars start Sunday).
 */
export function resampleClosed(c: Candles, source: Timeframe, target: Timeframe): Candles {
  if (tfMinutes(target) <= tfMinutes(source)) throw new Error('target timeframe must be higher than source');
  const n = c.ts.length;
  if (!n) return emptyCandles();
  const buckets = new Map<number, { o: number; h: number; l: number; cl: number; v: number; hasV: boolean }>();
  const order: number[] = [];
  for (let i = 0; i < n; i++) {
    const key = bucketStart(c.ts[i], target);
    let b = buckets.get(key);
    if (!b) {
      b = { o: c.open[i], h: c.high[i], l: c.low[i], cl: c.close[i], v: 0, hasV: false };
      buckets.set(key, b);
      order.push(key);
    }
    b.h = Math.max(b.h, c.high[i]);
    b.l = Math.min(b.l, c.low[i]);
    b.cl = c.close[i];
    if (c.volume[i] !== null) {
      b.v += c.volume[i] as number;
      b.hasV = true;
    }
  }
  const lastCovered = c.ts[n - 1] + tfMillis(source);
  const span = target === '1w' ? 7 * DAY : tfMillis(target);
  const out = emptyCandles();
  order.sort((a, b) => a - b);
  for (const key of order) {
    if (key + span > lastCovered) continue; // incomplete target bar
    const b = buckets.get(key) as { o: number; h: number; l: number; cl: number; v: number; hasV: boolean };
    out.ts.push(key);
    out.open.push(b.o);
    out.high.push(b.h);
    out.low.push(b.l);
    out.close.push(b.cl);
    out.volume.push(b.hasV ? b.v : null);
  }
  delete out.provider;
  return out;
}

export { MINUTE, NY, filled, shift };
