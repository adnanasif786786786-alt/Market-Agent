-- MarketMind AI — BUY / SELL / WAIT research signals (revision 0003).
-- Research labels only: nothing in this schema represents a broker order, and no order is ever placed.
-- Idempotent: safe to run more than once.

CREATE TABLE IF NOT EXISTS research_signals (
    id                       BIGSERIAL PRIMARY KEY,
    pair                     TEXT NOT NULL CHECK (pair ~ '^[A-Z]{3}/[A-Z]{3}$'),
    timeframe                TEXT NOT NULL CHECK (timeframe IN ('1m','5m','15m','30m','1h','4h','1d','1w')),
    classification           TEXT NOT NULL CHECK (classification IN ('BUY','SELL','WAIT')),
    previous_classification  TEXT CHECK (previous_classification IN ('BUY','SELL','WAIT')),
    change_type              TEXT NOT NULL CHECK (change_type IN ('initial','new_scenario','reversal','evidence_update','withdrawn')),
    confidence               DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (confidence BETWEEN 0 AND 100),
    fingerprint              TEXT NOT NULL,
    detected_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_confirmed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    is_current               BOOLEAN NOT NULL DEFAULT TRUE,
    superseded_at            TIMESTAMPTZ,
    observed_price           DOUBLE PRECISION,
    observed_at              TIMESTAMPTZ,
    provider                 TEXT,
    freshness                TEXT,
    main_reason              TEXT NOT NULL DEFAULT '',
    explanation              TEXT NOT NULL DEFAULT '',
    payload                  JSONB NOT NULL,
    latest                   JSONB NOT NULL DEFAULT '{}'::jsonb,
    notify_state             TEXT NOT NULL DEFAULT 'none' CHECK (notify_state IN ('none','pending','sent','failed','skipped')),
    notify_after             TIMESTAMPTZ,
    notify_attempts          INTEGER NOT NULL DEFAULT 0,
    notified_at              TIMESTAMPTZ,
    notify_note              TEXT,
    episode_notified         BOOLEAN NOT NULL DEFAULT FALSE
);
-- exactly one current classification per pair and timeframe
CREATE UNIQUE INDEX IF NOT EXISTS ux_signals_current ON research_signals(pair, timeframe) WHERE is_current;
CREATE INDEX IF NOT EXISTS ix_signals_detected ON research_signals(detected_at DESC);
CREATE INDEX IF NOT EXISTS ix_signals_filter ON research_signals(classification, pair, timeframe, detected_at DESC);

-- economic release (actual value) alerts
ALTER TABLE economic_events ADD COLUMN IF NOT EXISTS result_alert_sent BOOLEAN NOT NULL DEFAULT FALSE;

INSERT INTO alert_rules (category, cooldown_minutes, threshold) VALUES
 ('research_signal', 0, '{"notify_on_withdrawal": true, "notify_on_data_withdrawal": false, "min_minutes_between_updates": 120, "min_confidence_to_email": 0}'),
 ('economic_release', 0, '{"min_importance": 3, "priority_currencies": ["GBP", "USD"], "priority_min_importance": 2, "max_age_hours": 6}')
ON CONFLICT (category) DO NOTHING;

UPDATE alert_rules SET threshold = threshold || CAST('{"stale_pairs_fraction": 0.5}' AS jsonb)
WHERE category = 'data_feed_failure' AND NOT jsonb_exists(threshold, 'stale_pairs_fraction');

INSERT INTO job_schedules (name, task, description, interval_seconds, is_analysis) VALUES
 ('signal_scan', 'marketmind.jobs.signal_scan', 'BUY / SELL / WAIT research classification and email alerts', 300, TRUE)
ON CONFLICT (name) DO NOTHING;

INSERT INTO settings (key, value) VALUES
 ('signal_config', '{}'),
 ('signal_timeframes', '["1h"]')
ON CONFLICT (key) DO NOTHING;
