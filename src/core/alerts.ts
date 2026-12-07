/** Alert categories, thresholds and the anti-flooding gate. */

import { sha1Hex } from '../lib/crypto.js';
import type { Candles } from '../lib/series.js';
import { last, slice } from '../lib/series.js';
import { HOUR, MINUTE } from '../lib/time.js';
import { atr } from './indicators.js';

export const CATEGORIES: Record<string, string> = {
  breaking_news: 'A. Breaking News Alert',
  high_impact_event: 'B. High-Impact Economic Event Alert',
  volatility: 'C. Market Volatility Alert',
  research_opportunity: 'D. Research Opportunity Alert',
  daily_report: 'E. Daily Market Report',
  weekly_report: 'F. Weekly Research Report',
  data_feed_failure: 'G. Data Feed Failure Alert',
  server_failure: 'H. Server Failure Alert',
  system_recovery: 'I. System Recovery Alert',
  research_signal: 'J. BUY / SELL Research Scenario Alert',
  economic_release: 'K. Economic Release Alert',
};

export const SYSTEM_CATEGORIES = new Set(['data_feed_failure', 'server_failure', 'system_recovery']);

export const DEFAULT_THRESHOLDS: Record<string, Record<string, unknown>> = {
  breaking_news: { min_relevance: 0.75, official_only: true },
  high_impact_event: { lead_minutes: 60, min_importance: 3 },
  volatility: { range_atr_multiple: 2.5, timeframe: '15m' },
  research_opportunity: { min_score: 0.55 },
  daily_report: { hour_utc: 21 },
  weekly_report: { weekday: 4, hour_utc: 21 },
  data_feed_failure: { consecutive_failures: 3 },
  server_failure: { heartbeat_timeout_minutes: 10 },
  system_recovery: {},
  research_signal: {
    notify_on_withdrawal: true,
    notify_on_data_withdrawal: false,
    min_minutes_between_updates: 120,
    // the engine's 'high' band; see DEFAULT_SIGNAL_RULE in core/signalState.ts
    min_confidence_to_email: 80,
  },
  economic_release: {
    min_importance: 3,
    priority_currencies: ['GBP', 'USD'],
    priority_min_importance: 2,
    max_age_hours: 6,
  },
};

export const DEFAULT_COOLDOWN: Record<string, number> = {
  breaking_news: 0,
  high_impact_event: 0,
  volatility: 120,
  research_opportunity: 240,
  daily_report: 600,
  weekly_report: 3000,
  data_feed_failure: 60,
  server_failure: 30,
  system_recovery: 0,
  research_signal: 0,
  economic_release: 0,
};

export interface AlertRule {
  category: string;
  enabled: boolean;
  cooldown_minutes: number;
  threshold: Record<string, unknown>;
  recipients: string[];
}

export function alertRule(init: Partial<AlertRule> & { category: string }): AlertRule {
  const rule: AlertRule = {
    enabled: true,
    cooldown_minutes: 60,
    threshold: {},
    recipients: [],
    ...init,
  };
  if (!(rule.category in CATEGORIES)) throw new Error(`unknown alert category ${rule.category}`);
  if (rule.cooldown_minutes < 0) throw new Error('cooldown must be >= 0');
  return rule;
}

export interface AlertCandidate {
  category: string;
  dedup_key: string;
  subject: string;
  html: string;
  text: string;
  details: Record<string, unknown>;
}

export function makeKey(...parts: unknown[]): Promise<string> {
  return sha1Hex(parts.map((p) => String(p)).join('|'));
}

export type Decision = [boolean, string];

/**
 * Decides whether a candidate may be sent.
 *
 * `wasSent(dedupKey, sinceMillis | null)` and `sentCount(sinceMillis)` are injected (D1-backed in
 * production). Order: rule enabled -> recipients -> exact duplicate ever (one-shot categories) or
 * within the cooldown -> hourly cap. System alerts are exempt from the cap so failures are never
 * hidden.
 */
export class AlertGate {
  constructor(
    private rules: Record<string, AlertRule>,
    private wasSent: (dedupKey: string, since: number | null) => Promise<boolean>,
    private sentCount: (since: number) => Promise<number>,
    private maxPerHour = 12,
  ) {}

  async decide(c: AlertCandidate, now: number): Promise<Decision> {
    const rule = this.rules[c.category];
    if (!rule || !rule.enabled) return [false, 'rule_disabled'];
    if (!rule.recipients.length) return [false, 'no_recipients'];
    const since = rule.cooldown_minutes === 0 ? null : now - rule.cooldown_minutes * MINUTE;
    if (await this.wasSent(c.dedup_key, since)) return [false, 'duplicate'];
    if (!SYSTEM_CATEGORIES.has(c.category) && (await this.sentCount(now - HOUR)) >= this.maxPerHour) {
      return [false, 'hourly_cap'];
    }
    return [true, 'ok'];
  }
}

export interface VolatilitySpike {
  bar: string;
  range: number;
  atr: number;
  ratio: number;
  direction: 'up' | 'down';
}

/** Flag the last closed bar if its range is >= `multiple` x ATR of the preceding bars. */
export function volatilitySpike(c: Candles, multiple = 2.5, atrN = 14): VolatilitySpike | null {
  const n = c.ts.length;
  if (n < atrN + 2) return null;
  const a = last(atr(slice(c, 0, n - 1), atrN)) ?? null;
  if (a === null || a <= 0) return null;
  const i = n - 1;
  const rng = c.high[i] - c.low[i];
  const ratio = rng / a;
  if (ratio < multiple) return null;
  return {
    bar: new Date(c.ts[i]).toISOString(),
    range: rng,
    atr: a,
    ratio: Math.round(ratio * 100) / 100,
    direction: c.close[i] >= c.open[i] ? 'up' : 'down',
  };
}
