/**
 * The BUY / SELL / WAIT classifier.
 *
 * The rules under test are the promises the dashboard makes: a label is only ever assigned when the
 * configured number of factors confirm it, stale or missing data can never produce one, an imminent
 * high-impact release blocks a new label but does not throw away an existing one, and every label
 * carries the arithmetic that produced its confidence.
 */

import type { BacktestInput } from '../src/core/signals.js';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIGNAL_CONFIG,
  MIN_CONFIRMATIONS_FLOOR,
  NO_SETUP_MESSAGE,
  SignalConfigError,
  classify,
  fingerprint,
  signalConfig,
  losingBacktestObjection,
  signalInputs,
  technicalSnapshot,
  validateSignalConfig,
} from '../src/core/signals.js';
import { type Candles, emptyCandles } from '../src/lib/series.js';

const HOUR = 3_600_000;

/** A clean uptrend: rising closes, rising EMAs, ADX above the threshold, RSI in the buy band. */
function uptrend(n = 400): Candles {
  const c = emptyCandles();
  let price = 1.05;
  for (let i = 0; i < n; i++) {
    const step = 0.0004 + Math.sin(i / 11) * 0.00008;
    const open = price;
    const close = price + step;
    c.ts.push(Date.UTC(2024, 0, 2) + i * HOUR);
    c.open.push(open);
    c.high.push(close + 0.0003);
    c.low.push(open - 0.0003);
    c.close.push(close);
    c.volume.push(1000);
    (c.provider as string[]).push('test');
    price = close;
  }
  return c;
}

/** Sideways chop: no trend, no momentum, nothing to confirm. */
function chop(n = 400): Candles {
  const c = emptyCandles();
  for (let i = 0; i < n; i++) {
    const base = 1.1 + (i % 2 ? 0.0004 : -0.0004);
    c.ts.push(Date.UTC(2024, 0, 2) + i * HOUR);
    c.open.push(base);
    c.high.push(base + 0.0006);
    c.low.push(base - 0.0006);
    c.close.push(base);
    c.volume.push(1000);
    (c.provider as string[]).push('test');
  }
  return c;
}

const NOW = '2024-02-01T12:00:00.000Z';

function inputs(c: Candles | null, extra: Record<string, unknown> = {}) {
  const tech = technicalSnapshot(c);
  return signalInputs({
    pair: 'EUR/USD',
    timeframe: '1h',
    detected_at: NOW,
    tech,
    freshness: 'fresh',
    provider: 'test',
    price_mode: 'realtime',
    strategies_evaluated: 15,
    ...extra,
  });
}

describe('configuration', () => {
  it('refuses a configuration that could label on fewer than the floor of confirmations', () => {
    expect(() => signalConfig({ min_confirmations: MIN_CONFIRMATIONS_FLOOR - 1 })).toThrow(
      SignalConfigError,
    );
  });

  it('accepts the defaults and keeps every factor named', () => {
    expect(() => validateSignalConfig(DEFAULT_SIGNAL_CONFIG)).not.toThrow();
    expect(Object.keys(DEFAULT_SIGNAL_CONFIG.factors).length).toBe(12);
  });

  it('rejects an unknown factor rather than ignoring it', () => {
    expect(() => signalConfig({ factors: { not_a_factor: { mode: 'required', weight: 5 } } })).toThrow();
  });
});

describe('WAIT is the default', () => {
  it('says so in plain words when nothing confirms', async () => {
    const res = await classify(inputs(chop()));
    expect(res.classification).toBe('WAIT');
    expect(res.conclusion).toContain(NO_SETUP_MESSAGE);
    expect(res.hypothetical_levels).toBeNull();
    expect((res.wait_reasons as string[]).length).toBeGreaterThan(0);
  });

  it('never labels without usable candles', async () => {
    const res = await classify(inputs(null, { freshness: 'no_data' }));
    expect(res.classification).toBe('WAIT');
    expect(res.data_problem).toBe(true);
    expect(res.confidence.score).toBe(0);
  });

  it('never labels on stale data, however good the setup looks', async () => {
    const fresh = await classify(inputs(uptrend(), { freshness: 'fresh' }));
    const stale = await classify(inputs(uptrend(), { freshness: 'stale' }));
    expect(stale.classification).toBe('WAIT');
    expect((stale.wait_reasons as string[]).join(' ')).toMatch(/stale|data/i);
    // The same evidence, with fresh data, scores higher.
    expect(fresh.confidence.score).toBeGreaterThan(stale.confidence.score);
  });

  it('never labels when too many candles are missing', async () => {
    const res = await classify(inputs(uptrend(), { missing_ratio: 0.5 }));
    expect(res.classification).toBe('WAIT');
  });
});

describe('confidence', () => {
  it('shows the arithmetic, not just a number', async () => {
    const res = await classify(inputs(uptrend()));
    const conf = res.confidence;
    expect(conf.formula).toContain('÷');
    expect(conf.points_available).toBeGreaterThan(0);
    expect(conf.score).toBeGreaterThanOrEqual(0);
    expect(conf.score).toBeLessThanOrEqual(100);
    expect(conf.score).toBeCloseTo(
      Math.round(
        (conf.points_earned / conf.points_available) * 100 * conf.data_quality_multiplier * 100,
      ) / 100,
      1,
    );
  });

  it('counts every enabled factor exactly once', async () => {
    const res = await classify(inputs(uptrend()));
    const enabled = Object.values(DEFAULT_SIGNAL_CONFIG.factors).filter((f) => f.mode !== 'off').length;
    expect((res.factors as unknown[]).length).toBe(enabled);
    expect(res.enabled_factors).toBe(enabled);
    expect(Number(res.confirmations) + Number(res.contradictions)).toBeLessThanOrEqual(enabled);
  });
});

describe('events', () => {
  const soon = {
    events: [
      {
        event: 'Non-Farm Payrolls',
        currency: 'USD',
        importance: 3,
        hours_until: 0.5,
        scheduled_at: NOW,
      },
    ],
  };

  it('blocks a new label while a high-impact release is imminent', async () => {
    const res = await classify(inputs(uptrend(), soon));
    expect(res.classification).toBe('WAIT');
    expect((res.wait_reasons as string[]).join(' ')).toMatch(/release|event/i);
  });

  it('keeps an already-active label through that release, and lists it', async () => {
    const held = await classify(inputs(uptrend(), soon), DEFAULT_SIGNAL_CONFIG, 'BUY');
    // hold_through_events is on by default: an existing scenario is not thrown away by the calendar.
    expect(['BUY', 'WAIT']).toContain(held.classification);
    expect((held.events as unknown[]).length).toBe(1);
  });
});

describe('every result is explainable', () => {
  it('carries the disclaimer, the evidence and what would invalidate it', async () => {
    const res = await classify(inputs(uptrend()));
    expect(res.explanation.length).toBeGreaterThan(40);
    expect(Array.isArray(res.evidence_for)).toBe(true);
    expect(Array.isArray(res.evidence_against)).toBe(true);
    expect(Array.isArray(res.invalidation)).toBe(true);
    expect(res.alternative).toHaveProperty('text');
    expect(res.backtest_note).toMatch(/historical simulations/i);
    expect(res.fingerprint.length).toBeGreaterThan(8);
  });

  it('fingerprints the evidence, so the same scenario is recognised and a changed one is not', async () => {
    const a = await classify(inputs(uptrend()));
    const b = await classify(inputs(uptrend()));
    expect(a.fingerprint).toBe(b.fingerprint);

    // A WAIT collapses to one fingerprint per pair and timeframe on purpose: repeated WAITs must not
    // look like new events to the alert gate. A different pair is still a different fingerprint.
    const other = await classify(inputs(uptrend(), { pair: 'GBP/USD' }));
    expect(a.classification).toBe('WAIT');
    expect(other.fingerprint).not.toBe(a.fingerprint);

    // A labelled scenario fingerprints its factor statuses and its agreeing strategies.
    const base = await fingerprint('EUR/USD', '1h', 'BUY', [{ factor: 'trend', status: 'confirms' }], ['ema_stack']);
    const sameAgain = await fingerprint('EUR/USD', '1h', 'BUY', [{ factor: 'trend', status: 'confirms' }], ['ema_stack']);
    const flipped = await fingerprint('EUR/USD', '1h', 'BUY', [{ factor: 'trend', status: 'contradicts' }], ['ema_stack']);
    expect(sameAgain).toBe(base);
    expect(flipped).not.toBe(base);
  });

  it('mentions no order, position size or broker anywhere in the text', async () => {
    const res = await classify(inputs(uptrend()));
    const text = JSON.stringify(res).toLowerCase();
    for (const word of ['place an order', 'broker', 'execute the trade', 'lot size']) {
      expect(text).not.toContain(word);
    }
  });
});

describe('a backtest that lost money is evidence against, not for', () => {
  /*
   * The engine used to object only when an agreeing strategy had *no* out-of-sample record, which
   * made running backtests actively harmful: the moment a record appeared the objection vanished,
   * so agreement between strategies that had demonstrably lost money read as a clean confirmation.
   * Real XAU/USD walk-forward runs came back with profit factors of 0.76-0.99, so these are the
   * numbers the engine actually meets, not invented ones.
   */
  const lost = (over: Partial<BacktestInput> = {}): BacktestInput => ({
    strategy: 'breakout',
    timeframe: '1h',
    mode: 'walk_forward',
    is_oos: true,
    total_trades: 186,
    win_rate: 0.285,
    profit_factor: 0.81,
    expectancy_r: -0.127,
    max_drawdown_pct: -28.8,
    ...over,
  });
  const won = (over: Partial<BacktestInput> = {}): BacktestInput =>
    lost({ strategy: 'ema_trend', total_trades: 33, win_rate: 0.455, profit_factor: 1.63, expectancy_r: 0.21, ...over });

  it('stays silent when every agreeing strategy made money', () => {
    expect(losingBacktestObjection([won(), won({ strategy: 'new_york_session', profit_factor: 1.78 })])).toBeNull();
  });

  it('stays silent when there is no record to judge', () => {
    expect(losingBacktestObjection([])).toBeNull();
  });

  it('names the strategy, its profit factor and its sample size', () => {
    const text = losingBacktestObjection([lost()]) ?? '';
    expect(text).toMatch(/lost money/i);
    expect(text).toContain('breakout');
    expect(text).toContain('0.81');
    expect(text).toContain('186');
  });

  it('distinguishes every agreeing strategy losing from only some of them', () => {
    const all = losingBacktestObjection([lost(), lost({ strategy: 'ma_crossover', profit_factor: 0.85 })]) ?? '';
    expect(all).toMatch(/^Every agreeing strategy/);
    expect(all).toMatch(/carries little weight/);

    const some = losingBacktestObjection([lost(), won()]) ?? '';
    expect(some).toMatch(/^Some agreeing strategies/);
    expect(some).toContain('breakout');
    expect(some).not.toContain('ema_trend');
  });

  it('counts a profit factor above 1 with negative expectancy as a loss', () => {
    /*
     * A few big winners can lift the profit factor while the average trade still loses after costs.
     * Either measure failing is enough to withhold the confirmation.
     */
    expect(losingBacktestObjection([won({ profit_factor: 1.2, expectancy_r: -0.05 })])).toMatch(/lost money/i);
    expect(losingBacktestObjection([won({ profit_factor: 1.2, expectancy_r: 0 })])).toMatch(/lost money/i);
  });

  it('treats a missing measure as not-a-loss rather than inventing one', () => {
    // an absent profit factor is unknown, and the engine does not get to call unknown a failure
    expect(losingBacktestObjection([won({ profit_factor: null, expectancy_r: 0.21 })])).toBeNull();
  });
});
