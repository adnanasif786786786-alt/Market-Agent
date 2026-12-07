/**
 * BUY / SELL / WAIT research-scenario engine — pure and deterministic (no I/O, no AI).
 *
 * A classification is a *research label* that says how much of the configured evidence agrees. It is
 * never a trade instruction. The confidence score is an evidence-agreement score, NOT a probability
 * of profit, and it has not been statistically calibrated.
 *
 * Rules enforced here
 * -------------------
 *  * Twelve evidence factors, each configurable as `required` / `no_contradiction` / `optional` / `off`.
 *  * A BUY or SELL label can never come from a single indicator (hard floor of 3 confirming factors).
 *  * Stale or missing market data always gives WAIT.
 *  * Every contradicting, cautionary or unavailable factor is reported — nothing is hidden.
 *  * All text is generated from the readings passed in; nothing is invented.
 */

import { sha1Hex } from '../lib/crypto.js';
import { capitalize, fg, fpct, fsx, fx, uniq } from '../lib/fmt.js';
import { type Candles, percentileOfLast } from '../lib/series.js';
import { DEFAULT_INDICATOR_CONFIG, type IndicatorConfig, computeAll, lastOf } from './indicators.js';
import type { MtfResult } from './mtf.js';
import {
  type Level,
  breakouts,
  marketStructure,
  patternsOnLastBar,
  supportResistance,
  trendState,
} from './priceAction.js';
import { type Scenario, buildScenarios } from './scenarios.js';
import type { SignalFrame } from './strategies/base.js';
import { pipSize, priceDigits } from './timeframes.js';
import { type RiskSettings, positionSize } from './positionSize.js';

export const FACTORS = [
  'trend',
  'ema',
  'macd',
  'rsi',
  'adx',
  'atr',
  'support_resistance',
  'price_action',
  'multi_timeframe',
  'news',
  'economic_calendar',
  'strategy_agreement',
] as const;
export type FactorName = (typeof FACTORS)[number];

export const FACTOR_LABELS: Record<FactorName, string> = {
  trend: 'Trend analysis',
  ema: 'EMA alignment',
  macd: 'MACD',
  rsi: 'RSI',
  adx: 'ADX trend strength',
  atr: 'ATR volatility regime',
  support_resistance: 'Support and resistance',
  price_action: 'Price action',
  multi_timeframe: 'Multi-timeframe analysis',
  news: 'Financial news',
  economic_calendar: 'Economic calendar',
  strategy_agreement: 'Strategy agreement',
};

export const MODES = ['required', 'no_contradiction', 'optional', 'off'] as const;
export type FactorMode = (typeof MODES)[number];

export interface FactorSpec {
  mode: FactorMode;
  weight: number;
}

export const DEFAULT_FACTORS: Record<FactorName, FactorSpec> = {
  trend: { mode: 'required', weight: 12 },
  ema: { mode: 'required', weight: 8 },
  macd: { mode: 'no_contradiction', weight: 8 },
  rsi: { mode: 'no_contradiction', weight: 6 },
  adx: { mode: 'optional', weight: 6 },
  atr: { mode: 'no_contradiction', weight: 4 },
  support_resistance: { mode: 'no_contradiction', weight: 8 },
  price_action: { mode: 'optional', weight: 6 },
  multi_timeframe: { mode: 'required', weight: 14 },
  news: { mode: 'no_contradiction', weight: 8 },
  economic_calendar: { mode: 'no_contradiction', weight: 8 },
  strategy_agreement: { mode: 'required', weight: 12 },
};

/** A label can never rest on one or two indicators, whatever the configuration says. */
export const MIN_CONFIRMATIONS_FLOOR = 3;
export const MAX_NOTIFY_ATTEMPTS = 6;
export const NO_SETUP_MESSAGE = 'No sufficiently strong research scenario detected.';
export const SIGNAL_DISCLAIMER =
  'Hypothetical research scenario for education only — not a prediction, not financial advice and not a ' +
  'trade instruction. MarketMind AI never places orders. The confidence score measures agreement of evidence; ' +
  'it is not a probability of profit. Backtested statistics are historical simulations, not live results.';
export const HYPOTHETICAL_LABEL =
  'HYPOTHETICAL RESEARCH CALCULATIONS ONLY — illustrative levels, not trade instructions.';

/**
 * Shown in place of a position size while no account balance is configured. A size derived from a
 * placeholder balance would read as this reader's own, so none is published until they say what
 * their balance is. The levels themselves do not depend on it and are published as usual.
 */
export const SIZE_NOT_CONFIGURED =
  'Position size is not shown because no account balance is configured. Set the account balance and risk percentage under Settings to see lot size, risk amount and value per pip.';

// ------------------------------------------------------------------ configuration

export interface SignalConfig {
  factors: Record<FactorName, FactorSpec>;
  min_confirmations: number;
  max_contradictions: number;
  min_confidence: number;
  /** An ACTIVE scenario is kept until confidence drops this far below the minimum. */
  hold_margin: number;
  /** …or confirmations drop this far below the minimum (prevents flip-flopping). */
  hold_confirmation_slack: number;
  /** An imminent release blocks NEW scenarios; an active one is kept, with the event listed. */
  hold_through_events: boolean;
  min_bars: number;
  max_missing_ratio: number;
  rsi_buy_min: number;
  rsi_buy_max: number;
  rsi_sell_min: number;
  rsi_sell_max: number;
  /** Overbought/oversold: caution by default, contradiction if true. */
  rsi_extreme_contradicts: boolean;
  /** Also require EMA(mid) vs EMA(slow) alignment. */
  ema_require_slow: boolean;
  adx_min: number;
  atr_pct_min: number;
  atr_pct_max: number;
  sr_min_room_atr: number;
  mtf_min_agreement: number;
  mtf_allow_conflicts: boolean;
  news_lookback_hours: number;
  news_min_relevance: number;
  news_min_score: number;
  event_block_hours: number;
  event_warn_hours: number;
  event_block_importance: number;
  min_agreeing_strategies: number;
  /** all | same_timeframe */
  strategy_scope: string;
  strategy_max_stance_bars: number;
}

export const DEFAULT_SIGNAL_CONFIG: SignalConfig = {
  factors: DEFAULT_FACTORS,
  min_confirmations: 7,
  max_contradictions: 1,
  min_confidence: 60.0,
  hold_margin: 10.0,
  hold_confirmation_slack: 2,
  hold_through_events: true,
  min_bars: 250,
  max_missing_ratio: 0.2,
  rsi_buy_min: 52.0,
  rsi_buy_max: 70.0,
  rsi_sell_min: 30.0,
  rsi_sell_max: 48.0,
  rsi_extreme_contradicts: false,
  ema_require_slow: false,
  adx_min: 20.0,
  atr_pct_min: 0.1,
  atr_pct_max: 0.9,
  sr_min_room_atr: 1.0,
  mtf_min_agreement: 0.25,
  mtf_allow_conflicts: false,
  news_lookback_hours: 24,
  news_min_relevance: 0.5,
  news_min_score: 0.2,
  event_block_hours: 2.0,
  event_warn_hours: 24.0,
  event_block_importance: 3,
  min_agreeing_strategies: 2,
  strategy_scope: 'all',
  strategy_max_stance_bars: 30,
};

export class SignalConfigError extends Error {}

export function enabledFactors(cfg: SignalConfig): FactorName[] {
  return FACTORS.filter((f) => cfg.factors[f].mode !== 'off');
}

export function validateSignalConfig(cfg: SignalConfig): void {
  const err = (m: string): never => {
    throw new SignalConfigError(m);
  };
  const names = Object.keys(cfg.factors).sort().join(',');
  if (names !== [...FACTORS].sort().join(',')) err(`factors must be exactly: ${FACTORS.join(', ')}`);
  for (const name of FACTORS) {
    const spec = cfg.factors[name];
    if (!MODES.includes(spec?.mode as FactorMode)) err(`factor '${name}': mode must be one of ${MODES.join(', ')}`);
    const w = spec.weight;
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > 100) {
      err(`factor '${name}': weight must be a number between 0 and 100`);
    }
  }
  const on = enabledFactors(cfg);
  if (on.length < MIN_CONFIRMATIONS_FLOOR) {
    err(
      `at least ${MIN_CONFIRMATIONS_FLOOR} factors must be enabled — a BUY/SELL label may not rest on a single indicator`,
    );
  }
  if (on.reduce((s, f) => s + cfg.factors[f].weight, 0) <= 0) {
    err('enabled factors must have a positive total weight');
  }
  if (!Number.isInteger(cfg.min_confirmations) || cfg.min_confirmations < MIN_CONFIRMATIONS_FLOOR) {
    err(`min_confirmations must be an integer >= ${MIN_CONFIRMATIONS_FLOOR} (never a single indicator)`);
  }
  if (cfg.min_confirmations > on.length) err('min_confirmations cannot exceed the number of enabled factors');
  if (cfg.max_contradictions < 0 || cfg.hold_confirmation_slack < 0 || cfg.hold_margin < 0) {
    err('max_contradictions, hold_confirmation_slack and hold_margin must be >= 0');
  }
  if (!(cfg.min_confidence >= 0 && cfg.min_confidence <= 100)) err('min_confidence must be between 0 and 100');
  if (
    !(
      0 < cfg.rsi_sell_min &&
      cfg.rsi_sell_min < cfg.rsi_sell_max &&
      cfg.rsi_sell_max <= cfg.rsi_buy_min &&
      cfg.rsi_buy_min < cfg.rsi_buy_max &&
      cfg.rsi_buy_max < 100
    )
  ) {
    err('RSI ranges must satisfy 0 < sell_min < sell_max <= buy_min < buy_max < 100');
  }
  if (!(0 <= cfg.atr_pct_min && cfg.atr_pct_min < cfg.atr_pct_max && cfg.atr_pct_max <= 1)) {
    err('ATR percentile bounds must satisfy 0 <= min < max <= 1');
  }
  if (cfg.event_block_hours < 0 || cfg.event_warn_hours < cfg.event_block_hours) {
    err('event_warn_hours must be >= event_block_hours >= 0');
  }
  if (cfg.event_block_importance !== 2 && cfg.event_block_importance !== 3) {
    err('event_block_importance must be 2 (medium) or 3 (high)');
  }
  if (cfg.strategy_scope !== 'all' && cfg.strategy_scope !== 'same_timeframe') {
    err("strategy_scope must be 'all' or 'same_timeframe'");
  }
  if (cfg.min_agreeing_strategies < 1 || cfg.min_bars < 60 || cfg.strategy_max_stance_bars < 1) {
    err('min_agreeing_strategies >= 1, min_bars >= 60 and strategy_max_stance_bars >= 1 are required');
  }
  if (
    !(cfg.max_missing_ratio >= 0 && cfg.max_missing_ratio <= 1) ||
    !(cfg.mtf_min_agreement > 0 && cfg.mtf_min_agreement <= 1) ||
    !(cfg.news_min_score > 0 && cfg.news_min_score <= 1)
  ) {
    err('max_missing_ratio, mtf_min_agreement and news_min_score are out of range');
  }
}

export function signalConfig(d?: Record<string, unknown> | null): SignalConfig {
  const given = { ...(d ?? {}) };
  const factorsGiven = given.factors as Record<string, unknown> | undefined;
  delete given.factors;
  const unknown = Object.keys(given).filter((k) => !(k in DEFAULT_SIGNAL_CONFIG));
  if (unknown.length) throw new SignalConfigError(`unknown signal setting(s): ${unknown.sort().join(', ')}`);
  const factors = Object.fromEntries(FACTORS.map((f) => [f, { ...DEFAULT_FACTORS[f] }])) as Record<
    FactorName,
    FactorSpec
  >;
  for (const [name, spec] of Object.entries(factorsGiven ?? {})) {
    if (!(FACTORS as readonly string[]).includes(name)) {
      throw new SignalConfigError(`unknown factor '${name}'; valid factors: ${FACTORS.join(', ')}`);
    }
    if (typeof spec !== 'object' || spec === null || Object.keys(spec).some((k) => k !== 'mode' && k !== 'weight')) {
      throw new SignalConfigError(`factor '${name}' must be an object with 'mode' and/or 'weight'`);
    }
    Object.assign(factors[name as FactorName], spec);
  }
  const cfg = { ...DEFAULT_SIGNAL_CONFIG, ...given, factors } as SignalConfig;
  validateSignalConfig(cfg);
  return cfg;
}

// ------------------------------------------------------------------ inputs

export interface NewsInput {
  headline?: string;
  publisher?: string;
  url?: string;
  published_at?: string | null;
  bias?: number;
  relevance?: number;
  nature?: string;
}

export interface EventInput {
  event?: string;
  currency?: string | null;
  importance?: number;
  hours_until?: number | null;
  scheduled_at?: string;
  [k: string]: unknown;
}

export interface StrategySignalInput {
  slug: string;
  name?: string;
  timeframe?: string;
  direction: number;
  bars_since_entry?: number | null;
}

export interface BacktestInput {
  strategy?: string;
  timeframe?: string;
  mode?: string;
  is_oos?: boolean;
  total_trades?: number;
  win_rate?: number | null;
  profit_factor?: number | null;
  expectancy_r?: number | null;
  max_drawdown_pct?: number | null;
  [k: string]: unknown;
}

/**
 * The objection to raise when the agreeing strategies' own out-of-sample records made a loss.
 *
 * Having a backtest is not the same as having a good one. The engine used to object only when a
 * record was *missing*, which made running backtests actively harmful: the moment a record appeared
 * the objection vanished, so agreement between strategies that had demonstrably lost money read as a
 * clean confirmation and nothing in the output said otherwise. Real XAU/USD walk-forward runs came
 * back with profit factors between 0.76 and 0.99, so this is the ordinary case, not a corner one.
 *
 * Takes the already-validated runs — out-of-sample, with a sample large enough to mean something —
 * because a thin or in-sample run is no record at all and is objected to elsewhere.
 */
export function losingBacktestObjection(validated: BacktestInput[]): string | null {
  const losing = validated.filter((b) => (b.profit_factor ?? 1) < 1 || (b.expectancy_r ?? 0) <= 0);
  if (!losing.length) return null;
  const detail = losing
    .map(
      (b) =>
        `${String(b.strategy)} on ${String(b.timeframe)} (profit factor ` +
        `${(b.profit_factor ?? 0).toFixed(2)} over ${b.total_trades} out-of-sample trades)`,
    )
    .join(', ');
  return losing.length === validated.length
    ? `Every agreeing strategy with an out-of-sample record lost money on this pair over that sample: ` +
        `${detail}. Their agreement carries little weight here.`
    : `Some agreeing strategies lost money on this pair out of sample: ${detail}.`;
}

export interface TechnicalSnapshot {
  bars: number;
  last_bar: string;
  close: number;
  indicators: Record<string, number | null>;
  periods: {
    ema_fast: number;
    ema_mid: number;
    ema_slow: number;
    rsi: number;
    adx: number;
    atr: number;
    macd: [number, number, number];
  };
  trend: ReturnType<typeof trendState>;
  structure: ReturnType<typeof marketStructure>;
  levels: Level[];
  patterns: string[];
  breakout: boolean;
  breakdown: boolean;
  atr_percentile: number | null;
}

export interface SignalInputs {
  pair: string;
  timeframe: string;
  detected_at: string;
  tech: TechnicalSnapshot | null;
  mtf: Partial<MtfResult>;
  news: NewsInput[];
  events: EventInput[];
  calendar_available: boolean;
  strategy_signals: StrategySignalInput[];
  strategies_evaluated: number;
  backtests: BacktestInput[];
  /** fresh | stale | market_closed | no_data */
  freshness: string;
  missing_ratio: number;
  provider: string | null;
  /** realtime | delayed | unknown */
  price_mode: string;
  latest_quote: Record<string, unknown> | null;
  news_checked_at: string | null;
  /**
   * Account balance and risk percentage, for sizing a hypothetical position. Null when the operator
   * has not configured a balance: a lot size computed from a placeholder balance is not this
   * reader's lot size, so none is published and the omission is stated instead.
   */
  risk_settings: RiskSettings | null;
}

export function signalInputs(
  init: Partial<SignalInputs> & { pair: string; timeframe: string; detected_at: string },
): SignalInputs {
  return {
    tech: null,
    mtf: {},
    news: [],
    events: [],
    calendar_available: true,
    strategy_signals: [],
    strategies_evaluated: 0,
    backtests: [],
    freshness: 'no_data',
    missing_ratio: 0,
    provider: null,
    price_mode: 'unknown',
    latest_quote: null,
    news_checked_at: null,
    risk_settings: null,
    ...init,
  };
}

// ------------------------------------------------------------------ technical snapshot

const SNAPSHOT_KEYS = [
  'ema_fast',
  'ema_mid',
  'ema_slow',
  'rsi',
  'macd',
  'macd_signal',
  'macd_hist',
  'adx',
  'plus_di',
  'minus_di',
  'atr',
  'supertrend_dir',
  'stoch_k',
  'cci',
  'roc',
  'bb_upper',
  'bb_lower',
] as const;

/** Everything the classifier needs from one timeframe's closed candles. Causal: uses bars <= the last bar. */
export function technicalSnapshot(
  c: Candles | null,
  cfg: IndicatorConfig = DEFAULT_INDICATOR_CONFIG,
): TechnicalSnapshot | null {
  if (!c || c.ts.length < 30) return null;
  const n = c.ts.length;
  const bundle = computeAll(c, cfg);
  const last = lastOf(bundle);
  const atrCount = bundle.atr.reduce<number>((acc, v) => acc + (v === null ? 0 : 1), 0);
  const atrPct = atrCount >= 20 ? percentileOfLast(bundle.atr, 200) : null;
  const bo = breakouts(c, 20);
  const indicators: Record<string, number | null> = {};
  for (const k of SNAPSHOT_KEYS) indicators[k] = last[k] ?? null;
  return {
    bars: n,
    last_bar: new Date(c.ts[n - 1]).toISOString(),
    close: c.close[n - 1],
    indicators,
    periods: {
      ema_fast: cfg.ema_fast,
      ema_mid: cfg.ema_mid,
      ema_slow: cfg.ema_slow,
      rsi: cfg.rsi_n,
      adx: cfg.adx_n,
      atr: cfg.atr_n,
      macd: [cfg.macd_fast, cfg.macd_slow, cfg.macd_signal],
    },
    trend: trendState(c, cfg.ema_mid, cfg.ema_slow),
    structure: marketStructure(c),
    levels: supportResistance(c),
    patterns: patternsOnLastBar(c),
    breakout: bo.breakout[n - 1],
    breakdown: bo.breakdown[n - 1],
    atr_percentile: atrPct,
  };
}

export interface Stance {
  direction: number;
  bars_since_entry: number | null;
  entry_bar: string | null;
  expired: boolean;
}

/**
 * Current rule-based stance of a strategy from its causal signal columns.
 *
 * A stance starts at an entry signal and ends at the strategy's own exit signal or an opposite entry
 * (stops/targets are not simulated here). Stances older than `maxAgeBars` are treated as expired.
 */
export function strategyStance(
  sig: SignalFrame,
  ts: readonly number[],
  maxAgeBars = 30,
  lookback = 400,
): Stance {
  const n = ts.length;
  const from = Math.max(0, n - lookback);
  const len = n - from;
  let state = 0;
  let entry = -1;
  for (let j = 0; j < len; j++) {
    const i = from + j;
    if (state > 0 && (sig.long_exit[i] || sig.short_entry[i])) state = 0;
    else if (state < 0 && (sig.short_exit[i] || sig.long_entry[i])) state = 0;
    if (state === 0) {
      if (sig.long_entry[i]) {
        state = 1;
        entry = j;
      } else if (sig.short_entry[i]) {
        state = -1;
        entry = j;
      }
    }
  }
  if (state === 0) return { direction: 0, bars_since_entry: null, entry_bar: null, expired: false };
  const age = len - 1 - entry;
  const entryBar = new Date(ts[from + entry]).toISOString();
  if (age > maxAgeBars) return { direction: 0, bars_since_entry: age, entry_bar: entryBar, expired: true };
  return { direction: state, bars_since_entry: age, entry_bar: entryBar, expired: false };
}

// ------------------------------------------------------------------ factor evaluation

export type FactorStatus = 'confirms' | 'contradicts' | 'neutral' | 'unavailable';

export interface FactorResult {
  status: FactorStatus;
  reading: string;
  text: string;
  caution: string | null;
}

const res = (
  status: FactorStatus,
  reading: string,
  text: string,
  caution: string | null = null,
): FactorResult => ({ status, reading, text, caution });

const side = (d: number): string => (d > 0 ? 'bullish' : 'bearish');

const px = (v: number | null | undefined, pair: string): string =>
  v === null || v === undefined ? 'n/a' : v.toFixed(priceDigits(pair));

type FactorFn = (inp: SignalInputs, d: number, cfg: SignalConfig) => FactorResult;

const fTrend: FactorFn = (inp, d) => {
  const t = inp.tech?.trend ?? ({} as ReturnType<typeof trendState>);
  const label = t.trend;
  const tf = inp.timeframe;
  if (!label || label === 'insufficient_data') {
    return res(
      'unavailable',
      'n/a',
      `Not enough ${tf} history to determine the trend (about 205 closed bars are needed).`,
    );
  }
  const p = (inp.tech as TechnicalSnapshot).periods;
  const rel = (t.ma_bias ?? 0) > 0 ? 'above' : 'below';
  const desc = `EMA${p.ema_mid} is ${rel} EMA${p.ema_slow}; swing structure: ${t.structure}`;
  const reading = `${label} (trend score ${fsx(t.score ?? 0)}; structure ${t.structure})`;
  if (label === 'mixed') {
    return res('neutral', reading, `The ${tf} trend is mixed (${desc}) — there is no clear direction.`);
  }
  const isUp = label === 'uptrend';
  const word = isUp ? 'upward' : 'downward';
  if (d > 0 === isUp) {
    return res(
      'confirms',
      reading,
      isUp
        ? `The ${tf} timeframe shows an ${word} trend (${desc}).`
        : `The ${tf} timeframe shows a ${word} trend (${desc}).`,
    );
  }
  return res('contradicts', reading, `The ${tf} trend is ${word} (${desc}), which is against a ${side(d)} scenario.`);
};

const fEma: FactorFn = (inp, d, cfg) => {
  if (!inp.tech) return res('unavailable', 'n/a', 'No candle data to compute EMAs.');
  const i = inp.tech.indicators;
  const p = inp.tech.periods;
  const c = inp.tech.close;
  const ef = i.ema_fast;
  const em = i.ema_mid;
  const es = i.ema_slow;
  if (ef === null || ef === undefined || em === null || em === undefined) {
    return res('unavailable', 'n/a', `Not enough history to compute EMA${p.ema_fast} and EMA${p.ema_mid}.`);
  }
  const q = (v: number | null | undefined): string => px(v, inp.pair);
  const reading =
    `close ${q(c)}; EMA${p.ema_fast} ${q(ef)}; EMA${p.ema_mid} ${q(em)}` +
    (es !== null && es !== undefined ? `; EMA${p.ema_slow} ${q(es)}` : '');
  let up = c > ef && ef > em;
  let dn = c < ef && ef < em;
  if (cfg.ema_require_slow) {
    if (es === null || es === undefined) {
      return res('unavailable', reading, `EMA${p.ema_slow} needs more history.`);
    }
    up = up && em > es;
    dn = dn && em < es;
  }
  if (up || dn) {
    const rel = up ? 'above' : 'below';
    const text =
      `Price (${q(c)}) is ${rel} EMA${p.ema_fast} (${q(ef)}), which is ${rel} EMA${p.ema_mid} (${q(em)}) — ` +
      `the EMAs are aligned ${up ? 'upward' : 'downward'}.`;
    return res(d > 0 === up ? 'confirms' : 'contradicts', reading, text);
  }
  return res('neutral', reading, `Price and EMAs are not cleanly aligned (${reading}).`);
};

const fMacd: FactorFn = (inp, d) => {
  const i = inp.tech?.indicators ?? {};
  const m = i.macd;
  const s = i.macd_signal;
  const h = i.macd_hist;
  if (m === null || m === undefined || s === null || s === undefined || h === null || h === undefined) {
    return res('unavailable', 'n/a', 'Not enough history to compute MACD.');
  }
  const dg = priceDigits(inp.pair) + 1;
  const reading = `MACD ${fsx(m, dg)}; signal ${fsx(s, dg)}; histogram ${fsx(h, dg)}`;
  if (h === 0) return res('neutral', reading, 'MACD is exactly on its signal line — momentum is flat.');
  const pos = h > 0;
  const text =
    `MACD is ${pos ? 'above' : 'below'} its signal line (histogram ${fsx(h, dg)}): momentum is ` +
    `${pos ? 'positive' : 'negative'}.`;
  return res(d > 0 === pos ? 'confirms' : 'contradicts', reading, text);
};

const fRsi: FactorFn = (inp, d, cfg) => {
  const r = inp.tech?.indicators?.rsi;
  if (r === null || r === undefined) return res('unavailable', 'n/a', 'Not enough history to compute RSI.');
  const n = (inp.tech as TechnicalSnapshot).periods.rsi;
  const reading = `RSI(${n}) ${fx(r, 1)}`;
  const [lo, hi] = d > 0 ? [cfg.rsi_buy_min, cfg.rsi_buy_max] : [cfg.rsi_sell_min, cfg.rsi_sell_max];
  if (r >= lo && r <= hi) {
    return res(
      'confirms',
      reading,
      `RSI(${n}) is ${fx(r, 1)}, within the configured ${side(d)} momentum range (${fg(lo)}–${fg(hi)}).`,
    );
  }
  const stretched = (d > 0 && r > hi) || (d < 0 && r < lo);
  if (stretched) {
    const word = d > 0 ? 'overbought' : 'oversold';
    const text =
      `RSI(${n}) is ${fx(r, 1)}, ${d > 0 ? 'above' : 'below'} ${fg(d > 0 ? hi : lo)}: momentum is strong but ` +
      `stretched (${word}), so a pullback is more likely than usual.`;
    return cfg.rsi_extreme_contradicts ? res('contradicts', reading, text) : res('neutral', reading, text, text);
  }
  const opposite = (d > 0 && r <= cfg.rsi_sell_max) || (d < 0 && r >= cfg.rsi_buy_min);
  if (opposite) {
    return res(
      'contradicts',
      reading,
      `RSI(${n}) is ${fx(r, 1)}, in the ${side(-d)} momentum zone — against a ${side(d)} scenario.`,
    );
  }
  return res(
    'neutral',
    reading,
    `RSI(${n}) is ${fx(r, 1)}, in the neutral zone between ${fg(cfg.rsi_sell_max)} and ${fg(cfg.rsi_buy_min)}.`,
  );
};

const fAdx: FactorFn = (inp, d, cfg) => {
  const i = inp.tech?.indicators ?? {};
  const a = i.adx;
  const pdi = i.plus_di;
  const mdi = i.minus_di;
  if (a === null || a === undefined || pdi === null || pdi === undefined || mdi === null || mdi === undefined) {
    return res('unavailable', 'n/a', 'Not enough history to compute ADX.');
  }
  const n = (inp.tech as TechnicalSnapshot).periods.adx;
  const reading = `ADX(${n}) ${fx(a, 1)}; +DI ${fx(pdi, 1)}; −DI ${fx(mdi, 1)}`;
  if (a < cfg.adx_min) {
    const text = `ADX is ${fx(a, 1)}, below ${fg(cfg.adx_min)}: trend strength is weak, so directional signals are less reliable.`;
    return res('neutral', reading, text, text);
  }
  const up = pdi > mdi;
  const text =
    `ADX is ${fx(a, 1)} (above ${fg(cfg.adx_min)}) with ${up ? '+DI above −DI' : '−DI above +DI'}: the ` +
    `${up ? 'upward' : 'downward'} move has strength.`;
  return res(d > 0 === up ? 'confirms' : 'contradicts', reading, text);
};

const fAtr: FactorFn = (inp, _d, cfg) => {
  const tech = inp.tech;
  const p = tech?.atr_percentile ?? null;
  const a = tech?.indicators?.atr ?? null;
  if (p === null || a === null || a === undefined) {
    return res('unavailable', 'n/a', 'Not enough history to assess the volatility regime.');
  }
  const n = (tech as TechnicalSnapshot).periods.atr;
  const reading =
    `ATR(${n}) ${px(a, inp.pair)} (${fx(a / pipSize(inp.pair), 1)} pips); ` +
    `percentile ${fx(p, 2)} of the last 200 bars`;
  if (p > cfg.atr_pct_max) {
    return res(
      'contradicts',
      reading,
      `Volatility is extreme (ATR percentile ${fx(p, 2)}, limit ${fx(cfg.atr_pct_max, 2)}): whipsaw and gap risk are elevated.`,
    );
  }
  if (p < cfg.atr_pct_min) {
    const text = `Volatility is unusually low (ATR percentile ${fx(p, 2)}): moves may lack follow-through.`;
    return res('neutral', reading, text, text);
  }
  return res('confirms', reading, `Volatility is in a normal range (ATR percentile ${fx(p, 2)} of recent bars).`);
};

const fSr: FactorFn = (inp, d, cfg) => {
  const tech = inp.tech;
  const levels = tech?.levels ?? [];
  const a = tech?.indicators?.atr ?? null;
  const c = tech?.close;
  if (!levels.length || !a || c === undefined || c === null) {
    return res(
      'neutral',
      'no confirmed levels',
      'No confirmed support or resistance levels were found in recent swings.',
    );
  }
  const q = (v: number | null | undefined): string => px(v, inp.pair);
  const above = levels
    .map((lv) => lv.price)
    .filter((v) => v > c)
    .sort((x, y) => x - y);
  const below = levels
    .map((lv) => lv.price)
    .filter((v) => v < c)
    .sort((x, y) => y - x);
  const resist = above.length ? above[0] : null;
  const sup = below.length ? below[0] : null;
  const reading = `nearest support ${q(sup)}; nearest resistance ${q(resist)}`;
  const [barrier, backing, bname, kname] =
    d > 0
      ? ([resist, sup, 'resistance', 'support'] as const)
      : ([sup, resist, 'support', 'resistance'] as const);
  const room = barrier !== null ? Math.abs(barrier - c) / a : null;
  if (room !== null && room < cfg.sr_min_room_atr) {
    return res(
      'contradicts',
      reading,
      `Price (${q(c)}) is only ${fx(room, 1)} ATR from ${bname} at ${q(barrier)} — there is ` +
        `limited room for a ${side(d)} move (minimum ${fg(cfg.sr_min_room_atr)} ATR).`,
    );
  }
  const tail =
    barrier !== null
      ? `the nearest ${bname} (${q(barrier)}) is ${fx(room as number, 1)} ATR away`
      : `no ${bname} level is identified beyond price`;
  if (backing !== null) {
    return res(
      'confirms',
      reading,
      `Price is ${fx(Math.abs(c - backing) / a, 1)} ATR from ${kname} at ${q(backing)}, and ${tail}.`,
    );
  }
  return res('neutral', reading, `No ${kname} level is identified ${d > 0 ? 'below' : 'above'} price; ${tail}.`);
};

const BULL_PATTERNS: Record<string, string> = {
  bullish_engulfing: 'bullish engulfing candle',
  hammer: 'hammer candle',
  bullish_pin: 'bullish pin bar',
};
const BEAR_PATTERNS: Record<string, string> = {
  bearish_engulfing: 'bearish engulfing candle',
  shooting_star: 'shooting-star candle',
  bearish_pin: 'bearish pin bar',
};

const fPriceAction: FactorFn = (inp, d) => {
  const tech = inp.tech;
  if (!tech) return res('unavailable', 'n/a', 'No candle data for price-action analysis.');
  const st = tech.structure?.structure;
  const pats = tech.patterns ?? [];
  const bull = [
    ...(st === 'uptrend' ? ['higher highs and higher lows'] : []),
    ...pats.filter((p) => p in BULL_PATTERNS).map((p) => `${BULL_PATTERNS[p]} on the last closed bar`),
  ];
  const bear = [
    ...(st === 'downtrend' ? ['lower highs and lower lows'] : []),
    ...pats.filter((p) => p in BEAR_PATTERNS).map((p) => `${BEAR_PATTERNS[p]} on the last closed bar`),
  ];
  if (tech.breakout) bull.push('a close above the prior 20-bar high');
  if (tech.breakdown) bear.push('a close below the prior 20-bar low');
  const reading =
    `structure ${st}; last-bar patterns: ${pats.join(', ') || 'none'}` +
    (tech.breakout ? '; breakout' : '') +
    (tech.breakdown ? '; breakdown' : '');
  if (st === 'insufficient_data' && !bull.length && !bear.length) {
    return res('unavailable', reading, 'Not enough confirmed swings for price-action analysis.');
  }
  const [mine, theirs] = d > 0 ? [bull, bear] : [bear, bull];
  if (mine.length && !theirs.length) {
    return res('confirms', reading, `Price action is ${side(d)}: ${mine.join('; ')}.`);
  }
  if (theirs.length && !mine.length) {
    return res('contradicts', reading, `Price action is ${side(-d)}: ${theirs.join('; ')}.`);
  }
  if (mine.length && theirs.length) {
    const text = `Price action is mixed: ${mine.join('; ')}, but also ${theirs.join('; ')}.`;
    return res('neutral', reading, text, text);
  }
  return res(
    'neutral',
    reading,
    'Price action gives no clear signal (range-bound structure and no notable candle pattern).',
  );
};

const fMtf: FactorFn = (inp, d, cfg) => {
  const m = inp.mtf ?? {};
  if (m.status !== 'ok') {
    return res(
      'unavailable',
      'n/a',
      'Multi-timeframe comparison is unavailable (fewer than two timeframes have enough history).',
    );
  }
  const ag = Number(m.agreement ?? 0);
  const oks = (m.timeframes ?? []).filter((t) => t.status === 'ok');
  const per = oks.map((t) => `${t.timeframe} ${t.label}`).join(', ');
  const reading = `weighted agreement ${fsx(ag)} (${per})`;
  const conflicts = m.conflicts ?? [];
  const ctext = conflicts.map((c) => c.explanation).join(' ');
  if (d * ag >= cfg.mtf_min_agreement) {
    if (conflicts.length && !cfg.mtf_allow_conflicts) {
      const text = `Timeframes lean ${side(d)} overall (agreement ${fsx(ag)}) but conflict with each other: ${ctext}`;
      return res('neutral', reading, text, text);
    }
    const others = oks.filter((t) => t.label !== side(d)).map((t) => `${t.timeframe} is ${t.label}`);
    let caution: string | null = null;
    if (conflicts.length) caution = `Timeframes conflict: ${ctext}`;
    else if (others.length) caution = `Not every timeframe confirms the ${side(d)} bias: ${others.join(', ')}.`;
    return res(
      'confirms',
      reading,
      `Multiple timeframes agree on a ${side(d)} bias (weighted agreement ${fsx(ag)}: ${per}).`,
      caution,
    );
  }
  if (d * ag <= -cfg.mtf_min_agreement) {
    return res(
      'contradicts',
      reading,
      `The multi-timeframe picture is ${side(-d)} (weighted agreement ${fsx(ag)}: ${per}).`,
    );
  }
  const text =
    `Timeframes show no clear shared direction (weighted agreement ${fsx(ag)}: ${per}).` + (ctext ? ` ${ctext}` : '');
  return res('neutral', reading, text, conflicts.length ? text : null);
};

export function newsScore(items: NewsInput[]): number {
  const raw = items.reduce(
    (s, n) => s + Number(n.bias ?? 0) * Number(n.relevance ?? 0) * (n.nature === 'rumor' ? 0.5 : 1.0),
    0,
  );
  return Math.tanh(raw);
}

const fNews: FactorFn = (inp, d, cfg) => {
  const items = inp.news ?? [];
  if (!items.length) {
    return res(
      'neutral',
      '0 relevant items',
      `No relevant news for ${inp.pair.replace('/', ' or ')} in the last ${cfg.news_lookback_hours} hours.`,
    );
  }
  const score = newsScore(items);
  const reading = `${items.length} relevant item(s); directional news score ${fsx(score)} (keyword-based conventional reading)`;
  const top = (s: number): string => {
    const best = items
      .filter((n) => Number(n.bias ?? 0) * s > 0.1)
      .sort((a, b) => Number(b.relevance ?? 0) - Number(a.relevance ?? 0));
    if (!best.length) return '';
    const n = best[0];
    const tag = n.nature === 'rumor' ? ' [UNCONFIRMED]' : '';
    return `“${(n.headline ?? '').slice(0, 140)}” (${n.publisher || 'unknown source'})${tag}`;
  };
  if (d * score >= cfg.news_min_score) {
    return res(
      'confirms',
      reading,
      `Recent news leans ${side(d)} for ${inp.pair} by its conventional reading: ${top(d)}.`,
    );
  }
  if (d * score <= -cfg.news_min_score) {
    return res('contradicts', reading, `Recent news leans against a ${side(d)} scenario for ${inp.pair}: ${top(-d)}.`);
  }
  const against = top(-d);
  const caution = against ? `At least one recent news item leans the other way: ${against}.` : null;
  return res(
    'neutral',
    reading,
    `${items.length} relevant news item(s) with no clear directional reading for ${inp.pair}.`,
    caution,
  );
};

function fmtEvent(e: EventInput): string {
  const h = Number(e.hours_until ?? 0);
  const when = h >= 0 ? `in ${fx(h, 1)} h` : `released ${fx(Math.abs(h) * 60, 0)} min ago`;
  return `${e.currency} ${e.event} (${when})`;
}

const fCalendar: FactorFn = (inp, _d, cfg) => {
  if (!inp.calendar_available) {
    return res(
      'unavailable',
      'calendar unavailable',
      'Economic calendar data is unavailable, so scheduled event risk is unknown.',
    );
  }
  const evs = inp.events.filter(
    (e) =>
      e.hours_until !== null &&
      e.hours_until !== undefined &&
      Number(e.hours_until) >= -0.5 &&
      Number(e.hours_until) <= cfg.event_warn_hours,
  );
  const imp = (e: EventInput): number => Math.trunc(Number(e.importance ?? 1));
  const block = evs.filter((e) => imp(e) >= cfg.event_block_importance && Number(e.hours_until) <= cfg.event_block_hours);
  const later = evs.filter((e) => imp(e) >= cfg.event_block_importance && Number(e.hours_until) > cfg.event_block_hours);
  const medium = evs.filter(
    (e) => imp(e) === 2 && cfg.event_block_importance > 2 && Number(e.hours_until) <= cfg.event_block_hours,
  );
  const reading = `${block.length} high-impact event(s) within ${fg(cfg.event_block_hours)} h; ${later.length} more within ${fg(cfg.event_warn_hours)} h`;
  if (block.length) {
    return res(
      'contradicts',
      reading,
      `A high-impact economic event is imminent: ${block.slice(0, 3).map(fmtEvent).join('; ')}. ` +
        'Spreads can widen and prices can gap around the release.',
    );
  }
  if (later.length || medium.length) {
    const text = `Upcoming economic announcements could increase volatility: ${[...later, ...medium].slice(0, 4).map(fmtEvent).join('; ')}.`;
    return res('neutral', reading, text, text);
  }
  const cur = inp.pair.replace('/', ' or ');
  return res(
    'confirms',
    reading,
    `No high-impact economic events for ${cur} are scheduled in the next ${fg(cfg.event_warn_hours)} hours.`,
  );
};

export interface StrategyVote {
  slug: string;
  name: string;
  long: Array<string | undefined>;
  short: Array<string | undefined>;
}

/**
 * Group per-timeframe stances by strategy → (long, short, mixed). A strategy long on one timeframe
 * and short on another counts for neither side.
 */
export function strategyVotes(
  inp: SignalInputs,
  cfg: SignalConfig,
): [StrategyVote[], StrategyVote[], StrategyVote[]] {
  const per = new Map<string, StrategyVote>();
  for (const s of inp.strategy_signals) {
    if (cfg.strategy_scope === 'same_timeframe' && s.timeframe !== inp.timeframe) continue;
    if (!s.direction) continue;
    let e = per.get(s.slug);
    if (!e) {
      e = { slug: s.slug, name: s.name || s.slug, long: [], short: [] };
      per.set(s.slug, e);
    }
    (s.direction > 0 ? e.long : e.short).push(s.timeframe);
  }
  const vals = [...per.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  return [
    vals.filter((v) => v.long.length && !v.short.length),
    vals.filter((v) => v.short.length && !v.long.length),
    vals.filter((v) => v.long.length && v.short.length),
  ];
}

const names = (votes: StrategyVote[], key: 'long' | 'short'): string =>
  votes.map((v) => `${v.name} (${v[key].join('/')})`).join(', ');

const fStrategy: FactorFn = (inp, d, cfg) => {
  if (inp.strategies_evaluated === 0) {
    return res(
      'unavailable',
      '0 strategies evaluated',
      'No enabled strategy could be evaluated (not enough stored history).',
    );
  }
  const [long, short, mixed] = strategyVotes(inp, cfg);
  const [agree, oppose, key, okey] =
    d > 0 ? ([long, short, 'long', 'short'] as const) : ([short, long, 'short', 'long'] as const);
  const reading = `${long.length} long, ${short.length} short, ${mixed.length} mixed stance(s) from ${inp.strategies_evaluated} strategy/timeframe evaluations`;
  if (agree.length >= cfg.min_agreeing_strategies && agree.length > oppose.length) {
    const caution = oppose.length
      ? `${oppose.length} enabled strategy(ies) take the opposite stance: ${names(oppose, okey)}.`
      : null;
    return res(
      'confirms',
      reading,
      `${agree.length} enabled strategies agree on a ${side(d)} stance: ${names(agree, key)}.`,
      caution,
    );
  }
  if (oppose.length > agree.length) {
    return res(
      'contradicts',
      reading,
      `More enabled strategies take the opposite stance (${oppose.length}: ${names(oppose, okey)}) ` +
        `than a ${side(d)} one (${agree.length}).`,
    );
  }
  if (!agree.length) {
    return res(
      'neutral',
      reading,
      `No enabled strategy currently holds a ${side(d)} stance (minimum ${cfg.min_agreeing_strategies}).`,
    );
  }
  return res(
    'neutral',
    reading,
    `Only ${agree.length} enabled strateg${agree.length === 1 ? 'y holds' : 'ies hold'} a ${side(d)} stance: ` +
      `${names(agree, key)} (minimum ${cfg.min_agreeing_strategies}).`,
  );
};

export const FACTOR_FUNCS: Record<FactorName, FactorFn> = {
  trend: fTrend,
  ema: fEma,
  macd: fMacd,
  rsi: fRsi,
  adx: fAdx,
  atr: fAtr,
  support_resistance: fSr,
  price_action: fPriceAction,
  multi_timeframe: fMtf,
  news: fNews,
  economic_calendar: fCalendar,
  strategy_agreement: fStrategy,
};

// ------------------------------------------------------------------ classification

const band = (score: number): string => (score >= 80 ? 'high' : score >= 60 ? 'moderate' : 'low');

export interface FactorBreakdown {
  factor: FactorName;
  label: string;
  mode: FactorMode;
  weight: number;
  status: FactorStatus;
  points: number;
  reading: string;
  text: string;
  caution: string | null;
}

/**
 * Identity of a scenario's MATERIAL evidence: the label, each factor's status and the supporting
 * strategies. Prices and indicator decimals are deliberately excluded so an unchanged scenario never
 * looks 'new'.
 */
export async function fingerprint(
  pair: string,
  timeframe: string,
  classification: string,
  factors: Array<{ factor: string; status: string }>,
  strategies: string[],
): Promise<string> {
  const raw =
    classification === 'WAIT'
      ? `${pair}|${timeframe}|WAIT`
      : [
          pair,
          timeframe,
          classification,
          factors.map((f) => `${f.factor}:${f.status}`).join(','),
          [...strategies].sort().join(','),
        ].join('|');
  return sha1Hex(raw);
}

export interface SignalConfidence {
  score: number;
  band: string;
  direction: string;
  points_earned: number;
  points_raw: number;
  points_available: number;
  data_quality_multiplier: number;
  breakdown: Array<Record<string, unknown>>;
  formula: string;
  explanation: string;
  note: string;
}

export interface SignalResult {
  pair: string;
  timeframe: string;
  classification: 'BUY' | 'SELL' | 'WAIT';
  classification_label: string;
  fingerprint: string;
  confidence: SignalConfidence;
  data_problem: boolean;
  main_reason: string;
  explanation: string;
  [k: string]: unknown;
}

/**
 * Classify one pair/timeframe as BUY, SELL or WAIT with full, transparent reasoning.
 *
 * `previous` is the currently stored classification; an active BUY/SELL is held with slightly
 * relaxed thresholds (`hold_margin` / `hold_confirmation_slack`) so that it does not flip on and off
 * at the edge.
 */
export async function classify(
  inp: SignalInputs,
  config?: SignalConfig | null,
  previous?: string | null,
): Promise<SignalResult> {
  const cfg = config ?? DEFAULT_SIGNAL_CONFIG;
  const enabled = enabledFactors(cfg);
  const totalW = enabled.reduce((s, f) => s + cfg.factors[f].weight, 0);
  const evalFor = (d: 1 | -1): Record<FactorName, FactorResult> =>
    Object.fromEntries(enabled.map((f) => [f, FACTOR_FUNCS[f](inp, d, cfg)])) as Record<FactorName, FactorResult>;
  const evals = { up: evalFor(1), down: evalFor(-1) };
  const at = (d: 1 | -1): Record<FactorName, FactorResult> => (d > 0 ? evals.up : evals.down);
  const tally = (d: 1 | -1): [number, number, number] => {
    let pts = 0;
    let conf = 0;
    let contra = 0;
    for (const f of enabled) {
      const w = cfg.factors[f].weight;
      const s = at(d)[f].status;
      if (s === 'confirms') {
        pts += w;
        conf += 1;
      } else if (s === 'contradicts') {
        pts -= w / 2;
        contra += 1;
      }
    }
    return [pts, conf, contra];
  };
  const tUp = tally(1);
  const tDown = tally(-1);
  const lean = tUp[0] > tDown[0] ? 1 : tDown[0] > tUp[0] ? -1 : 0;
  const d: 1 | -1 = lean === -1 ? -1 : 1;
  const fac = at(d);
  const [pts, nConf, nContra] = d > 0 ? tUp : tDown;
  const tf = inp.timeframe;
  const pair = inp.pair;

  // ---- data gates
  const dataReasons: string[] = [];
  let usable = true;
  if (inp.tech === null) {
    dataReasons.push(`No ${tf} candle history is stored for ${pair}, so nothing can be evaluated.`);
    usable = false;
  } else if (inp.tech.bars < cfg.min_bars) {
    dataReasons.push(
      `Only ${inp.tech.bars} closed ${tf} bars are stored; at least ${cfg.min_bars} are needed for reliable readings.`,
    );
  }
  if (inp.freshness === 'stale') {
    dataReasons.push(
      'Market data is STALE (the latest closed bar is older than expected while the market is open). ' +
        'No BUY or SELL label is assigned on stale data.',
    );
    usable = false;
  } else if (inp.freshness === 'no_data') {
    dataReasons.push('No market data is available. No BUY or SELL label can be assigned.');
    usable = false;
  }
  if (inp.missing_ratio > cfg.max_missing_ratio) {
    dataReasons.push(
      `${fpct(inp.missing_ratio)} of expected candles are missing (limit ${fpct(cfg.max_missing_ratio)}) — data quality is too low.`,
    );
  }
  const dataProblem = dataReasons.length > 0;
  const quality = usable ? 1 - Math.min(Math.max(inp.missing_ratio, 0), 0.5) : 0;
  const rawScore = totalW ? (100 * Math.max(pts, 0)) / totalW : 0;
  const score = Math.round(rawScore * quality * 10) / 10;

  // ---- classification gates (entry rules, or relaxed hold rules for an already-active scenario)
  const target = lean === 1 ? 'BUY' : lean === -1 ? 'SELL' : null;
  const holding = (previous === 'BUY' || previous === 'SELL') && previous === target;
  const reasons: string[] = [...dataReasons];
  if (inp.freshness === 'market_closed') {
    reasons.push('The market is closed — no new classification is made until trading resumes.');
  }
  if (lean === 0) reasons.push('Bullish and bearish evidence are balanced — there is no directional lean.');
  for (const f of enabled) {
    const mode = cfg.factors[f].mode;
    const r = fac[f];
    if (mode === 'required' && (r.status === 'contradicts' || (!holding && r.status !== 'confirms'))) {
      reasons.push(`Required confirmation missing — ${FACTOR_LABELS[f]}: ${r.text}`);
    } else if (mode === 'no_contradiction' && r.status === 'contradicts') {
      // kept through the release; the event stays listed under "Evidence against"
      if (holding && f === 'economic_calendar' && cfg.hold_through_events) continue;
      reasons.push(`${FACTOR_LABELS[f]} contradicts the scenario: ${r.text}`);
    }
  }
  const needConf = Math.max(
    MIN_CONFIRMATIONS_FLOOR,
    cfg.min_confirmations - (holding ? cfg.hold_confirmation_slack : 0),
  );
  if (nConf < needConf) {
    reasons.push(`Only ${nConf} of ${enabled.length} evidence factors confirm; the configured minimum is ${needConf}.`);
  }
  if (nContra > cfg.max_contradictions) {
    reasons.push(
      `${nContra} evidence factors contradict the scenario; the configured maximum is ${cfg.max_contradictions}.`,
    );
  }
  const needScore = Math.max(0, cfg.min_confidence - (holding ? cfg.hold_margin : 0));
  if (score < needScore) {
    reasons.push(`The confidence score is ${fx(score, 0)}/100, below the required ${fx(needScore, 0)}.`);
  }
  const classification = (target && !reasons.length ? target : 'WAIT') as 'BUY' | 'SELL' | 'WAIT';
  const active = classification !== 'WAIT';

  // ---- evidence lists (nothing hidden)
  const breakdown: FactorBreakdown[] = enabled.map((f) => {
    const r = fac[f];
    const w = cfg.factors[f].weight;
    const p = r.status === 'confirms' ? w : r.status === 'contradicts' ? -w / 2 : 0;
    return {
      factor: f,
      label: FACTOR_LABELS[f],
      mode: cfg.factors[f].mode,
      weight: w,
      status: r.status,
      points: p,
      reading: r.reading,
      text: r.text,
      caution: r.caution,
    };
  });
  const evidenceFor = breakdown.filter((b) => b.status === 'confirms').map((b) => b.text);
  let evidenceAgainst = breakdown.filter((b) => b.status === 'contradicts').map((b) => b.text);
  evidenceAgainst = evidenceAgainst.concat(
    breakdown.filter((b) => b.caution && b.status !== 'contradicts').map((b) => b.caution as string),
    breakdown.filter((b) => b.status === 'unavailable').map((b) => `${b.label} could not be evaluated: ${b.text}`),
  );
  const neutral = breakdown.filter((b) => b.status === 'neutral' && !b.caution).map((b) => b.text);

  const [long, short, mixed] = strategyVotes(inp, cfg);
  const [agree, oppose]: [StrategyVote[], StrategyVote[]] = lean
    ? d > 0
      ? [long, short]
      : [short, long]
    : [[], []];
  const akey: 'long' | 'short' = d > 0 ? 'long' : 'short';
  const supporting = agree.map((v) => ({ slug: v.slug, name: v.name, timeframes: v[akey] }));
  const opposing = oppose.map((v) => ({
    slug: v.slug,
    name: v.name,
    timeframes: v[d > 0 ? 'short' : 'long'],
  }));
  const agreeKeys = new Set<string>();
  for (const v of agree) for (const t of v[akey]) agreeKeys.add(`${v.slug}\u0000${t}`);
  const backtests = inp.backtests.filter((b) => agreeKeys.has(`${b.strategy}\u0000${b.timeframe}`));
  const validated = backtests.filter((b) => b.is_oos && (b.total_trades ?? 0) >= 30);
  if (agree.length && !validated.length) {
    evidenceAgainst.push(
      'None of the agreeing strategies has a 30-trade out-of-sample backtest for this pair, so their ' +
        'historical reliability here is unknown.',
    );
  }
  const losingRecord = losingBacktestObjection(validated);
  if (losingRecord) evidenceAgainst.push(losingRecord);
  if (mixed.length) {
    evidenceAgainst.push(
      `Some strategies disagree with themselves across timeframes: ${mixed.map((v) => v.name).join(', ')}.`,
    );
  }
  if (inp.price_mode !== 'realtime') {
    evidenceAgainst.push(`Price data mode is '${inp.price_mode}' — prices may be delayed relative to the live market.`);
  }
  evidenceAgainst = uniq(evidenceAgainst);

  // ---- hypothetical levels, alternative scenario, invalidation
  const tech = inp.tech ?? ({} as Partial<TechnicalSnapshot>);
  const price = tech.close ?? null;
  const atrValue = tech.indicators?.atr ?? null;
  const q = (v: number | null | undefined): string => px(v, pair);
  let hypothetical: Record<string, unknown> | null = null;
  let alternative: Record<string, unknown> = {};
  const invalidation: string[] = [];
  let scen: Scenario[] = [];
  if (price !== null && atrValue) {
    scen = buildScenarios(
      {
        pair,
        observed_at: tech.last_bar ?? null,
        provider: inp.provider,
        supporting: evidenceFor,
        direction: lean ? side(d) : null,
        confidence: band(score),
      },
      price,
      atrValue,
      tech.levels ?? [],
      inp.news,
    );
  }
  const byKind = new Map<string, Scenario>(scen.map((s) => [s.kind, s]));
  const keep = ['entry_zone', 'invalidation', 'targets', 'risk_reward', 'target_basis'] as const;
  const pick = (s: Scenario): Record<string, unknown> =>
    Object.fromEntries(keep.map((k) => [k, (s as unknown as Record<string, unknown>)[k]]));
  if (active) {
    if (byKind.size) {
      const mine = byKind.get(side(d)) as Scenario;
      const other = byKind.get(side(-d)) as Scenario;
      hypothetical = { label: HYPOTHETICAL_LABEL, kind: side(d), ...pick(mine) };
      // Sized off the same entry mid-point and invalidation level the scenario states, so the figure
      // can never describe a stop the reader was not shown.
      const entryMid = ((mine.entry_zone as [number, number])[0] + (mine.entry_zone as [number, number])[1]) / 2;
      if (inp.risk_settings) {
        hypothetical.position_size = positionSize(pair, entryMid, mine.invalidation, inp.risk_settings);
      } else {
        hypothetical.position_size = null;
        hypothetical.size_note = SIZE_NOT_CONFIGURED;
      }
      const rng = (byKind.get('neutral') as Scenario).range as [number, number];
      alternative = {
        opposite: { kind: side(-d), ...pick(other) },
        range: rng,
        text:
          `${capitalize(side(-d))} alternative: if a ${tf} bar closes ${d > 0 ? 'below' : 'above'} ${q(mine.invalidation)}, the ` +
          `${side(d)} scenario is invalid and a ${side(-d)} scenario (illustrative targets ${(other.targets ?? [])
            .map((t) => q(t))
            .join(', ')}) ` +
          `becomes the working hypothesis. Neutral alternative: price rotates between ${q(rng[0])} and ${q(rng[1])} with no directional view.`,
      };
      invalidation.push(
        `A ${tf} close ${d > 0 ? 'below' : 'above'} ${q(mine.invalidation)} (hypothetical level derived from the ` +
          `nearest ${d > 0 ? 'support' : 'resistance'} and ATR).`,
      );
    } else {
      alternative = {
        text:
          `${capitalize(side(-d))} alternative: the evidence listed under 'Evidence against' strengthening until the ` +
          `${side(d)} confirmations are lost. No price levels could be computed (ATR unavailable).`,
      };
    }
    const p = tech.periods;
    const em = tech.indicators?.ema_mid ?? null;
    invalidation.push(
      `The ${tf} trend state no longer being ${d > 0 ? 'upward' : 'downward'}.`,
      `Price closing ${d > 0 ? 'below' : 'above'} EMA${p?.ema_mid ?? ''}${em !== null ? ` (currently ${q(em)}).` : '.'}`,
      `MACD histogram turning ${d > 0 ? 'negative' : 'positive'}.`,
      `Multi-timeframe agreement moving ${d > 0 ? 'below +' : 'above −'}${fg(cfg.mtf_min_agreement)}, or timeframes coming into conflict.`,
      `A high-impact economic release within ${fg(cfg.event_block_hours)} hours, or news that clearly leans the other way.`,
      'Market data becoming stale or unreliable.',
    );
  } else if (byKind.size) {
    const rng = (byKind.get('neutral') as Scenario).range as [number, number];
    alternative = {
      range: rng,
      text:
        'While no scenario qualifies, the neutral working view is that price rotates between ' +
        `${q(rng[0])} and ${q(rng[1])}. A BUY or SELL scenario would require the missing confirmations listed above.`,
    };
  } else {
    alternative = { text: 'No alternative price scenario can be described without usable market data.' };
  }

  // ---- confidence explanation
  const confidence: SignalConfidence = {
    score,
    band: band(score),
    direction: lean ? side(d) : 'none',
    points_earned: Math.round(Math.max(pts, 0) * 100) / 100,
    points_raw: Math.round(pts * 100) / 100,
    points_available: totalW,
    data_quality_multiplier: Math.round(quality * 1000) / 1000,
    breakdown: breakdown.map((b) => ({
      factor: b.factor,
      label: b.label,
      mode: b.mode,
      weight: b.weight,
      status: b.status,
      points: b.points,
    })),
    formula: 'score = 100 × (points earned ÷ points available) × data-quality multiplier',
    explanation:
      `${nConf} of ${enabled.length} evidence factors confirm and ${nContra} contradict. Each factor earns its weight when it confirms, ` +
      `nothing when neutral or unavailable, and loses half its weight when it contradicts: ${fg(Math.max(pts, 0))} of ${fg(totalW)} points ` +
      `= ${fx(rawScore, 1)}. Data-quality multiplier ${fx(quality, 2)} → ${fx(score, 1)}/100.`,
    note:
      'This score measures how much of the configured evidence agrees. It is NOT a probability of profit and has not been ' +
      'statistically calibrated against outcomes.',
  };

  // ---- plain-English explanation
  const label = { BUY: 'BUY Scenario', SELL: 'SELL Scenario', WAIT: 'WAIT / NO CLEAR SETUP' }[classification];
  let why: string[];
  let conclusion: string;
  let mainReason: string;
  if (active) {
    const required = enabled.filter((f) => cfg.factors[f].mode === 'required').map((f) => FACTOR_LABELS[f]);
    why = [
      `All required confirmations are present (${required.join(', ') || 'none configured'}).`,
      `${nConf} of ${enabled.length} evidence factors confirm (minimum ${needConf}) and ${nContra} contradict (maximum ${cfg.max_contradictions}).`,
      `The confidence score is ${fx(score, 0)}/100 (minimum ${fx(needScore, 0)}).`,
    ];
    if (holding) why.push('This scenario was already active and is being held under the configured hold rules.');
    conclusion = `This is a hypothetical ${side(d)} research scenario, not a guaranteed prediction.`;
    mainReason =
      `${nConf} of ${enabled.length} factors confirm a ${side(d)} scenario; ${supporting.length} ` +
      `strateg${supporting.length === 1 ? 'y' : 'ies'} agree; ${nContra} contradict.`;
  } else {
    why = [...reasons];
    const leanTxt = lean
      ? `The evidence currently leans ${side(d)} (${nConf} of ${enabled.length} factors confirm), but not strongly enough.`
      : '';
    conclusion = `${NO_SETUP_MESSAGE} No BUY or SELL label is assigned to ${pair} on the ${tf} timeframe. ${leanTxt}`.trim();
    mainReason = reasons.length ? reasons[0] : NO_SETUP_MESSAGE;
  }
  const lines = [`Currency Pair: ${pair}`, `Research Classification: ${label}`, `Timeframe: ${tf}`, '', 'Reason:'];
  const first = (active ? evidenceFor : why).map((t) => `- ${t}`);
  lines.push(...(first.length ? first : ['- (none)']));
  if (!active && evidenceFor.length) {
    lines.push('', `Evidence that does support a ${side(d)} view:`, ...evidenceFor.map((t) => `- ${t}`));
  }
  lines.push(
    '',
    'Conflicting Evidence:',
    ...(evidenceAgainst.length
      ? evidenceAgainst.map((t) => `- ${t}`)
      : ['- None recorded among the evaluated factors.']),
  );
  lines.push('', 'Conclusion:', conclusion);
  const explanation = lines.join('\n');

  const dataNote =
    `Market data: ${inp.provider || 'no provider'} (mode: ${inp.price_mode}); last closed ${tf} bar starts ${tech.last_bar ?? 'n/a'} UTC; ` +
    `freshness: ${inp.freshness}; missing candles: ${fpct(inp.missing_ratio, 1)}. News comes from polled feeds and may lag publication; ` +
    'each item shows its own publication time.';
  const READING_FACTORS = new Set<string>([
    'trend',
    'ema',
    'macd',
    'rsi',
    'adx',
    'atr',
    'support_resistance',
    'price_action',
    'multi_timeframe',
  ]);
  const readings = breakdown
    .filter((b) => READING_FACTORS.has(b.factor))
    .map((b) => ({ name: b.label, value: b.reading }));
  const conflictSummary = [
    ...breakdown.filter((b) => b.status === 'contradicts').map((b) => b.text),
    ...(inp.mtf?.conflicts ?? []).map((c) => c.explanation),
  ];
  const NEWS_KEYS = ['headline', 'publisher', 'url', 'published_at', 'nature', 'bias', 'relevance'] as const;
  return {
    pair,
    timeframe: tf,
    classification,
    classification_label: label,
    lean: lean ? side(d) : 'none',
    rule_set: holding ? 'hold' : 'entry',
    detected_at: inp.detected_at,
    observed_price: price,
    observed_at: tech.last_bar ?? null,
    latest_quote: inp.latest_quote,
    provider: inp.provider,
    price_mode: inp.price_mode,
    freshness: inp.freshness,
    missing_ratio: inp.missing_ratio,
    data_problem: dataProblem,
    data_note: dataNote,
    trend: tech.trend?.trend ?? 'unknown',
    readings,
    factors: breakdown,
    confirmations: nConf,
    contradictions: nContra,
    enabled_factors: enabled.length,
    supporting_strategies: supporting,
    opposing_strategies: opposing,
    news: [...inp.news]
      .sort((a, b) => Number(b.relevance ?? 0) - Number(a.relevance ?? 0))
      .slice(0, 6)
      .map((n) => Object.fromEntries(NEWS_KEYS.map((k) => [k, n[k] ?? null]))),
    news_checked_at: inp.news_checked_at,
    events: inp.events
      .filter((e) => e.hours_until !== null && e.hours_until !== undefined && Number(e.hours_until) >= -0.5)
      .sort((a, b) => Number(a.hours_until) - Number(b.hours_until))
      .slice(0, 8),
    calendar_available: inp.calendar_available,
    why,
    wait_reasons: active ? [] : reasons,
    evidence_for: evidenceFor,
    evidence_against: evidenceAgainst,
    neutral_evidence: neutral,
    conflict_summary: conflictSummary,
    invalidation,
    alternative,
    hypothetical_levels: hypothetical,
    backtests,
    backtest_note:
      'BACKTESTED statistics: historical simulations on stored data that include the listed spread, ' +
      'slippage and commission assumptions. They are not live results and do not predict future performance.',
    confidence,
    main_reason: mainReason,
    conclusion,
    explanation,
    fingerprint: await fingerprint(
      pair,
      tf,
      classification,
      breakdown,
      supporting.map((s) => s.slug),
    ),
    config: {
      min_confirmations: cfg.min_confirmations,
      max_contradictions: cfg.max_contradictions,
      min_confidence: cfg.min_confidence,
      hold_margin: cfg.hold_margin,
      factor_modes: Object.fromEntries(FACTORS.map((f) => [f, cfg.factors[f].mode])),
    },
    disclaimer: SIGNAL_DISCLAIMER,
  };
}
