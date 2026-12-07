/** Thin D1 helpers. Every statement in the application is explicit, parameterised SQL. */

export type Row = Record<string, unknown>;
export type Param = string | number | null;

export async function rows<T = Row>(db: D1Database, sql: string, ...params: Param[]): Promise<T[]> {
  const r = await db
    .prepare(sql)
    .bind(...params)
    .all<T>();
  return (r.results ?? []) as T[];
}

export async function one<T = Row>(db: D1Database, sql: string, ...params: Param[]): Promise<T | null> {
  const r = await db
    .prepare(sql)
    .bind(...params)
    .first<T>();
  return (r ?? null) as T | null;
}

export async function scalar<T = unknown>(db: D1Database, sql: string, ...params: Param[]): Promise<T | null> {
  const r = await db
    .prepare(sql)
    .bind(...params)
    .raw<unknown[]>();
  const first = r[0];
  return (first ? (first[0] as T) : null) ?? null;
}

export async function run(db: D1Database, sql: string, ...params: Param[]): Promise<D1Result> {
  return db
    .prepare(sql)
    .bind(...params)
    .run();
}

/** Rows changed by the last statement, across D1 result shapes. */
export function changes(r: D1Result): number {
  const meta = r.meta as unknown as { changes?: number; rows_written?: number } | undefined;
  return meta?.changes ?? meta?.rows_written ?? 0;
}

/**
 * Runs statements as one D1 batch, which is an implicit transaction: either all of them are
 * applied or none is.
 */
export async function batch(db: D1Database, stmts: D1PreparedStatement[]): Promise<D1Result[]> {
  if (!stmts.length) return [];
  return db.batch(stmts);
}

export function stmt(db: D1Database, sql: string, ...params: Param[]): D1PreparedStatement {
  return db.prepare(sql).bind(...params);
}

/** JSON for a TEXT column; NaN and Infinity become null so the stored JSON is always valid. */
export function J(value: unknown): string {
  return JSON.stringify(jsonSafe(value) ?? null);
}

export function jsonSafe(v: unknown): unknown {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = jsonSafe(val);
    return out;
  }
  return v;
}

export function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    const v = JSON.parse(String(raw));
    return (v === null ? fallback : v) as T;
  } catch {
    return fallback;
  }
}

export function bool(v: unknown): boolean {
  return v === 1 || v === true || v === '1' || v === 'true';
}

export function bit(v: boolean | null | undefined): number {
  return v ? 1 : 0;
}

/** SQLite expression for "now", kept in one place so the stored format never drifts. */
export const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
