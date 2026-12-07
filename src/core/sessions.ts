/**
 * Forex market hours and trading sessions (DST-aware through the runtime's IANA tz data).
 *
 * The spot FX week is conventionally defined in New York time: it opens Sunday 17:00 and closes
 * Friday 17:00 America/New_York. Sessions are defined in each centre's local time so that DST
 * transitions are handled automatically.
 */

import { DAY, zonedDateKey, zonedMinutes, zonedParts, zonedTimeToUtc } from '../lib/time.js';

export const NY = 'America/New_York';

export interface Session {
  name: string;
  tz: string;
  /** Local open/close as minutes from midnight. */
  openMinutes: number;
  closeMinutes: number;
}

const hm = (h: number, m = 0): number => h * 60 + m;

export const SESSIONS: Session[] = [
  { name: 'Sydney', tz: 'Australia/Sydney', openMinutes: hm(7), closeMinutes: hm(16) },
  { name: 'Tokyo', tz: 'Asia/Tokyo', openMinutes: hm(9), closeMinutes: hm(18) },
  { name: 'London', tz: 'Europe/London', openMinutes: hm(8), closeMinutes: hm(17) },
  { name: 'New York', tz: NY, openMinutes: hm(8), closeMinutes: hm(17) },
];

export const SESSION_BY_NAME: Record<string, Session> = Object.fromEntries(SESSIONS.map((s) => [s.name, s]));

/** Session window (UTC millis) for the local calendar day containing `t`. */
export function sessionWindowUtc(s: Session, t: number): [number, number] {
  const p = zonedParts(t, s.tz);
  const start = zonedTimeToUtc(s.tz, p.year, p.month, p.day, Math.floor(s.openMinutes / 60), s.openMinutes % 60);
  let end = zonedTimeToUtc(s.tz, p.year, p.month, p.day, Math.floor(s.closeMinutes / 60), s.closeMinutes % 60);
  if (end <= start) end += DAY;
  return [start, end];
}

/** True if spot FX is trading at `t` (Sun 17:00 – Fri 17:00 New York time). */
export function isMarketOpen(t: number): boolean {
  const p = zonedParts(t, NY);
  const minutes = p.hour * 60 + p.minute;
  if (p.weekday === 5) return false; // Saturday
  if (p.weekday === 4 && minutes >= hm(17)) return false; // Friday after the close
  if (p.weekday === 6 && minutes < hm(17)) return false; // Sunday before the open
  return true;
}

export function isSessionActive(s: Session, t: number): boolean {
  if (!isMarketOpen(t)) return false;
  const m = zonedMinutes(t, s.tz);
  if (s.openMinutes < s.closeMinutes) return m >= s.openMinutes && m < s.closeMinutes;
  return m >= s.openMinutes || m < s.closeMinutes;
}

export function activeSessions(t: number): string[] {
  return SESSIONS.filter((s) => isSessionActive(s, t)).map((s) => s.name);
}

export interface MarketStatus {
  timestamp_utc: string;
  market_open: boolean;
  active_sessions: string[];
  overlap: boolean;
}

export function marketStatus(t: number): MarketStatus {
  const open = isMarketOpen(t);
  const active = open ? activeSessions(t) : [];
  return {
    timestamp_utc: new Date(t).toISOString(),
    market_open: open,
    active_sessions: active,
    overlap: open && active.length > 1,
  };
}

/** Local calendar-day key in a zone — used to group session ranges per trading day. */
export function tradingDayKey(t: number, tz: string): string {
  return zonedDateKey(t, tz);
}
