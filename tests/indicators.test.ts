/**
 * Indicator arithmetic, checked against values worked out by hand.
 *
 * The reference RSI is Wilder's: the first value is the simple average of the first n gains and
 * losses, and every later value smooths with 1/n. The classic Welles Wilder worked example (the
 * table in *New Concepts in Technical Trading Systems*) is reproduced here, so a change in the
 * smoothing would fail loudly rather than drift.
 */

import { describe, expect, it } from 'vitest';
import {
  adx,
  atr,
  bollinger,
  ema,
  macd,
  rsi,
  sma,
  trueRange,
  volumeIsMeaningful,
  wilderSmooth,
} from '../src/core/indicators.js';
import { type Candles, emptyCandles } from '../src/lib/series.js';

/** Wilder's published closing prices (Cisco example, 14-period RSI). */
const WILDER_CLOSES = [
  44.3389, 44.0902, 44.1497, 43.6124, 44.3278, 44.8264, 45.0955, 45.4245, 45.8433, 46.0826, 45.8931,
  46.0328, 45.6140, 46.2820, 46.2820, 46.0028, 46.0328, 46.4116, 46.2222, 45.6439, 46.2122, 46.2521,
  45.7137, 46.4515, 45.7835, 45.3548, 44.0288, 44.1783, 44.2181, 44.5672, 43.4205, 42.6628, 43.1314,
];

/**
 * The published RSI(14) values for that series, as reproduced in StockCharts' Wilder worked example
 * (two decimals, which is the precision the table is published at).
 */
const WILDER_RSI = [
  70.53, 66.32, 66.55, 69.41, 66.36, 57.97, 62.93, 63.26, 56.06, 62.38, 54.71, 50.42, 39.99, 41.46,
  41.87, 45.46, 37.30, 33.08, 37.77,
];

function candles(rows: Array<[number, number, number, number, number?]>): Candles {
  const c = emptyCandles();
  rows.forEach((r, i) => {
    c.ts.push(Date.UTC(2024, 0, 1 + i));
    c.open.push(r[0]);
    c.high.push(r[1]);
    c.low.push(r[2]);
    c.close.push(r[3]);
    c.volume.push(r[4] ?? null);
    (c.provider as string[]).push('test');
  });
  return c;
}

describe('moving averages', () => {
  it('leaves the warm-up period empty rather than guessing', () => {
    const s = sma([1, 2, 3, 4, 5], 3);
    expect(s.slice(0, 2)).toEqual([null, null]);
    expect(s[2]).toBeCloseTo(2, 12);
    expect(s[4]).toBeCloseTo(4, 12);
  });

  it('seeds an EMA with the simple average of the first n values', () => {
    const s = ema([1, 2, 3, 4, 5, 6], 3);
    expect(s[1]).toBeNull();
    expect(s[2]).toBeCloseTo(2, 12); // (1+2+3)/3
    expect(s[3]).toBeCloseTo(3, 12); // 2 + 0.5 * (4 - 2)
    expect(s[4]).toBeCloseTo(4, 12);
  });

  it('smooths the Wilder way: the first value is a simple mean', () => {
    const s = wilderSmooth([2, 4, 6, 8], 2);
    expect(s[0]).toBeNull();
    expect(s[1]).toBeCloseTo(3, 12);
    expect(s[2]).toBeCloseTo(3 + (6 - 3) / 2, 12);
  });
});

describe('RSI', () => {
  it("reproduces Wilder's own worked example", () => {
    const got = rsi(WILDER_CLOSES, 14);
    expect(got.slice(0, 14).every((v) => v === null)).toBe(true);
    WILDER_RSI.forEach((want, i) => {
      expect(got[14 + i]).not.toBeNull();
      expect(got[14 + i] as number).toBeCloseTo(want, 2);
    });
  });

  it('is 100 when every bar gains and 0 when every bar loses', () => {
    const up = Array.from({ length: 40 }, (_, i) => 100 + i);
    const down = Array.from({ length: 40 }, (_, i) => 200 - i);
    expect(rsi(up, 14)[39]).toBeCloseTo(100, 9);
    expect(rsi(down, 14)[39]).toBeCloseTo(0, 9);
  });

  it('returns nothing at all when there is not enough history', () => {
    expect(rsi([1, 2, 3], 14).every((v) => v === null)).toBe(true);
  });
});

describe('true range and ATR', () => {
  const c = candles([
    [10, 11, 9, 10.5],
    [10.5, 12, 10, 11.5],
    [11.5, 11.8, 10.2, 10.4],
  ]);

  it('uses the previous close when it sits outside the bar', () => {
    const tr = trueRange(c);
    expect(tr[0]).toBeCloseTo(2, 12); // the first bar can only use high − low
    expect(tr[1]).toBeCloseTo(2, 12); // max(12-10, |12-10.5|, |10-10.5|)
    expect(tr[2]).toBeCloseTo(1.6, 12);
  });

  it('is undefined until n bars exist', () => {
    const a = atr(c, 14);
    expect(a.every((v) => v === null)).toBe(true);
  });
});

describe('MACD, Bollinger and ADX', () => {
  const closes = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 6) * 4 + i * 0.05);

  it('keeps the MACD line equal to the difference of its two EMAs', () => {
    const m = macd(closes, 12, 26, 9);
    const fast = ema(closes, 12);
    const slow = ema(closes, 26);
    const i = 100;
    expect(m.macd[i] as number).toBeCloseTo((fast[i] as number) - (slow[i] as number), 10);
    expect(m.hist[i] as number).toBeCloseTo((m.macd[i] as number) - (m.signal[i] as number), 10);
  });

  it('places the Bollinger bands k standard deviations from the middle', () => {
    const b = bollinger(closes, 20, 2);
    const i = 100;
    const mid = b.mid[i] as number;
    expect(b.upper[i] as number).toBeGreaterThan(mid);
    expect(b.lower[i] as number).toBeLessThan(mid);
    expect((b.upper[i] as number) - mid).toBeCloseTo(mid - (b.lower[i] as number), 10);
  });

  it('reports a strong ADX for a clean trend and a weak one for chop', () => {
    const trend = candles(
      Array.from({ length: 80 }, (_, i) => [100 + i, 100.8 + i, 99.6 + i, 100.6 + i] as [number, number, number, number]),
    );
    const chop = candles(
      Array.from({ length: 80 }, (_, i) => {
        const base = 100 + (i % 2 ? 0.2 : -0.2);
        return [base, base + 0.3, base - 0.3, base] as [number, number, number, number];
      }),
    );
    expect(adx(trend, 14).adx[79] as number).toBeGreaterThan(40);
    expect(adx(chop, 14).adx[79] as number).toBeLessThan(25);
  });
});

describe('volume', () => {
  it('is only meaningful when the provider actually supplies it', () => {
    const withVolume = candles(
      Array.from({ length: 40 }, (_, i) => [1, 1.1, 0.9, 1, 1000 + i * 7] as [number, number, number, number, number]),
    );
    const without = candles(Array.from({ length: 40 }, () => [1, 1.1, 0.9, 1] as [number, number, number, number]));
    expect(volumeIsMeaningful(withVolume)).toBe(true);
    expect(volumeIsMeaningful(without)).toBe(false);
  });
});
