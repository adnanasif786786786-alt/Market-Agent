/**
 * The documented strategy library (15 research strategies).
 *
 * These are well-known, publicly documented rule sets implemented for historical research. They are
 * not a claim to cover every trading strategy, and none is presented as profitable — see each
 * strategy's `limitations` and the backtest results produced on your own data.
 */

import {
  type BoolSeries,
  type Candles,
  type Series,
  and,
  asSeries,
  crossAbove,
  crossBelow,
  filled,
  gt,
  gte,
  lt,
  lte,
  or,
  shift,
  shiftBool,
  sign,
} from '../../lib/series.js';
import { zonedDateKey, zonedParts } from '../../lib/time.js';
import { resampleClosed } from '../candles.js';
import { adx, atr, bollinger, ema, keltner, macd, roc, rsi, sma, supertrend } from '../indicators.js';
import { candlestickPatterns, confirmedSwings } from '../priceAction.js';
import { HIGHER_TF, TIMEFRAMES, type Timeframe, isIntraday, tfMinutes } from '../timeframes.js';
import { type Params, type SignalFrame, Strategy, type StrategyClass, type StrategyMeta } from './base.js';

const LONDON = 'Europe/London';
const NEW_YORK = 'America/New_York';
export const ALL_TF = TIMEFRAMES.slice();
export const INTRADAY_TF = TIMEFRAMES.filter(isIntraday);

// ------------------------------------------------------------------ 1. Moving Average Crossover

export class MovingAverageCrossover extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'ma_crossover',
    name: 'Moving Average Crossover',
    description: 'Trend-following: a fast SMA crossing a slow SMA marks a possible change in trend.',
    entry_rules: 'Long when SMA(fast) crosses above SMA(slow); short when it crosses below.',
    exit_rules: 'Opposite crossover, ATR stop, R-multiple target or max holding period.',
    indicators: ['SMA', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Sustained directional trends.',
    limitations: 'Lagging; many false signals (whipsaws) in ranging markets.',
    default_params: { fast: 20, slow: 50 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const close = asSeries(c.close);
    const f = sma(close, this.params.fast);
    const s = sma(close, this.params.slow);
    const up = crossAbove(f, s);
    const dn = crossBelow(f, s);
    return { long_entry: up, short_entry: dn, long_exit: dn, short_exit: up };
  }
}

// ------------------------------------------------------------------ 2. EMA Trend Following

export class EmaTrendFollowing extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'ema_trend',
    name: 'EMA Trend Following',
    description: 'Trades EMA(fast)/EMA(mid) crossovers only in the direction of the long EMA(slow) trend filter.',
    entry_rules: 'Long when EMA20 crosses above EMA50 while close > EMA200; short mirrored.',
    exit_rules: 'EMA20/EMA50 cross back, ATR stop, target or max holding period.',
    indicators: ['EMA', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Established trends with pullbacks.',
    limitations: 'Late entries; trend filter needs ~200 bars of history before any signal.',
    default_params: { fast: 20, mid: 50, slow: 200 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const close = asSeries(c.close);
    const f = ema(close, this.params.fast);
    const m = ema(close, this.params.mid);
    const s = ema(close, this.params.slow);
    const up = crossAbove(f, m);
    const dn = crossBelow(f, m);
    return {
      long_entry: and(up, gt(close, s)),
      short_entry: and(dn, lt(close, s)),
      long_exit: dn,
      short_exit: up,
    };
  }
}

// ------------------------------------------------------------------ 3. RSI Reversal

export class RsiReversal extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'rsi_reversal',
    name: 'RSI Reversal',
    description: 'Mean reversion: RSI leaving oversold/overbought territory.',
    entry_rules: 'Long when RSI crosses back above the oversold level; short when it crosses back below overbought.',
    exit_rules: 'RSI crosses the mid level (50), ATR stop, target or max holding period.',
    indicators: ['RSI', 'ATR'],
    timeframes: ['15m', '1h', '4h'],
    market_conditions: 'Range-bound, mean-reverting markets.',
    limitations: 'Strong trends can keep RSI extreme for long periods; counter-trend risk.',
    default_params: { n: 14, oversold: 30, overbought: 70, mid: 50 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const p = this.params;
    const r = rsi(asSeries(c.close), p.n);
    return {
      long_entry: crossAbove(r, p.oversold),
      short_entry: crossBelow(r, p.overbought),
      long_exit: or(crossAbove(r, p.mid), gte(r, p.overbought)),
      short_exit: or(crossBelow(r, p.mid), lte(r, p.oversold)),
    };
  }
}

// ------------------------------------------------------------------ 4. MACD Momentum

export class MacdMomentum extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'macd_momentum',
    name: 'MACD Momentum',
    description: 'MACD line crossing its signal line on the same side of zero as the trend.',
    entry_rules: 'Long when MACD crosses above signal while MACD > 0; short when crossing below while MACD < 0.',
    exit_rules: 'Opposite MACD/signal crossover, ATR stop, target or max holding period.',
    indicators: ['MACD', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Momentum phases within trends.',
    limitations: 'Lagging (built from EMAs); frequent small crossovers in quiet markets.',
    default_params: { fast: 12, slow: 26, signal: 9 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const p = this.params;
    const m = macd(asSeries(c.close), p.fast, p.slow, p.signal);
    const up = crossAbove(m.macd, m.signal);
    const dn = crossBelow(m.macd, m.signal);
    return {
      long_entry: and(up, gt(m.macd, 0)),
      short_entry: and(dn, lt(m.macd, 0)),
      long_exit: dn,
      short_exit: up,
    };
  }
}

// ------------------------------------------------------------------ 5. Bollinger Band Reversion

export class BollingerReversion extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'bollinger_reversion',
    name: 'Bollinger Band Reversion',
    description: 'Price closing back inside the bands after an excursion, filtered for low ADX (ranging).',
    entry_rules:
      'Long when the prior close was below the lower band and this close is back inside, ADX < max_adx; short mirrored.',
    exit_rules: 'Close reaches the middle band, ATR stop, target or max holding period.',
    indicators: ['Bollinger Bands', 'ADX', 'ATR'],
    timeframes: ['15m', '1h', '4h'],
    market_conditions: 'Ranging, low-trend-strength markets.',
    limitations: 'Breakouts that continue will hit the stop; band width changes with volatility.',
    default_params: { n: 20, k: 2.0, max_adx: 25 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const p = this.params;
    const close = asSeries(c.close);
    const bb = bollinger(close, p.n, p.k);
    const a = adx(c).adx;
    const ranging = lt(a, p.max_adx);
    const prevClose = shift(close);
    const le = and(lt(prevClose, shift(bb.lower)), gt(close, bb.lower), ranging);
    const se = and(gt(prevClose, shift(bb.upper)), lt(close, bb.upper), ranging);
    return { long_entry: le, short_entry: se, long_exit: gte(close, bb.mid), short_exit: lte(close, bb.mid) };
  }
}

// ------------------------------------------------------------------ 6. Breakout (Donchian Channel)

export class DonchianBreakout extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'breakout',
    name: 'Breakout (Donchian Channel)',
    description: 'Close beyond the prior N-bar high/low, exiting on a shorter opposite channel (turtle-style).',
    entry_rules: 'Long when close > highest high of the prior N bars; short when close < lowest low of the prior N bars.',
    exit_rules: 'Close beyond the opposite N/2 channel, ATR stop, target or max holding period.',
    indicators: ['Donchian Channel', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Volatility expansion and trend initiation.',
    limitations: 'Many false breakouts; performance concentrated in a few large trends.',
    default_params: { n: 20, exit_n: 10 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const n = Math.trunc(this.params.n);
    const en = Math.trunc(this.params.exit_n);
    const close = asSeries(c.close);
    const rollMax = (vals: readonly number[], w: number): Series => shift(rollingExtreme(vals, w, true), 1);
    const rollMin = (vals: readonly number[], w: number): Series => shift(rollingExtreme(vals, w, false), 1);
    const hh = rollMax(c.high, n);
    const ll = rollMin(c.low, n);
    const ehh = rollMax(c.high, en);
    const ell = rollMin(c.low, en);
    return {
      long_entry: gt(close, hh),
      short_entry: lt(close, ll),
      long_exit: lt(close, ell),
      short_exit: gt(close, ehh),
    };
  }
}

function rollingExtreme(vals: readonly number[], w: number, max: boolean): Series {
  const out = filled(vals.length);
  for (let i = w - 1; i < vals.length; i++) {
    let acc = vals[i - w + 1];
    for (let j = i - w + 2; j <= i; j++) acc = max ? Math.max(acc, vals[j]) : Math.min(acc, vals[j]);
    out[i] = acc;
  }
  return out;
}

// ------------------------------------------------------------------ 7. Support and Resistance

export class SupportResistanceBounce extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'support_resistance',
    name: 'Support and Resistance',
    description: 'Rejection from the most recent confirmed swing low (support) or swing high (resistance).',
    entry_rules:
      'Long when the low probes within tol x ATR of the last confirmed swing low and the bar closes bullish above it; short mirrored at resistance.',
    exit_rules: 'Close reaches the opposite level, ATR stop, target or max holding period.',
    indicators: ['Swing points', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Ranges and well-defined horizontal levels.',
    limitations: 'Levels are only known after confirmation (k bars) and can break without warning.',
    default_params: { k: 3, tol_atr: 0.3 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const p = this.params;
    const sw = confirmedSwings(c, Math.trunc(p.k));
    const a = atr(c, Math.trunc(p.atr_n));
    const n = c.ts.length;
    const le = new Array<boolean>(n).fill(false);
    const se = new Array<boolean>(n).fill(false);
    const lx = new Array<boolean>(n).fill(false);
    const sx = new Array<boolean>(n).fill(false);
    for (let i = 0; i < n; i++) {
      const av = a[i];
      const sup = sw.last_swing_low[i];
      const res = sw.last_swing_high[i];
      const tol = av === null ? null : p.tol_atr * av;
      if (tol !== null && sup !== null) {
        le[i] = c.low[i] <= sup + tol && c.close[i] > sup && c.close[i] > c.open[i];
        sx[i] = c.close[i] <= sup;
      }
      if (tol !== null && res !== null) {
        se[i] = c.high[i] >= res - tol && c.close[i] < res && c.close[i] < c.open[i];
        lx[i] = c.close[i] >= res;
      }
    }
    return { long_entry: le, short_entry: se, long_exit: lx, short_exit: sx };
  }
}

// ------------------------------------------------------------------ 8. Trend Pullback

export class TrendPullback extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'trend_pullback',
    name: 'Trend Pullback',
    description: 'In an established trend, enter after price pulls back to the fast EMA and resumes.',
    entry_rules:
      'Long when EMA50 > EMA200, ADX > min_adx, the low touches EMA20 and the close is back above it with RSI > 40; short mirrored.',
    exit_rules: 'Close crosses EMA50 against the trade, ATR stop, target or max holding period.',
    indicators: ['EMA', 'ADX', 'RSI', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Trending markets with orderly retracements.',
    limitations: 'Deep pullbacks that become reversals; requires 200+ bars of history.',
    default_params: { min_adx: 20 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const close = asSeries(c.close);
    const e20 = ema(close, 20);
    const e50 = ema(close, 50);
    const e200 = ema(close, 200);
    const a = adx(c).adx;
    const r = rsi(close);
    const strong = gt(a, this.params.min_adx);
    const le = and(gt(e50, e200), strong, lte(asSeries(c.low), e20), gt(close, e20), gt(r, 40));
    const se = and(lt(e50, e200), strong, gte(asSeries(c.high), e20), lt(close, e20), lt(r, 60));
    return { long_entry: le, short_entry: se, long_exit: lt(close, e50), short_exit: gt(close, e50) };
  }
}

// ------------------------------------------------------------------ 9. Price Action patterns

export class PriceActionPatterns extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'price_action',
    name: 'Price Action (Engulfing / Pin Bar at Levels)',
    description: 'Engulfing or pin-bar candles near the trend EMA or a confirmed swing level, with the trend.',
    entry_rules:
      'Long on a bullish engulfing or bullish pin bar within 0.5 x ATR of EMA50 or the last swing low while EMA50 > EMA200; short mirrored.',
    exit_rules: 'Opposite pattern, ATR stop, target or max holding period.',
    indicators: ['Candlestick patterns', 'EMA', 'Swing points', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Trending markets near value areas.',
    limitations: 'Pattern definitions are subjective; small samples per pattern.',
    default_params: { near_atr: 0.5 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const close = asSeries(c.close);
    const pat = candlestickPatterns(c);
    const e50 = ema(close, 50);
    const e200 = ema(close, 200);
    const a = atr(c);
    const sw = confirmedSwings(c);
    const n = c.ts.length;
    const bull = or(pat.bullish_engulfing, pat.bullish_pin);
    const bear = or(pat.bearish_engulfing, pat.bearish_pin);
    const le = new Array<boolean>(n).fill(false);
    const se = new Array<boolean>(n).fill(false);
    for (let i = 0; i < n; i++) {
      const av = a[i];
      const e50v = e50[i];
      const e200v = e200[i];
      if (av === null || e50v === null || e200v === null) continue;
      const near = this.params.near_atr * av;
      const sl = sw.last_swing_low[i];
      const sh = sw.last_swing_high[i];
      const nearSup = Math.abs(c.low[i] - e50v) <= near || (sl !== null && Math.abs(c.low[i] - sl) <= near);
      const nearRes = Math.abs(c.high[i] - e50v) <= near || (sh !== null && Math.abs(c.high[i] - sh) <= near);
      le[i] = bull[i] && nearSup && e50v > e200v;
      se[i] = bear[i] && nearRes && e50v < e200v;
    }
    return { long_entry: le, short_entry: se, long_exit: bear, short_exit: bull };
  }
}

// ------------------------------------------------------------------ 10/11. Session breakouts

abstract class SessionBreakout extends Strategy {
  protected abstract tradeTz: string;
  /** True on bars that belong to the range-building window. */
  protected abstract rangeMask(ts: readonly number[]): boolean[];

  protected build(c: Candles, tf: Timeframe): Partial<SignalFrame> {
    const p = this.params;
    const n = c.ts.length;
    const inRange = this.rangeMask(c.ts);
    const dayKey = c.ts.map((t) => zonedDateKey(t, this.tradeTz));
    const rangeHigh = new Map<string, number>();
    const rangeLow = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      if (!inRange[i]) continue;
      const k = dayKey[i];
      rangeHigh.set(k, Math.max(rangeHigh.get(k) ?? Number.NEGATIVE_INFINITY, c.high[i]));
      rangeLow.set(k, Math.min(rangeLow.get(k) ?? Number.POSITIVE_INFINITY, c.low[i]));
    }
    const le = new Array<boolean>(n).fill(false);
    const se = new Array<boolean>(n).fill(false);
    const lx = new Array<boolean>(n).fill(false);
    const sx = new Array<boolean>(n).fill(false);
    const upCount = new Map<string, number>();
    const dnCount = new Map<string, number>();
    const barHours = tfMinutes(tf) / 60;
    for (let i = 0; i < n; i++) {
      const parts = zonedParts(c.ts[i], this.tradeTz);
      const hour = parts.hour + parts.minute / 60;
      const barCloseHour = hour + barHours;
      const k = dayKey[i];
      const rh = rangeHigh.get(k);
      const rl = rangeLow.get(k);
      const inWindow = hour >= p.entry_start && barCloseHour <= p.entry_end;
      const close = c.close[i];
      const brokeUp = inWindow && rh !== undefined && close > rh;
      const brokeDn = inWindow && rl !== undefined && close < rl;
      if (brokeUp) {
        const nth = (upCount.get(k) ?? 0) + 1;
        upCount.set(k, nth);
        le[i] = nth === 1;
      }
      if (brokeDn) {
        const nth = (dnCount.get(k) ?? 0) + 1;
        dnCount.set(k, nth);
        se[i] = nth === 1;
      }
      const flat = barCloseHour >= p.exit_hour;
      // the range is only complete (and therefore usable) once the entry window has started
      const after = hour >= p.entry_start;
      lx[i] = flat || (after && rl !== undefined && close < rl);
      sx[i] = flat || (after && rh !== undefined && close > rh);
    }
    return { long_entry: le, short_entry: se, long_exit: lx, short_exit: sx };
  }
}

export class LondonSessionBreakout extends SessionBreakout {
  protected tradeTz = LONDON;
  static override meta: StrategyMeta = {
    slug: 'london_session',
    name: 'London Session Analysis (Asian Range Breakout)',
    description:
      'Builds the Asian-session range (00:00-07:00 London time) and studies the first break during the London morning.',
    entry_rules:
      'First close above the Asian high (long) or below the Asian low (short) between entry_start and entry_end London time.',
    exit_rules: 'Flat by exit_hour London time, re-entry into the range, ATR stop or target.',
    indicators: ['Session range', 'ATR'],
    timeframes: ['5m', '15m', '30m', '1h'],
    market_conditions: 'Volatility expansion at the London open.',
    limitations: 'Intraday only; sensitive to spread and slippage; news at the open can cause whipsaws.',
    default_params: { entry_start: 8, entry_end: 11, exit_hour: 16, rr: 1.5 },
    intraday_only: true,
  };

  protected rangeMask(ts: readonly number[]): boolean[] {
    return ts.map((t) => zonedParts(t, LONDON).hour < 7);
  }
}

export class NewYorkSessionBreakout extends SessionBreakout {
  protected tradeTz = NEW_YORK;
  static override meta: StrategyMeta = {
    slug: 'new_york_session',
    name: 'New York Session Analysis (London-Morning Range Breakout)',
    description:
      'Range from the London open until the New York open; studies the first break in the New York morning.',
    entry_rules: 'First close beyond the London-morning range between entry_start and entry_end New York time.',
    exit_rules: 'Flat by exit_hour New York time, re-entry into the range, ATR stop or target.',
    indicators: ['Session range', 'ATR'],
    timeframes: ['5m', '15m', '30m', '1h'],
    market_conditions: 'US data releases and the London/New York overlap.',
    limitations: 'Intraday only; US releases at 08:30 ET can gap through stops.',
    default_params: { entry_start: 8, entry_end: 11, exit_hour: 16, rr: 1.5 },
    intraday_only: true,
  };

  protected rangeMask(ts: readonly number[]): boolean[] {
    return ts.map((t) => zonedParts(t, LONDON).hour >= 8 && zonedParts(t, NEW_YORK).hour < 8);
  }
}

// ------------------------------------------------------------------ 12. Multi-Timeframe

/** Compute `valuesFn` on the next-higher timeframe and align it causally to `c`'s bars. */
export function higherTfSeries(
  c: Candles,
  tf: Timeframe,
  valuesFn: (h: Candles) => Series,
): { values: Series; htf: Timeframe | null } {
  const htf = HIGHER_TF[tf] ?? null;
  const n = c.ts.length;
  if (!htf) return { values: filled(n), htf: null };
  const h = resampleClosed(c, tf, htf);
  if (!h.ts.length) return { values: filled(n), htf };
  const vals = valuesFn(h);
  const span = htf === '1w' ? 7 * 86_400_000 : tfMinutes(htf) * 60_000;
  const offset = span - tfMinutes(tf) * 60_000;
  // value of a higher bar becomes known when the last lower bar inside it closes
  const known: Array<[number, number | null]> = h.ts.map((t, i) => [t + offset, vals[i] ?? null]);
  known.sort((a, b) => a[0] - b[0]);
  const out = filled(n);
  let k = 0;
  let carry: number | null = null;
  for (let i = 0; i < n; i++) {
    while (k < known.length && known[k][0] <= c.ts[i]) {
      carry = known[k][1];
      k++;
    }
    out[i] = carry;
  }
  return { values: out, htf };
}

export class MultiTimeframeTrend extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'multi_timeframe',
    name: 'Multi-Timeframe Analysis',
    description: 'Higher-timeframe EMA trend filter with a lower-timeframe RSI pullback trigger.',
    entry_rules:
      'Long when the higher-timeframe close > its EMA(htf_ema) and the trading-timeframe RSI crosses back above 40; short mirrored (RSI below 60).',
    exit_rules: 'Higher-timeframe trend flips, ATR stop, target or max holding period.',
    indicators: ['EMA (higher TF)', 'RSI', 'ATR'],
    timeframes: ['15m', '1h', '4h'],
    market_conditions: 'Aligned trends across timeframes.',
    limitations: 'Higher-timeframe values update only when that bar completes; slower to react.',
    default_params: { htf_ema: 50 },
  };

  protected build(c: Candles, tf: Timeframe): Partial<SignalFrame> {
    const n = Math.trunc(this.params.htf_ema);
    const { values: bias } = higherTfSeries(c, tf, (h) => {
      const close = asSeries(h.close);
      const e = ema(close, n);
      return close.map((v, i) => (v === null || e[i] === null ? null : sign(v - (e[i] as number))));
    });
    const r = rsi(asSeries(c.close));
    return {
      long_entry: and(gt(bias, 0), crossAbove(r, 40)),
      short_entry: and(lt(bias, 0), crossBelow(r, 60)),
      long_exit: lt(bias, 0),
      short_exit: gt(bias, 0),
    };
  }
}

// ------------------------------------------------------------------ 13. ATR volatility squeeze

export class AtrVolatilityBreakout extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'atr_volatility',
    name: 'ATR-Based Volatility Analysis (Squeeze Release)',
    description: 'Bollinger Bands inside Keltner Channels mark compression; the release with an ATR expansion is studied.',
    entry_rules:
      'Prior bar in squeeze, current bar not, ATR(14)/ATR(100) > min_ratio; long if close > BB mid, short if below.',
    exit_rules: 'Close crosses EMA20 against the trade, ATR stop, target or max holding period.',
    indicators: ['ATR', 'Bollinger Bands', 'Keltner Channels', 'EMA'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Transitions from low to high volatility.',
    limitations: 'Direction of the release is uncertain; false releases are common.',
    default_params: { min_ratio: 1.0 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const close = asSeries(c.close);
    const bb = bollinger(close);
    const kc = keltner(c);
    const squeeze: BoolSeries = and(lt(bb.upper, kc.upper), gt(bb.lower, kc.lower));
    const release = and(shiftBool(squeeze, 1, false), squeeze.map((v) => !v));
    const a14 = atr(c, 14);
    const a100 = atr(c, 100);
    const ratio: Series = a14.map((v, i) => {
      const d = a100[i];
      return v === null || d === null || d === 0 ? null : v / d;
    });
    const ok = and(release, gt(ratio, this.params.min_ratio));
    const e20 = ema(close, 20);
    return {
      long_entry: and(ok, gt(close, bb.mid)),
      short_entry: and(ok, lt(close, bb.mid)),
      long_exit: crossBelow(close, e20),
      short_exit: crossAbove(close, e20),
    };
  }
}

// ------------------------------------------------------------------ 14. Momentum (ROC + ADX)

export class MomentumRoc extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'momentum',
    name: 'Momentum (ROC + ADX)',
    description: 'Rate-of-change crossing a threshold while ADX confirms trend strength and DI confirms direction.',
    entry_rules: 'Long when ROC crosses above +threshold, ADX > min_adx and +DI > -DI; short mirrored.',
    exit_rules: 'ROC crosses zero against the trade, ATR stop, target or max holding period.',
    indicators: ['ROC', 'ADX', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Strong directional moves.',
    limitations: 'Buys strength/sells weakness — vulnerable to sharp mean reversion.',
    default_params: { n: 12, threshold: 0.3, min_adx: 25 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const p = this.params;
    const r = roc(asSeries(c.close), Math.trunc(p.n));
    const a = adx(c);
    const strong = gt(a.adx, p.min_adx);
    return {
      long_entry: and(crossAbove(r, p.threshold), strong, gt(a.plus_di, a.minus_di)),
      short_entry: and(crossBelow(r, -p.threshold), strong, gt(a.minus_di, a.plus_di)),
      long_exit: lt(r, 0),
      short_exit: gt(r, 0),
    };
  }
}

// ------------------------------------------------------------------ 15. Supertrend

export class SupertrendFollow extends Strategy {
  static override meta: StrategyMeta = {
    slug: 'supertrend',
    name: 'Supertrend Trend Following',
    description: 'Follows Supertrend direction flips.',
    entry_rules: 'Long when Supertrend flips bullish; short when it flips bearish.',
    exit_rules: 'Opposite flip, ATR stop, target or max holding period.',
    indicators: ['Supertrend', 'ATR'],
    timeframes: ['1h', '4h', '1d'],
    market_conditions: 'Trending markets.',
    limitations: 'Whipsaws in ranges; ATR multiplier strongly affects results.',
    default_params: { n: 10, mult: 3.0 },
  };

  protected build(c: Candles): Partial<SignalFrame> {
    const d = supertrend(c, Math.trunc(this.params.n), this.params.mult).direction;
    const prev = shift(d);
    const up = d.map((v, i) => v === 1 && prev[i] === -1);
    const dn = d.map((v, i) => v === -1 && prev[i] === 1);
    return { long_entry: up, short_entry: dn, long_exit: dn, short_exit: up };
  }
}

// ------------------------------------------------------------------ registry

const CLASSES: StrategyClass[] = [
  MovingAverageCrossover,
  EmaTrendFollowing,
  RsiReversal,
  MacdMomentum,
  BollingerReversion,
  DonchianBreakout,
  SupportResistanceBounce,
  TrendPullback,
  PriceActionPatterns,
  LondonSessionBreakout,
  NewYorkSessionBreakout,
  MultiTimeframeTrend,
  AtrVolatilityBreakout,
  MomentumRoc,
  SupertrendFollow,
] as unknown as StrategyClass[];

export const ALL_STRATEGIES: Record<string, StrategyClass> = Object.fromEntries(
  CLASSES.map((cls) => [cls.meta.slug, cls]),
);

export class UnknownStrategy extends Error {}

export function getStrategy(slug: string, params?: Params | null): Strategy {
  const cls = ALL_STRATEGIES[slug];
  if (!cls) throw new UnknownStrategy(`unknown strategy ${JSON.stringify(slug)}`);
  return new cls(params);
}
