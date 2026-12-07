/** Hypothetical, educational market scenarios. Never live trade instructions; nothing is executed. */

import type { Level } from './priceAction.js';
import { priceDigits } from './timeframes.js';

export const LABEL =
  'SIMULATED RESEARCH SCENARIO — educational only, not a trade instruction. No order is placed.';

export interface RankedForScenarios {
  pair: string;
  observed_at?: string | null;
  provider?: string | null;
  supporting?: string[];
  direction?: string | null;
  confidence?: string;
}

export interface DirectionalScenario {
  entry_zone: [number, number];
  invalidation: number;
  targets: number[];
  risk_reward: Array<number | null>;
  target_basis: string;
}

export interface Scenario extends Partial<DirectionalScenario> {
  pair: string;
  observed_price: number;
  observed_at?: string | null;
  provider?: string | null;
  label: string;
  supporting_evidence: string[];
  relevant_news: Array<string | undefined>;
  kind: 'bullish' | 'bearish' | 'neutral';
  conditions: string;
  risks: string[];
  range?: [number, number];
  role?: 'primary' | 'alternative';
  limitations?: string[];
}

function rr(entry: number, invalidation: number, target: number): number | null {
  const risk = Math.abs(entry - invalidation);
  return risk > 0 ? Math.round((Math.abs(target - entry) / risk) * 100) / 100 : null;
}

function directional(
  direction: 1 | -1,
  price: number,
  atrValue: number,
  levels: Level[],
  digits: number,
): DirectionalScenario {
  const above = levels
    .map((lv) => lv.price)
    .filter((p) => p > price)
    .sort((a, b) => a - b);
  const below = levels
    .map((lv) => lv.price)
    .filter((p) => p < price)
    .sort((a, b) => b - a);
  const r = (x: number): number => {
    const f = 10 ** digits;
    return Math.round(x * f) / f;
  };
  let zone: [number, number];
  let inval: number;
  let targets: number[];
  let basis: string;
  if (direction > 0) {
    zone = [price - 0.25 * atrValue, price + 0.05 * atrValue];
    const nearestSupport = below.length ? below[0] : null;
    inval =
      nearestSupport !== null
        ? Math.min(nearestSupport - 0.2 * atrValue, price - 1.0 * atrValue)
        : price - 1.5 * atrValue;
    const entryMid = (zone[0] + zone[1]) / 2;
    const risk = entryMid - inval;
    const fromLevels = above.filter((t) => t - entryMid >= 1.0 * risk).slice(0, 2);
    targets = fromLevels.length ? fromLevels : [entryMid + 1.5 * risk, entryMid + 2.5 * risk];
    basis =
      above.length && fromLevels.length && above.includes(targets[0])
        ? 'nearest resistance levels'
        : '1.5R / 2.5R multiples (no resistance level found)';
    return {
      entry_zone: [r(zone[0]), r(zone[1])],
      invalidation: r(inval),
      targets: targets.map(r),
      risk_reward: targets.map((t) => rr(entryMid, inval, t)),
      target_basis: basis,
    };
  }
  zone = [price - 0.05 * atrValue, price + 0.25 * atrValue];
  const nearestRes = above.length ? above[0] : null;
  inval =
    nearestRes !== null ? Math.max(nearestRes + 0.2 * atrValue, price + 1.0 * atrValue) : price + 1.5 * atrValue;
  const entryMid = (zone[0] + zone[1]) / 2;
  const risk = inval - entryMid;
  const fromLevels = below.filter((t) => entryMid - t >= 1.0 * risk).slice(0, 2);
  targets = fromLevels.length ? fromLevels : [entryMid - 1.5 * risk, entryMid - 2.5 * risk];
  basis =
    below.length && fromLevels.length && below.includes(targets[0])
      ? 'nearest support levels'
      : '1.5R / 2.5R multiples (no support level found)';
  return {
    entry_zone: [r(zone[0]), r(zone[1])],
    invalidation: r(inval),
    targets: targets.map(r),
    risk_reward: targets.map((t) => rr(entryMid, inval, t)),
    target_basis: basis,
  };
}

/** Bullish, bearish and neutral scenarios for one pair. The ranked direction (if any) is listed first. */
export function buildScenarios(
  ranked: RankedForScenarios,
  price: number | null,
  atrValue: number | null,
  levels: Level[],
  news?: Array<{ headline?: string }> | null,
): Scenario[] {
  if (price === null || atrValue === null || atrValue <= 0) return [];
  // The instrument decides the precision: 5 decimals on most pairs, 3 on a JPY cross, 2 on gold.
  // Deriving it from the pip size would have printed gold levels as 3763.65328 instead of 3763.65.
  const digits = priceDigits(ranked.pair);
  const base = {
    pair: ranked.pair,
    observed_price: price,
    observed_at: ranked.observed_at ?? null,
    provider: ranked.provider ?? null,
    label: LABEL,
    supporting_evidence: (ranked.supporting ?? []).slice(0, 6),
    relevant_news: (news ?? []).slice(0, 5).map((n) => n.headline),
  };
  const bull: Scenario = {
    ...base,
    kind: 'bullish',
    ...directional(1, price, atrValue, levels, digits),
    conditions:
      'Hypothetically holds only if price stays above the invalidation level and bullish evidence persists.',
    risks: ['Scheduled data or central-bank surprises', 'Spread widening around news', 'Trend reversal'],
  };
  const bear: Scenario = {
    ...base,
    kind: 'bearish',
    ...directional(-1, price, atrValue, levels, digits),
    conditions:
      'Hypothetically holds only if price stays below the invalidation level and bearish evidence persists.',
    risks: ['Scheduled data or central-bank surprises', 'Short squeezes', 'Trend reversal'],
  };
  const f = 10 ** digits;
  const belowPrices = levels.map((lv) => lv.price).filter((p) => p < price);
  const abovePrices = levels.map((lv) => lv.price).filter((p) => p > price);
  const sup = belowPrices.length ? Math.max(...belowPrices) : Math.round((price - atrValue) * f) / f;
  const res = abovePrices.length ? Math.min(...abovePrices) : Math.round((price + atrValue) * f) / f;
  const neutral: Scenario = {
    ...base,
    kind: 'neutral',
    range: [sup, res],
    conditions: `Price rotates between ${sup} and ${res}; no directional view is formed.`,
    risks: ['A break of either boundary invalidates the range view'],
  };
  const order =
    ranked.direction === 'bullish'
      ? [bull, bear, neutral]
      : ranked.direction === 'bearish'
        ? [bear, bull, neutral]
        : [neutral, bull, bear];
  order[0].role = 'primary';
  for (const s of order.slice(1)) s.role = 'alternative';
  const limits = [
    'Levels are derived from past swings and ATR and may not hold.',
    'Historical statistics do not predict future outcomes.',
    `Confidence of the underlying observation: ${ranked.confidence ?? 'low'}.`,
  ];
  for (const s of order) s.limitations = limits;
  return order;
}
