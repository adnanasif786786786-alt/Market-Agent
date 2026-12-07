/**
 * Repository: every read and write the agents, jobs and API perform, as explicit parameterised SQL.
 *
 * Nothing here stores or represents a broker order — the application is research-only.
 */

import { CREDENTIAL_NAMES, type Env } from '../env.js';
import { SecretBox } from '../lib/crypto.js';
import { type Candles, emptyCandles, round } from '../lib/series.js';
import type { ValidationReport } from '../core/candles.js';
import type { AlertCandidate, AlertRule } from '../core/alerts.js';
import { alertRule } from '../core/alerts.js';
import type { EconEvent } from '../core/econCalendar.js';
import type { NewsItem } from '../core/news.js';
import type { SignalResult } from '../core/signals.js';
import type { ChangeType, SignalRow } from '../core/signalState.js';
import { J, type Param, type Row, bit, bool, changes, one, parseJson, rows, run, stmt } from '../lib/d1.js';
import * as SQL from './sql.js';

const clip = (s: string | null | undefined, n: number): string | null =>
  s === null || s === undefined ? null : String(s).slice(0, n);

// ------------------------------------------------------------------ settings & credentials

export async function getSetting<T = unknown>(db: D1Database, key: string, fallback: T): Promise<T> {
  const r = await one<{ value: string }>(db, 'SELECT value FROM settings WHERE key = ?', key);
  return r === null ? fallback : parseJson<T>(r.value, fallback);
}

export async function allSettings(db: D1Database): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const r of await rows<{ key: string; value: string }>(db, 'SELECT key, value FROM settings ORDER BY key')) {
    out[r.key] = parseJson<unknown>(r.value, null);
  }
  return out;
}

export async function setSetting(
  db: D1Database,
  key: string,
  value: unknown,
  userId: number | null = null,
): Promise<void> {
  await run(
    db,
    `INSERT INTO settings(key, value, updated_by) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = ${SQL.NOW}, updated_by = excluded.updated_by`,
    key,
    J(value),
    userId,
  );
}

/** Admin-stored (encrypted) credential takes precedence over the binding of the same name. */
/**
 * Decrypt a stored credential, trying the current key and then the previous one.
 *
 * `MARKETMIND_SECRETS_KEY_PREVIOUS` is set only while a key is being rotated: it lets rows written
 * under the old key still be read, so the rotation never has a window where a provider stops
 * working. `rekeyCredentials` then rewrites every row under the current key, after which the
 * previous key should be deleted. Nothing here ever logs or returns a key.
 */
export async function openCredential(env: Env, token: string): Promise<string> {
  const key = env.MARKETMIND_SECRETS_KEY;
  if (!key) throw new Error('MARKETMIND_SECRETS_KEY is not set');
  try {
    return await new SecretBox(key).decrypt(token);
  } catch (e) {
    const previous = env.MARKETMIND_SECRETS_KEY_PREVIOUS;
    if (!previous) throw e;
    return new SecretBox(previous).decrypt(token);
  }
}

/**
 * Re-encrypt every stored credential under the current key.
 *
 * Run this after setting a new `MARKETMIND_SECRETS_KEY` with the old one still present as
 * `MARKETMIND_SECRETS_KEY_PREVIOUS`. Rows already under the current key are rewritten too (a new
 * nonce each time), which is harmless. A row that no key can open is counted and named, never
 * deleted and never printed, so a mistaken rotation can be undone by restoring the old key.
 */
export async function rekeyCredentials(
  env: Env,
): Promise<{ total: number; rekeyed: number; failed: string[] }> {
  const key = env.MARKETMIND_SECRETS_KEY;
  if (!key) throw new Error('MARKETMIND_SECRETS_KEY must be set before credentials can be re-encrypted');
  const box = new SecretBox(key);
  const all = await rows<{ id: number; provider: string; name: string; encrypted_value: string }>(
    env.DB,
    'SELECT id, provider, name, encrypted_value FROM provider_credentials ORDER BY id',
  );
  const failed: string[] = [];
  let rekeyed = 0;
  for (const row of all) {
    let plaintext: string;
    try {
      plaintext = await openCredential(env, row.encrypted_value);
    } catch {
      failed.push(`${row.provider}:${row.name}`);
      continue;
    }
    await run(
      env.DB,
      `UPDATE provider_credentials SET encrypted_value = ?, updated_at = ${SQL.NOW} WHERE id = ?`,
      await box.encrypt(plaintext),
      row.id,
    );
    plaintext = '';
    rekeyed += 1;
  }
  return { total: all.length, rekeyed, failed };
}

export async function credential(env: Env, provider: string, name: string): Promise<string | null> {
  const r = await one<{ encrypted_value: string }>(
    env.DB,
    'SELECT encrypted_value FROM provider_credentials WHERE provider = ? AND name = ?',
    provider,
    name,
  );
  if (r) {
    if (env.MARKETMIND_SECRETS_KEY) return openCredential(env, r.encrypted_value);
  }
  const fromEnv = (env as unknown as Record<string, unknown>)[name];
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : null;
}

export async function setCredential(
  env: Env,
  provider: string,
  name: string,
  value: string,
  userId: number | null,
): Promise<void> {
  const key = env.MARKETMIND_SECRETS_KEY;
  if (!key) {
    throw new Error('MARKETMIND_SECRETS_KEY must be set before credentials can be stored in the database');
  }
  await run(
    env.DB,
    `INSERT INTO provider_credentials(provider, name, encrypted_value, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT (provider, name) DO UPDATE SET encrypted_value = excluded.encrypted_value,
       updated_at = ${SQL.NOW}, updated_by = excluded.updated_by`,
    provider,
    name,
    await new SecretBox(key).encrypt(value),
    userId,
  );
}

export async function deleteCredential(db: D1Database, provider: string, name: string): Promise<void> {
  await run(db, 'DELETE FROM provider_credentials WHERE provider = ? AND name = ?', provider, name);
}

export async function credentialStatus(env: Env): Promise<Record<string, Record<string, string>>> {
  const stored = new Set(
    (await rows<{ provider: string; name: string }>(env.DB, 'SELECT provider, name FROM provider_credentials')).map(
      (r) => `${r.provider}\u0000${r.name}`,
    ),
  );
  const out: Record<string, Record<string, string>> = {};
  for (const [prov, names] of Object.entries(CREDENTIAL_NAMES)) {
    out[prov] = {};
    for (const n of names) {
      const fromEnv = (env as unknown as Record<string, unknown>)[n];
      out[prov][n] = stored.has(`${prov}\u0000${n}`)
        ? 'database (encrypted)'
        : typeof fromEnv === 'string' && fromEnv !== ''
          ? 'secret binding'
          : 'missing';
    }
  }
  return out;
}

// ------------------------------------------------------------------ provider status

export async function providerOk(
  db: D1Database,
  provider: string,
  kind: string,
  capabilities: Record<string, unknown> | null = null,
): Promise<{ consecutive_failures: number } | null> {
  const prev = await one<{ consecutive_failures: number }>(
    db,
    'SELECT consecutive_failures FROM provider_status WHERE provider = ?',
    provider,
  );
  const caps = capabilities ? J(capabilities) : null;
  await run(
    db,
    `INSERT INTO provider_status(provider, kind, last_success_at, consecutive_failures, capabilities)
     VALUES (?, ?, ${SQL.NOW}, 0, COALESCE(?, '{}'))
     ON CONFLICT (provider) DO UPDATE SET last_success_at = ${SQL.NOW}, consecutive_failures = 0,
       circuit_open_until = NULL, capabilities = COALESCE(?, provider_status.capabilities)`,
    provider,
    kind,
    caps,
    caps,
  );
  return prev;
}

export async function providerFailed(
  db: D1Database,
  provider: string,
  kind: string,
  error: string,
  openMinutes = 0,
): Promise<number> {
  const until =
    openMinutes > 0 ? `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${Math.trunc(openMinutes)} minutes')` : 'NULL';
  const r = await one<{ consecutive_failures: number }>(
    db,
    `INSERT INTO provider_status(provider, kind, last_error_at, last_error, consecutive_failures, circuit_open_until)
     VALUES (?, ?, ${SQL.NOW}, ?, 1, ${until})
     ON CONFLICT (provider) DO UPDATE SET last_error_at = ${SQL.NOW}, last_error = excluded.last_error,
       consecutive_failures = provider_status.consecutive_failures + 1,
       circuit_open_until = ${openMinutes > 0 ? until : 'provider_status.circuit_open_until'}
     RETURNING consecutive_failures`,
    provider,
    kind,
    clip(error, 1000),
  );
  return r?.consecutive_failures ?? 1;
}

export async function circuitOpen(db: D1Database, provider: string): Promise<boolean> {
  const r = await one<{ open: number }>(
    db,
    `SELECT (circuit_open_until IS NOT NULL AND circuit_open_until > ${SQL.NOW}) AS open
     FROM provider_status WHERE provider = ?`,
    provider,
  );
  return Boolean(r && r.open);
}

export async function providerStatuses(db: D1Database): Promise<Row[]> {
  const out = await rows(db, 'SELECT * FROM provider_status ORDER BY kind, provider');
  return out.map((r) => ({ ...r, capabilities: parseJson(r.capabilities, {}) }));
}

// ------------------------------------------------------------------ pairs, candles, quotes

export interface PairRow {
  id: number;
  symbol: string;
  base: string;
  quote: string;
  pip_size: number;
  enabled: number;
  spread_pips_assumption: number;
  added_at: string;
}

export async function pairs(db: D1Database, enabledOnly = true): Promise<PairRow[]> {
  const sql = `SELECT * FROM currency_pairs${enabledOnly ? ' WHERE enabled = 1' : ''} ORDER BY id`;
  return rows<PairRow>(db, sql);
}

export async function pairBySymbol(db: D1Database, symbol: string): Promise<PairRow | null> {
  return one<PairRow>(db, 'SELECT * FROM currency_pairs WHERE symbol = ?', symbol);
}

export async function setPairEnabled(db: D1Database, symbol: string, enabled: boolean): Promise<void> {
  await run(db, 'UPDATE currency_pairs SET enabled = ? WHERE symbol = ?', bit(enabled), symbol);
}

/** Store candles in batches; D1 applies each batch as one implicit transaction. */
export async function upsertCandles(
  db: D1Database,
  pairId: number,
  timeframe: string,
  c: Candles,
  provider: string,
  priceType: string,
  volumeType: string,
  batchSize = 200,
): Promise<number> {
  const n = c.ts.length;
  if (!n) return 0;
  for (let from = 0; from < n; from += batchSize) {
    const to = Math.min(from + batchSize, n);
    const stmts: D1PreparedStatement[] = [];
    for (let i = from; i < to; i++) {
      stmts.push(
        stmt(
          db,
          SQL.UPSERT_CANDLES,
          pairId,
          timeframe,
          new Date(c.ts[i]).toISOString(),
          c.open[i],
          c.high[i],
          c.low[i],
          c.close[i],
          Number.isFinite(c.volume[i]) ? c.volume[i] : null,
          volumeType,
          priceType,
          provider,
        ),
      );
    }
    await db.batch(stmts);
  }
  return n;
}

export async function lastCandleTs(db: D1Database, pairId: number, timeframe: string): Promise<string | null> {
  const r = await one<{ ts: string | null }>(
    db,
    'SELECT max(ts) AS ts FROM candles WHERE pair_id = ? AND timeframe = ?',
    pairId,
    timeframe,
  );
  return r?.ts ?? null;
}

export async function firstCandleTs(db: D1Database, pairId: number, timeframe: string): Promise<string | null> {
  const r = await one<{ ts: string | null }>(
    db,
    'SELECT min(ts) AS ts FROM candles WHERE pair_id = ? AND timeframe = ?',
    pairId,
    timeframe,
  );
  return r?.ts ?? null;
}

/** Load stored candles oldest-first. `limit` keeps the most recent bars (as the Python original did). */
export async function loadCandles(
  db: D1Database,
  pairId: number,
  timeframe: string,
  limit: number | null = null,
  since: string | null = null,
  until: string | null = null,
): Promise<Candles> {
  const where = ['pair_id = ?', 'timeframe = ?'];
  const params: Param[] = [pairId, timeframe];
  if (since) {
    where.push('ts >= ?');
    params.push(since);
  }
  if (until) {
    where.push('ts <= ?');
    params.push(until);
  }
  let sql = `SELECT ts, open, high, low, close, volume, provider FROM candles WHERE ${where.join(' AND ')} ORDER BY ts DESC`;
  if (limit) {
    sql += ' LIMIT ?';
    params.push(limit);
  }
  const res = await rows<{
    ts: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number | null;
    provider: string;
  }>(db, sql, ...params);
  const out = emptyCandles();
  for (let i = res.length - 1; i >= 0; i--) {
    const r = res[i];
    out.ts.push(Date.parse(r.ts));
    out.open.push(r.open);
    out.high.push(r.high);
    out.low.push(r.low);
    out.close.push(r.close);
    out.volume.push(r.volume === null ? Number.NaN : r.volume);
    out.provider?.push(r.provider);
  }
  return out;
}

export interface QuoteLike {
  bid: number | null;
  ask: number | null;
  last?: number | null;
  mid?: number | null;
  ts: string;
  provider: string;
  price_mode: string;
}

export async function upsertQuote(db: D1Database, pairId: number, q: QuoteLike, pip: number): Promise<void> {
  const spread = q.bid !== null && q.ask !== null ? round((q.ask - q.bid) / pip, 2) : null;
  const lastPrice = q.last ?? q.mid ?? null;
  await run(
    db,
    `INSERT INTO quotes(pair_id, bid, ask, last, spread_pips, quote_ts, provider, price_mode, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${SQL.NOW})
     ON CONFLICT (pair_id) DO UPDATE SET bid = excluded.bid, ask = excluded.ask, last = excluded.last,
       spread_pips = excluded.spread_pips, quote_ts = excluded.quote_ts, provider = excluded.provider,
       price_mode = excluded.price_mode, fetched_at = ${SQL.NOW}`,
    pairId,
    q.bid,
    q.ask,
    lastPrice,
    spread,
    q.ts,
    q.provider,
    q.price_mode,
  );
}

export async function quotes(db: D1Database): Promise<Row[]> {
  return rows(
    db,
    `SELECT p.symbol, p.pip_size, p.spread_pips_assumption, q.* FROM currency_pairs p
     LEFT JOIN quotes q ON q.pair_id = p.id WHERE p.enabled = 1 ORDER BY p.id`,
  );
}

export async function addDqReport(
  db: D1Database,
  pairId: number,
  timeframe: string,
  provider: string,
  rep: ValidationReport,
  freshness: string,
  note: string | null = null,
): Promise<void> {
  await run(
    db,
    `INSERT INTO data_quality_reports(pair_id, timeframe, provider, rows_received, rows_stored, duplicates_removed,
       invalid_rows, missing_candles, gaps, last_candle_ts, freshness, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    pairId,
    timeframe,
    provider,
    rep.rows_in,
    rep.rows_out,
    rep.exact_duplicates + rep.conflicting_duplicates,
    rep.invalid_rows,
    rep.missing_candles,
    J(rep.gaps),
    rep.last_ts,
    freshness,
    note,
  );
}

export async function latestDq(db: D1Database): Promise<Row[]> {
  return (await rows(db, SQL.LATEST_DQ)).map((r) => ({ ...r, gaps: parseJson(r.gaps, []) }));
}

export async function candleCoverage(db: D1Database): Promise<Row[]> {
  return rows(db, SQL.CANDLE_COVERAGE);
}

export async function lastCandlePerPair(db: D1Database, timeframe: string): Promise<Row[]> {
  return rows(db, SQL.LAST_CANDLE_PER_PAIR, timeframe);
}

// ------------------------------------------------------------------ news & calendar

export async function newsSources(db: D1Database, enabledOnly = true): Promise<Row[]> {
  const res = await rows(db, `SELECT * FROM news_sources${enabledOnly ? ' WHERE enabled = 1' : ''} ORDER BY id`);
  return res.map((r) => ({ ...r, currencies: parseJson<string[]>(r.currencies, []) }));
}

export async function markSource(
  db: D1Database,
  sourceId: number,
  ok: boolean,
  error: string | null = null,
): Promise<void> {
  await run(
    db,
    `UPDATE news_sources SET last_fetched_at = ${SQL.NOW}, last_status = ?, last_error = ?,
       consecutive_failures = CASE WHEN ? = 1 THEN 0 ELSE consecutive_failures + 1 END WHERE id = ?`,
    ok ? 'ok' : 'error',
    clip(error, 1000),
    bit(ok),
    sourceId,
  );
}

export async function recentNewsKeys(db: D1Database, hours = 72): Promise<Row[]> {
  return rows(
    db,
    `SELECT id, fingerprint, title_key, published_at FROM news_items WHERE fetched_at > ${SQL.OFFSET}`,
    `-${Math.trunc(hours)} hours`,
  );
}

export async function insertNews(db: D1Database, sourceId: number | null, it: NewsItem): Promise<number | null> {
  const r = await one<{ id: number }>(
    db,
    `INSERT INTO news_items(source_id, fingerprint, title_key, headline, publisher, url, published_at, summary,
       currencies, category, nature, relevance, interpretation, confidence, uncertainty, historical_context, timestamp_note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (fingerprint) DO NOTHING
     RETURNING id`,
    sourceId,
    it.fingerprint,
    it.title_key,
    it.headline,
    it.publisher,
    it.url,
    it.published_at,
    it.summary,
    J(it.currencies),
    it.category,
    it.nature,
    it.relevance,
    J(it.interpretation),
    it.confidence,
    it.uncertainty,
    it.historical_context,
    it.timestamp_note || null,
  );
  return r?.id ?? null;
}

export async function bumpDuplicate(db: D1Database, newsId: number): Promise<void> {
  await run(db, 'UPDATE news_items SET duplicate_count = duplicate_count + 1 WHERE id = ?', newsId);
}

export async function markNewsAlerted(db: D1Database, newsId: number): Promise<void> {
  await run(db, 'UPDATE news_items SET alerted = 1 WHERE id = ?', newsId);
}

export async function news(
  db: D1Database,
  opts: {
    currency?: string | null;
    nature?: string | null;
    hours?: number | null;
    limit?: number;
    minRelevance?: number;
  } = {},
): Promise<Row[]> {
  const where = ['relevance >= ?'];
  const params: Param[] = [opts.minRelevance ?? 0];
  if (opts.currency) {
    where.push('EXISTS (SELECT 1 FROM json_each(news_items.currencies) WHERE value = ?)');
    params.push(opts.currency);
  }
  if (opts.nature) {
    where.push('nature = ?');
    params.push(opts.nature);
  }
  if (opts.hours) {
    where.push(`COALESCE(published_at, fetched_at) > ${SQL.OFFSET}`);
    params.push(`-${Math.trunc(opts.hours)} hours`);
  }
  params.push(opts.limit ?? 100);
  const res = await rows(
    db,
    `SELECT * FROM news_items WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(published_at, fetched_at) DESC LIMIT ?`,
    ...params,
  );
  return res.map((r) => ({
    ...r,
    currencies: parseJson<string[]>(r.currencies, []),
    interpretation: parseJson<Record<string, unknown>>(r.interpretation, {}),
    alerted: bool(r.alerted),
  }));
}

export async function lastEventValue(db: D1Database, currency: string, keyword: string): Promise<Row | null> {
  return one(
    db,
    `SELECT event_name, actual, forecast, previous, scheduled_at FROM economic_events
     WHERE currency = ? AND event_name LIKE ? AND actual IS NOT NULL ORDER BY scheduled_at DESC LIMIT 1`,
    currency,
    `%${keyword}%`,
  );
}

export async function upsertEvent(db: D1Database, e: EconEvent, dedupKey: string): Promise<void> {
  await run(
    db,
    `INSERT INTO economic_events(source, source_event_id, dedup_key, event_name, country, currency, scheduled_at,
       importance, previous, forecast, actual, unit, source_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (dedup_key) DO UPDATE SET scheduled_at = excluded.scheduled_at, importance = excluded.importance,
       previous = excluded.previous, forecast = excluded.forecast, actual = excluded.actual, updated_at = ${SQL.NOW}`,
    e.source,
    e.source_event_id,
    dedupKey,
    e.event_name,
    e.country,
    e.currency,
    e.scheduled_at,
    e.importance,
    e.previous,
    e.forecast,
    e.actual,
    e.unit,
    e.source_url,
  );
}

export async function events(
  db: D1Database,
  start: string,
  end: string,
  minImportance = 1,
  currency: string | null = null,
): Promise<Row[]> {
  const params: Param[] = [start, end, minImportance];
  let sql = 'SELECT * FROM economic_events WHERE scheduled_at BETWEEN ? AND ? AND importance >= ?';
  if (currency) {
    sql += ' AND currency = ?';
    params.push(currency);
  }
  const res = await rows(db, `${sql} ORDER BY scheduled_at`, ...params);
  return res.map((r) => ({ ...r, pre_alert_sent: bool(r.pre_alert_sent), result_alert_sent: bool(r.result_alert_sent) }));
}

export async function releasedEvents(db: D1Database, hours: number, minImportance: number): Promise<Row[]> {
  return rows(db, SQL.RELEASED_EVENTS, minImportance, `-${Math.trunc(hours)} hours`);
}

export async function markResultsSent(db: D1Database, ids: number[]): Promise<void> {
  if (!ids.length) return;
  const marks = ids.map(() => '?').join(', ');
  await run(db, `UPDATE economic_events SET result_alert_sent = 1 WHERE id IN (${marks})`, ...ids);
}

export async function markPreAlertSent(db: D1Database, ids: number[]): Promise<void> {
  if (!ids.length) return;
  const marks = ids.map(() => '?').join(', ');
  await run(db, `UPDATE economic_events SET pre_alert_sent = 1 WHERE id IN (${marks})`, ...ids);
}

// ------------------------------------------------------------------ strategies, research, backtests

export async function strategies(db: D1Database): Promise<Row[]> {
  const res = await rows(db, 'SELECT * FROM strategies ORDER BY slug');
  return res.map((r) => ({
    ...r,
    enabled: bool(r.enabled),
    params: parseJson<Record<string, number>>(r.params, {}),
    timeframes: parseJson<string[]>(r.timeframes, []),
  }));
}

export async function updateStrategy(
  db: D1Database,
  slug: string,
  enabled: boolean | null,
  params: Record<string, number> | null,
  timeframes: string[] | null,
): Promise<void> {
  await run(
    db,
    `UPDATE strategies SET enabled = COALESCE(?, enabled), params = COALESCE(?, params),
       timeframes = COALESCE(?, timeframes), updated_at = ${SQL.NOW} WHERE slug = ?`,
    enabled === null ? null : bit(enabled),
    params === null ? null : J(params),
    timeframes === null ? null : J(timeframes),
    slug,
  );
}

export async function bestOosStats(
  db: D1Database,
  slug: string,
  pair: string,
  timeframe: string,
): Promise<Record<string, unknown> | null> {
  const r = await one<{ oos_metrics: string }>(
    db,
    `SELECT oos_metrics FROM backtest_runs WHERE status = 'done' AND strategy_slug = ? AND pair = ? AND timeframe = ?
       AND oos_metrics IS NOT NULL ORDER BY finished_at DESC LIMIT 1`,
    slug,
    pair,
    timeframe,
  );
  return r ? parseJson<Record<string, unknown>>(r.oos_metrics, {}) : null;
}

export async function saveResearch(
  db: D1Database,
  scanId: string,
  r: Record<string, unknown>,
  explanation: string,
  source: string,
): Promise<number> {
  const row = await one<{ id: number }>(
    db,
    `INSERT INTO research_snapshots(scan_id, pair, direction, score, confidence, qualifies, payload, explanation, explanation_source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    scanId,
    String(r.pair),
    String(r.direction),
    Number(r.score),
    String(r.confidence),
    bit(Boolean(r.qualifies)),
    J(r),
    explanation,
    source,
  );
  return row?.id as number;
}

export async function saveScenarios(
  db: D1Database,
  snapshotId: number,
  pair: string,
  items: Array<Record<string, unknown>>,
): Promise<void> {
  if (!items.length) return;
  await db.batch(
    items.map((s) =>
      stmt(
        db,
        'INSERT INTO scenarios(snapshot_id, pair, kind, payload) VALUES (?, ?, ?, ?)',
        snapshotId,
        pair,
        String(s.kind),
        J(s),
      ),
    ),
  );
}

export async function latestScan(db: D1Database): Promise<Row[]> {
  const res = await rows(
    db,
    `SELECT * FROM research_snapshots
     WHERE scan_id = (SELECT scan_id FROM research_snapshots ORDER BY created_at DESC, id DESC LIMIT 1)
     ORDER BY score DESC`,
  );
  return res.map((r) => ({ ...r, qualifies: bool(r.qualifies), payload: parseJson(r.payload, {}) }));
}

export async function scenariosFor(db: D1Database, snapshotId: number): Promise<Row[]> {
  const res = await rows(db, 'SELECT * FROM scenarios WHERE snapshot_id = ? ORDER BY id', snapshotId);
  return res.map((r) => ({ ...r, payload: parseJson(r.payload, {}) }));
}

export async function createBacktest(
  db: D1Database,
  userId: number | null,
  mode: string,
  slug: string,
  pair: string,
  timeframe: string,
  params: Record<string, unknown>,
  config: Record<string, unknown>,
): Promise<number> {
  const r = await one<{ id: number }>(
    db,
    `INSERT INTO backtest_runs(created_by, mode, strategy_slug, pair, timeframe, params, config)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    userId,
    mode,
    slug,
    pair,
    timeframe,
    J(params),
    J(config),
  );
  return r?.id as number;
}

const JSON_BACKTEST_FIELDS = new Set(['metrics', 'oos_metrics', 'folds', 'equity_curve']);

export async function updateBacktest(
  db: D1Database,
  runId: number,
  fields: Record<string, unknown>,
): Promise<void> {
  const sets: string[] = [];
  const params: Param[] = [];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    params.push(JSON_BACKTEST_FIELDS.has(k) ? J(v) : (v as Param));
  }
  if (!sets.length) return;
  params.push(runId);
  await run(db, `UPDATE backtest_runs SET ${sets.join(', ')} WHERE id = ?`, ...params);
}

export async function saveTrades(
  db: D1Database,
  runId: number,
  trades: Array<Record<string, unknown>>,
  batchSize = 200,
): Promise<void> {
  for (let from = 0; from < trades.length; from += batchSize) {
    const slice = trades.slice(from, from + batchSize);
    await db.batch(
      slice.map((t) =>
        stmt(
          db,
          `INSERT INTO backtest_trades(run_id, sample, direction, entry_ts, entry_price, stop, target, exit_ts,
             exit_price, exit_reason, pips, r_multiple, bars_held)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          runId,
          String(t.sample),
          String(t.direction),
          String(t.entry_ts),
          t.entry_price as Param,
          t.stop as Param,
          t.target as Param,
          t.exit_ts as Param,
          t.exit_price as Param,
          t.exit_reason as Param,
          t.pips as Param,
          t.r_multiple as Param,
          t.bars_held as Param,
        ),
      ),
    );
  }
}

const parseMetrics = (r: Row): Row => ({
  ...r,
  params: parseJson(r.params, {}),
  config: parseJson(r.config, {}),
  metrics: parseJson(r.metrics, null),
  oos_metrics: parseJson(r.oos_metrics, null),
  folds: parseJson(r.folds, null),
  equity_curve: parseJson(r.equity_curve, null),
});

export async function backtests(db: D1Database, limit = 100): Promise<Row[]> {
  const res = await rows(
    db,
    `SELECT id, created_at, status, mode, strategy_slug, pair, timeframe, metrics, oos_metrics, error, finished_at,
       data_from, data_to, data_provider FROM backtest_runs ORDER BY id DESC LIMIT ?`,
    limit,
  );
  return res.map((r) => ({ ...r, metrics: parseJson(r.metrics, null), oos_metrics: parseJson(r.oos_metrics, null) }));
}

export async function backtest(db: D1Database, runId: number): Promise<Row | null> {
  const r = await one(db, 'SELECT * FROM backtest_runs WHERE id = ?', runId);
  return r ? parseMetrics(r) : null;
}

export async function queuedBacktest(db: D1Database): Promise<Row | null> {
  const r = await one(db, "SELECT * FROM backtest_runs WHERE status = 'queued' ORDER BY id LIMIT 1");
  return r ? parseMetrics(r) : null;
}

export async function backtestTrades(db: D1Database, runId: number): Promise<Row[]> {
  return rows(db, 'SELECT * FROM backtest_trades WHERE run_id = ? ORDER BY entry_ts', runId);
}

export async function performanceSummary(db: D1Database): Promise<Row[]> {
  const res = await rows(db, SQL.PERFORMANCE_SUMMARY);
  return res.map((r) => ({ ...r, m: parseJson<Record<string, unknown>>(r.m, {}) }));
}

/** Latest completed backtest per strategy/timeframe for a pair, flattened for the signal engine. */
export async function signalBacktests(db: D1Database, pair: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (const r of await rows(db, SQL.SIGNAL_BACKTESTS, pair)) {
    const m = parseJson<Record<string, unknown>>(r.m, {});
    if (!m.total_trades) continue;
    out.push({
      strategy: r.strategy,
      timeframe: r.timeframe,
      mode: r.mode,
      is_oos: bool(r.is_oos),
      total_trades: m.total_trades,
      win_rate: m.win_rate,
      profit_factor: m.profit_factor,
      expectancy_r: m.expectancy_r,
      max_drawdown_pct: m.max_drawdown_pct,
      sharpe: m.sharpe,
      costs: m.costs ?? {},
      sample_warning: m.sample_warning,
      data_from: r.data_from,
      data_to: r.data_to,
      data_provider: r.data_provider,
      finished_at: r.finished_at,
    });
  }
  return out;
}

// ------------------------------------------------------------------ virtual portfolio

export async function paperAccount(db: D1Database): Promise<Row | null> {
  return one(db, 'SELECT * FROM paper_accounts ORDER BY id LIMIT 1');
}

export async function paperPositions(db: D1Database, accountId: number, status?: string): Promise<Row[]> {
  return status
    ? rows(db, 'SELECT * FROM paper_positions WHERE account_id = ? AND status = ? ORDER BY id', accountId, status)
    : rows(db, 'SELECT * FROM paper_positions WHERE account_id = ? ORDER BY id', accountId);
}

export async function insertPaperPosition(
  db: D1Database,
  accountId: number,
  p: {
    pair: string;
    direction: string;
    units: number;
    entry_price: number;
    opened_at: string;
    stop: number | null;
    target: number | null;
    strategy: string | null;
  },
  userId: number | null,
): Promise<number> {
  const r = await one<{ id: number }>(
    db,
    `INSERT INTO paper_positions(account_id, pair, direction, units, entry_price, opened_at, stop, target,
       strategy_slug, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    accountId,
    p.pair,
    p.direction,
    p.units,
    p.entry_price,
    p.opened_at,
    p.stop,
    p.target,
    p.strategy,
    userId,
  );
  return r?.id as number;
}

export async function closePaperPosition(
  db: D1Database,
  positionId: number,
  exitPrice: number,
  closedAt: string,
  reason: string,
  pnl: number,
): Promise<number> {
  const res = await run(
    db,
    `UPDATE paper_positions SET status = 'closed', exit_price = ?, closed_at = ?, exit_reason = ?, pnl = ?
     WHERE id = ? AND status = 'open'`,
    exitPrice,
    closedAt,
    reason,
    pnl,
    positionId,
  );
  return changes(res);
}

export async function addPaperTransaction(
  db: D1Database,
  accountId: number,
  type: string,
  positionId: number | null,
  details: Record<string, unknown>,
): Promise<void> {
  await run(
    db,
    'INSERT INTO paper_transactions(account_id, type, position_id, details) VALUES (?, ?, ?, ?)',
    accountId,
    type,
    positionId,
    J(details),
  );
}

export async function paperTransactions(db: D1Database, accountId: number, limit = 200): Promise<Row[]> {
  const res = await rows(
    db,
    'SELECT * FROM paper_transactions WHERE account_id = ? ORDER BY id DESC LIMIT ?',
    accountId,
    limit,
  );
  return res.map((r) => ({ ...r, details: parseJson(r.details, {}) }));
}

export async function recordPaperEquity(
  db: D1Database,
  accountId: number,
  ts: string,
  equity: number,
): Promise<void> {
  await run(
    db,
    `INSERT INTO paper_equity(account_id, ts, equity) VALUES (?, ?, ?)
     ON CONFLICT (account_id, ts) DO UPDATE SET equity = excluded.equity`,
    accountId,
    ts,
    equity,
  );
}

export async function paperEquity(db: D1Database, accountId: number, limit = 500): Promise<Row[]> {
  const res = await rows(
    db,
    'SELECT ts, equity FROM paper_equity WHERE account_id = ? ORDER BY ts DESC LIMIT ?',
    accountId,
    limit,
  );
  return res.reverse();
}

// ------------------------------------------------------------------ alerts / notifications / reports

export async function alertRules(db: D1Database): Promise<AlertRule[]> {
  const res = await rows(db, 'SELECT * FROM alert_rules ORDER BY category');
  return res.map((r) =>
    alertRule({
      category: String(r.category),
      enabled: bool(r.enabled),
      cooldown_minutes: Number(r.cooldown_minutes),
      threshold: parseJson<Record<string, unknown>>(r.threshold, {}),
      recipients: parseJson<string[]>(r.recipients, []),
    }),
  );
}

export async function alertRuleMap(db: D1Database): Promise<Record<string, AlertRule>> {
  const out: Record<string, AlertRule> = {};
  for (const r of await alertRules(db)) out[r.category] = r;
  return out;
}

export async function updateAlertRule(
  db: D1Database,
  category: string,
  enabled: boolean | null,
  cooldown: number | null,
  threshold: Record<string, unknown> | null,
  recipients: string[] | null,
): Promise<void> {
  await run(
    db,
    `UPDATE alert_rules SET enabled = COALESCE(?, enabled), cooldown_minutes = COALESCE(?, cooldown_minutes),
       threshold = COALESCE(?, threshold), recipients = COALESCE(?, recipients), updated_at = ${SQL.NOW}
     WHERE category = ?`,
    enabled === null ? null : bit(enabled),
    cooldown,
    threshold === null ? null : J(threshold),
    recipients === null ? null : J(recipients),
    category,
  );
}

export async function wasSent(db: D1Database, dedupKey: string, since: string | null): Promise<boolean> {
  let sql = "SELECT 1 AS hit FROM notifications WHERE dedup_key = ? AND status = 'sent'";
  const params: Param[] = [dedupKey];
  if (since) {
    sql += ' AND sent_at >= ?';
    params.push(since);
  }
  return (await one(db, `${sql} LIMIT 1`, ...params)) !== null;
}

export async function sentCount(db: D1Database, since: string): Promise<number> {
  const r = await one<{ n: number }>(
    db,
    "SELECT count(*) AS n FROM notifications WHERE status = 'sent' AND sent_at >= ?",
    since,
  );
  return r?.n ?? 0;
}

export async function logNotification(
  db: D1Database,
  c: AlertCandidate,
  recipients: string[],
  status: string,
  reason: string | null = null,
  error: string | null = null,
): Promise<number> {
  const r = await one<{ id: number }>(
    db,
    `INSERT INTO notifications(category, dedup_key, subject, body_html, body_text, recipients, status, reason, error,
       attempts, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'sent' THEN ${SQL.NOW} END)
     RETURNING id`,
    c.category,
    c.dedup_key,
    c.subject,
    c.html,
    c.text,
    J(recipients),
    status,
    reason,
    clip(error, 2000),
    status === 'suppressed' ? 0 : 1,
    status,
  );
  return r?.id as number;
}

export async function notifications(db: D1Database, limit = 100): Promise<Row[]> {
  const res = await rows(
    db,
    `SELECT id, category, subject, recipients, status, reason, error, created_at, sent_at FROM notifications
     ORDER BY id DESC LIMIT ?`,
    limit,
  );
  return res.map((r) => ({ ...r, recipients: parseJson<string[]>(r.recipients, []) }));
}

/**
 * Notifications waiting for (or retrying) delivery, for the queue's `email` message.
 *
 * Only `queued` and `failed` rows are returned, so a replayed queue message can never send the same
 * email twice: the first success flips the row to `sent` and the retry finds nothing.
 */
export async function deliverableNotifications(db: D1Database, ids: number[]): Promise<Row[]> {
  if (!ids.length) return [];
  const res = await rows(
    db,
    `SELECT id, category, dedup_key, subject, body_html, body_text, recipients, attempts
       FROM notifications
      WHERE status IN ('queued', 'failed') AND id IN (${ids.map(() => '?').join(', ')})
      ORDER BY id`,
    ...ids,
  );
  return res.map((r) => ({ ...r, recipients: parseJson<string[]>(r.recipients, []) }));
}

export async function markNotificationSent(db: D1Database, id: number): Promise<void> {
  await run(
    db,
    `UPDATE notifications SET status = 'sent', error = NULL, attempts = attempts + 1, sent_at = ${SQL.NOW}
      WHERE id = ? AND status IN ('queued', 'failed')`,
    id,
  );
}

export async function markNotificationFailed(db: D1Database, id: number, error: string): Promise<void> {
  await run(
    db,
    `UPDATE notifications SET status = 'failed', error = ?, attempts = attempts + 1
      WHERE id = ? AND status IN ('queued', 'failed')`,
    clip(error, 2000),
    id,
  );
}

export async function saveReport(
  db: D1Database,
  kind: string,
  start: string,
  end: string,
  subject: string,
  payload: Record<string, unknown>,
  html: string,
): Promise<number | null> {
  const r = await one<{ id: number }>(
    db,
    `INSERT INTO reports(kind, period_start, period_end, subject, payload, html) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (kind, period_start) DO NOTHING RETURNING id`,
    kind,
    start,
    end,
    subject,
    J(payload),
    html,
  );
  return r?.id ?? null;
}

export async function reports(db: D1Database, limit = 50): Promise<Row[]> {
  return rows(
    db,
    'SELECT id, kind, period_start, period_end, created_at, subject FROM reports ORDER BY id DESC LIMIT ?',
    limit,
  );
}

export async function report(db: D1Database, id: number): Promise<Row | null> {
  const r = await one(db, 'SELECT * FROM reports WHERE id = ?', id);
  return r ? { ...r, payload: parseJson(r.payload, {}) } : null;
}

// ------------------------------------------------------------------ operations

export async function heartbeat(
  db: D1Database,
  agent: string,
  status = 'ok',
  details: Record<string, unknown> | null = null,
): Promise<void> {
  await run(
    db,
    `INSERT INTO agent_heartbeats(agent, last_seen, status, details) VALUES (?, ${SQL.NOW}, ?, ?)
     ON CONFLICT (agent) DO UPDATE SET last_seen = ${SQL.NOW}, status = excluded.status, details = excluded.details`,
    agent,
    status,
    J(details ?? {}),
  );
}

export async function heartbeats(db: D1Database): Promise<Row[]> {
  const res = await rows(
    db,
    `SELECT *, (julianday('now') - julianday(last_seen)) * 86400.0 AS age_seconds
     FROM agent_heartbeats ORDER BY agent`,
  );
  return res.map((r) => ({ ...r, details: parseJson(r.details, {}) }));
}

export async function systemEvent(
  db: D1Database,
  level: string,
  component: string,
  message: string,
  details: Record<string, unknown> | null = null,
): Promise<void> {
  await run(
    db,
    'INSERT INTO system_events(level, component, message, details) VALUES (?, ?, ?, ?)',
    level,
    component,
    clip(message, 2000) ?? '',
    J(details ?? {}),
  );
}

export async function systemEvents(db: D1Database, limit = 200, level: string | null = null): Promise<Row[]> {
  const res = level
    ? await rows(db, 'SELECT * FROM system_events WHERE level = ? ORDER BY id DESC LIMIT ?', level, limit)
    : await rows(db, 'SELECT * FROM system_events ORDER BY id DESC LIMIT ?', limit);
  return res.map((r) => ({ ...r, details: parseJson(r.details, {}) }));
}

export async function jobSchedules(db: D1Database): Promise<Row[]> {
  const res = await rows(db, 'SELECT * FROM job_schedules ORDER BY name');
  return res.map((r) => ({ ...r, enabled: bool(r.enabled), is_analysis: bool(r.is_analysis) }));
}

export async function setJobEnabled(db: D1Database, name: string, enabled: boolean): Promise<void> {
  await run(db, 'UPDATE job_schedules SET enabled = ? WHERE name = ?', bit(enabled), name);
}

export async function dueJobs(db: D1Database): Promise<Array<{ name: string; task: string }>> {
  return rows<{ name: string; task: string }>(db, SQL.DUE_JOBS);
}

/** Claim one due job; false means another dispatcher got there first. */
export async function claimJob(db: D1Database, name: string): Promise<boolean> {
  return changes(await run(db, SQL.CLAIM_JOB, name)) > 0;
}

export async function acquireJobLock(
  db: D1Database,
  name: string,
  holder: string,
  ttlSeconds: number,
): Promise<boolean> {
  return changes(await run(db, SQL.ACQUIRE_JOB_LOCK, name, holder, Math.trunc(ttlSeconds))) > 0;
}

export async function releaseJobLock(db: D1Database, name: string, holder: string): Promise<void> {
  await run(db, SQL.RELEASE_JOB_LOCK, name, holder);
}

export async function startJobRun(
  db: D1Database,
  jobName: string,
  taskId: string | null,
  status = 'running',
): Promise<number> {
  const r = await one<{ id: number }>(
    db,
    'INSERT INTO job_runs(job_name, task_id, status) VALUES (?, ?, ?) RETURNING id',
    jobName,
    taskId,
    status,
  );
  return r?.id as number;
}

export async function finishJobRun(
  db: D1Database,
  runId: number,
  status: string,
  error: string | null,
  details: Record<string, unknown> | null,
): Promise<void> {
  await run(
    db,
    `UPDATE job_runs SET finished_at = ${SQL.NOW}, status = ?, error = ?, details = ? WHERE id = ?`,
    status,
    clip(error, 2000),
    J(details ?? {}),
    runId,
  );
  const jr = await one<{ job_name: string }>(db, 'SELECT job_name FROM job_runs WHERE id = ?', runId);
  if (jr) {
    await run(
      db,
      `UPDATE job_schedules SET last_status = ?, last_finished_at = ${SQL.NOW} WHERE name = ?`,
      status,
      jr.job_name,
    );
  }
}

export async function jobRuns(db: D1Database, limit = 100): Promise<Row[]> {
  const res = await rows(db, 'SELECT * FROM job_runs ORDER BY id DESC LIMIT ?', limit);
  return res.map((r) => ({ ...r, details: parseJson(r.details, {}) }));
}

export async function audit(
  db: D1Database,
  userId: number | null,
  action: string,
  target: string | null = null,
  details: Record<string, unknown> | null = null,
  ip: string | null = null,
): Promise<void> {
  await run(
    db,
    'INSERT INTO audit_logs(user_id, action, target, details, ip) VALUES (?, ?, ?, ?, ?)',
    userId,
    action,
    target,
    J(details ?? {}),
    ip,
  );
}

export async function auditLogs(db: D1Database, limit = 200): Promise<Row[]> {
  const res = await rows(
    db,
    'SELECT a.*, u.email FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT ?',
    limit,
  );
  return res.map((r) => ({ ...r, details: parseJson(r.details, {}) }));
}

/**
 * Close out runs that never reported back.
 *
 * A run is left `running` only when its isolate stopped between `startJobRun` and `finishJobRun` — a
 * deploy mid-flight, or a timeout. Once its lease can no longer be held, the row is false: mark it
 * failed, with the reason, so the System page does not show a job as still working.
 */
export async function reapStaleRuns(db: D1Database, olderThanSeconds: number): Promise<number> {
  const r = await run(
    db,
    `UPDATE job_runs SET status = 'failed', finished_at = ${SQL.NOW},
       error = 'the run did not report back (the worker was restarted or the run timed out)'
     WHERE status = 'running' AND started_at < ${SQL.OFFSET}`,
    `-${Math.trunc(olderThanSeconds)} seconds`,
  );
  return changes(r);
}

export async function prune(db: D1Database, daysEvents = 30, daysRuns = 30): Promise<void> {
  await db.batch([
    stmt(db, `DELETE FROM sessions WHERE expires_at < ${SQL.NOW} OR revoked = 1`),
    stmt(db, `DELETE FROM system_events WHERE ts < ${SQL.OFFSET}`, `-${Math.trunc(daysEvents)} days`),
    stmt(db, `DELETE FROM job_runs WHERE started_at < ${SQL.OFFSET}`, `-${Math.trunc(daysRuns)} days`),
    stmt(db, `DELETE FROM data_quality_reports WHERE checked_at < ${SQL.OFFSET}`, '-14 days'),
    stmt(db, SQL.EXPIRE_JOB_LOCKS),
  ]);
}

// ------------------------------------------------------------------ users & sessions

export interface UserRow {
  id: number;
  email: string;
  password_hash: string;
  role: string;
  is_active: number;
  failed_logins: number;
  locked_until: string | null;
  created_at: string;
  last_login_at: string | null;
}

export async function userByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return one<UserRow>(db, 'SELECT * FROM users WHERE lower(email) = lower(?)', email);
}

export async function userById(db: D1Database, id: number): Promise<UserRow | null> {
  return one<UserRow>(db, 'SELECT * FROM users WHERE id = ?', id);
}

export async function users(db: D1Database): Promise<Row[]> {
  const res = await rows(
    db,
    'SELECT id, email, role, is_active, failed_logins, locked_until, created_at, last_login_at FROM users ORDER BY id',
  );
  return res.map((r) => ({ ...r, is_active: bool(r.is_active) }));
}

export async function createUser(
  db: D1Database,
  email: string,
  passwordHash: string,
  role: string,
): Promise<number> {
  const r = await one<{ id: number }>(
    db,
    'INSERT INTO users(email, password_hash, role) VALUES (?, ?, ?) RETURNING id',
    email.toLowerCase(),
    passwordHash,
    role,
  );
  return r?.id as number;
}

export async function setUserPassword(db: D1Database, userId: number, passwordHash: string): Promise<void> {
  await run(
    db,
    'UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?',
    passwordHash,
    userId,
  );
}

export async function setUserRole(db: D1Database, userId: number, role: string): Promise<void> {
  await run(db, 'UPDATE users SET role = ? WHERE id = ?', role, userId);
}

export async function setUserActive(db: D1Database, userId: number, active: boolean): Promise<void> {
  await run(db, 'UPDATE users SET is_active = ? WHERE id = ?', bit(active), userId);
}

export async function recordLoginFailure(db: D1Database, userId: number, failures: number): Promise<void> {
  await run(
    db,
    `UPDATE users SET failed_logins = ?,
       locked_until = CASE WHEN ? >= 5 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+15 minutes') END
     WHERE id = ?`,
    failures,
    failures,
    userId,
  );
}

export async function recordLoginSuccess(db: D1Database, userId: number): Promise<void> {
  await run(
    db,
    `UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ${SQL.NOW} WHERE id = ?`,
    userId,
  );
}

export async function createSession(
  db: D1Database,
  tokenHashHex: string,
  userId: number,
  csrf: string,
  hours: number,
  ip: string | null,
  userAgent: string | null,
): Promise<void> {
  await run(
    db,
    `INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at, ip, user_agent)
     VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ? || ' hours'), ?, ?)`,
    tokenHashHex,
    userId,
    csrf,
    Math.trunc(hours),
    ip,
    clip(userAgent, 300),
  );
}

export interface SessionUser {
  id: number;
  email: string;
  role: string;
  csrf_token: string;
}

export async function sessionUser(db: D1Database, tokenHashHex: string): Promise<SessionUser | null> {
  return one<SessionUser>(
    db,
    `SELECT u.id, u.email, u.role, s.csrf_token FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.revoked = 0 AND s.expires_at > ${SQL.NOW} AND u.is_active = 1`,
    tokenHashHex,
  );
}

export async function touchSession(db: D1Database, tokenHashHex: string): Promise<void> {
  await run(db, `UPDATE sessions SET last_seen_at = ${SQL.NOW} WHERE token_hash = ?`, tokenHashHex);
}

export async function revokeSession(db: D1Database, tokenHashHex: string): Promise<void> {
  await run(db, 'UPDATE sessions SET revoked = 1 WHERE token_hash = ?', tokenHashHex);
}

export async function revokeUserSessions(db: D1Database, userId: number): Promise<void> {
  await run(db, 'UPDATE sessions SET revoked = 1 WHERE user_id = ?', userId);
}

// ------------------------------------------------------------------ research signals

export async function currentSignal(db: D1Database, pair: string, timeframe: string): Promise<SignalRow | null> {
  const r = await one(db, SQL.CURRENT_SIGNAL, pair, timeframe);
  return r ? ({ ...r, episode_notified: bool(r.episode_notified) } as unknown as SignalRow) : null;
}

export async function lastSignalNotifiedAt(
  db: D1Database,
  pair: string,
  timeframe: string,
): Promise<number | null> {
  const r = await one<{ ts: string | null }>(db, SQL.LAST_NOTIFIED, pair, timeframe);
  const t = r?.ts ? Date.parse(r.ts) : Number.NaN;
  return Number.isNaN(t) ? null : t;
}

function signalLatest(sig: SignalResult): Record<string, unknown> {
  return {
    confidence: sig.confidence.score,
    observed_price: sig.observed_price ?? null,
    observed_at: sig.observed_at ?? null,
    freshness: sig.freshness ?? null,
    evaluated_at: sig.detected_at ?? null,
    confirmations: sig.confirmations ?? null,
    contradictions: sig.contradictions ?? null,
  };
}

/** Retire the current row for this pair/timeframe (if any) and store the new classification as current. */
export async function insertSignal(
  db: D1Database,
  sig: SignalResult,
  changeType: ChangeType,
  previousClassification: string | null,
  notifyState: string,
  notifyAfter: number | null,
  episodeNotified: boolean,
): Promise<number> {
  await run(db, SQL.SUPERSEDE_SIGNAL, sig.pair, sig.timeframe);
  const r = await one<{ id: number }>(
    db,
    SQL.INSERT_SIGNAL,
    sig.pair,
    sig.timeframe,
    sig.classification,
    previousClassification,
    changeType ?? 'initial',
    sig.confidence.score,
    sig.fingerprint,
    (sig.observed_price as number | null) ?? null,
    (sig.observed_at as string | null) ?? null,
    (sig.provider as string | null) ?? null,
    (sig.freshness as string | null) ?? null,
    clip(sig.main_reason, 1000) ?? '',
    sig.explanation ?? '',
    J(sig),
    notifyState,
    notifyAfter === null ? null : new Date(notifyAfter).toISOString(),
    bit(episodeNotified),
  );
  return r?.id as number;
}

export async function touchSignal(
  db: D1Database,
  rowId: number,
  sig: SignalResult,
  replacePayload: boolean,
): Promise<void> {
  const latest = J(signalLatest(sig));
  if (!replacePayload) {
    await run(db, SQL.TOUCH_SIGNAL, latest, rowId);
    return;
  }
  await run(
    db,
    SQL.TOUCH_SIGNAL_REPLACE,
    latest,
    J(sig),
    sig.confidence.score,
    clip(sig.main_reason, 1000) ?? '',
    sig.explanation ?? '',
    (sig.observed_price as number | null) ?? null,
    (sig.observed_at as string | null) ?? null,
    (sig.provider as string | null) ?? null,
    (sig.freshness as string | null) ?? null,
    rowId,
  );
}

export async function pendingSignalNotifications(db: D1Database, maxAttempts: number): Promise<SignalRow[]> {
  const res = await rows(db, SQL.PENDING_SIGNALS, maxAttempts);
  return res.map((r) => ({ ...r, payload: parseJson(r.payload, {}) }) as unknown as SignalRow);
}

export async function setSignalNotify(
  db: D1Database,
  rowId: number,
  state: string,
  note: string | null,
  countAttempt: boolean,
): Promise<void> {
  await run(db, SQL.SET_SIGNAL_NOTIFY, state, clip(note, 500), countAttempt ? 1 : 0, state, rowId);
}

const parseSignalRow = (r: Row): SignalRow =>
  ({
    ...r,
    is_current: bool(r.is_current ?? 1),
    episode_notified: bool(r.episode_notified),
    payload: parseJson(r.payload, {}),
    latest: parseJson(r.latest, {}),
  }) as unknown as SignalRow;

export async function currentSignals(db: D1Database): Promise<SignalRow[]> {
  return (await rows(db, SQL.CURRENT_SIGNALS)).map(parseSignalRow);
}

export async function signalById(db: D1Database, id: number): Promise<SignalRow | null> {
  const r = await one(db, SQL.SIGNAL_BY_ID, id);
  return r ? parseSignalRow(r) : null;
}

export async function signals(
  db: D1Database,
  opts: {
    classification?: string | null;
    pair?: string | null;
    timeframe?: string | null;
    from?: string | null;
    to?: string | null;
    currentOnly?: boolean;
    limit?: number;
  } = {},
): Promise<SignalRow[]> {
  const cls = opts.classification ?? null;
  const pair = opts.pair ?? null;
  const tf = opts.timeframe ?? null;
  const from = opts.from ?? null;
  const to = opts.to ?? null;
  const res = await rows(
    db,
    SQL.SIGNALS_FILTERED,
    cls,
    cls,
    pair,
    pair,
    tf,
    tf,
    from,
    from,
    to,
    to,
    opts.currentOnly ? 1 : 0,
    opts.limit ?? 200,
  );
  return res.map(parseSignalRow);
}

export async function calendarLastSuccess(db: D1Database): Promise<string | null> {
  const r = await one<{ ts: string | null }>(db, SQL.CALENDAR_LAST_SUCCESS);
  return r?.ts ?? null;
}

export async function newsLastFetch(db: D1Database): Promise<string | null> {
  const r = await one<{ ts: string | null }>(db, SQL.NEWS_LAST_FETCH);
  return r?.ts ?? null;
}


// ------------------------------------------------------------------ admin writes

export async function upsertPair(
  db: D1Database,
  symbol: string,
  base: string,
  quote: string,
  pip: number,
  spreadAssumption: number,
): Promise<void> {
  await run(
    db,
    `INSERT INTO currency_pairs(symbol, base, quote, pip_size, spread_pips_assumption) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (symbol) DO UPDATE SET enabled = 1`,
    symbol,
    base,
    quote,
    pip,
    spreadAssumption,
  );
}

export async function patchPair(
  db: D1Database,
  pairId: number,
  enabled: boolean | null,
  spreadAssumption: number | null,
): Promise<void> {
  await run(
    db,
    `UPDATE currency_pairs SET enabled = COALESCE(?, enabled),
       spread_pips_assumption = COALESCE(?, spread_pips_assumption) WHERE id = ?`,
    enabled === null ? null : bit(enabled),
    spreadAssumption,
    pairId,
  );
}

/** `purge` deletes the pair, which cascades to its stored candles; otherwise it is only disabled. */
export async function removePair(db: D1Database, pairId: number, purge: boolean): Promise<void> {
  if (purge) await run(db, 'DELETE FROM currency_pairs WHERE id = ?', pairId);
  else await run(db, 'UPDATE currency_pairs SET enabled = 0 WHERE id = ?', pairId);
}

export async function addNewsSource(
  db: D1Database,
  s: {
    name: string;
    url: string;
    publisher: string;
    region: string | null;
    source_type: string;
    currencies: string[];
    enabled: boolean;
  },
): Promise<number> {
  const r = await one<{ id: number }>(
    db,
    `INSERT INTO news_sources(name, url, publisher, region, source_type, currencies, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    s.name,
    s.url,
    s.publisher,
    s.region,
    s.source_type,
    J(s.currencies),
    bit(s.enabled),
  );
  return r?.id as number;
}

export async function setNewsSourceEnabled(db: D1Database, sourceId: number, enabled: boolean): Promise<void> {
  await run(db, 'UPDATE news_sources SET enabled = ? WHERE id = ?', bit(enabled), sourceId);
}

export async function deleteNewsSource(db: D1Database, sourceId: number): Promise<void> {
  await run(db, 'DELETE FROM news_sources WHERE id = ?', sourceId);
}

/**
 * Change a job's interval or enabled flag. `next_run_at` is pulled in when the new interval is
 * shorter than the wait that is already pending, so a shortened schedule takes effect at once.
 */
export async function patchJobSchedule(
  db: D1Database,
  name: string,
  intervalSeconds: number | null,
  enabled: boolean | null,
): Promise<number> {
  const res = await run(
    db,
    `UPDATE job_schedules SET interval_seconds = COALESCE(?, interval_seconds),
       enabled = COALESCE(?, enabled),
       next_run_at = min(next_run_at,
         strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || COALESCE(?, interval_seconds) || ' seconds'))
     WHERE name = ?`,
    intervalSeconds,
    enabled === null ? null : bit(enabled),
    intervalSeconds,
    name,
  );
  return changes(res);
}

/** Clear every simulated position, transaction and equity point, and set a new starting balance. */
export async function resetPaperAccount(
  db: D1Database,
  accountId: number,
  startingBalance: number,
): Promise<void> {
  await db.batch([
    stmt(db, 'DELETE FROM paper_positions WHERE account_id = ?', accountId),
    stmt(db, 'DELETE FROM paper_transactions WHERE account_id = ?', accountId),
    stmt(db, 'DELETE FROM paper_equity WHERE account_id = ?', accountId),
    stmt(db, 'UPDATE paper_accounts SET starting_balance = ? WHERE id = ?', startingBalance, accountId),
  ]);
}

export async function userCount(db: D1Database): Promise<number> {
  const r = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM users');
  return r?.n ?? 0;
}
