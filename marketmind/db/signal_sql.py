"""SQL for research signals (SQLAlchemy text() bind style). Kept as constants so the exact statements the
application runs are also executed against a real PostgreSQL in tests/test_signals_postgres.py."""

CURRENT_SIGNAL = """
SELECT id, pair, timeframe, classification, fingerprint, change_type, previous_classification, notify_state,
       notify_attempts, episode_notified, confidence, detected_at, last_confirmed_at
FROM research_signals
WHERE pair = :pair AND timeframe = :timeframe AND is_current
FOR UPDATE
"""

LAST_NOTIFIED = """
SELECT max(notified_at) AS ts FROM research_signals
WHERE pair = :pair AND timeframe = :timeframe AND notify_state = 'sent'
"""

# The previous current row is retired; an email that never went out for it is cancelled (the newer row replaces it).
SUPERSEDE_SIGNAL = """
UPDATE research_signals
SET is_current = FALSE, superseded_at = now(),
    notify_note = CASE WHEN notify_state IN ('pending', 'failed') THEN 'superseded before delivery' ELSE notify_note END,
    notify_state = CASE WHEN notify_state IN ('pending', 'failed') THEN 'skipped' ELSE notify_state END
WHERE pair = :pair AND timeframe = :timeframe AND is_current
"""

INSERT_SIGNAL = """
INSERT INTO research_signals(pair, timeframe, classification, previous_classification, change_type, confidence, fingerprint,
    observed_price, observed_at, provider, freshness, main_reason, explanation, payload, notify_state, notify_after, episode_notified)
VALUES (:pair, :timeframe, :classification, :previous_classification, :change_type, :confidence, :fingerprint,
    :observed_price, :observed_at, :provider, :freshness, :main_reason, :explanation, CAST(:payload AS jsonb), :notify_state,
    :notify_after, :episode_notified)
RETURNING id
"""

TOUCH_SIGNAL = """
UPDATE research_signals SET last_confirmed_at = now(), latest = CAST(:latest AS jsonb) WHERE id = :id
"""

# WAIT rows are never emailed, so their stored reading is simply kept up to date.
TOUCH_SIGNAL_REPLACE = """
UPDATE research_signals
SET last_confirmed_at = now(), latest = CAST(:latest AS jsonb), payload = CAST(:payload AS jsonb), confidence = :confidence,
    main_reason = :main_reason, explanation = :explanation, observed_price = :observed_price, observed_at = :observed_at,
    provider = :provider, freshness = :freshness
WHERE id = :id
"""

# Emails still owed for CURRENT rows: new ones, deferred updates that are now due, and retries after failures/restarts.
PENDING_SIGNALS = """
SELECT id, pair, timeframe, classification, previous_classification, change_type, payload, notify_attempts
FROM research_signals
WHERE is_current AND notify_state IN ('pending', 'failed')
  AND (notify_after IS NULL OR notify_after <= now())
  AND notify_attempts < :max_attempts
ORDER BY id
"""

SET_SIGNAL_NOTIFY = """
UPDATE research_signals
SET notify_state = :state, notify_note = :note, notify_attempts = notify_attempts + :inc,
    notified_at = CASE WHEN :state = 'sent' THEN now() ELSE notified_at END
WHERE id = :id
"""

CURRENT_SIGNALS = """
SELECT id, pair, timeframe, classification, previous_classification, change_type, confidence, detected_at, last_confirmed_at,
       observed_price, observed_at, provider, freshness, main_reason, payload, latest, notify_state
FROM research_signals WHERE is_current ORDER BY pair, timeframe
"""

SIGNAL_BY_ID = "SELECT * FROM research_signals WHERE id = :id"

# History with optional filters (a NULL parameter means "no filter").
SIGNALS_FILTERED = """
SELECT id, pair, timeframe, classification, previous_classification, change_type, confidence, detected_at, last_confirmed_at,
       is_current, superseded_at, observed_price, observed_at, provider, freshness, main_reason, payload, latest, notify_state,
       notified_at, notify_note
FROM research_signals
WHERE (CAST(:cls AS text) IS NULL OR classification = :cls)
  AND (CAST(:pair AS text) IS NULL OR pair = :pair)
  AND (CAST(:tf AS text) IS NULL OR timeframe = :tf)
  AND (CAST(:dfrom AS timestamptz) IS NULL OR detected_at >= :dfrom)
  AND (CAST(:dto AS timestamptz) IS NULL OR detected_at <= :dto)
  AND (NOT CAST(:current_only AS boolean) OR is_current)
ORDER BY detected_at DESC, id DESC
LIMIT :lim
"""

# Latest completed backtest per strategy/timeframe for one pair (out-of-sample metrics preferred).
SIGNAL_BACKTESTS = """
SELECT DISTINCT ON (strategy_slug, timeframe) strategy_slug AS strategy, timeframe, mode, (oos_metrics IS NOT NULL) AS is_oos,
       COALESCE(oos_metrics, metrics) AS m, data_from, data_to, data_provider, finished_at
FROM backtest_runs
WHERE status = 'done' AND pair = :pair
ORDER BY strategy_slug, timeframe, finished_at DESC
"""

RELEASED_EVENTS = """
SELECT * FROM economic_events
WHERE actual IS NOT NULL AND NOT result_alert_sent AND importance >= :min_importance
  AND scheduled_at BETWEEN now() - make_interval(hours => :hours) AND now() + interval '10 minutes'
ORDER BY scheduled_at
"""

MARK_RESULTS_SENT = "UPDATE economic_events SET result_alert_sent = TRUE WHERE id = ANY(:ids)"

LAST_CANDLE_PER_PAIR = """
SELECT p.symbol, max(c.ts) AS last_ts
FROM currency_pairs p LEFT JOIN candles c ON c.pair_id = p.id AND c.timeframe = :tf
WHERE p.enabled GROUP BY p.symbol ORDER BY p.symbol
"""

CALENDAR_LAST_SUCCESS = "SELECT max(last_success_at) AS ts FROM provider_status WHERE kind = 'calendar'"

NEWS_LAST_FETCH = "SELECT max(last_fetched_at) AS ts FROM news_sources WHERE enabled AND last_status = 'ok'"
