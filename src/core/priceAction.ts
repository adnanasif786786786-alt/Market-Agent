/**
 * Price-action analysis: swings, support/resistance, structure, breakouts, candlestick patterns.
 *
 * Swing points need `k` bars on each side, so a swing at bar *i* is only *known* at bar *i + k*.
 * Functions used by strategies return the *confirmed* version (shifted by k) to prevent look-ahead.
 */

import {
  type BoolSeries,
  type Candles,
  type Series,
  asSeries,
  centredMax,
  centredMin,
  filled,
  forwardFill,
  rollingMax,
  rollingMin,
  shift,
} from '../lib/series.js';
import { atr, ema } from './indicators.js';

export interface SwingPoints {
  swing_high: BoolSeries;
  swing_low: BoolSeries;
}

/** Mark swing highs/lows at the pivot bar (NOT causal — use for display or with a shift). */
export function swingPoints(c: Candles, k = 3): SwingPoints {
  const hmax = centredMax(c.high, k);
  const lmin = centredMin(c.low, k);
  return {
    swing_high: c.high.map((h, i) => hmax[i] !== null && h === hmax[i]),
    swing_low: c.low.map((l, i) => lmin[i] !== null && l === lmin[i]),
  };
}

export interface ConfirmedSwings {
  last_swing_high: Series;
  last_swing_low: Series;
  new_swing_high: BoolSeries;
  new_swing_low: BoolSeries;
}

/** Causal swing levels: at bar t, the most recent swing high/low that was confirmed by bar t. */
export function confirmedSwings(c: Candles, k = 3): ConfirmedSwings {
  const sp = swingPoints(c, k);
  const highAt: Series = c.high.map((h, i) => (sp.swing_high[i] ? h : null));
  const lowAt: Series = c.low.map((l, i) => (sp.swing_low[i] ? l : null));
  const shHigh = shift(highAt, k);
  const shLow = shift(lowAt, k);
  return {
    last_swing_high: forwardFill(shHigh),
    last_swing_low: forwardFill(shLow),
    new_swing_high: shHigh.map((v) => v !== null),
    new_swing_low: shLow.map((v) => v !== null),
  };
}

export interface Level {
  price: number;
  kind: 'support' | 'resistance';
  touches: number;
  last_touch: string;
}

/** Cluster confirmed swing points (within tolerance x ATR) into S/R levels, as known at the last bar. */
export function supportResistance(
  c: Candles,
  k = 3,
  toleranceAtr = 0.5,
  maxLevels = 6,
  lookback = 300,
): Level[] {
  const n = c.ts.length;
  if (n < 2 * k + 15) return [];
  const from = Math.max(0, n - lookback);
  const d: Candles = {
    ts: c.ts.slice(from),
    open: c.open.slice(from),
    high: c.high.slice(from),
    low: c.low.slice(from),
    close: c.close.slice(from),
    volume: c.volume.slice(from),
  };
  const m = d.ts.length;
  const sp = swingPoints(d, k);
  const a = atr(d, 14);
  const aLast = a[m - 1];
  if (aLast === null || aLast <= 0) return [];
  const tol = toleranceAtr * aLast;
  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= m - 1 - k; i++) {
    if (sp.swing_high[i]) pts.push([d.high[i], d.ts[i]]);
    if (sp.swing_low[i]) pts.push([d.low[i], d.ts[i]]);
  }
  pts.sort((x, y) => x[0] - y[0]);
  const clusters: Array<Array<[number, number]>> = [];
  for (const p of pts) {
    const current = clusters[clusters.length - 1];
    if (current) {
      const avg = current.reduce((s, q) => s + q[0], 0) / current.length;
      if (Math.abs(p[0] - avg) <= tol) {
        current.push(p);
        continue;
      }
    }
    clusters.push([p]);
  }
  const lastClose = d.close[m - 1];
  const levels: Level[] = clusters.map((cl) => {
    const price = cl.reduce((s, q) => s + q[0], 0) / cl.length;
    const rounded = Math.round(price * 1e6) / 1e6;
    return {
      price: rounded,
      kind: rounded < lastClose ? 'support' : 'resistance',
      touches: cl.length,
      last_touch: new Date(Math.max(...cl.map((q) => q[1]))).toISOString(),
    };
  });
  levels.sort((x, y) => y.touches - x.touches || Math.abs(x.price - lastClose) - Math.abs(y.price - lastClose));
  const chosen = levels.slice(0, maxLevels);
  chosen.sort((x, y) => x.price - y.price);
  return chosen;
}

export interface MarketStructure {
  structure: 'uptrend' | 'downtrend' | 'range' | 'insufficient_data';
  higher_high?: boolean;
  higher_low?: boolean;
  swing_highs: number[];
  swing_lows: number[];
}

/** Classify structure from recent confirmed swings: uptrend (HH+HL), downtrend (LH+LL) or range. */
export function marketStructure(c: Candles, k = 3, nSwings = 4): MarketStructure {
  const n = c.ts.length;
  const sp = swingPoints(c, k);
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = 0; i <= n - 1 - k; i++) {
    if (sp.swing_high[i]) highs.push(c.high[i]);
    if (sp.swing_low[i]) lows.push(c.low[i]);
  }
  const h = highs.slice(-nSwings);
  const l = lows.slice(-nSwings);
  if (h.length < 2 || l.length < 2) {
    return { structure: 'insufficient_data', swing_highs: h, swing_lows: l };
  }
  const hh = h[h.length - 1] > h[h.length - 2];
  const hl = l[l.length - 1] > l[l.length - 2];
  const structure = hh && hl ? 'uptrend' : !hh && !hl ? 'downtrend' : 'range';
  return { structure, higher_high: hh, higher_low: hl, swing_highs: h, swing_lows: l };
}

export interface Breakouts {
  breakout: BoolSeries;
  breakdown: BoolSeries;
  prior_high: Series;
  prior_low: Series;
}

/** Close above the prior n-bar high (breakout) or below the prior n-bar low (breakdown). */
export function breakouts(c: Candles, n = 20): Breakouts {
  const priorHigh = shift(rollingMax(asSeries(c.high), n), 1);
  const priorLow = shift(rollingMin(asSeries(c.low), n), 1);
  return {
    breakout: c.close.map((v, i) => priorHigh[i] !== null && v > (priorHigh[i] as number)),
    breakdown: c.close.map((v, i) => priorLow[i] !== null && v < (priorLow[i] as number)),
    prior_high: priorHigh,
    prior_low: priorLow,
  };
}

export const PATTERN_NAMES = [
  'doji',
  'bullish_engulfing',
  'bearish_engulfing',
  'hammer',
  'shooting_star',
  'bullish_pin',
  'bearish_pin',
  'inside_bar',
] as const;

export type PatternName = (typeof PATTERN_NAMES)[number];
export type Patterns = Record<PatternName, BoolSeries>;

export function candlestickPatterns(c: Candles): Patterns {
  const n = c.ts.length;
  const out = {} as Patterns;
  for (const p of PATTERN_NAMES) out[p] = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) {
    const o = c.open[i];
    const h = c.high[i];
    const l = c.low[i];
    const cl = c.close[i];
    const body = Math.abs(cl - o);
    const range = h - l;
    if (range === 0) continue; // a zero-range bar has no pattern (pandas yields NaN -> False)
    const upper = h - Math.max(o, cl);
    const lower = Math.min(o, cl) - l;
    out.doji[i] = body <= 0.1 * range;
    const bodyOrTenth = body > 0 ? body : range * 0.1;
    out.hammer[i] = lower >= 2 * body && upper <= 0.3 * bodyOrTenth && body > 0.05 * range;
    out.shooting_star[i] = upper >= 2 * body && lower <= 0.3 * bodyOrTenth && body > 0.05 * range;
    out.bullish_pin[i] = lower >= 0.6 * range && body <= 0.3 * range;
    out.bearish_pin[i] = upper >= 0.6 * range && body <= 0.3 * range;
    if (i > 0) {
      const po = c.open[i - 1];
      const pc = c.close[i - 1];
      const prevBody = Math.abs(pc - po);
      out.bullish_engulfing[i] = pc < po && cl > o && o <= pc && cl >= po && body > prevBody;
      out.bearish_engulfing[i] = pc > po && cl < o && o >= pc && cl <= po && body > prevBody;
      out.inside_bar[i] = h < c.high[i - 1] && l > c.low[i - 1];
    }
  }
  return out;
}

/** Pattern names that are true on the last bar. */
export function patternsOnLastBar(c: Candles): PatternName[] {
  const n = c.ts.length;
  if (!n) return [];
  const p = candlestickPatterns(c);
  return PATTERN_NAMES.filter((name) => p[name][n - 1]);
}

export interface TrendState {
  trend: 'uptrend' | 'downtrend' | 'mixed' | 'insufficient_data';
  score?: number;
  ma_bias?: number;
  structure?: string;
  ema_fast?: number;
  ema_slow?: number;
}

/** Combine moving-average position/slope with swing structure into a trend label. */
export function trendState(c: Candles, fast = 50, slow = 200, k = 3): TrendState {
  const n = c.ts.length;
  if (n < slow + 5) return { trend: 'insufficient_data' };
  const close = asSeries(c.close);
  const ef = ema(close, fast);
  const es = ema(close, slow);
  const efLast = ef[n - 1];
  const efPrev = ef[n - 6];
  const esLast = es[n - 1];
  if (efLast === null || efPrev === null || esLast === null) return { trend: 'insufficient_data' };
  const slope = (efLast - efPrev) / Math.max(Math.abs(efPrev), 1e-12);
  const maBias = efLast > esLast ? 1 : -1;
  const structure = marketStructure(c, k).structure;
  const sBias = structure === 'uptrend' ? 1 : structure === 'downtrend' ? -1 : 0;
  const score = 0.5 * maBias + 0.3 * sBias + 0.2 * (slope > 0 ? 1 : -1);
  const trend = score >= 0.5 ? 'uptrend' : score <= -0.5 ? 'downtrend' : 'mixed';
  return {
    trend,
    score: Math.round(score * 1000) / 1000,
    ma_bias: maBias,
    structure,
    ema_fast: efLast,
    ema_slow: esLast,
  };
}

export { filled };
