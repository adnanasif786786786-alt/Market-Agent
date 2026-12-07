/**
 * Every statement the application runs, as explicit parameterised SQLite.
 *
 * The constants are kept here (rather than inlined) so the tests can execute the exact strings
 * against a real D1 database in workerd.
 *
 * Translation notes from the PostgreSQL original:
 *   * `now()` → `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` (see NOW); intervals are passed as
 *     modifier strings such as '-72 hours'.
 *   * `DISTINCT ON (a, b) … ORDER BY a, b, c DESC` → `row_number() OVER (PARTITION BY a, b ORDER BY c DESC)`.
 *   * `FOR UPDATE` / `FOR UPDATE SKIP LOCKED` are dropped: D1 serialises writes per database, and
 *     job claiming is made atomic by a conditional UPDATE instead (see CLAIM_JOB).
 *   * `pg_try_advisory_lock` → the `job_locks` lease table (ACQUIRE_JOB_LOCK / RELEASE_JOB_LOCK).
 *   * `text[]` columns are JSON arrays, so `:x = ANY(col)` → `json_each(col)` lookups.
 */

export const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/** `strftime` with an interval modifier, e.g. offset('-72 hours'). */
export const OFFSET = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)`;

// ------------------------------------------------------------------ candles

export const UPSERT_CANDLES = `
INSERT INTO candles (pair_id, timeframe, ts, open, high, low, close, volume, volume_type, price_type, provider)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (pair_id, timeframe, ts) DO UPDATE SET
    open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close,
    volume = excluded.volume, volume_type = excluded.volume_type, price_type = excluded.price_type,
    provider = excluded.provider, ingested_at = ${NOW}
`;

export const LAST_CANDLE_PER_PAIR = `
SELECT p.symbol, max(c.ts) AS last_ts
FROM currency_pairs p LEFT JOIN candles c ON c.pair_id = p.id AND c.timeframe = ?
WHERE p.enabled = 1 GROUP BY p.symbol ORDER BY p.symbol
`;

export const LATEST_DQ = `
SELECT * FROM (
  SELECT p.symbol, d.*, row_number() OVER (PARTITION BY d.pair_id, d.timeframe ORDER BY d.checked_at DESC, d.id DESC) AS rn
  FROM data_quality_reports d JOIN currency_pairs p ON p.id = d.pair_id
) WHERE rn = 1 ORDER BY symbol, timeframe
`;

export const CANDLE_COVERAGE = `
SELECT p.symbol, c.timeframe, count(*) AS bars, min(c.ts) AS first_ts, max(c.ts) AS last_ts,
       max(c.provider) AS provider
FROM candles c JOIN currency_pairs p ON p.id = c.pair_id
GROUP BY p.symbol, c.timeframe ORDER BY p.symbol, c.timeframe
`;

// ------------------------------------------------------------------ research signals

export const CURRENT_SIGNAL = `
SELECT id, pair, timeframe, classification, fingerprint, change_type, previous_classification, notify_state,
       notify_attempts, episode_notified, confidence, detected_at, last_confirmed_at
FROM research_signals
WHERE pair = ? AND timeframe = ? AND is_current = 1
`;

export const LAST_NOTIFIED = `
SELECT max(notified_at) AS ts FROM research_signals
WHERE pair = ? AND timeframe = ? AND notify_state = 'sent'
`;

/** The previous current row is retired; an email that never went out for it is cancelled. */
export const SUPERSEDE_SIGNAL = `
UPDATE research_signals
SET is_current = 0, superseded_at = ${NOW},
    notify_note = CASE WHEN notify_state IN ('pending', 'failed') THEN 'superseded before delivery' ELSE notify_note END,
    notify_state = CASE WHEN notify_state IN ('pending', 'failed') THEN 'skipped' ELSE notify_state END
WHERE pair = ? AND timeframe = ? AND is_current = 1
`;

export const INSERT_SIGNAL = `
INSERT INTO research_signals(pair, timeframe, classification, previous_classification, change_type, confidence, fingerprint,
    observed_price, observed_at, provider, freshness, main_reason, explanation, payload, notify_state, notify_after, episode_notified)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
RETURNING id
`;

export const TOUCH_SIGNAL = `
UPDATE research_signals SET last_confirmed_at = ${NOW}, latest = ? WHERE id = ?
`;

/** WAIT rows are never emailed, so their stored reading is simply kept up to date. */
export const TOUCH_SIGNAL_REPLACE = `
UPDATE research_signals
SET last_confirmed_at = ${NOW}, latest = ?, payload = ?, confidence = ?,
    main_reason = ?, explanation = ?, observed_price = ?, observed_at = ?,
    provider = ?, freshness = ?
WHERE id = ?
`;

/** Emails still owed for CURRENT rows: new ones, deferred updates now due, and retries. */
export const PENDING_SIGNALS = `
SELECT id, pair, timeframe, classification, previous_classification, change_type, payload, notify_attempts
FROM research_signals
WHERE is_current = 1 AND notify_state IN ('pending', 'failed')
  AND (notify_after IS NULL OR notify_after <= ${NOW})
  AND notify_attempts < ?
ORDER BY id
`;

export const SET_SIGNAL_NOTIFY = `
UPDATE research_signals
SET notify_state = ?, notify_note = ?, notify_attempts = notify_attempts + ?,
    notified_at = CASE WHEN ? = 'sent' THEN ${NOW} ELSE notified_at END
WHERE id = ?
`;

/*
 * Only pairs that are actually being monitored. Disabling a pair leaves its last row current and
 * no_data for ever, so without this join the board fills with WAIT rows for pairs nobody watches
 * and the whole dashboard reads as broken. The join, rather than retiring those rows, means
 * re-enabling a pair brings its history straight back.
 */
export const CURRENT_SIGNALS = `
SELECT s.id, s.pair, s.timeframe, s.classification, s.previous_classification, s.change_type, s.confidence,
       s.detected_at, s.last_confirmed_at, s.observed_price, s.observed_at, s.provider, s.freshness,
       s.main_reason, s.payload, s.latest, s.notify_state
FROM research_signals s
JOIN currency_pairs p ON p.symbol = s.pair AND p.enabled = 1
WHERE s.is_current = 1 ORDER BY s.pair, s.timeframe
`;

export const SIGNAL_BY_ID = 'SELECT * FROM research_signals WHERE id = ?';

/** History with optional filters (a NULL parameter means "no filter"). */
export const SIGNALS_FILTERED = `
SELECT id, pair, timeframe, classification, previous_classification, change_type, confidence, detected_at, last_confirmed_at,
       is_current, superseded_at, observed_price, observed_at, provider, freshness, main_reason, payload, latest, notify_state,
       notified_at, notify_note
FROM research_signals
WHERE (? IS NULL OR classification = ?)
  AND (? IS NULL OR pair = ?)
  AND (? IS NULL OR timeframe = ?)
  AND (? IS NULL OR detected_at >= ?)
  AND (? IS NULL OR detected_at <= ?)
  AND (? = 0 OR is_current = 1)
ORDER BY detected_at DESC, id DESC
LIMIT ?
`;

/** Latest completed backtest per strategy/timeframe for one pair (out-of-sample metrics preferred). */
export const SIGNAL_BACKTESTS = `
SELECT * FROM (
  SELECT strategy_slug AS strategy, timeframe, mode, (oos_metrics IS NOT NULL) AS is_oos,
         COALESCE(oos_metrics, metrics) AS m, data_from, data_to, data_provider, finished_at,
         row_number() OVER (PARTITION BY strategy_slug, timeframe ORDER BY finished_at DESC, id DESC) AS rn
  FROM backtest_runs
  WHERE status = 'done' AND pair = ?
) WHERE rn = 1 ORDER BY strategy, timeframe
`;

/** Latest completed run per strategy/pair/timeframe, preferring out-of-sample metrics. */
export const PERFORMANCE_SUMMARY = `
SELECT * FROM (
  SELECT strategy_slug AS strategy, pair, timeframe, mode, COALESCE(oos_metrics, metrics) AS m, finished_at,
         row_number() OVER (PARTITION BY strategy_slug, pair, timeframe ORDER BY finished_at DESC, id DESC) AS rn
  FROM backtest_runs WHERE status = 'done'
) WHERE rn = 1 ORDER BY strategy, pair, timeframe
`;

export const RELEASED_EVENTS = `
SELECT * FROM economic_events
WHERE actual IS NOT NULL AND result_alert_sent = 0 AND importance >= ?
  AND scheduled_at BETWEEN ${OFFSET} AND strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+10 minutes')
ORDER BY scheduled_at
`;

export const CALENDAR_LAST_SUCCESS = "SELECT max(last_success_at) AS ts FROM provider_status WHERE kind = 'calendar'";

export const NEWS_LAST_FETCH =
  "SELECT max(last_fetched_at) AS ts FROM news_sources WHERE enabled = 1 AND last_status = 'ok'";

// ------------------------------------------------------------------ jobs

/**
 * Jobs whose next_run_at has passed. Analysis jobs are skipped while the global pause switch is on.
 * Claiming is a separate conditional UPDATE so two concurrent dispatchers cannot enqueue one job twice.
 */
export const DUE_JOBS = `
SELECT name, task, interval_seconds FROM job_schedules
WHERE enabled = 1
  AND next_run_at <= ${NOW}
  AND (is_analysis = 0 OR COALESCE((SELECT value FROM settings WHERE key = 'analysis_paused'), 'false') IN ('false', '0'))
ORDER BY next_run_at
`;

/** Claims one due job: succeeds (changes = 1) only for the caller that got there first. */
export const CLAIM_JOB = `
UPDATE job_schedules
SET next_run_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || interval_seconds || ' seconds'),
    last_enqueued_at = ${NOW}
WHERE name = ? AND enabled = 1 AND next_run_at <= ${NOW}
`;

/** Execution lease, replacing pg_try_advisory_lock: taken only if free or expired. */
export const ACQUIRE_JOB_LOCK = `
INSERT INTO job_locks(name, holder, acquired_at, expires_at)
VALUES (?, ?, ${NOW}, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ? || ' seconds'))
ON CONFLICT (name) DO UPDATE SET
    holder = excluded.holder, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
WHERE job_locks.expires_at <= ${NOW}
`;

export const RELEASE_JOB_LOCK = 'DELETE FROM job_locks WHERE name = ? AND holder = ?';

export const EXPIRE_JOB_LOCKS = `DELETE FROM job_locks WHERE expires_at <= ${NOW}`;
