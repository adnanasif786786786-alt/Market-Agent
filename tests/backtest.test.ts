/**
 * The backtester's fills, to the pip, and the look-ahead guard across the whole strategy library.
 *
 * These are the tests that keep the research honest: a signal on bar t may only ever be filled at the
 * open of bar t+1, a bar that touches both the stop and the target must count as a loss, and no
 * strategy's past signals may change when future bars arrive.
 */

import { describe, expect, it } from 'vitest';
import { type BacktestConfig, backtestConfig, runBacktest } from '../src/core/backtest.js';
import { ALL_STRATEGIES, checkCausality, getStrategy } from '../src/core/strategies/index.js';
import {
  type Params,
  type SignalFrame,
  Strategy,
  type StrategyMeta,
  emptySignals,
} from '../src/core/strategies/base.js';
import { type Candles, emptyCandles } from '../src/lib/series.js';
import type { Timeframe } from '../src/core/timeframes.js';

const HOUR = 3_600_000;

function frame(rows: Array<[number, number, number, number]>): Candles {
  const c = emptyCandles();
  rows.forEach((r, i) => {
    c.ts.push(Date.UTC(2024, 0, 2) + i * HOUR);
    c.open.push(r[0]);
    c.high.push(r[1]);
    c.low.push(r[2]);
    c.close.push(r[3]);
    c.volume.push(null);
    (c.provider as string[]).push('test');
  });
  return c;
}

/** A strategy that goes long on the bars given to it, so a fill can be predicted exactly. */
function scripted(entries: number[], exits: number[] = []): Strategy {
  class Scripted extends Strategy {
    static override meta: StrategyMeta = {
      slug: 'scripted',
      name: 'Scripted',
      description: 'test double',
      entry_rules: 'as scripted',
      exit_rules: 'as scripted',
      indicators: [],
      timeframes: ['1h'],
      market_conditions: 'test',
      limitations: 'test only',
      default_params: { stop_atr: 1.0, rr: 2.0, atr_n: 2, max_bars: 100 },
    };

    protected override build(c: Candles): Partial<SignalFrame> {
      const out = emptySignals(c.ts.length);
      for (const i of entries) out.long_entry[i] = true;
      for (const i of exits) out.long_exit[i] = true;
      return out;
    }
  }
  return new Scripted();
}

const noCost: Partial<BacktestConfig> = {
  initial_equity: 10_000,
  risk_per_trade: 0.01,
  costs: { spread_pips: 0, slippage_pips: 0, commission_pips: 0 },
};

describe('fills', () => {
  it('fills a signal at the next bar’s open, never at the signal bar', () => {
    // Flat bars so ATR is well defined, then a signal on bar 5.
    const rows: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 10; i++) rows.push([1.1, 1.1005, 1.0995, 1.1]);
    rows[6] = [1.102, 1.1025, 1.1015, 1.102]; // a different open, so the fill price is unambiguous
    const c = frame(rows);
    const res = runBacktest(c, scripted([5]), '1h' as Timeframe, 'EUR/USD', {
      config: backtestConfig(noCost),
    });
    expect(res.trades.length).toBe(1);
    const t = res.trades[0];
    expect(t.entry_ts).toBe(new Date(c.ts[6]).toISOString());
    expect(t.entry_price).toBeCloseTo(1.102, 6);
  });

  it('counts a bar that touches both the stop and the target as a loss', () => {
    const rows: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 8; i++) rows.push([1.1, 1.1005, 1.0995, 1.1]);
    // bar 7: entry at 1.1, then a wide bar that reaches far below and far above
    rows.push([1.1, 1.2, 1.0, 1.15]);
    const c = frame(rows);
    const res = runBacktest(c, scripted([6]), '1h' as Timeframe, 'EUR/USD', {
      config: backtestConfig(noCost),
    });
    expect(res.trades.length).toBe(1);
    const t = res.trades[0];
    expect(t.exit_reason).toBe('stop');
    expect(t.exit_price).toBeCloseTo(t.stop, 6);
    expect(t.r_multiple as number).toBeLessThan(0);
  });

  it('charges the spread and the slippage on both sides', () => {
    const rows: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 12; i++) rows.push([1.1, 1.1005, 1.0995, 1.1]);
    const c = frame(rows);
    const cheap = runBacktest(c, scripted([5], [8]), '1h' as Timeframe, 'EUR/USD', {
      config: backtestConfig(noCost),
    });
    const dear = runBacktest(c, scripted([5], [8]), '1h' as Timeframe, 'EUR/USD', {
      config: backtestConfig({
        ...noCost,
        costs: { spread_pips: 2, slippage_pips: 1, commission_pips: 0.5 },
      }),
    });
    expect(cheap.trades[0].entry_price).toBeCloseTo(1.1, 6);
    // Long: the entry is lifted by half the spread plus slippage, the exit sold into the bid.
    expect(dear.trades[0].entry_price).toBeGreaterThan(cheap.trades[0].entry_price);
    expect(dear.trades[0].pips as number).toBeLessThan(cheap.trades[0].pips as number);
  });

  it('never leaves a position open at the end of the data', () => {
    const rows: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 20; i++) rows.push([1.1, 1.1005, 1.0995, 1.1]);
    const c = frame(rows);
    const res = runBacktest(c, scripted([15]), '1h' as Timeframe, 'EUR/USD', {
      config: backtestConfig(noCost),
    });
    expect(res.trades.length).toBe(1);
    expect(res.trades[0].exit_ts).not.toBeNull();
    expect(['end_of_window', 'end_of_data']).toContain(res.trades[0].exit_reason);
  });

  it('respects the trading window: no entry may be filled outside it', () => {
    const rows: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 30; i++) rows.push([1.1, 1.1005, 1.0995, 1.1]);
    const c = frame(rows);
    const res = runBacktest(c, scripted([5, 20]), '1h' as Timeframe, 'EUR/USD', {
      config: backtestConfig(noCost),
      tradeFrom: 15,
      tradeTo: 30,
      sample: 'oos',
    });
    expect(res.trades.length).toBe(1);
    expect(Date.parse(res.trades[0].entry_ts)).toBeGreaterThanOrEqual(c.ts[15]);
    expect(res.trades[0].sample).toBe('oos');
  });

  it('reports no trades, not an error, when nothing triggers', () => {
    const c = frame(Array.from({ length: 30 }, () => [1.1, 1.1005, 1.0995, 1.1] as [number, number, number, number]));
    const res = runBacktest(c, scripted([]), '1h' as Timeframe, 'EUR/USD');
    expect(res.trades).toEqual([]);
    expect(res.metrics.total_trades).toBe(0);
  });
});

describe('look-ahead', () => {
  /** A deterministic but varied series: trend, chop, gaps and a spike. */
  function syntheticSeries(n = 700): Candles {
    const c = emptyCandles();
    let price = 1.1;
    for (let i = 0; i < n; i++) {
      // A pseudo-random walk with a fixed seed-free recurrence, so the data is identical every run.
      const wiggle = Math.sin(i / 7) * 0.0012 + Math.cos(i / 23) * 0.0025 + (i % 97 === 0 ? 0.004 : 0);
      const open = price;
      const close = price + wiggle;
      const high = Math.max(open, close) + 0.0008 + Math.abs(Math.sin(i / 3)) * 0.0006;
      const low = Math.min(open, close) - 0.0008 - Math.abs(Math.cos(i / 5)) * 0.0006;
      c.ts.push(Date.UTC(2023, 0, 2) + i * HOUR);
      c.open.push(open);
      c.high.push(high);
      c.low.push(low);
      c.close.push(close);
      c.volume.push(1000 + (i % 50) * 13);
      (c.provider as string[]).push('test');
      price = close;
    }
    return c;
  }

  const data = syntheticSeries();

  it('covers every strategy in the library', () => {
    expect(Object.keys(ALL_STRATEGIES).length).toBe(15);
  });

  for (const slug of Object.keys(ALL_STRATEGIES)) {
    it(`${slug} does not use future bars`, () => {
      const strategy = getStrategy(slug);
      const problems = checkCausality(strategy, data, '1h' as Timeframe);
      expect(problems).toEqual([]);
    });
  }

  it('catches a strategy that does peek', () => {
    class Peeker extends Strategy {
      static override meta: StrategyMeta = {
        slug: 'peeker',
        name: 'Peeker',
        description: 'deliberately broken test double',
        entry_rules: 'enter when the NEXT bar closes higher — impossible in real time',
        exit_rules: 'never',
        indicators: [],
        timeframes: ['1h'],
        market_conditions: 'none',
        limitations: 'exists only to prove the guard works',
        default_params: {},
      };

      protected override build(c: Candles): Partial<SignalFrame> {
        const out = emptySignals(c.ts.length);
        for (let i = 0; i < c.ts.length - 1; i++) out.long_entry[i] = c.close[i + 1] > c.close[i];
        return out;
      }
    }
    const problems = checkCausality(new Peeker(), data, '1h' as Timeframe);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]).toContain('future bars');
  });
});

describe('metrics', () => {
  it('states the sample size and never claims significance for a handful of trades', () => {
    const c = frame(
      Array.from({ length: 40 }, (_, i) => {
        const base = 1.1 + (i % 2 ? 0.0005 : -0.0005);
        return [base, base + 0.001, base - 0.001, base] as [number, number, number, number];
      }),
    );
    const res = runBacktest(c, scripted([5, 15, 25]), '1h' as Timeframe, 'EUR/USD', {
      config: backtestConfig(noCost),
    });
    expect(res.metrics.total_trades).toBe(res.trades.length);
    expect(res.metrics).toHaveProperty('sample_warning');
    expect(String(res.metrics.sample_warning)).not.toBe('');
    expect(res.equity_curve.length).toBeGreaterThan(0);
  });
});
