/**
 * Event-driven historical backtester (research only — simulated trades, no orders).
 *
 * Bias controls
 * -------------
 *  * Look-ahead: signals are evaluated on the CLOSE of bar t and filled at the OPEN of bar t+1.
 *    Stops/targets use ATR from the signal bar. Strategies are verified causal by `checkCausality`.
 *  * Intrabar ambiguity: if a bar touches both stop and target, the STOP is assumed first
 *    (conservative). Gaps through a stop fill at the bar's open.
 *  * Costs: half the configured spread plus slippage is paid on entry and again on exit; optional
 *    commission (in pips, round trip).
 *  * Data selection: walk-forward folds choose parameters on in-sample data only and report
 *    out-of-sample results separately. Results are only as representative as the data supplied.
 *
 * Prices are assumed to be mid prices (as provided by most data vendors).
 */

import { type Candles, round, slice } from '../lib/series.js';
import { DAY } from '../lib/time.js';
import { atr } from './indicators.js';
import type { Params, Strategy, StrategyClass } from './strategies/index.js';
import { type Timeframe, pipSize } from './timeframes.js';

export interface CostModel {
  spread_pips: number;
  slippage_pips: number;
  commission_pips: number;
}

export const DEFAULT_COSTS: CostModel = { spread_pips: 1.0, slippage_pips: 0.2, commission_pips: 0.0 };

export function costModel(partial?: Partial<CostModel> | null): CostModel {
  const c: CostModel = { ...DEFAULT_COSTS, ...(partial ?? {}) };
  if (Math.min(c.spread_pips, c.slippage_pips, c.commission_pips) < 0) throw new Error('costs must be non-negative');
  return c;
}

export interface BacktestConfig {
  initial_equity: number;
  /** Fraction of equity risked per simulated trade. */
  risk_per_trade: number;
  costs: CostModel;
  allow_short: boolean;
}

export function backtestConfig(partial?: Partial<BacktestConfig> | null): BacktestConfig {
  const cfg: BacktestConfig = {
    initial_equity: 10_000,
    risk_per_trade: 0.01,
    allow_short: true,
    ...(partial ?? {}),
    costs: costModel(partial?.costs),
  };
  if (!(cfg.risk_per_trade > 0 && cfg.risk_per_trade <= 0.1)) throw new Error('risk_per_trade must be in (0, 0.1]');
  return cfg;
}

export interface Trade {
  direction: 'long' | 'short';
  entry_ts: string;
  entry_price: number;
  stop: number;
  target: number;
  exit_ts: string | null;
  exit_price: number | null;
  exit_reason: string | null;
  pips: number | null;
  r_multiple: number | null;
  bars_held: number;
  sample: string;
}

export type EquityPoint = [string, number];

export interface Metrics {
  [key: string]: unknown;
  total_trades: number;
}

export interface BacktestResult {
  trades: Trade[];
  metrics: Metrics;
  equity_curve: EquityPoint[];
}

export interface RunOptions {
  config?: BacktestConfig;
  tradeFrom?: number;
  tradeTo?: number;
  sample?: string;
}

/**
 * Simulate `strategy` on `c`. Entries are only allowed for fills in [tradeFrom, tradeTo); any
 * position still open at `tradeTo - 1` is closed at that bar's close ("end_of_window").
 */
export function runBacktest(
  c: Candles,
  strategy: Strategy,
  tf: Timeframe,
  pair: string,
  options: RunOptions = {},
): BacktestResult {
  const cfg = options.config ?? backtestConfig();
  const n = c.ts.length;
  const tradeFrom = options.tradeFrom ?? 0;
  const tradeTo = options.tradeTo === undefined ? n : Math.min(options.tradeTo, n);
  const sample = options.sample ?? 'full';
  const pip = pipSize(pair);
  const halfCost = (cfg.costs.spread_pips / 2 + cfg.costs.slippage_pips) * pip;
  const commission = cfg.costs.commission_pips * pip;

  const sig = strategy.signals(c, tf);
  const { long_entry: le, short_entry: se, long_exit: lx, short_exit: sx } = sig;
  const a = atr(c, Math.trunc(strategy.params.atr_n ?? 14));
  const { open: o, high: h, low: l, close: cl, ts } = c;
  const stopMult = Number(strategy.params.stop_atr);
  const rr = Number(strategy.params.rr);
  const maxBars = Math.trunc(strategy.params.max_bars);

  const trades: Trade[] = [];
  interface Position {
    dir: 1 | -1;
    entry: number;
    stop: number;
    target: number;
    i: number;
    trade: Trade;
    exitReason?: string;
  }
  let pos: Position | null = null;
  let pendingEntry: 0 | 1 | -1 = 0;
  let pendingAtr: number | null = null;
  let pendingExit = false;

  const close = (i: number, rawPrice: number, reason: string): void => {
    if (!pos) return;
    const d = pos.dir;
    const fill = rawPrice - d * halfCost;
    const pnl = d * (fill - pos.entry) - commission;
    const risk = Math.abs(pos.entry - pos.stop);
    const t = pos.trade;
    t.exit_ts = new Date(ts[i]).toISOString();
    t.exit_price = round(fill, 6);
    t.exit_reason = reason;
    t.pips = round(pnl / pip, 2);
    t.r_multiple = risk > 0 ? round(pnl / risk, 4) : 0;
    t.bars_held = i - pos.i;
    trades.push(t);
    pos = null;
  };

  for (let i = 0; i < n; i++) {
    // 1) orders decided at the previous close execute at this open
    if (pos !== null && pendingExit) {
      const reason = pos.exitReason ?? 'signal';
      close(i, o[i], reason);
    }
    pendingExit = false;
    if (pos === null && pendingEntry !== 0 && i >= tradeFrom && i < tradeTo - 1 && pendingAtr !== null) {
      const d = pendingEntry;
      const entry = o[i] + d * halfCost;
      const dist = stopMult * pendingAtr;
      const stop = entry - d * dist;
      const target = entry + d * rr * dist;
      const trade: Trade = {
        direction: d > 0 ? 'long' : 'short',
        entry_ts: new Date(ts[i]).toISOString(),
        entry_price: round(entry, 6) as number,
        stop: round(stop, 6) as number,
        target: round(target, 6) as number,
        exit_ts: null,
        exit_price: null,
        exit_reason: null,
        pips: null,
        r_multiple: null,
        bars_held: 0,
        sample,
      };
      pos = { dir: d, entry, stop, target, i, trade };
    }
    pendingEntry = 0;

    // 2) intrabar stop / target (stop first if both touched)
    if (pos !== null) {
      const { dir: d, stop, target } = pos;
      if (d > 0) {
        if (o[i] <= stop && i > pos.i) close(i, o[i], 'stop_gap');
        else if (l[i] <= stop) close(i, stop, 'stop');
        else if (h[i] >= target) close(i, target, 'target');
      } else {
        if (o[i] >= stop && i > pos.i) close(i, o[i], 'stop_gap');
        else if (h[i] >= stop) close(i, stop, 'stop');
        else if (l[i] <= target) close(i, target, 'target');
      }
      // stop/target are quoted at the level; close() applies exit costs (half spread + slippage).
    }

    // 3) end of window
    if (pos !== null && i >= tradeTo - 1) {
      close(i, cl[i], 'end_of_window');
      continue;
    }
    if (i >= tradeTo - 1) continue;

    // 4) evaluate signals on this close
    if (pos !== null) {
      const d = pos.dir;
      if ((d > 0 && (lx[i] || se[i])) || (d < 0 && (sx[i] || le[i]))) {
        pendingExit = true;
        pos.exitReason = 'signal';
      } else if (i - pos.i + 1 >= maxBars) {
        pendingExit = true;
        pos.exitReason = 'max_bars';
      }
    }
    const flatNext = pos === null || pendingExit;
    if (flatNext) {
      if (le[i]) {
        pendingEntry = 1;
        pendingAtr = a[i];
      } else if (se[i] && cfg.allow_short) {
        pendingEntry = -1;
        pendingAtr = a[i];
      }
    }
  }

  if (pos !== null) close(n - 1, cl[n - 1], 'end_of_data');

  const curve = equityCurve(trades, cfg);
  const metrics = computeMetrics(trades, cfg, curve, tf);
  Object.assign(metrics, {
    pair,
    timeframe: tf,
    strategy: strategy.slug,
    params: strategy.params,
    bars: Math.max(tradeTo - tradeFrom, 0),
    sample,
    period_start: n && tradeFrom < n ? new Date(ts[tradeFrom]).toISOString() : null,
    period_end: n && tradeTo > 0 ? new Date(ts[tradeTo - 1]).toISOString() : null,
  });
  return { trades, metrics, equity_curve: curve };
}

export function equityCurve(trades: Trade[], cfg: BacktestConfig): EquityPoint[] {
  let eq = cfg.initial_equity;
  const sorted = [...trades].sort((a, b) => (a.exit_ts ?? '').localeCompare(b.exit_ts ?? ''));
  const curve: EquityPoint[] = [];
  for (const t of sorted) {
    eq *= 1 + cfg.risk_per_trade * (t.r_multiple ?? 0);
    curve.push([t.exit_ts ?? '', round(eq, 2) as number]);
  }
  return curve;
}

export function computeMetrics(
  trades: Trade[],
  cfg: BacktestConfig,
  curve: EquityPoint[],
  tf: Timeframe,
): Metrics {
  const n = trades.length;
  if (n === 0) {
    return { total_trades: 0, note: 'No simulated trades met the strategy rules in this period.' };
  }
  const r = trades.map((t) => t.r_multiple ?? 0);
  const pips = trades.map((t) => t.pips ?? 0);
  const wins = r.filter((x) => x > 0);
  const losses = r.filter((x) => x <= 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = -losses.reduce((a, b) => a + b, 0);
  const eq = [cfg.initial_equity, ...curve.map(([, v]) => v)];
  let peak = eq[0];
  let minDd = 0;
  for (const v of eq) {
    peak = Math.max(peak, v);
    minDd = Math.min(minDd, (v - peak) / peak);
  }
  const avg = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
  const avgR = avg(r);
  const avgWin = wins.length ? avg(wins) : null;
  const avgLoss = losses.length ? avg(losses) : null;
  const reasons: Record<string, number> = {};
  for (const t of trades) {
    const k = t.exit_reason ?? 'unknown';
    reasons[k] = (reasons[k] ?? 0) + 1;
  }
  const [sharpe, sharpeNote] = sharpeRatio(curve, cfg);
  const m: Metrics = {
    total_trades: n,
    long_trades: trades.filter((t) => t.direction === 'long').length,
    short_trades: trades.filter((t) => t.direction === 'short').length,
    win_rate: round(wins.length / n, 4),
    profit_factor: grossLoss > 0 ? round(grossWin / grossLoss, 3) : null,
    avg_r: round(avgR, 4),
    avg_win_r: avgWin === null ? null : round(avgWin, 4),
    avg_loss_r: avgLoss === null ? null : round(avgLoss, 4),
    payoff_ratio:
      avgWin !== null && avgLoss !== null && avgLoss < 0 ? round(avgWin / -avgLoss, 3) : null,
    expectancy_r: round(avgR, 4),
    avg_return_pct: round(100 * cfg.risk_per_trade * avgR, 4),
    total_return_pct: round(100 * (eq[eq.length - 1] / eq[0] - 1), 3),
    max_drawdown_pct: round(100 * minDd, 3),
    total_pips: round(
      pips.reduce((a, b) => a + b, 0),
      1,
    ),
    avg_pips: round(avg(pips), 2),
    avg_bars_held: round(avg(trades.map((t) => t.bars_held)), 1),
    exit_reasons: reasons,
    costs: cfg.costs,
    risk_per_trade: cfg.risk_per_trade,
    drawdown_note: 'Drawdown is measured on closed-trade equity; intra-trade drawdown is not included.',
    sharpe,
    sharpe_note: sharpeNote,
    timeframe: tf,
  };
  if (n < 30) m.sample_warning = `Only ${n} simulated trades — statistics are not reliable.`;
  return m;
}

function sharpeRatio(curve: EquityPoint[], cfg: BacktestConfig): [number | null, string] {
  if (curve.length < 10) return [null, 'Not computed: fewer than 10 trades.'];
  // Daily closed-trade equity: last value per UTC day, carried forward, weekdays only.
  const byDay = new Map<number, number>();
  for (const [tsStr, v] of curve) {
    const t = Date.parse(tsStr);
    if (Number.isNaN(t)) continue;
    const d = new Date(t);
    byDay.set(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()), v);
  }
  const days = [...byDay.keys()].sort((a, b) => a - b);
  if (!days.length) return [null, 'Not computed: fewer than 60 daily observations.'];
  const start = days[0] - DAY;
  const series: Array<[number, number]> = [[start, cfg.initial_equity]];
  let carry = cfg.initial_equity;
  for (let t = days[0]; t <= days[days.length - 1]; t += DAY) {
    if (byDay.has(t)) carry = byDay.get(t) as number;
    const dow = new Date(t).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    series.push([t, carry]);
  }
  const rets: number[] = [];
  for (let i = 1; i < series.length; i++) {
    const prev = series[i - 1][1];
    if (prev === 0) continue;
    rets.push(series[i][1] / prev - 1);
  }
  if (rets.length < 60) return [null, 'Not computed: fewer than 60 daily observations.'];
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(rets.length - 1, 1);
  const sd = Math.sqrt(variance);
  if (sd === 0) return [null, 'Not computed: fewer than 60 daily observations.'];
  return [
    round((mean / sd) * Math.sqrt(260), 3),
    'Annualised from daily closed-trade equity, risk-free rate = 0.',
  ];
}

// ------------------------------------------------------------------ walk-forward

function grid(paramGrid: Record<string, number[]> | null | undefined, cap = 50): Params[] {
  if (!paramGrid || !Object.keys(paramGrid).length) return [{}];
  const keys = Object.keys(paramGrid).sort();
  let combos: Params[] = [{}];
  for (const k of keys) {
    const next: Params[] = [];
    for (const base of combos) for (const v of paramGrid[k]) next.push({ ...base, [k]: v });
    combos = next;
  }
  return combos.slice(0, cap);
}

const BRIEF_KEYS = [
  'total_trades',
  'win_rate',
  'profit_factor',
  'expectancy_r',
  'max_drawdown_pct',
  'total_return_pct',
];

function brief(m: Metrics): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of BRIEF_KEYS) out[k] = m[k] ?? null;
  return out;
}

export interface WalkForwardOptions {
  config?: BacktestConfig;
  baseParams?: Params | null;
  paramGrid?: Record<string, number[]> | null;
  trainBars?: number;
  testBars?: number;
  objective?: string;
  minTrades?: number;
}

export interface WalkForwardResult {
  folds: Array<Record<string, unknown>>;
  out_of_sample_metrics: Metrics;
  out_of_sample_trades: Trade[];
  equity_curve: EquityPoint[];
  objective: string;
  note: string;
}

/** Rolling walk-forward: optimise on each training window, evaluate on the following unseen window. */
export function walkForward(
  c: Candles,
  strategyClass: StrategyClass,
  tf: Timeframe,
  pair: string,
  options: WalkForwardOptions = {},
): WalkForwardResult {
  const cfg = options.config ?? backtestConfig();
  const trainBars = options.trainBars ?? 2000;
  const testBars = options.testBars ?? 500;
  const objective = options.objective ?? 'expectancy_r';
  const minTrades = options.minTrades ?? 10;
  const n = c.ts.length;
  if (trainBars < 200 || testBars < 50) throw new Error('train_bars must be >= 200 and test_bars >= 50');
  if (n < trainBars + testBars) throw new Error(`need at least ${trainBars + testBars} bars, have ${n}`);

  const folds: Array<Record<string, unknown>> = [];
  const oosTrades: Trade[] = [];
  let start = 0;
  while (start + trainBars + testBars <= n) {
    const trEnd = start + trainBars;
    const teEnd = start + trainBars + testBars;
    let best: Params | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestIs: Metrics | null = null;
    for (const combo of grid(options.paramGrid)) {
      const strat = new strategyClass({ ...(options.baseParams ?? {}), ...combo });
      const res = runBacktest(slice(c, 0, trEnd), strat, tf, pair, {
        config: cfg,
        tradeFrom: start,
        tradeTo: trEnd,
        sample: 'in_sample',
      });
      const score = res.metrics[objective];
      if (res.metrics.total_trades >= minTrades && typeof score === 'number' && score > bestScore) {
        best = combo;
        bestScore = score;
        bestIs = res.metrics;
      }
    }
    const chosen = best ?? {};
    const strat = new strategyClass({ ...(options.baseParams ?? {}), ...chosen });
    if (bestIs === null) {
      bestIs = runBacktest(slice(c, 0, trEnd), strat, tf, pair, {
        config: cfg,
        tradeFrom: start,
        tradeTo: trEnd,
        sample: 'in_sample',
      }).metrics;
    }
    // signals use data up to teEnd only; earlier bars serve as indicator warm-up (no leakage — causal)
    const oos = runBacktest(slice(c, 0, teEnd), strat, tf, pair, {
      config: cfg,
      tradeFrom: trEnd,
      tradeTo: teEnd,
      sample: 'out_of_sample',
    });
    oosTrades.push(...oos.trades);
    folds.push({
      train: [new Date(c.ts[start]).toISOString(), new Date(c.ts[trEnd - 1]).toISOString()],
      test: [new Date(c.ts[trEnd]).toISOString(), new Date(c.ts[teEnd - 1]).toISOString()],
      params: chosen,
      optimised: best !== null,
      in_sample: brief(bestIs),
      out_of_sample: brief(oos.metrics),
    });
    start += testBars;
  }
  const curve = equityCurve(oosTrades, cfg);
  return {
    folds,
    out_of_sample_metrics: computeMetrics(oosTrades, cfg, curve, tf),
    out_of_sample_trades: oosTrades,
    equity_curve: curve,
    objective,
    note:
      'Only out-of-sample results should be used to judge the strategy; past results do not predict future returns.',
  };
}

export interface TrainTestResult {
  split_at: string | null;
  in_sample: BacktestResult;
  out_of_sample: BacktestResult;
}

/** Single chronological split: in-sample metrics and untouched out-of-sample metrics. */
export function trainTest(
  c: Candles,
  strategy: Strategy,
  tf: Timeframe,
  pair: string,
  config?: BacktestConfig,
  trainFrac = 0.7,
): TrainTestResult {
  if (!(trainFrac >= 0.3 && trainFrac <= 0.9)) throw new Error('train_frac must be between 0.3 and 0.9');
  const n = c.ts.length;
  const split = Math.trunc(n * trainFrac);
  const inSample = runBacktest(slice(c, 0, split), strategy, tf, pair, {
    config,
    tradeFrom: 0,
    tradeTo: split,
    sample: 'in_sample',
  });
  const oos = runBacktest(c, strategy, tf, pair, {
    config,
    tradeFrom: split,
    tradeTo: n,
    sample: 'out_of_sample',
  });
  return {
    split_at: split < n ? new Date(c.ts[split]).toISOString() : null,
    in_sample: inSample,
    out_of_sample: oos,
  };
}
