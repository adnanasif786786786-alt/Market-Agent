"""SQL used by the scheduler/dispatcher (SQLAlchemy text() bind style). Kept as plain SQL so it is tested directly against PostgreSQL."""

# Atomically claim every due job and advance its next_run_at in one statement.
# FOR UPDATE SKIP LOCKED makes concurrent dispatchers claim disjoint sets — a job is never enqueued twice.
# Analysis jobs are skipped while the global pause switch is on.
CLAIM_DUE_JOBS = """
WITH due AS (
    SELECT name FROM job_schedules
    WHERE enabled
      AND next_run_at <= now()
      AND (NOT is_analysis OR NOT COALESCE((SELECT CAST(CAST(value AS text) AS boolean) FROM settings WHERE key = 'analysis_paused'), false))
    ORDER BY next_run_at
    FOR UPDATE SKIP LOCKED
)
UPDATE job_schedules j
SET next_run_at = now() + make_interval(secs => j.interval_seconds),
    last_enqueued_at = now()
FROM due
WHERE j.name = due.name
RETURNING j.name, j.task
"""

# Execution lock: held for the duration of a run; released automatically if the worker's DB connection dies.
TRY_JOB_LOCK = "SELECT pg_try_advisory_lock(hashtext('marketmind:' || :name))"
RELEASE_JOB_LOCK = "SELECT pg_advisory_unlock(hashtext('marketmind:' || :name))"

UPSERT_CANDLES = """
INSERT INTO candles (pair_id, timeframe, ts, open, high, low, close, volume, volume_type, price_type, provider)
VALUES (:pair_id, :timeframe, :ts, :open, :high, :low, :close, :volume, :volume_type, :price_type, :provider)
ON CONFLICT (pair_id, timeframe, ts) DO UPDATE SET
    open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low, close = EXCLUDED.close,
    volume = EXCLUDED.volume, volume_type = EXCLUDED.volume_type, price_type = EXCLUDED.price_type,
    provider = EXCLUDED.provider, ingested_at = now()
"""
