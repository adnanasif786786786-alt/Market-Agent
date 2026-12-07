/**
 * Time helpers. Every timestamp the application stores or compares is an ISO-8601 UTC string
 * with milliseconds and a trailing Z, which sorts chronologically as text — that is what makes
 * the SQLite schema's TEXT timestamps safe to ORDER BY and BETWEEN.
 *
 * Time-zone arithmetic uses Intl.DateTimeFormat with an IANA zone, so DST transitions are
 * handled by the runtime's own tz database (the zoneinfo replacement).
 */

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export function nowIso(): string {
  return new Date().toISOString();
}

export function iso(d: Date | number): string {
  return (typeof d === 'number' ? new Date(d) : d).toISOString();
}

/** Parse an ISO string (or epoch millis, or Date) into millis; null when unusable. */
export function ms(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  // A bare "YYYY-MM-DD HH:MM:SS" (as some providers emit) is documented to be UTC here.
  const normalised = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)
    ? `${s.replace(' ', 'T')}Z`
    : s;
  const t = Date.parse(normalised);
  return Number.isNaN(t) ? null : t;
}

/** Normalise any accepted timestamp shape to the canonical stored form, or null. */
export function toIso(v: unknown): string | null {
  const t = ms(v);
  return t === null ? null : new Date(t).toISOString();
}

export function plus(t: number, millis: number): number {
  return t + millis;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Monday … 6 = Sunday, matching Python's datetime.weekday(). */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Wall-clock fields of an instant in an IANA time zone. */
export function zonedParts(t: number, tz: string): ZonedParts {
  const parts = formatter(tz).formatToParts(new Date(t));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '0';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: WEEKDAYS[get('weekday')] ?? 0,
  };
}

/** Offset in millis of `tz` at the instant `t` (positive east of UTC). */
export function zoneOffset(t: number, tz: string): number {
  const p = zonedParts(t, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(t / 1000) * 1000;
}

/**
 * The instant at which the given wall-clock time occurs in `tz`. Two passes converge for every
 * real zone; ambiguous local times (the repeated hour at a DST fall-back) resolve to the first
 * occurrence, and non-existent ones (the skipped hour at spring-forward) to the instant the clock
 * jumps to.
 */
export function zonedTimeToUtc(
  tz: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  let t = target - zoneOffset(target, tz);
  t = target - zoneOffset(t, tz);
  return t;
}

/** Minutes of the day in `tz`. */
export function zonedMinutes(t: number, tz: string): number {
  const p = zonedParts(t, tz);
  return p.hour * 60 + p.minute;
}

/** YYYY-MM-DD in `tz` — the local calendar day, used to group session ranges. */
export function zonedDateKey(t: number, tz: string): string {
  const p = zonedParts(t, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function startOfUtcDay(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Start of the ISO week that contains `t`, aligned to Sunday to match the W1 bar convention. */
export function startOfUtcWeekSunday(t: number): number {
  const day = startOfUtcDay(t);
  const dow = new Date(day).getUTCDay(); // 0 = Sunday
  return day - dow * DAY;
}

export function formatUtc(t: number | string | null | undefined, pattern = 'datetime'): string {
  const v = ms(t);
  if (v === null) return 'n/a';
  const s = new Date(v).toISOString();
  if (pattern === 'date') return s.slice(0, 10);
  if (pattern === 'minute') return `${s.slice(0, 10)} ${s.slice(11, 16)}`;
  return `${s.slice(0, 10)} ${s.slice(11, 19)}`;
}

/** Human "3 h ago" style age, for dashboard tables. */
export function ago(t: number | string | null | undefined, now = Date.now()): string {
  const v = ms(t);
  if (v === null) return '—';
  const sec = Math.max(0, Math.round((now - v) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)}h ago`;
  return `${Math.round(sec / 86400)}d ago`;
}
