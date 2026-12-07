/**
 * The repository against a real D1 database.
 *
 * Every statement here is the SQLite translation of what the PostgreSQL version ran, so these tests
 * are where a translation mistake shows up: the window function that replaced `DISTINCT ON`, the
 * conditional UPDATE that replaced `FOR UPDATE SKIP LOCKED`, the lease table that replaced advisory
 * locks, and the JSON columns that replaced `jsonb` and `text[]`.
 */

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import * as repo from '../src/db/repo.js';
import { type ValidationReport } from '../src/core/candles.js';
import { newsItem } from '../src/core/news.js';
import { emptyCandles } from '../src/lib/series.js';
import { hashPassword, tokenHash } from '../src/lib/crypto.js';

const db = env.DB;
const HOUR = 3_600_000;

async function pairId(symbol = 'EUR/USD'): Promise<number> {
  const p = await repo.pairBySymbol(db, symbol);
  if (!p) throw new Error(`${symbol} is not seeded`);
  return p.id;
}

function candles(start: number, n: number, step = HOUR) {
  const c = emptyCandles();
  for (let i = 0; i < n; i++) {
    const base = 1.1 + i * 0.0001;
    c.ts.push(start + i * step);
    c.open.push(base);
    c.high.push(base + 0.0005);
    c.low.push(base - 0.0005);
    c.close.push(base + 0.0002);
    c.volume.push(null);
    (c.provider as string[]).push('test');
  }
  return c;
}

describe('the seed migration', () => {
  it('creates the pairs, strategies, alert rules, jobs and the virtual account', async () => {
    expect((await repo.pairs(db)).length).toBeGreaterThan(0);
    expect((await repo.strategies(db)).length).toBe(15);
    expect((await repo.alertRules(db)).length).toBe(11);
    expect((await repo.jobSchedules(db)).length).toBe(13);
    expect(await repo.paperAccount(db)).not.toBeNull();
    expect((await repo.newsSources(db, false)).length).toBeGreaterThan(5);
  });

  it('stores settings as JSON and reads them back as values', async () => {
    await repo.setSetting(db, 'primary_timeframe', '4h');
    expect(await repo.getSetting<string>(db, 'primary_timeframe', '1h')).toBe('4h');
    await repo.setSetting(db, 'analysis_timeframes', ['1d', '1h']);
    expect(await repo.getSetting<string[]>(db, 'analysis_timeframes', [])).toEqual(['1d', '1h']);
    const all = await repo.allSettings(db);
    expect(all.primary_timeframe).toBe('4h');
  });
});

describe('candles', () => {
  it('upserts without duplicating, and reads back in time order', async () => {
    const id = await pairId();
    const start = Date.UTC(2024, 0, 2);
    expect(await repo.upsertCandles(db, id, '1h', candles(start, 300), 'test', 'mid', 'none')).toBe(300);
    // the same rows again: still 300 stored, not 600
    await repo.upsertCandles(db, id, '1h', candles(start, 300), 'test', 'mid', 'none');
    const loaded = await repo.loadCandles(db, id, '1h', 1000);
    expect(loaded.ts.length).toBe(300);
    expect(loaded.ts[0]).toBe(start);
    expect(loaded.ts[299]).toBe(start + 299 * HOUR);
    for (let i = 1; i < loaded.ts.length; i++) expect(loaded.ts[i]).toBeGreaterThan(loaded.ts[i - 1]);
  });

  it('returns the most recent bars when a limit is given', async () => {
    const id = await pairId();
    const start = Date.UTC(2024, 0, 2);
    await repo.upsertCandles(db, id, '1h', candles(start, 300), 'test', 'mid', 'none');
    const tail = await repo.loadCandles(db, id, '1h', 50);
    expect(tail.ts.length).toBe(50);
    expect(tail.ts[49]).toBe(start + 299 * HOUR);
    // The repository reports the stored ISO text, which is what the freshness check compares.
    expect(await repo.lastCandleTs(db, id, '1h')).toBe(new Date(start + 299 * HOUR).toISOString());
    expect(await repo.firstCandleTs(db, id, '1h')).toBe(new Date(start).toISOString());
  });
});

describe('the window function that replaced DISTINCT ON', () => {
  it('returns exactly one data-quality report per pair and timeframe: the newest', async () => {
    const id = await pairId();
    const report = (rowsIn: number, lastTs: string): ValidationReport => ({
      rows_in: rowsIn,
      rows_out: rowsIn,
      exact_duplicates: 0,
      conflicting_duplicates: 0,
      invalid_rows: 0,
      invalid_examples: [],
      missing_candles: 0,
      gaps: [],
      first_ts: lastTs,
      last_ts: lastTs,
    });
    await repo.addDqReport(db, id, '1h', 'first', report(1, '2024-01-01T00:00:00.000Z'), 'stale');
    await repo.addDqReport(db, id, '1h', 'second', report(2, '2024-06-01T00:00:00.000Z'), 'fresh');
    const latest = (await repo.latestDq(db)).filter((r) => r.symbol === 'EUR/USD' && r.timeframe === '1h');
    expect(latest.length).toBe(1);
    expect(latest[0].provider).toBe('second');
    expect(latest[0].freshness).toBe('fresh');
    expect(Array.isArray(latest[0].gaps)).toBe(true);
  });
});

describe('the lease that replaced FOR UPDATE SKIP LOCKED and advisory locks', () => {
  it('claims a due job once, however many dispatchers ask', async () => {
    const jobs = await repo.jobSchedules(db);
    const name = String(jobs[0].name);
    await repo.patchJobSchedule(db, name, 60, true);
    const due = await repo.dueJobs(db);
    expect(due.some((j) => j.name === name)).toBe(true);
    expect(await repo.claimJob(db, name)).toBe(true);
    // the next claim must fail: next_run_at has already moved forward
    expect(await repo.claimJob(db, name)).toBe(false);
  });

  it('hands a lock to one holder and reclaims it after release', async () => {
    expect(await repo.acquireJobLock(db, 'test_lock', 'token-a', 60)).toBe(true);
    expect(await repo.acquireJobLock(db, 'test_lock', 'token-b', 60)).toBe(false);
    await repo.releaseJobLock(db, 'test_lock', 'token-a');
    expect(await repo.acquireJobLock(db, 'test_lock', 'token-b', 60)).toBe(true);
  });

  it('ignores a release from a holder that does not own the lease', async () => {
    await repo.acquireJobLock(db, 'other_lock', 'mine', 60);
    await repo.releaseJobLock(db, 'other_lock', 'not-mine');
    expect(await repo.acquireJobLock(db, 'other_lock', 'someone-else', 60)).toBe(false);
  });
});

describe('news and events', () => {
  it('stores currencies as a JSON array and filters on it', async () => {
    const id = await repo.insertNews(
      db,
      null,
      newsItem({
        url: 'https://example.test/a',
        headline: 'ECB holds rates',
        publisher: 'Example',
        published_at: new Date(Date.now() - HOUR).toISOString(),
        summary: 'Rates unchanged.',
        currencies: ['EUR'],
        category: 'monetary_policy',
        nature: 'confirmed_announcement',
        relevance: 0.9,
        confidence: 'medium',
        uncertainty: 'Stated where the reading is conventional.',
        interpretation: { EUR: { reading: 'neutral', bias: 0 } },
        fingerprint: 'fp-ecb-holds',
        title_key: 'ecb holds rates',
      }),
    );
    expect(id).not.toBeNull();
    const eur = await repo.news(db, { currency: 'EUR', hours: 48, limit: 10 });
    const jpy = await repo.news(db, { currency: 'JPY', hours: 48, limit: 10 });
    expect(eur.length).toBe(1);
    expect(eur[0].currencies).toEqual(['EUR']);
    expect((eur[0].interpretation as Record<string, { reading: string }>).EUR.reading).toBe('neutral');
    expect(jpy.length).toBe(0);
  });

  it('counts a duplicate instead of storing it twice', async () => {
    const item = newsItem({
      url: 'https://example.test/b',
      headline: 'BoE speech',
      publisher: 'Example',
      published_at: new Date().toISOString(),
      currencies: ['GBP'],
      category: 'monetary_policy',
      nature: 'speech_or_opinion',
      relevance: 0.6,
      fingerprint: 'fp-boe-speech',
      title_key: 'boe speech',
    });
    const id = await repo.insertNews(db, null, item);
    expect(id).not.toBeNull();
    // The same fingerprint again: the insert does nothing and the duplicate is only counted.
    expect(await repo.insertNews(db, null, item)).toBeNull();
    await repo.bumpDuplicate(db, id as number);
    const rows = await repo.news(db, { currency: 'GBP', hours: 48, limit: 10 });
    expect(rows.length).toBe(1);
    expect(Number(rows[0].duplicate_count)).toBe(1);
  });

  it('keeps the newest value of an event and reports the window asked for', async () => {
    const at = new Date(Date.now() + 2 * HOUR).toISOString();
    const base = {
      source: 'test',
      source_event_id: 'evt-1',
      country: 'United States',
      currency: 'USD',
      event_name: 'CPI',
      scheduled_at: at,
      importance: 3,
      previous: '3.1%',
      forecast: '3.0%',
      actual: null as string | null,
      unit: '%',
      source_url: null as string | null,
    };
    await repo.upsertEvent(db, base, 'key-cpi');
    await repo.upsertEvent(db, { ...base, actual: '3.2%' }, 'key-cpi');
    const events = await repo.events(
      db,
      new Date(Date.now() - HOUR).toISOString(),
      new Date(Date.now() + 24 * HOUR).toISOString(),
      1,
    );
    const cpi = events.filter((e) => e.event_name === 'CPI');
    expect(cpi.length).toBe(1);
    expect(cpi[0].actual).toBe('3.2%');
  });
});

describe('credentials', () => {
  it('encrypts a stored credential and never returns the ciphertext as the value', async () => {
    await repo.setCredential(env, 'twelvedata', 'TWELVEDATA_API_KEY', 'super-secret-key', null);
    expect(await repo.credential(env, 'twelvedata', 'TWELVEDATA_API_KEY')).toBe('super-secret-key');
    const raw = await db
      .prepare('SELECT encrypted_value FROM provider_credentials WHERE provider = ? AND name = ?')
      .bind('twelvedata', 'TWELVEDATA_API_KEY')
      .first<{ encrypted_value: string }>();
    expect(raw?.encrypted_value).toBeTruthy();
    expect(raw?.encrypted_value).not.toContain('super-secret-key');
    const status = await repo.credentialStatus(env);
    expect(status.twelvedata.TWELVEDATA_API_KEY).toBe('database (encrypted)');
    await repo.deleteCredential(db, 'twelvedata', 'TWELVEDATA_API_KEY');
  });
});

describe('users and sessions', () => {
  it('stores a password hash, never the password, and locks out after repeated failures', async () => {
    const hash = await hashPassword('a-long-enough-password-1');
    const id = await repo.createUser(db, 'tester@example.test', hash, 'analyst');
    const u = await repo.userByEmail(db, 'tester@example.test');
    expect(u?.id).toBe(id);
    expect(u?.password_hash).toBe(hash);
    expect(JSON.stringify(u)).not.toContain('a-long-enough-password-1');

    for (let i = 1; i <= 5; i++) await repo.recordLoginFailure(db, id, i);
    const locked = await repo.userById(db, id);
    expect(locked?.locked_until).toBeTruthy();

    await repo.recordLoginSuccess(db, id);
    const unlocked = await repo.userById(db, id);
    expect(unlocked?.locked_until).toBeNull();
    expect(Number(unlocked?.failed_logins)).toBe(0);
  });

  it('stores a hashed session token, so the database never holds a usable one', async () => {
    const hash = await hashPassword('another-long-password-2');
    const id = await repo.createUser(db, 'session@example.test', hash, 'viewer');
    const token = 'plain-token-value-abcdefghijklmnop';
    const hashed = await tokenHash(token);
    await repo.createSession(db, hashed, id, 'csrf-token-value', 12, '127.0.0.1', 'test-agent');
    const row = await db.prepare('SELECT token_hash FROM sessions').first<{ token_hash: string }>();
    expect(row?.token_hash).toBe(hashed);
    expect(row?.token_hash).not.toBe(token);
    const user = await repo.sessionUser(db, hashed);
    expect(user?.email).toBe('session@example.test');
    await repo.revokeSession(db, hashed);
    expect(await repo.sessionUser(db, hashed)).toBeNull();
  });
});

describe('housekeeping', () => {
  it('prunes without touching anything a page still shows', async () => {
    const id = await pairId();
    // Its own timeframe: the test database is shared, so this must not count another test's rows.
    await repo.upsertCandles(db, id, '30m', candles(Date.UTC(2024, 0, 2), 10, HOUR / 2), 'test', 'mid', 'none');
    await repo.systemEvent(db, 'INFO', 'test', 'a recent event');
    const before = (await repo.systemEvents(db, 10)).length;
    await repo.prune(db);
    expect((await repo.systemEvents(db, 10)).length).toBe(before);
    expect((await repo.loadCandles(db, id, '30m', 100)).ts.length).toBe(10);
  });
});
