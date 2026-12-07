/**
 * Transparent research-opportunity ranking.
 *
 * Every component score, weight and rule is returned with the result so the dashboard can show
 * exactly why a pair ranked where it did. If no pair meets the configured criteria, the list of
 * qualifying opportunities is empty — nothing is manufactured.
 */

import { round } from '../lib/series.js';
import type { MtfResult } from './mtf.js';

export interface RankingWeights {
  trend: number;
  momentum: number;
  mtf: number;
  strategy: number;
  news: number;
}

export const DEFAULT_WEIGHTS: RankingWeights = { trend: 0.2, momentum: 0.15, mtf: 0.25, strategy: 0.3, news: 0.1 };

export interface ResearchCriteria {
  min_score: number;
  min_data_quality: number;
  min_agreeing_strategies: number;
  max_event_risk: number;
  allow_mtf_conflicts: boolean;
}

export const DEFAULT_CRITERIA: ResearchCriteria = {
  min_score: 0.45,
  min_data_quality: 0.8,
  min_agreeing_strategies: 2,
  max_event_risk: 0.7,
  allow_mtf_conflicts: false,
};

export function rankingWeights(d: Record<string, unknown> | null | undefined): RankingWeights {
  const out = { ...DEFAULT_WEIGHTS };
  for (const [k, v] of Object.entries(d ?? {})) {
    if (!(k in out)) throw new Error(`unknown ranking weight ${k}`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`ranking weight ${k} must be >= 0`);
    (out as unknown as Record<string, number>)[k] = v;
  }
  return out;
}

export function researchCriteria(d: Record<string, unknown> | null | undefined): ResearchCriteria {
  const out = { ...DEFAULT_CRITERIA };
  for (const [k, v] of Object.entries(d ?? {})) {
    if (!(k in out)) throw new Error(`unknown research criterion ${k}`);
    (out as unknown as Record<string, unknown>)[k] = v;
  }
  return out;
}

export interface StrategySignal {
  slug: string;
  direction: number; // +1 / -1
  timeframe: string;
  oos_profit_factor?: number | null;
  oos_trades?: number;
}

export interface NewsForPair {
  headline?: string;
  bias?: number;
  relevance?: number;
  nature?: string;
  url?: string;
}

export interface EventForPair {
  event?: string;
  currency?: string | null;
  importance?: number;
  hours_until?: number | null;
  scheduled_at?: string;
}

export interface PairEvidence {
  pair: string;
  observed_price: number | null;
  observed_at: string | null;
  provider: string | null;
  trend_score: number;
  momentum_score: number;
  mtf: Partial<MtfResult>;
  atr_percentile: number | null;
  news: NewsForPair[];
  events: EventForPair[];
  signals: StrategySignal[];
  strategies_evaluated: number;
  freshness: string;
  missing_ratio: number;
}

/** Weight of a strategy's vote, based only on its out-of-sample record. */
export function strategyCredibility(sig: StrategySignal): number {
  if ((sig.oos_trades ?? 0) >= 30 && sig.oos_profit_factor !== null && sig.oos_profit_factor !== undefined) {
    return Math.min(1.0, Math.max(0.1, 0.3 + (sig.oos_profit_factor - 1.0) * 1.4));
  }
  return 0.2; // unvalidated or small sample: weak vote
}

export function dataQualityScore(freshness: string, missingRatio: number): number {
  const base: Record<string, number> = { fresh: 1.0, market_closed: 0.9, stale: 0.4, no_data: 0.0 };
  return round(Math.max(0, (base[freshness] ?? 0) - Math.min(missingRatio, 0.5)), 3) as number;
}

export function eventRiskScore(events: EventForPair[]): [number, string[]] {
  let risk = 0;
  const notes: string[] = [];
  for (const e of events) {
    const h = e.hours_until;
    if (h === null || h === undefined || h < -1 || h > 24) continue;
    let r = h <= 2 ? 1.0 : h <= 12 ? 0.7 : 0.4;
    const imp = Math.trunc(e.importance ?? 1);
    r *= imp === 3 ? 1.0 : imp === 2 ? 0.5 : 0.15;
    if (r > risk) risk = r;
    if (imp >= 2) notes.push(`${e.event} (${e.currency}) in ${h.toFixed(1)}h`);
  }
  return [round(risk, 3) as number, notes];
}

export function volatilitySuitability(p: number | null): [number, string | null] {
  if (p === null) return [0.5, 'Volatility regime unknown.'];
  if (p >= 0.95) {
    return [0.3, 'Volatility is in the top 5% of the last 200 bars — whipsaw and gap risk elevated.'];
  }
  if (p <= 0.05) return [0.5, 'Volatility is unusually low — moves may lack follow-through.'];
  return [1.0, null];
}

export interface RankedPair {
  pair: string;
  direction: 'bullish' | 'bearish' | 'neutral';
  score: number;
  directional_score: number;
  qualifies: boolean;
  confidence: 'high' | 'medium' | 'low';
  components: Record<string, number>;
  multipliers: { data_quality: number; event_risk: number; volatility_suitability: number };
  weights: RankingWeights;
  criteria: ResearchCriteria;
  agreeing_strategies: number;
  strategies_evaluated: number;
  supporting: string[];
  conflicting: string[];
  reasons_to_avoid: string[];
  observed_price: number | null;
  observed_at: string | null;
  provider: string | null;
  disclaimer: string;
  [extra: string]: unknown;
}

const signed = (v: number): string => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;

export function rankPair(
  ev: PairEvidence,
  w: RankingWeights = DEFAULT_WEIGHTS,
  crit: ResearchCriteria = DEFAULT_CRITERIA,
): RankedPair {
  const supporting: string[] = [];
  const conflicting: string[] = [];
  const avoid: string[] = [];

  // directional components (-1..1)
  const stratSum = ev.signals.reduce((s, x) => s + x.direction * strategyCredibility(x), 0);
  const stratScore = Math.tanh(stratSum);
  const newsSum = ev.news.reduce(
    (s, n) => s + (n.bias ?? 0) * (n.relevance ?? 0) * (n.nature === 'rumor' ? 0.5 : 1.0),
    0,
  );
  const newsScore = Math.tanh(newsSum);
  const mtfScore = ev.mtf?.status === 'ok' ? Number(ev.mtf.agreement ?? 0) : 0;
  const comps: Record<string, number> = {
    trend: ev.trend_score,
    momentum: ev.momentum_score,
    mtf: mtfScore,
    strategy: stratScore,
    news: newsScore,
  };
  const weightTotal = Object.values(w).reduce((a, b) => a + b, 0);
  const directional =
    Object.entries(comps).reduce((s, [k, v]) => s + (w as unknown as Record<string, number>)[k] * v, 0) /
    weightTotal;
  const direction = directional > 0 ? 1 : directional < 0 ? -1 : 0;
  const dirWord = direction > 0 ? 'bullish' : direction < 0 ? 'bearish' : 'neutral';

  // quality / risk multipliers (0..1)
  const dq = dataQualityScore(ev.freshness, ev.missing_ratio);
  const [er, erNotes] = eventRiskScore(ev.events);
  const [vs, vsNote] = volatilitySuitability(ev.atr_percentile);
  const score = Math.abs(directional) * (0.5 + 0.5 * vs) * dq * (1 - 0.5 * er);

  const agreeing = ev.signals.filter((s) => s.direction === direction);
  const opposing = ev.signals.filter((s) => s.direction === -direction);
  for (const [name, v] of Object.entries(comps)) {
    if (direction && Math.abs(v) >= 0.2) {
      (Math.sign(v) === direction ? supporting : conflicting).push(`${name} component ${signed(v)}`);
    }
  }
  for (const s of agreeing) {
    supporting.push(
      `${s.slug} (${s.timeframe}) signals ${dirWord}; out-of-sample PF ` +
        `${s.oos_profit_factor === null || s.oos_profit_factor === undefined ? 'n/a' : s.oos_profit_factor} over ${s.oos_trades ?? 0} trades`,
    );
  }
  for (const s of opposing) conflicting.push(`${s.slug} (${s.timeframe}) signals the opposite direction`);
  for (const c of ev.mtf?.conflicts ?? []) conflicting.push(`Timeframe conflict: ${c.explanation}`);
  for (const n of ev.news) {
    if (direction && (n.bias ?? 0) * direction < -0.1) {
      conflicting.push(`News leans the other way: ${(n.headline ?? '').slice(0, 120)}`);
    }
  }

  // explicit criteria
  if (dq < crit.min_data_quality) {
    avoid.push(`Data quality ${dq.toFixed(2)} below the ${crit.min_data_quality.toFixed(2)} minimum (${ev.freshness}).`);
  }
  if (agreeing.length < crit.min_agreeing_strategies) {
    avoid.push(`Only ${agreeing.length} strategies agree (minimum ${crit.min_agreeing_strategies}).`);
  }
  if (er > crit.max_event_risk) avoid.push(`High-impact event risk: ${erNotes.join('; ')}`);
  else if (erNotes.length) conflicting.push(`Scheduled events nearby: ${erNotes.join('; ')}`);
  if ((ev.mtf?.conflicts ?? []).length && !crit.allow_mtf_conflicts) {
    avoid.push('Timeframes disagree — see conflicts.');
  }
  if (ev.mtf?.status !== 'ok') avoid.push('Multi-timeframe confirmation unavailable (insufficient history).');
  if (vsNote) (vs < 0.5 ? avoid : conflicting).push(vsNote);
  if (score < crit.min_score) {
    avoid.push(`Composite score ${score.toFixed(2)} below the ${crit.min_score.toFixed(2)} threshold.`);
  }
  if (agreeing.length && agreeing.every((s) => (s.oos_trades ?? 0) < 30)) {
    avoid.push('Agreeing strategies lack a 30-trade out-of-sample record.');
  }
  const qualifies = direction !== 0 && !avoid.some((a) => !a.startsWith('Agreeing strategies lack'));

  const validated = agreeing.some((s) => (s.oos_trades ?? 0) >= 30);
  const confidence: RankedPair['confidence'] =
    qualifies && validated && score >= 0.65 && !conflicting.length && agreeing.length >= 3
      ? 'high'
      : qualifies
        ? 'medium'
        : 'low';

  return {
    pair: ev.pair,
    direction: dirWord as RankedPair['direction'],
    score: round(score, 4) as number,
    directional_score: round(directional, 4) as number,
    qualifies,
    confidence,
    components: Object.fromEntries(Object.entries(comps).map(([k, v]) => [k, round(v, 4) as number])),
    multipliers: { data_quality: dq, event_risk: er, volatility_suitability: vs },
    weights: w,
    criteria: crit,
    agreeing_strategies: agreeing.length,
    strategies_evaluated: ev.strategies_evaluated,
    supporting,
    conflicting,
    reasons_to_avoid: avoid,
    observed_price: ev.observed_price,
    observed_at: ev.observed_at,
    provider: ev.provider,
    disclaimer: 'Research observation from historical/current data. Not a prediction and not a trade instruction.',
  };
}

export interface RankAllResult {
  generated_at: string;
  ranked: RankedPair[];
  opportunities: RankedPair[];
  summary: string;
}

export function rankAll(
  evidence: PairEvidence[],
  w: RankingWeights = DEFAULT_WEIGHTS,
  crit: ResearchCriteria = DEFAULT_CRITERIA,
  now = Date.now(),
): RankAllResult {
  const ranked = evidence.map((e) => rankPair(e, w, crit)).sort((a, b) => b.score - a.score);
  const opportunities = ranked.filter((r) => r.qualifies);
  return {
    generated_at: new Date(now).toISOString(),
    ranked,
    opportunities,
    summary: opportunities.length
      ? `${opportunities.length} of ${ranked.length} pairs met the research criteria.`
      : 'No pair met the configured research criteria in this scan.',
  };
}
