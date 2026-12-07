/**
 * The audit suite: the promises this deployment makes about gold, proved against the engine itself.
 *
 * Every test here exists because a human asked "can you show me that?" — that BUY and SELL are
 * reachable and WAIT is not a dead end, that a label can never appear without its confirmations,
 * that the levels and the position size are arithmetic on the stated stop, that news for gold reads
 * through the dollar, and that nothing in the output tells anyone to place an order.
 *
 * The candle series here are fixtures, not market data. They exist to drive the classifier down a
 * known path; no number in this file is a claim about gold.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIGNAL_CONFIG,
  SignalConfigError,
  classify,
  signalConfig,
  signalInputs,
  technicalSnapshot,
} from '../src/core/signals.js';
import {
  CONTRACT_SIZES,
  DEFAULT_RISK_SETTINGS,
  positionSize,
  positionSizeRows,
  riskSettings,
} from '../src/core/positionSize.js';
import { buildScenarios } from '../src/core/scenarios.js';
import { pairBias, process as processNews, newsItem } from '../src/core/news.js';
import { renderSignalEmail } from '../src/core/signalEmail.js';
import { ValueError, pipSize, priceDigits } from '../src/core/timeframes.js';
import { type Candles, emptyCandles } from '../src/lib/series.js';
import { type MtfResult, multiTimeframe } from '../src/core/mtf.js';
import type { StrategySignalInput } from '../src/core/signals.js';

const HOUR = 3_600_000;
const NOW = '2026-12-07T12:00:00.000Z';

/**
 * A gold-shaped series: a zig-zag that trends, at gold's price level and with dollar-sized bars.
 *
 * The shape is deliberate. Long advancing legs with shorter, shallower pullbacks give rising swing
 * highs and lows — which is what the structure reader looks for — while still printing down bars, so
 * RSI lands in a normal band instead of pinning at 100 the way a monotonic series does. The series
 * always ends inside an advancing leg.
 */
function goldTrend(direction: 1 | -1, bars: number, minutes: number): Candles {
  const c = emptyCandles();
  let price = direction > 0 ? 3400 : 4100;
  const step = minutes / 60;
  const UP = 18;
  const DOWN = 10;
  const TAIL = 9;
  for (let i = 0; i < bars + TAIL; i++) {
    // Uniform legs: no intra-leg wiggle, so the only swing points are the leg turns, and each one
    // is higher than the last. The tail guarantees the series ends inside an advancing leg.
    const advancing = i >= bars || i % (UP + DOWN) < UP;
    const move = direction * step * (advancing ? 1.4 : -0.8);
    const open = price;
    const close = price + move;
    c.ts.push(Date.UTC(2026, 6, 1) + i * minutes * 60_000);
    c.open.push(open);
    // Asymmetric wicks on purpose: a symmetric pad makes the leg-top bar and the first bar of the
    // pullback share an identical high, and two equal swing highs are not a higher high.
    c.high.push(Math.max(open, close) + (advancing ? 0.4 : 0.1) * step);
    c.low.push(Math.min(open, close) - (advancing ? 0.1 : 0.4) * step);
    c.close.push(close);
    c.volume.push(0);
    (c.provider as string[]).push('twelvedata');
    price = close;
  }
  return c;
}

/** The real multi-timeframe module over 1d / 4h / 1h / 15m fixtures — not a stubbed result. */
function mtfFor(direction: 1 | -1): MtfResult {
  return multiTimeframe([
    { tf: '1d', candles: goldTrend(direction, 300, 1440) },
    { tf: '4h', candles: goldTrend(direction, 400, 240) },
    { tf: '1h', candles: goldTrend(direction, 500, 60) },
    { tf: '15m', candles: goldTrend(direction, 600, 15) },
  ]);
}

/** Four strategies holding the same stance on the timeframe being classified. */
function strategyVotesFor(direction: 1 | -1): StrategySignalInput[] {
  return [
    { slug: 'ema_trend', name: 'EMA trend', timeframe: '1h', direction },
    { slug: 'macd_momentum', name: 'MACD momentum', timeframe: '1h', direction },
    { slug: 'supertrend', name: 'Supertrend', timeframe: '1h', direction },
    { slug: 'momentum', name: 'Momentum', timeframe: '1h', direction },
  ];
}

function goldInputs(direction: 1 | -1, extra: Record<string, unknown> = {}) {
  return signalInputs({
    pair: 'XAU/USD',
    timeframe: '1h',
    detected_at: NOW,
    tech: technicalSnapshot(goldTrend(direction, 500, 60)),
    mtf: mtfFor(direction),
    strategy_signals: strategyVotesFor(direction),
    strategies_evaluated: 15,
    freshness: 'fresh',
    provider: 'twelvedata',
    price_mode: 'realtime',
    /*
     * A configured deployment, so the sizing block is exercised. Leaving this out is the
     * unconfigured case, which is covered separately: no lot size is published at all.
     */
    risk_settings: { account_balance: 10_000, risk_percent: 1, account_currency: 'USD' },
    ...extra,
  });
}

// ---------------------------------------------------------------- 4. classification

describe('BUY, SELL and WAIT are all reachable, and only on their own terms', () => {
  it('reaches BUY when the evidence actually confirms it', async () => {
    const res = await classify(goldInputs(1));
    expect(res.classification).toBe('BUY');
    expect(res.confidence.score).toBeGreaterThanOrEqual(DEFAULT_SIGNAL_CONFIG.min_confidence);
    expect(res.confirmations).toBeGreaterThanOrEqual(DEFAULT_SIGNAL_CONFIG.min_confirmations);
    expect(res.contradictions).toBeLessThanOrEqual(DEFAULT_SIGNAL_CONFIG.max_contradictions);
    expect(res.wait_reasons).toEqual([]);
  });

  it('reaches SELL on the mirror case', async () => {
    const res = await classify(goldInputs(-1));
    expect(res.classification).toBe('SELL');
    expect(res.confidence.score).toBeGreaterThanOrEqual(DEFAULT_SIGNAL_CONFIG.min_confidence);
  });

  it('falls back to WAIT the moment one required confirmation is withdrawn', async () => {
    const withoutMtf = await classify(goldInputs(1, { mtf: {} }));
    expect(withoutMtf.classification).toBe('WAIT');
    expect((withoutMtf.wait_reasons as string[]).join(' ')).toMatch(/Multi-timeframe/i);

    const withoutStrategies = await classify(
      goldInputs(1, { strategy_signals: [], strategies_evaluated: 0 }),
    );
    expect(withoutStrategies.classification).toBe('WAIT');
    expect((withoutStrategies.wait_reasons as string[]).join(' ')).toMatch(/strateg/i);
  });

  it('never labels on data it does not trust, however good the setup looks', async () => {
    for (const freshness of ['stale', 'no_data', 'market_closed']) {
      const res = await classify(goldInputs(1, { freshness }));
      expect(res.classification, freshness).toBe('WAIT');
    }
    const gappy = await classify(goldInputs(1, { missing_ratio: 0.5 }));
    expect(gappy.classification).toBe('WAIT');
  });

  it('cannot be configured into labelling on one or two indicators', () => {
    // The floor is enforced where configuration enters the system, so no stored value can lower it.
    expect(() => signalConfig({ min_confirmations: 2 })).toThrow(SignalConfigError);
    expect(() => signalConfig({ min_confidence: 140 })).toThrow(SignalConfigError);
  });
});

// ---------------------------------------------------------------- 7. event protection

describe('high-impact event protection', () => {
  const fomc = {
    events: [
      {
        event: 'Federal Funds Rate',
        currency: 'USD',
        importance: 3,
        hours_until: 0.75,
        scheduled_at: NOW,
      },
    ],
  };

  it('blocks a fresh gold label while a high-impact USD release is imminent', async () => {
    const res = await classify(goldInputs(1, fomc));
    expect(res.classification).toBe('WAIT');
    expect((res.wait_reasons as string[]).join(' ')).toMatch(/high-impact|release|event/i);
  });

  it('still lists the event and says why, rather than going quiet', async () => {
    const res = await classify(goldInputs(1, fomc));
    expect((res.events as unknown[]).length).toBe(1);
    expect(JSON.stringify(res.factors)).toMatch(/Federal Funds Rate/);
  });

  it('does not block when the same release is still hours away', async () => {
    const later = { events: [{ ...fomc.events[0], hours_until: 20 }] };
    const res = await classify(goldInputs(1, later));
    expect(res.classification).toBe('BUY');
    // It is still disclosed as a caution, not hidden because it did not block.
    expect(JSON.stringify(res.evidence_against)).toMatch(/economic announcements|Federal Funds/i);
  });
});

// ---------------------------------------------------------------- 5. levels and 6. sizing

describe('entry, stop, targets, risk/reward and position size', () => {
  it('states all of them for a labelled gold scenario, rounded to cents', async () => {
    const res = await classify(goldInputs(1));
    const hyp = res.hypothetical_levels as Record<string, unknown>;
    expect(hyp).not.toBeNull();
    const zone = hyp.entry_zone as [number, number];
    const targets = hyp.targets as number[];
    const rr = hyp.risk_reward as Array<number | null>;

    expect(zone[0]).toBeLessThan(zone[1]);
    expect(hyp.invalidation as number).toBeLessThan(zone[0]); // a long stop sits below the entry
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t).toBeGreaterThan(zone[1]);
    for (const r of rr) expect(r as number).toBeGreaterThanOrEqual(1);

    // Gold is quoted in cents: 3763.65, never 3763.65328.
    for (const v of [zone[0], zone[1], hyp.invalidation as number, ...targets]) {
      expect(Number(v.toFixed(2)), `${v} should carry at most 2 decimals`).toBe(v);
    }
  });

  it('sizes the position off the stop the scenario actually states', async () => {
    const res = await classify(goldInputs(1, { risk_settings: { account_balance: 5000, risk_percent: 2, account_currency: 'USD' } }));
    const hyp = res.hypothetical_levels as Record<string, unknown>;
    const ps = hyp.position_size as ReturnType<typeof positionSize>;
    expect(ps).not.toBeNull();
    const zone = hyp.entry_zone as [number, number];
    const entryMid = (zone[0] + zone[1]) / 2;
    expect(ps!.stop).toBe(hyp.invalidation);
    expect(ps!.risk_amount).toBe(100); // 2% of 5 000
    // units × stop distance must equal the money at risk, to the cent.
    expect(ps!.units * Math.abs(entryMid - (hyp.invalidation as number))).toBeCloseTo(100, 1);
    expect(ps!.exact).toBe(true);
  });

  it('is pure arithmetic on the configured balance and risk', () => {
    // $10 stop on gold, risking $200 → 20 ounces → 0.2 of a 100-ounce lot.
    const r = positionSize('XAU/USD', 3700, 3690, {
      account_balance: 20_000,
      risk_percent: 1,
      account_currency: 'USD',
    });
    expect(r).not.toBeNull();
    expect(r!.risk_amount).toBe(200);
    expect(r!.stop_distance).toBe(10);
    expect(r!.stop_pips).toBe(100); // a gold pip is ten cents
    expect(r!.units).toBe(20);
    expect(r!.lots).toBe(0.2);
    expect(r!.value_per_pip).toBe(2); // 20 oz × $0.10
    expect(CONTRACT_SIZES.XAU.units).toBe(100);
  });

  it('refuses to invent a size it cannot compute', () => {
    expect(positionSize('XAU/USD', 3700, 3700, DEFAULT_RISK_SETTINGS)).toBeNull();
    expect(positionSize('XAU/USD', null, 3690, DEFAULT_RISK_SETTINGS)).toBeNull();
    expect(positionSize('XAU/USD', 3700, undefined, DEFAULT_RISK_SETTINGS)).toBeNull();
    expect(positionSizeRows(null)).toEqual([]);
  });

  it('says so instead of guessing when the account currency is not the quote currency', () => {
    const r = positionSize('USD/JPY', 150.0, 149.0, {
      account_balance: 10_000,
      risk_percent: 1,
      account_currency: 'USD',
    });
    expect(r!.exact).toBe(false);
    expect(r!.note).toMatch(/JPY\/USD rate|prevailing/i);
    expect(r!.quote_currency).toBe('JPY');
  });

  it('validates the configuration rather than trusting it', () => {
    expect(() => riskSettings({ account_balance: 0 })).toThrow(ValueError);
    expect(() => riskSettings({ account_balance: -5 })).toThrow(ValueError);
    expect(() => riskSettings({ risk_percent: 0 })).toThrow(ValueError);
    expect(() => riskSettings({ risk_percent: 25 })).toThrow(ValueError);
    expect(() => riskSettings({ account_currency: 'dollars' })).toThrow(ValueError);
    expect(riskSettings({ account_balance: 7500, risk_percent: 1.5 })).toEqual({
      account_balance: 7500,
      risk_percent: 1.5,
      account_currency: 'USD',
    });
    expect(riskSettings(undefined)).toEqual(DEFAULT_RISK_SETTINGS);
  });
});

describe('gold is measured like gold', () => {
  it('uses ten cents a pip and two decimals everywhere', () => {
    expect(pipSize('XAU/USD')).toBe(0.1);
    expect(priceDigits('XAU/USD')).toBe(2);
  });

  it('rounds scenario levels to the instrument, not to the pip size', () => {
    const levels = [
      { price: 3754.15, kind: 'support' as const, touches: 3, last_touch: NOW },
      { price: 3791.4, kind: 'resistance' as const, touches: 2, last_touch: NOW },
    ];
    const gold = buildScenarios({ pair: 'XAU/USD' }, 3763.65328, 10.6412, levels as never, null);
    for (const s of gold) {
      for (const v of [...(s.entry_zone ?? []), s.invalidation ?? 0, ...(s.targets ?? [])]) {
        expect(Number(v.toFixed(2)), `${v} should be cents on gold`).toBe(v);
      }
    }
    // An FX pair keeps its five decimals.
    const fx = buildScenarios({ pair: 'EUR/USD' }, 1.08512, 0.0021, [], null);
    const zone = fx[1].entry_zone as [number, number];
    expect(Number(zone[0].toFixed(5))).toBe(zone[0]);
  });
});

// ---------------------------------------------------------------- 7. news for gold

describe('news for gold reads through the dollar', () => {
  it('treats a hawkish dollar headline as bearish for XAU/USD', async () => {
    const hawkish = await processNews(
      newsItem({
        headline: 'Fed signals another rate hike as inflation stays elevated',
        summary: 'The Federal Reserve raised the federal funds rate and signalled further tightening.',
        url: 'https://example.test/fed-hike',
        publisher: 'Test Wire',
        source_type: 'official',
        published_at: NOW,
      }),
    );
    expect(hawkish.currencies).toContain('USD');
    const usdBias = hawkish.interpretation?.USD?.bias ?? 0;
    expect(usdBias).toBeGreaterThan(0);
    // Gold is the base: its bias is the negative of the dollar's, which is the conventional reading.
    expect(pairBias(hawkish, 'XAU/USD')).toBeCloseTo(-usdBias, 6);
    expect(pairBias(hawkish, 'EUR/USD')).toBeCloseTo(-usdBias, 6);
  });
});

// ---------------------------------------------------------------- the email contract

describe('the email says everything it must, and promises nothing', () => {
  it('carries entry, stop, targets, risk/reward, size, confidence, invalidation and the disclaimer', async () => {
    const res = await classify(goldInputs(1));
    expect(res.classification).toBe('BUY');
    const [subject, htmlBody, textBody] = renderSignalEmail(res, 'new_scenario', null, 'https://example.test/signals');

    expect(subject).toMatch(/XAU\/USD/);
    expect(subject).toMatch(/BUY/);
    for (const body of [htmlBody, textBody]) {
      expect(body).toMatch(/entry zone/i);
      expect(body).toMatch(/invalidation/i);
      expect(body).toMatch(/target/i);
      expect(body).toMatch(/risk\/reward/i);
      expect(body).toMatch(/position size/i);
      expect(body).toMatch(/Account balance \/ risk/i);
      expect(body).toMatch(/confidence/i);
      expect(body).toMatch(/not financial advice|research only|not a trade instruction/i);
      expect(body).toMatch(/never places orders|No order is placed/i);
    }
  });

  it('publishes no lot size at all when no account balance is configured', async () => {
    /*
     * The levels do not depend on the balance and must still be published; the size does, and a
     * figure derived from a placeholder balance would read as the recipient's own. So the size is
     * absent and its absence is stated, in the payload and in the email alike.
     */
    const res = await classify(goldInputs(1, { risk_settings: null }));
    expect(res.classification).toBe('BUY');
    const hyp = res.hypothetical_levels as Record<string, unknown>;

    expect(hyp.entry_zone).toBeTruthy();
    expect(hyp.invalidation).toBeTruthy();
    expect(hyp.position_size).toBeNull();
    expect(String(hyp.size_note)).toMatch(/no account balance is configured/i);

    const [, htmlBody, textBody] = renderSignalEmail(res, 'new_scenario', null, 'https://example.test/s');
    for (const body of [htmlBody, textBody]) {
      expect(body).not.toMatch(/Account balance \/ risk/i);
      expect(body).not.toMatch(/Hypothetical position size/i);
      // the row labels that would carry a figure, not the words inside the explanation
      expect(body).not.toMatch(/Value per pip at that size/i);
      expect(body).not.toMatch(/Amount at risk if stopped/i);
      expect(body).not.toMatch(/\d+(\.\d+)?\s*(lot|ounces)/i);
      expect(body).toMatch(/no account balance is configured/i);
      // the setup itself is still there, so the reader is not left with half an email
      expect(body).toMatch(/Illustrative entry zone/i);
      expect(body).toMatch(/invalidation/i);
    }
  });

  it('tells no one to trade, anywhere in the payload or the email', async () => {
    const res = await classify(goldInputs(1));
    const [, htmlBody, textBody] = renderSignalEmail(res, 'new_scenario', null, 'https://example.test/s');
    const haystack = `${JSON.stringify(res)} ${htmlBody} ${textBody}`.toLowerCase();
    for (const forbidden of [
      'place an order',
      'execute the trade',
      'broker',
      'risk-free',
      'will profit',
      'sure thing',
      'buy now',
      'cannot lose',
      'guaranteed profit',
      'is guaranteed',
    ]) {
      expect(haystack, `must not contain "${forbidden}"`).not.toContain(forbidden);
    }
  });

  it('only ever uses the word "guaranteed" to deny one', async () => {
    const res = await classify(goldInputs(1));
    const [, htmlBody, textBody] = renderSignalEmail(res, 'new_scenario', null, 'https://example.test/s');
    const haystack = `${JSON.stringify(res)} ${htmlBody} ${textBody}`.toLowerCase();
    let from = 0;
    let found = 0;
    for (;;) {
      const at = haystack.indexOf('guarantee', from);
      if (at === -1) break;
      found += 1;
      const before = haystack.slice(Math.max(0, at - 24), at);
      const negated = ['not', 'never', 'no'].some((w) => before.includes(`${w} `));
      expect(negated, `"guarantee" at ${at} must be negated, context: "${before}"`).toBe(true);
      from = at + 9;
    }
    // The denial is a promise of its own: it has to actually be there.
    expect(found).toBeGreaterThan(0);
  });
});
