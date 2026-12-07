/** Multi-timeframe analysis: per-timeframe bias, weighted agreement and explicit conflicts. */

import { type Candles, asSeries, clamp, dropNull, percentileOfLast, slice, tail } from '../lib/series.js';
import { atr, ema, macd, roc, rsi } from './indicators.js';
import { trendState } from './priceAction.js';
import { type Timeframe, tfMinutes } from './timeframes.js';

export const ROLES: Record<Timeframe, string> = {
  '1w': 'long-term context',
  '1d': 'broader trend',
  '4h': 'intermediate market structure',
  '1h': 'momentum',
  '30m': 'short-term conditions',
  '15m': 'short-term conditions',
  '5m': 'execution-level noise',
  '1m': 'execution-level noise',
};

export const WEIGHTS: Record<Timeframe, number> = {
  '1w': 0.1,
  '1d': 0.35,
  '4h': 0.25,
  '1h': 0.2,
  '30m': 0.1,
  '15m': 0.1,
  '5m': 0.05,
  '1m': 0.02,
};

export const MIN_BARS = 60;

function label(x: number): 'bullish' | 'bearish' | 'neutral' {
  return x > 0.2 ? 'bullish' : x < -0.2 ? 'bearish' : 'neutral';
}

export interface TimeframeAnalysis {
  timeframe: Timeframe;
  status: 'ok' | 'insufficient_data';
  bars: number;
  role?: string;
  last_bar?: string;
  trend_score?: number;
  momentum_score?: number;
  bias?: number;
  label?: 'bullish' | 'bearish' | 'neutral';
  rsi?: number | null;
  macd_hist?: number | null;
  atr?: number | null;
  atr_percentile?: number | null;
  structure?: string | null;
}

export function analyzeTimeframe(c: Candles, tf: Timeframe): TimeframeAnalysis {
  const n = c.ts.length;
  if (n < MIN_BARS) return { timeframe: tf, status: 'insufficient_data', bars: n };
  const close = asSeries(c.close);
  const ts = n >= 205 ? trendState(c) : null;
  let trendScore: number;
  if (ts && ts.trend !== 'insufficient_data' && ts.score !== undefined) {
    trendScore = clamp(ts.score, -1, 1);
  } else {
    const e20 = ema(close, 20);
    const e50 = ema(close, 50);
    const a = e20[n - 1];
    const b = e50[n - 1];
    trendScore = a !== null && b !== null && a > b ? 0.6 : -0.6;
  }
  const r = rsi(close)[n - 1];
  const hist = macd(close).hist[n - 1];
  const rc = roc(close, 12)[n - 1];
  let mom = 0;
  if (r !== null) mom += 0.5 * clamp((r - 50) / 20, -1, 1);
  if (hist !== null) mom += 0.3 * Math.sign(hist);
  if (rc !== null) mom += 0.2 * Math.sign(rc);
  const atrSeries = atr(c);
  const atrVals = dropNull(atrSeries);
  const atrLast = atrVals.length ? atrVals[atrVals.length - 1] : null;
  const volPct = atrVals.length ? percentileOfLast(atrSeries, 200) : null;
  const bias = 0.6 * trendScore + 0.4 * mom;
  return {
    timeframe: tf,
    role: ROLES[tf] ?? '',
    status: 'ok',
    bars: n,
    last_bar: new Date(c.ts[n - 1]).toISOString(),
    trend_score: Math.round(trendScore * 1000) / 1000,
    momentum_score: Math.round(mom * 1000) / 1000,
    bias: Math.round(bias * 1000) / 1000,
    label: label(bias),
    rsi: r === null ? null : Math.round(r * 100) / 100,
    macd_hist: hist,
    atr: atrLast,
    atr_percentile: volPct === null ? null : Math.round(volPct * 1000) / 1000,
    structure: ts ? (ts.structure ?? null) : null,
  };
}

export interface MtfConflict {
  higher: Timeframe;
  lower: Timeframe;
  explanation: string;
}

export interface MtfResult {
  status: 'ok' | 'insufficient_data';
  timeframes: TimeframeAnalysis[];
  agreement: number;
  label: 'aligned_bullish' | 'aligned_bearish' | 'conflicting' | 'mixed' | 'insufficient_data';
  conflicts: MtfConflict[];
  explanation: string;
}

const signed = (v: number): string => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;

export function multiTimeframe(frames: Array<{ tf: Timeframe; candles: Candles }>): MtfResult {
  const results = frames.map(({ tf, candles }) => analyzeTimeframe(candles, tf));
  const ordered = [...results].sort((a, b) => tfMinutes(b.timeframe) - tfMinutes(a.timeframe));
  const ok = ordered.filter((r) => r.status === 'ok');
  if (ok.length < 2) {
    return {
      status: 'insufficient_data',
      timeframes: ordered,
      agreement: 0,
      label: 'insufficient_data',
      conflicts: [],
      explanation: 'Fewer than two timeframes have enough history for comparison.',
    };
  }
  const wsum = ok.reduce((s, r) => s + WEIGHTS[r.timeframe], 0);
  const agreement = ok.reduce((s, r) => s + WEIGHTS[r.timeframe] * (r.bias as number), 0) / wsum;
  const conflicts: MtfConflict[] = [];
  for (let i = 0; i < ok.length; i++) {
    for (let j = i + 1; j < ok.length; j++) {
      const hi = ok[i];
      const lo = ok[j];
      const bh = hi.bias as number;
      const bl = lo.bias as number;
      if (Math.abs(bh) > 0.3 && Math.abs(bl) > 0.3 && Math.sign(bh) !== Math.sign(bl)) {
        conflicts.push({
          higher: hi.timeframe,
          lower: lo.timeframe,
          explanation:
            `${hi.timeframe} ${ROLES[hi.timeframe] ?? ''} is ${label(bh)} (${signed(bh)}) while ` +
            `${lo.timeframe} ${ROLES[lo.timeframe] ?? ''} is ${label(bl)} (${signed(bl)}).`,
        });
      }
    }
  }
  const strong = ok.filter((r) => Math.abs(r.bias as number) > 0.2).map((r) => Math.sign(r.bias as number));
  const aligned = strong.length === ok.length && new Set(strong).size === 1;
  let lbl: MtfResult['label'];
  if (aligned) lbl = strong[0] > 0 ? 'aligned_bullish' : 'aligned_bearish';
  else if (conflicts.length) lbl = 'conflicting';
  else lbl = 'mixed';
  let explanation = `Weighted agreement ${signed(agreement)} across ${ok.length} timeframes.`;
  if (conflicts.length) explanation += ` Conflicts: ${conflicts.map((c) => c.explanation).join(' ')}`;
  return {
    status: 'ok',
    timeframes: ordered,
    agreement: Math.round(agreement * 1000) / 1000,
    label: lbl,
    conflicts,
    explanation,
  };
}

export { slice, tail };
