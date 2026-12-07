-- MarketMind AI — initial schema (PostgreSQL 14+)
-- Applied by Alembic revision 0001. Research-only: no table stores broker orders.

CREATE TABLE users (
    id              BIGSERIAL PRIMARY KEY,
    email           TEXT NOT NULL UNIQUE CHECK (position('@' in email) > 1),
    password_hash   TEXT NOT NULL,
    role            TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'analyst', 'admin')),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    failed_logins   INTEGER NOT NULL DEFAULT 0,
    locked_until    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at   TIMESTAMPTZ
);

CREATE TABLE sessions (
    token_hash      TEXT PRIMARY KEY,
    user_id         BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token      TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    ip              TEXT,
    user_agent      TEXT,
    revoked         BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX ix_sessions_user ON sessions(user_id);

CREATE TABLE audit_logs (
    id          BIGSERIAL PRIMARY KEY,
    ts          TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_id     BIGINT REFERENCES users(id) ON DELETE SET NULL,
    action      TEXT NOT NULL,
    target      TEXT,
    details     JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip          TEXT
);
CREATE INDEX ix_audit_ts ON audit_logs(ts DESC);

CREATE TABLE settings (
    key         TEXT PRIMARY KEY,
    value       JSONB NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by  BIGINT REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE provider_credentials (
    id              BIGSERIAL PRIMARY KEY,
    provider        TEXT NOT NULL,
    name            TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by      BIGINT REFERENCES users(id) ON DELETE SET NULL,
    UNIQUE (provider, name)
);

CREATE TABLE provider_status (
    provider             TEXT PRIMARY KEY,
    kind                 TEXT NOT NULL,              -- market_data | news | calendar | email | ai
    last_success_at      TIMESTAMPTZ,
    last_error_at        TIMESTAMPTZ,
    last_error           TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    circuit_open_until   TIMESTAMPTZ,
    capabilities         JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- ------------------------------------------------------------ market data
CREATE TABLE currency_pairs (
    id                      SERIAL PRIMARY KEY,
    symbol                  TEXT NOT NULL UNIQUE CHECK (symbol ~ '^[A-Z]{3}/[A-Z]{3}$'),
    base                    CHAR(3) NOT NULL,
    quote                   CHAR(3) NOT NULL,
    pip_size                DOUBLE PRECISION NOT NULL CHECK (pip_size > 0),
    enabled                 BOOLEAN NOT NULL DEFAULT TRUE,
    spread_pips_assumption  DOUBLE PRECISION NOT NULL DEFAULT 1.0 CHECK (spread_pips_assumption >= 0),
    added_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE candles (
    pair_id     INTEGER NOT NULL REFERENCES currency_pairs(id) ON DELETE CASCADE,
    timeframe   TEXT NOT NULL CHECK (timeframe IN ('1m','5m','15m','30m','1h','4h','1d','1w')),
    ts          TIMESTAMPTZ NOT NULL,
    open        DOUBLE PRECISION NOT NULL,
    high        DOUBLE PRECISION NOT NULL,
    low         DOUBLE PRECISION NOT NULL,
    close       DOUBLE PRECISION NOT NULL,
    volume      DOUBLE PRECISION,
    volume_type TEXT NOT NULL DEFAULT 'none',
    price_type  TEXT NOT NULL DEFAULT 'mid',
    provider    TEXT NOT NULL,
    ingested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (pair_id, timeframe, ts),
    CHECK (high >= low AND high >= open AND high >= close AND low <= open AND low <= close AND low > 0)
);

CREATE TABLE quotes (
    pair_id      INTEGER PRIMARY KEY REFERENCES currency_pairs(id) ON DELETE CASCADE,
    bid          DOUBLE PRECISION,
    ask          DOUBLE PRECISION,
    last         DOUBLE PRECISION,
    spread_pips  DOUBLE PRECISION,
    quote_ts     TIMESTAMPTZ NOT NULL,
    provider     TEXT NOT NULL,
    price_mode   TEXT NOT NULL DEFAULT 'unknown',
    fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE data_quality_reports (
    id                      BIGSERIAL PRIMARY KEY,
    pair_id                 INTEGER NOT NULL REFERENCES currency_pairs(id) ON DELETE CASCADE,
    timeframe               TEXT NOT NULL,
    checked_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    provider                TEXT,
    rows_received           INTEGER NOT NULL DEFAULT 0,
    rows_stored             INTEGER NOT NULL DEFAULT 0,
    duplicates_removed      INTEGER NOT NULL DEFAULT 0,
    invalid_rows            INTEGER NOT NULL DEFAULT 0,
    missing_candles         INTEGER NOT NULL DEFAULT 0,
    gaps                    JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_candle_ts          TIMESTAMPTZ,
    freshness               TEXT,
    note                    TEXT
);
CREATE INDEX ix_dq_pair_tf ON data_quality_reports(pair_id, timeframe, checked_at DESC);

-- ------------------------------------------------------------ news & calendar
CREATE TABLE news_sources (
    id                   SERIAL PRIMARY KEY,
    name                 TEXT NOT NULL UNIQUE,
    url                  TEXT NOT NULL UNIQUE CHECK (url ~ '^https?://'),
    publisher            TEXT NOT NULL,
    region               TEXT,
    source_type          TEXT NOT NULL DEFAULT 'official' CHECK (source_type IN ('official','licensed','other')),
    currencies           TEXT[] NOT NULL DEFAULT '{}',
    enabled              BOOLEAN NOT NULL DEFAULT TRUE,
    last_fetched_at      TIMESTAMPTZ,
    last_status          TEXT,
    last_error           TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE news_items (
    id                  BIGSERIAL PRIMARY KEY,
    source_id           INTEGER REFERENCES news_sources(id) ON DELETE SET NULL,
    fingerprint         TEXT NOT NULL UNIQUE,
    title_key           TEXT NOT NULL,
    headline            TEXT NOT NULL,
    publisher           TEXT NOT NULL,
    url                 TEXT NOT NULL,
    published_at        TIMESTAMPTZ,
    fetched_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    summary             TEXT NOT NULL DEFAULT '',
    ai_summary          TEXT,
    currencies          TEXT[] NOT NULL DEFAULT '{}',
    category            TEXT NOT NULL DEFAULT 'other',
    nature              TEXT NOT NULL DEFAULT 'unknown',
    relevance           DOUBLE PRECISION NOT NULL DEFAULT 0,
    interpretation      JSONB NOT NULL DEFAULT '{}'::jsonb,
    confidence          TEXT NOT NULL DEFAULT 'low',
    uncertainty         TEXT NOT NULL DEFAULT '',
    historical_context  TEXT,
    timestamp_note      TEXT,
    duplicate_count     INTEGER NOT NULL DEFAULT 0,
    alerted             BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX ix_news_published ON news_items(published_at DESC NULLS LAST);
CREATE INDEX ix_news_currencies ON news_items USING GIN (currencies);

CREATE TABLE economic_events (
    id                BIGSERIAL PRIMARY KEY,
    source            TEXT NOT NULL,
    source_event_id   TEXT,
    dedup_key         TEXT NOT NULL UNIQUE,
    event_name        TEXT NOT NULL,
    country           TEXT NOT NULL,
    currency          CHAR(3),
    scheduled_at      TIMESTAMPTZ NOT NULL,
    importance        SMALLINT NOT NULL CHECK (importance BETWEEN 1 AND 3),
    previous          TEXT,
    forecast          TEXT,
    actual            TEXT,
    unit              TEXT,
    source_url        TEXT,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    pre_alert_sent    BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX ix_events_time ON economic_events(scheduled_at);

-- ------------------------------------------------------------ research
CREATE TABLE strategies (
    slug        TEXT PRIMARY KEY,
    enabled     BOOLEAN NOT NULL DEFAULT TRUE,
    params      JSONB NOT NULL DEFAULT '{}'::jsonb,
    timeframes  TEXT[] NOT NULL DEFAULT '{}',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE research_snapshots (
    id                BIGSERIAL PRIMARY KEY,
    scan_id           UUID NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    pair              TEXT NOT NULL,
    direction         TEXT NOT NULL,
    score             DOUBLE PRECISION NOT NULL,
    confidence        TEXT NOT NULL,
    qualifies         BOOLEAN NOT NULL,
    payload           JSONB NOT NULL,
    explanation       TEXT,
    explanation_source TEXT
);
CREATE INDEX ix_research_scan ON research_snapshots(created_at DESC, score DESC);

CREATE TABLE scenarios (
    id           BIGSERIAL PRIMARY KEY,
    snapshot_id  BIGINT NOT NULL REFERENCES research_snapshots(id) ON DELETE CASCADE,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    pair         TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('bullish','bearish','neutral')),
    payload      JSONB NOT NULL
);

CREATE TABLE backtest_runs (
    id             BIGSERIAL PRIMARY KEY,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by     BIGINT REFERENCES users(id) ON DELETE SET NULL,
    status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
    mode           TEXT NOT NULL DEFAULT 'train_test' CHECK (mode IN ('full','train_test','walk_forward')),
    strategy_slug  TEXT NOT NULL,
    pair           TEXT NOT NULL,
    timeframe      TEXT NOT NULL,
    params         JSONB NOT NULL DEFAULT '{}'::jsonb,
    config         JSONB NOT NULL DEFAULT '{}'::jsonb,
    metrics        JSONB,
    oos_metrics    JSONB,
    folds          JSONB,
    equity_curve   JSONB,
    data_from      TIMESTAMPTZ,
    data_to        TIMESTAMPTZ,
    data_provider  TEXT,
    error          TEXT,
    started_at     TIMESTAMPTZ,
    finished_at    TIMESTAMPTZ
);
CREATE INDEX ix_bt_lookup ON backtest_runs(strategy_slug, pair, timeframe, finished_at DESC);

CREATE TABLE backtest_trades (
    id           BIGSERIAL PRIMARY KEY,
    run_id       BIGINT NOT NULL REFERENCES backtest_runs(id) ON DELETE CASCADE,
    sample       TEXT NOT NULL,
    direction    TEXT NOT NULL,
    entry_ts     TIMESTAMPTZ NOT NULL,
    entry_price  DOUBLE PRECISION NOT NULL,
    stop         DOUBLE PRECISION,
    target       DOUBLE PRECISION,
    exit_ts      TIMESTAMPTZ,
    exit_price   DOUBLE PRECISION,
    exit_reason  TEXT,
    pips         DOUBLE PRECISION,
    r_multiple   DOUBLE PRECISION,
    bars_held    INTEGER
);
CREATE INDEX ix_bt_trades_run ON backtest_trades(run_id);

-- ------------------------------------------------------------ virtual portfolio (simulated funds only)
CREATE TABLE paper_accounts (
    id                SERIAL PRIMARY KEY,
    name              TEXT NOT NULL UNIQUE,
    base_currency     CHAR(3) NOT NULL DEFAULT 'USD',
    starting_balance  DOUBLE PRECISION NOT NULL CHECK (starting_balance > 0),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE paper_positions (
    id            BIGSERIAL PRIMARY KEY,
    account_id    INTEGER NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    pair          TEXT NOT NULL,
    direction     TEXT NOT NULL CHECK (direction IN ('long','short')),
    units         DOUBLE PRECISION NOT NULL CHECK (units > 0),
    entry_price   DOUBLE PRECISION NOT NULL,
    opened_at     TIMESTAMPTZ NOT NULL,
    stop          DOUBLE PRECISION,
    target        DOUBLE PRECISION,
    strategy_slug TEXT,
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    exit_price    DOUBLE PRECISION,
    closed_at     TIMESTAMPTZ,
    exit_reason   TEXT,
    pnl           DOUBLE PRECISION,
    created_by    BIGINT REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE paper_transactions (
    id           BIGSERIAL PRIMARY KEY,
    account_id   INTEGER NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    ts           TIMESTAMPTZ NOT NULL DEFAULT now(),
    type         TEXT NOT NULL,
    position_id  BIGINT REFERENCES paper_positions(id) ON DELETE SET NULL,
    details      JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE paper_equity (
    account_id  INTEGER NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    ts          TIMESTAMPTZ NOT NULL,
    equity      DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (account_id, ts)
);

-- ------------------------------------------------------------ alerts & reports
CREATE TABLE alert_rules (
    category          TEXT PRIMARY KEY,
    enabled           BOOLEAN NOT NULL DEFAULT TRUE,
    cooldown_minutes  INTEGER NOT NULL DEFAULT 60 CHECK (cooldown_minutes >= 0),
    threshold         JSONB NOT NULL DEFAULT '{}'::jsonb,
    recipients        TEXT[] NOT NULL DEFAULT '{}',
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE notifications (
    id          BIGSERIAL PRIMARY KEY,
    category    TEXT NOT NULL,
    dedup_key   TEXT NOT NULL,
    subject     TEXT NOT NULL,
    body_html   TEXT NOT NULL,
    body_text   TEXT NOT NULL,
    recipients  TEXT[] NOT NULL DEFAULT '{}',
    status      TEXT NOT NULL CHECK (status IN ('queued','sent','failed','suppressed')),
    reason      TEXT,
    error       TEXT,
    attempts    INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at     TIMESTAMPTZ
);
CREATE INDEX ix_notif_dedup ON notifications(dedup_key, created_at DESC);
CREATE INDEX ix_notif_sent ON notifications(sent_at DESC) WHERE status = 'sent';

CREATE TABLE reports (
    id            BIGSERIAL PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('daily','weekly')),
    period_start  TIMESTAMPTZ NOT NULL,
    period_end    TIMESTAMPTZ NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    subject       TEXT NOT NULL,
    payload       JSONB NOT NULL,
    html          TEXT NOT NULL,
    UNIQUE (kind, period_start)
);

-- ------------------------------------------------------------ operations
CREATE TABLE job_schedules (
    name              TEXT PRIMARY KEY,
    task              TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    interval_seconds  INTEGER NOT NULL CHECK (interval_seconds >= 30),
    enabled           BOOLEAN NOT NULL DEFAULT TRUE,
    is_analysis       BOOLEAN NOT NULL DEFAULT TRUE,   -- paused by the global "pause analysis" switch
    next_run_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_enqueued_at  TIMESTAMPTZ,
    last_status       TEXT,
    last_finished_at  TIMESTAMPTZ
);

CREATE TABLE job_runs (
    id           BIGSERIAL PRIMARY KEY,
    job_name     TEXT NOT NULL,
    task_id      TEXT,
    started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at  TIMESTAMPTZ,
    status       TEXT NOT NULL CHECK (status IN ('running','ok','partial','failed','skipped_overlap','skipped_paused')),
    error        TEXT,
    details      JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX ix_job_runs ON job_runs(job_name, started_at DESC);

CREATE TABLE agent_heartbeats (
    agent      TEXT PRIMARY KEY,
    last_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
    status     TEXT NOT NULL DEFAULT 'ok',
    details    JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE system_events (
    id         BIGSERIAL PRIMARY KEY,
    ts         TIMESTAMPTZ NOT NULL DEFAULT now(),
    level      TEXT NOT NULL CHECK (level IN ('DEBUG','INFO','WARNING','ERROR','CRITICAL')),
    component  TEXT NOT NULL,
    message    TEXT NOT NULL,
    details    JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX ix_sysevents_ts ON system_events(ts DESC);
