/**
 * Strategy interface, metadata and look-ahead guard.
 *
 * A strategy produces boolean signal columns from closed bars only:
 *     long_entry, short_entry, long_exit, short_exit
 * The backtester acts on a signal at bar t by filling at the OPEN of bar t+1. Stops and targets are
 * derived from ATR at the signal bar (`stop_atr` x ATR, target = `rr` x stop distance).
 */

import type { BoolSeries, Candles } from '../../lib/series.js';
import { slice } from '../../lib/series.js';
import { type Timeframe, isIntraday } from '../timeframes.js';

export const SIGNAL_COLS = ['long_entry', 'short_entry', 'long_exit', 'short_exit'] as const;
export type SignalCol = (typeof SIGNAL_COLS)[number];
export type SignalFrame = Record<SignalCol, BoolSeries>;

export const RISK_DEFAULTS: Record<string, number> = { stop_atr: 1.5, rr: 2.0, max_bars: 100, atr_n: 14 };

export interface StrategyMeta {
  slug: string;
  name: string;
  description: string;
  entry_rules: string;
  exit_rules: string;
  indicators: string[];
  timeframes: string[];
  market_conditions: string;
  limitations: string;
  default_params: Record<string, number>;
  intraday_only?: boolean;
}

export type Params = Record<string, number>;

export function emptySignals(n: number): SignalFrame {
  return {
    long_entry: new Array<boolean>(n).fill(false),
    short_entry: new Array<boolean>(n).fill(false),
    long_exit: new Array<boolean>(n).fill(false),
    short_exit: new Array<boolean>(n).fill(false),
  };
}

export abstract class Strategy {
  static meta: StrategyMeta;
  readonly params: Params;

  constructor(params?: Params | null) {
    const meta = (this.constructor as typeof Strategy).meta;
    const merged: Params = { ...RISK_DEFAULTS, ...meta.default_params, ...(params ?? {}) };
    for (const [k, v] of Object.entries(merged)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`parameter ${k} must be a number`);
      if (v < 0) throw new Error(`parameter ${k} must be non-negative`);
    }
    this.params = merged;
  }

  get meta(): StrategyMeta {
    return (this.constructor as typeof Strategy).meta;
  }

  get slug(): string {
    return this.meta.slug;
  }

  supports(tf: Timeframe): boolean {
    return !(this.meta.intraday_only && !isIntraday(tf));
  }

  protected abstract build(c: Candles, tf: Timeframe): Partial<SignalFrame>;

  signals(c: Candles, tf: Timeframe): SignalFrame {
    const n = c.ts.length;
    if (!this.supports(tf)) return emptySignals(n);
    const partial = this.build(c, tf);
    const out = emptySignals(n);
    for (const col of SIGNAL_COLS) {
      const s = partial[col];
      if (!s) continue;
      for (let i = 0; i < n; i++) out[col][i] = Boolean(s[i]);
    }
    // Never enter long and short on the same bar.
    for (let i = 0; i < n; i++) {
      if (out.long_entry[i] && out.short_entry[i]) {
        out.long_entry[i] = false;
        out.short_entry[i] = false;
      }
    }
    return out;
  }
}

export type StrategyClass = (new (params?: Params | null) => Strategy) & { meta: StrategyMeta };

/**
 * Recompute signals on truncated history; any change in a past signal is look-ahead.
 * Returns a list of problems (empty means the strategy is causal on this data).
 */
export function checkCausality(
  strategy: Strategy,
  c: Candles,
  tf: Timeframe,
  checkpoints = 6,
  minBars = 250,
): string[] {
  const problems: string[] = [];
  const n = c.ts.length;
  if (n <= minBars) return problems;
  const full = strategy.signals(c, tf);
  for (let step = 0; step < checkpoints; step++) {
    const cut = Math.round(minBars + ((n - 1 - minBars) * step) / Math.max(checkpoints - 1, 1));
    const part = strategy.signals(slice(c, 0, cut), tf);
    let firstDiff = -1;
    for (let i = 0; i < cut && firstDiff < 0; i++) {
      for (const col of SIGNAL_COLS) {
        if (part[col][i] !== full[col][i]) {
          firstDiff = i;
          break;
        }
      }
    }
    if (firstDiff >= 0) {
      problems.push(
        `${strategy.slug}: signal at ${new Date(c.ts[firstDiff]).toISOString()} changes when future bars are added (cut=${cut})`,
      );
    }
  }
  return problems;
}
