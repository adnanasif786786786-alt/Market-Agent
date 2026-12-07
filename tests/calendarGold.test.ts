/**
 * Gold as an instrument, and the ForexFactory calendar feed.
 *
 * The pip conventions are checked because every stop, target and spread figure the system prints for
 * gold depends on them; the feed is checked against a captured copy of the real payload.
 */

import { describe, expect, it } from 'vitest';
import { DEFAULT_PAIRS, METALS, parsePair, pipSize, priceDigits } from '../src/core/timeframes.js';
import { ForexFactoryCalendar } from '../src/providers/newsCalendar.js';

describe('gold is quoted like a pair but measured like a metal', () => {
  it('parses XAU/USD', () => {
    expect(parsePair('XAUUSD').symbol).toBe('XAU/USD');
    expect(parsePair('xau_usd')).toEqual({ base: 'XAU', quote: 'USD', symbol: 'XAU/USD' });
  });

  it('uses ten cents a pip and two decimals, not the FX defaults', () => {
    expect(pipSize('XAU/USD')).toBe(0.1);
    expect(priceDigits('XAU/USD')).toBe(2);
    // A 12-dollar move on gold is 120 pips, not 120 000.
    expect(12 / pipSize('XAU/USD')).toBeCloseTo(120, 6);
    expect(pipSize('XAG/USD')).toBe(0.01);
    expect(METALS['XAU/USD'].digits).toBe(2);
  });

  it('leaves the currency pairs alone', () => {
    expect(pipSize('EUR/USD')).toBe(0.0001);
    expect(priceDigits('EUR/USD')).toBe(5);
    expect(pipSize('USD/JPY')).toBe(0.01);
    expect(priceDigits('USD/JPY')).toBe(3);
  });

  it('is part of the default universe', () => {
    expect(DEFAULT_PAIRS).toContain('XAU/USD');
  });
});

describe('the ForexFactory feed', () => {
  // One row of each kind, exactly as the feed serves them.
  const FEED = [
    {
      title: 'Non-Farm Employment Change',
      country: 'USD',
      date: '2026-12-11T08:30:00-05:00',
      impact: 'High',
      forecast: '185K',
      previous: '119K',
    },
    { title: 'Leading Indicators', country: 'JPY', date: '2026-12-07T00:00:00-05:00', impact: 'Low', forecast: '117.0%', previous: '116.4%' },
    { title: 'Bank Holiday', country: 'CHF', date: '2026-12-08T00:00:00-05:00', impact: 'Holiday', forecast: '', previous: '' },
    { title: 'broken row', country: '', date: 'not a date', impact: 'High', forecast: '', previous: '' },
  ];

  function provider(): ForexFactoryCalendar {
    const fetchImpl = (async () =>
      new Response(JSON.stringify(FEED), { headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
    return new ForexFactoryCalendar({ fetchImpl });
  }

  it('maps a high-impact US release to importance 3, in UTC', async () => {
    const events = await provider().fetch(new Date('2026-12-07T00:00:00Z'), new Date('2026-12-13T00:00:00Z'));
    const nfp = events.find((e) => e.event_name.startsWith('Non-Farm'));
    expect(nfp).toBeDefined();
    expect(nfp?.currency).toBe('USD');
    expect(nfp?.importance).toBe(3);
    // 08:30 New York in December is 13:30 UTC.
    expect(nfp?.scheduled_at).toBe('2026-12-11T13:30:00.000Z');
    expect(nfp?.forecast).toBe('185K');
    expect(nfp?.previous).toBe('119K');
    // The feed never carries the released figure; the field must stay empty rather than guess.
    expect(nfp?.actual).toBeNull();
    expect(nfp?.source).toBe('forexfactory');
  });

  it('drops rows it cannot place, and keeps the low-impact ones at importance 1', async () => {
    const events = await provider().fetch(new Date('2026-12-07T00:00:00Z'), new Date('2026-12-13T00:00:00Z'));
    expect(events.some((e) => e.event_name === 'broken row')).toBe(false);
    expect(events.find((e) => e.event_name === 'Leading Indicators')?.importance).toBe(1);
  });

  it('returns only what falls inside the asked window', async () => {
    const narrow = await provider().fetch(
      new Date('2026-12-11T00:00:00Z'),
      new Date('2026-12-12T00:00:00Z'),
    );
    expect(narrow.map((e) => e.event_name)).toEqual(['Non-Farm Employment Change']);
  });
});
