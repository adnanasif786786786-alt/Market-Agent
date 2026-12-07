/**
 * Deterministic technical indicators.
 *
 * All functions are causal: the value at bar *t* depends only on bars <= t (verified by tests that
 * recompute on truncated history). Wilder-smoothed indicators (RSI, ATR, ADX) are seeded with a
 * simple average of the first *n* values, matching Wilder's original definition and common
 * charting packages.
 */

import {
  type BoolSeries,
  type Candles,
  type Series,
  asSeries,
  diff,
  filled,
  rollingMax,
  rollingMean,
  rollingMin,
  rollingStd,
  shift,
} from '../lib/series.js';

// ---------------------------------------------------------------- helpers

/** Wilder's RMA seeded with the SMA of the first n valid values. */
export function wilderSmooth(s: Series, n: number): Series {
  const out = filled(s.length);
  const validIdx: number[] = [];
  for (let i = 0; i < s.length; i++) if (s[i] !== null) validIdx.push(i);
  if (validIdx.length < n) return out;
  const start = validIdx[0];
  const seedEnd = start + n - 1;
  if (seedEnd >= s.length) return out;
  let sum = 0;
  for (let i = start; i <= seedEnd; i++) {
    const v = s[i];
    if (v === null) return out; // a hole inside the seed window leaves the series empty, as in pandas
    sum += v;
  }
  out[seedEnd] = sum / n;
  for (let i = seedEnd + 1; i < s.length; i++) {
    const prev = out[i - 1] as number;
    const v = s[i];
    out[i] = v === null ? prev : (prev * (n - 1) + v) / n;
  }
  return out;
}

export function trueRange(c: Candles): Series {
  const n = c.ts.length;
  const out = filled(n);
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      out[0] = c.high[0] - c.low[0];
      continue;
    }
    const pc = c.close[i - 1];
    out[i] = Math.max(c.high[i] - c.low[i], Math.abs(c.high[i] - pc), Math.abs(c.low[i] - pc));
  }
  return out;
}

// ---------------------------------------------------------------- trend

export function sma(s: Series, n: number): Series {
  return rollingMean(s, n);
}

/** EMA seeded with SMA(n) at bar n-1 (standard charting convention). */
export function ema(s: Series, n: number): Series {
  const out = filled(s.length);
  if (s.length < n || n <= 0) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = s[i];
    if (v === null) return out;
    sum += v;
  }
  const k = 2 / (n + 1);
  out[n - 1] = sum / n;
  for (let i = n; i < s.length; i++) {
    const v = s[i];
    const prev = out[i - 1] as number;
    out[i] = v === null ? prev : v * k + prev * (1 - k);
  }
  return out;
}

export interface Macd {
  macd: Series;
  signal: Series;
  hist: Series;
}

export function macd(s: Series, fast = 12, slow = 26, signalN = 9): Macd {
  const fastE = ema(s, fast);
  const slowE = ema(s, slow);
  const line: Series = s.map((_, i) => {
    const a = fastE[i];
    const b = slowE[i];
    return a === null || b === null ? null : a - b;
  });
  const firstValid = line.findIndex((v) => v !== null);
  const signal = filled(s.length);
  if (firstValid >= 0) {
    const sigTail = ema(line.slice(firstValid), signalN);
    for (let i = 0; i < sigTail.length; i++) signal[firstValid + i] = sigTail[i];
  }
  const hist: Series = line.map((v, i) => {
    const sg = signal[i];
    return v === null || sg === null ? null : v - sg;
  });
  return { macd: line, signal, hist };
}

export interface Adx {
  adx: Series;
  plus_di: Series;
  minus_di: Series;
}

export function adx(c: Candles, n = 14): Adx {
  const len = c.ts.length;
  const up = diff(asSeries(c.high));
  const down = diff(asSeries(c.low)).map((v) => (v === null ? null : -v));
  const plusDm = filled(len);
  const minusDm = filled(len);
  for (let i = 0; i < len; i++) {
    if (i === 0) continue; // the first bar has no directional movement
    const u = up[i] as number;
    const d = down[i] as number;
    plusDm[i] = u > d && u > 0 ? u : 0;
    minusDm[i] = d > u && d > 0 ? d : 0;
  }
  const tr = trueRange(c);
  tr[0] = null;
  const atrS = wilderSmooth(tr, n);
  const plusDi = filled(len);
  const minusDi = filled(len);
  const dx = filled(len);
  const sPlus = wilderSmooth(plusDm, n);
  const sMinus = wilderSmooth(minusDm, n);
  for (let i = 0; i < len; i++) {
    const a = atrS[i];
    const p = sPlus[i];
    const m = sMinus[i];
    if (a === null || a === 0 || p === null || m === null) continue;
    plusDi[i] = (100 * p) / a;
    minusDi[i] = (100 * m) / a;
    const denom = (plusDi[i] as number) + (minusDi[i] as number);
    if (denom === 0) continue;
    dx[i] = (100 * Math.abs((plusDi[i] as number) - (minusDi[i] as number))) / denom;
  }
  return { adx: wilderSmooth(dx, n), plus_di: plusDi, minus_di: minusDi };
}

export interface Supertrend {
  supertrend: Series;
  direction: Series;
}

/** Classic Supertrend. direction = +1 (bullish) / -1 (bearish). */
export function supertrend(c: Candles, n = 10, mult = 3.0): Supertrend {
  const a = atr(c, n);
  const len = c.ts.length;
  const upper = filled(len);
  const lower = filled(len);
  const st = filled(len);
  const dir = filled(len, 0);
  for (let i = 0; i < len; i++) {
    const av = a[i];
    if (av === null) continue;
    const hl2 = (c.high[i] + c.low[i]) / 2;
    const bu = hl2 + mult * av;
    const bl = hl2 - mult * av;
    if (i === 0 || upper[i - 1] === null) {
      upper[i] = bu;
      lower[i] = bl;
      dir[i] = c.close[i] >= hl2 ? 1 : -1;
    } else {
      const pu = upper[i - 1] as number;
      const pl = lower[i - 1] as number;
      upper[i] = bu < pu || c.close[i - 1] > pu ? bu : pu;
      lower[i] = bl > pl || c.close[i - 1] < pl ? bl : pl;
      const pd = dir[i - 1] as number;
      if (pd === -1 && c.close[i] > pu) dir[i] = 1;
      else if (pd === 1 && c.close[i] < pl) dir[i] = -1;
      else dir[i] = pd;
    }
    st[i] = dir[i] === 1 ? lower[i] : upper[i];
  }
  const direction: Series = st.map((v, i) => (v === null ? null : dir[i]));
  return { supertrend: st, direction };
}

// ---------------------------------------------------------------- momentum

export function rsi(s: Series, n = 14): Series {
  const d = diff(s);
  const gain = d.map((v) => (v === null ? null : Math.max(v, 0)));
  const loss = d.map((v) => (v === null ? null : Math.max(-v, 0)));
  const avgGain = wilderSmooth(gain, n);
  const avgLoss = wilderSmooth(loss, n);
  return avgGain.map((g, i) => {
    const l = avgLoss[i];
    if (g === null) return null;
    if (l === null) return null;
    if (l === 0) return g === 0 ? 50 : 100;
    const rs = g / l;
    return 100 - 100 / (1 + rs);
  });
}

export interface Stochastic {
  k: Series;
  d: Series;
}

export function stochastic(c: Candles, k = 14, smoothK = 3, dN = 3): Stochastic {
  const ll = rollingMin(asSeries(c.low), k);
  const hh = rollingMax(asSeries(c.high), k);
  const raw: Series = c.close.map((close, i) => {
    const lo = ll[i];
    const hi = hh[i];
    if (lo === null || hi === null) return null;
    const range = hi - lo;
    return range === 0 ? null : (100 * (close - lo)) / range;
  });
  const kLine = rollingMean(raw, smoothK);
  return { k: kLine, d: rollingMean(kLine, dN) };
}

export function cci(c: Candles, n = 20): Series {
  const tp: Series = c.close.map((close, i) => (c.high[i] + c.low[i] + close) / 3);
  const ma = rollingMean(tp, n);
  const out = filled(c.ts.length);
  for (let i = n - 1; i < tp.length; i++) {
    const m = ma[i];
    if (m === null) continue;
    let acc = 0;
    for (let j = i - n + 1; j <= i; j++) acc += Math.abs((tp[j] as number) - m);
    const mad = acc / n;
    if (mad === 0) continue;
    out[i] = ((tp[i] as number) - m) / (0.015 * mad);
  }
  return out;
}

export function roc(s: Series, n = 12): Series {
  const prev = shift(s, n);
  return s.map((v, i) => {
    const p = prev[i];
    if (v === null || p === null || p === 0) return null;
    return 100 * (v / p - 1);
  });
}

// ---------------------------------------------------------------- volatility

export function atr(c: Candles, n = 14): Series {
  return wilderSmooth(trueRange(c), n);
}

export interface Bollinger {
  mid: Series;
  upper: Series;
  lower: Series;
  width: Series;
  pct_b: Series;
}

export function bollinger(s: Series, n = 20, k = 2.0): Bollinger {
  const mid = sma(s, n);
  const sd = rollingStd(s, n);
  const upper = mid.map((m, i) => (m === null || sd[i] === null ? null : m + k * (sd[i] as number)));
  const lower = mid.map((m, i) => (m === null || sd[i] === null ? null : m - k * (sd[i] as number)));
  const width = mid.map((m, i) => {
    const u = upper[i];
    const l = lower[i];
    return m === null || u === null || l === null || m === 0 ? null : (u - l) / m;
  });
  const pctB = s.map((v, i) => {
    const u = upper[i];
    const l = lower[i];
    if (v === null || u === null || l === null) return null;
    const range = u - l;
    return range === 0 ? null : (v - l) / range;
  });
  return { mid, upper, lower, width, pct_b: pctB };
}

export interface Keltner {
  mid: Series;
  upper: Series;
  lower: Series;
}

export function keltner(c: Candles, n = 20, atrN = 10, mult = 2.0): Keltner {
  const mid = ema(asSeries(c.close), n);
  const a = atr(c, atrN);
  return {
    mid,
    upper: mid.map((m, i) => (m === null || a[i] === null ? null : m + mult * (a[i] as number))),
    lower: mid.map((m, i) => (m === null || a[i] === null ? null : m - mult * (a[i] as number))),
  };
}

// ---------------------------------------------------------------- volume

export function obv(c: Candles): Series {
  if (c.volume.every((v) => v === null)) return filled(c.ts.length);
  const d = diff(asSeries(c.close));
  const out = filled(c.ts.length);
  let acc = 0;
  for (let i = 0; i < c.ts.length; i++) {
    const s = d[i] === null ? 0 : Math.sign(d[i] as number);
    acc += s * (c.volume[i] ?? 0);
    out[i] = acc;
  }
  return out;
}

export function relativeVolume(c: Candles, n = 20): Series {
  const vol = c.volume;
  if (vol.every((v) => v === null) || vol.every((v) => (v ?? 0) === 0)) return filled(c.ts.length);
  const avg = sma(vol, n);
  return vol.map((v, i) => {
    const a = avg[i];
    return v === null || a === null || a === 0 ? null : v / a;
  });
}

export function volumeIsMeaningful(c: Candles): boolean {
  const n = c.volume.length;
  if (!n) return false;
  const present = c.volume.filter((v) => v !== null).length / n;
  const positive = c.volume.filter((v) => (v ?? 0) > 0).length / n;
  return present > 0.9 && positive > 0.9;
}

// ---------------------------------------------------------------- configuration + bundle

export interface IndicatorConfig {
  sma_fast: number;
  sma_slow: number;
  ema_fast: number;
  ema_mid: number;
  ema_slow: number;
  macd_fast: number;
  macd_slow: number;
  macd_signal: number;
  adx_n: number;
  supertrend_n: number;
  supertrend_mult: number;
  rsi_n: number;
  stoch_k: number;
  stoch_smooth: number;
  stoch_d: number;
  cci_n: number;
  roc_n: number;
  atr_n: number;
  bb_n: number;
  bb_k: number;
  kc_n: number;
  kc_atr_n: number;
  kc_mult: number;
}

export const DEFAULT_INDICATOR_CONFIG: IndicatorConfig = {
  sma_fast: 20,
  sma_slow: 50,
  ema_fast: 20,
  ema_mid: 50,
  ema_slow: 200,
  macd_fast: 12,
  macd_slow: 26,
  macd_signal: 9,
  adx_n: 14,
  supertrend_n: 10,
  supertrend_mult: 3.0,
  rsi_n: 14,
  stoch_k: 14,
  stoch_smooth: 3,
  stoch_d: 3,
  cci_n: 20,
  roc_n: 12,
  atr_n: 14,
  bb_n: 20,
  bb_k: 2.0,
  kc_n: 20,
  kc_atr_n: 10,
  kc_mult: 2.0,
};

export class ConfigError extends Error {}

export function indicatorConfig(d: Record<string, unknown> | null | undefined): IndicatorConfig {
  const out: IndicatorConfig = { ...DEFAULT_INDICATOR_CONFIG };
  for (const [k, v] of Object.entries(d ?? {})) {
    if (!(k in out)) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new ConfigError(`indicator parameter ${k} must be a positive number`);
    }
    (out as unknown as Record<string, number>)[k] = v;
  }
  return out;
}

export interface IndicatorBundle {
  sma_fast: Series;
  sma_slow: Series;
  ema_fast: Series;
  ema_mid: Series;
  ema_slow: Series;
  macd: Series;
  macd_signal: Series;
  macd_hist: Series;
  adx: Series;
  plus_di: Series;
  minus_di: Series;
  supertrend: Series;
  supertrend_dir: Series;
  rsi: Series;
  stoch_k: Series;
  stoch_d: Series;
  cci: Series;
  roc: Series;
  atr: Series;
  bb_mid: Series;
  bb_upper: Series;
  bb_lower: Series;
  bb_width: Series;
  bb_pct_b: Series;
  kc_mid: Series;
  kc_upper: Series;
  kc_lower: Series;
  obv: Series;
  rel_volume: Series;
}

export const BUNDLE_KEYS: Array<keyof IndicatorBundle> = [
  'sma_fast',
  'sma_slow',
  'ema_fast',
  'ema_mid',
  'ema_slow',
  'macd',
  'macd_signal',
  'macd_hist',
  'adx',
  'plus_di',
  'minus_di',
  'supertrend',
  'supertrend_dir',
  'rsi',
  'stoch_k',
  'stoch_d',
  'cci',
  'roc',
  'atr',
  'bb_mid',
  'bb_upper',
  'bb_lower',
  'bb_width',
  'bb_pct_b',
  'kc_mid',
  'kc_upper',
  'kc_lower',
  'obv',
  'rel_volume',
];

/** Compute the full indicator set; every series is aligned with `c`. */
export function computeAll(c: Candles, cfg: IndicatorConfig = DEFAULT_INDICATOR_CONFIG): IndicatorBundle {
  const close = asSeries(c.close);
  const m = macd(close, cfg.macd_fast, cfg.macd_slow, cfg.macd_signal);
  const a = adx(c, cfg.adx_n);
  const st = supertrend(c, cfg.supertrend_n, cfg.supertrend_mult);
  const so = stochastic(c, cfg.stoch_k, cfg.stoch_smooth, cfg.stoch_d);
  const bb = bollinger(close, cfg.bb_n, cfg.bb_k);
  const kc = keltner(c, cfg.kc_n, cfg.kc_atr_n, cfg.kc_mult);
  return {
    sma_fast: sma(close, cfg.sma_fast),
    sma_slow: sma(close, cfg.sma_slow),
    ema_fast: ema(close, cfg.ema_fast),
    ema_mid: ema(close, cfg.ema_mid),
    ema_slow: ema(close, cfg.ema_slow),
    macd: m.macd,
    macd_signal: m.signal,
    macd_hist: m.hist,
    adx: a.adx,
    plus_di: a.plus_di,
    minus_di: a.minus_di,
    supertrend: st.supertrend,
    supertrend_dir: st.direction,
    rsi: rsi(close, cfg.rsi_n),
    stoch_k: so.k,
    stoch_d: so.d,
    cci: cci(c, cfg.cci_n),
    roc: roc(close, cfg.roc_n),
    atr: atr(c, cfg.atr_n),
    bb_mid: bb.mid,
    bb_upper: bb.upper,
    bb_lower: bb.lower,
    bb_width: bb.width,
    bb_pct_b: bb.pct_b,
    kc_mid: kc.mid,
    kc_upper: kc.upper,
    kc_lower: kc.lower,
    obv: obv(c),
    rel_volume: relativeVolume(c),
  };
}

/** Last value of every bundle series, as the dashboard and signal engine consume it. */
export function lastOf(bundle: IndicatorBundle): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const k of BUNDLE_KEYS) {
    const s = bundle[k];
    out[k] = s.length ? (s[s.length - 1] ?? null) : null;
  }
  return out;
}

export type { BoolSeries, Series, Candles };
