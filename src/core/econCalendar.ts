/** Economic calendar model, value parsing, dedup keys and alert windows. */

import { sha1Hex } from '../lib/crypto.js';
import { HOUR } from '../lib/time.js';

export const COUNTRY_CURRENCY: Record<string, string> = {
  'united states': 'USD',
  us: 'USD',
  usa: 'USD',
  'euro area': 'EUR',
  eurozone: 'EUR',
  'european union': 'EUR',
  germany: 'EUR',
  france: 'EUR',
  italy: 'EUR',
  spain: 'EUR',
  netherlands: 'EUR',
  'united kingdom': 'GBP',
  uk: 'GBP',
  japan: 'JPY',
  switzerland: 'CHF',
  canada: 'CAD',
  australia: 'AUD',
  'new zealand': 'NZD',
};

export const IMPORTANCE_LABEL: Record<number, string> = { 1: 'low', 2: 'medium', 3: 'high' };
const MULT: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

export interface EconEvent {
  source: string;
  source_event_id: string | null;
  event_name: string;
  country: string;
  currency: string | null;
  /** ISO-8601 UTC. */
  scheduled_at: string;
  importance: number;
  previous: string | null;
  forecast: string | null;
  actual: string | null;
  unit: string | null;
  source_url: string | null;
}

export function currencyFor(country: string, given?: string | null): string | null {
  if (given && /^[A-Z]{3}$/.test(given.trim())) return given.trim();
  return COUNTRY_CURRENCY[String(country ?? '').trim().toLowerCase()] ?? null;
}

/** Parse strings such as '204K', '3.1%', '-0.2', '1.2B', '£3.4B' into a float in base units. */
export function parseValue(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim().replace(/,/g, '');
  const m = /(-?\d+(?:\.\d+)?)\s*([KMBT])?/i.exec(s);
  if (!m) return null;
  let x = Number.parseFloat(m[1]);
  if (!Number.isFinite(x)) return null;
  if (m[2]) x *= MULT[m[2].toUpperCase()];
  return x;
}

export function surprise(actual: unknown, forecast: unknown): number | null {
  const a = parseValue(actual);
  const f = parseValue(forecast);
  if (a === null || f === null) return null;
  return Math.round((a - f) * 1e6) / 1e6;
}

export function normalizeImportance(v: unknown): number {
  if (typeof v === 'string') {
    const m: Record<string, number> = { low: 1, medium: 2, moderate: 2, high: 3 };
    const mapped = m[v.trim().toLowerCase()];
    if (mapped) return mapped;
    const parsed = Number.parseInt(v, 10);
    if (!Number.isFinite(parsed)) return 1;
    return Math.min(3, Math.max(1, parsed));
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.min(3, Math.max(1, Math.trunc(n)));
}

export async function dedupKey(e: EconEvent): Promise<string> {
  const raw = e.source_event_id
    ? `${e.source}|${e.source_event_id}`
    : `${e.source}|${e.country.toLowerCase()}|${e.event_name.toLowerCase()}|${e.scheduled_at}`;
  return sha1Hex(raw);
}

export function eventToDict(e: EconEvent, key: string): Record<string, unknown> {
  return {
    ...e,
    importance_label: IMPORTANCE_LABEL[e.importance] ?? 'low',
    dedup_key: key,
    surprise: surprise(e.actual, e.forecast),
  };
}

export function upcoming(
  events: EconEvent[],
  now = Date.now(),
  withinMillis = 24 * HOUR,
  minImportance = 3,
): EconEvent[] {
  return events
    .filter((e) => {
      const t = Date.parse(e.scheduled_at);
      return e.importance >= minImportance && !Number.isNaN(t) && t >= now && t <= now + withinMillis;
    })
    .sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at));
}
