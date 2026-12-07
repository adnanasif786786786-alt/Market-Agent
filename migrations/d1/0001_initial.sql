-- MarketMind AI — initial schema for Cloudflare D1 (SQLite).
-- Research-only: no table stores a broker order.
--
-- Conventions (differences from the PostgreSQL original are deliberate and documented):
--   * timestamps are TEXT, ISO-8601 UTC with milliseconds and a trailing Z, so that string
--     comparison is also chronological comparison and the value round-trips through
--     JavaScript's Date#toISOString() unchanged.
--   * what was jsonb is TEXT holding JSON, guarded by json_valid().
--   * what was text[] is TEXT holding a JSON array.
--   * booleans are INTEGER 0/1.

CREATE TABLE users (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    email           TEXT NOT NULL UNIQUE CHECK (instr(email, '@') > 1),
    password_hash   TEXT NOT NULL,
    role            TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'analyst', 'admin')),
    is_active       INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    failed_logins   INTEGER NOT NULL DEFAULT 0,
    locked_until    TEXT,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_login_at   TEXT
);

CREATE TABLE sessions (
    token_hash      TEXT PRIMARY KEY,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token      TEXT NOT NULL,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at      TEXT NOT NULL,
    last_seen_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ip              TEXT,
    user_agent      TEXT,
    revoked         INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
);
CREATE INDEX ix_sessions_user ON sessions(user_id);
CREATE INDEX ix_sessions_expiry ON sessions(expires_at);

CREATE TABLE audit_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action      TEXT NOT NULL,
    target      TEXT,
    details     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details)),
    ip          TEXT
);
CREATE INDEX ix_audit_ts ON audit_logs(ts DESC);

CREATE TABLE settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL CHECK (json_valid(value)),
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE provider_credentials (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    provider        TEXT NOT NULL,
    name            TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
    UNIQUE (provider, name)
);

CREATE TABLE provider_status (
    provider             TEXT PRIMARY KEY,
    kind                 TEXT NOT NULL,              -- market_data | news | calendar | email | ai
    last_success_at      TEXT,
    last_error_at        TEXT,
    last_error           TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    circuit_open_until   TEXT,
    capabilities         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(capabilities))
);

-- ------------------------------------------------------------ market data
CREATE TABLE currency_pairs (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol                  TEXT NOT NULL UNIQUE
                            CHECK (length(symbol) = 7 AND substr(symbol, 4, 1) = '/' AND symbol = upper(symbol)),
    base                    TEXT NOT NULL CHECK (length(base) = 3),
    quote                   TEXT NOT NULL CHECK (length(quote) = 3),
    pip_size                REAL NOT NULL CHECK (pip_size > 0),
    enabled                 INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    spread_pips_assumption  REAL NOT NULL DEFAULT 1.0 CHECK (spread_pips_assumption >= 0),
    added_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE candles (
    pair_id     INTEGER NOT NULL REFERENCES currency_pairs(id) ON DELETE CASCADE,
    timeframe   TEXT NOT NULL CHECK (timeframe IN ('1m','5m','15m','30m','1h','4h','1d','1w')),
    ts          TEXT NOT NULL,
    open        REAL NOT NULL,
    high        REAL NOT NULL,
    low         REAL NOT NULL,
    close       REAL NOT NULL,
    volume      REAL,
    volume_type TEXT NOT NULL DEFAULT 'none',
    price_type  TEXT NOT NULL DEFAULT 'mid',
    provider    TEXT NOT NULL,
    ingested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (pair_id, timeframe, ts),
    CHECK (high >= low AND high >= open AND high >= close AND low <= open AND low <= close AND low > 0)
);

CREATE TABLE quotes (
    pair_id      INTEGER PRIMARY KEY REFERENCES currency_pairs(id) ON DELETE CASCADE,
    bid          REAL,
    ask          REAL,
    last         REAL,
    spread_pips  REAL,
    quote_ts     TEXT NOT NULL,
    provider     TEXT NOT NULL,
    price_mode   TEXT NOT NULL DEFAULT 'unknown',
    fetched_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE data_quality_reports (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    pair_id                 INTEGER NOT NULL REFERENCES currency_pairs(id) ON DELETE CASCADE,
    timeframe               TEXT NOT NULL,
    checked_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    provider                TEXT,
    rows_received           INTEGER NOT NULL DEFAULT 0,
    rows_stored             INTEGER NOT NULL DEFAULT 0,
    duplicates_removed      INTEGER NOT NULL DEFAULT 0,
    invalid_rows            INTEGER NOT NULL DEFAULT 0,
    missing_candles         INTEGER NOT NULL DEFAULT 0,
    gaps                    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(gaps)),
    last_candle_ts          TEXT,
    freshness               TEXT,
    note                    TEXT
);
CREATE INDEX ix_dq_pair_tf ON data_quality_reports(pair_id, timeframe, checked_at DESC);

-- ------------------------------------------------------------ news & calendar
CREATE TABLE news_sources (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    name                 TEXT NOT NULL UNIQUE,
    url                  TEXT NOT NULL UNIQUE CHECK (url LIKE 'http://%' OR url LIKE 'https://%'),
    publisher            TEXT NOT NULL,
    region               TEXT,
    source_type          TEXT NOT NULL DEFAULT 'official' CHECK (source_type IN ('official','licensed','other')),
    currencies           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(currencies)),
    enabled              INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    last_fetched_at      TEXT,
    last_status          TEXT,
    last_error           TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE news_items (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id           INTEGER REFERENCES news_sources(id) ON DELETE SET NULL,
    fingerprint         TEXT NOT NULL UNIQUE,
    title_key           TEXT NOT NULL,
    headline            TEXT NOT NULL,
    publisher           TEXT NOT NULL,
    url                 TEXT NOT NULL,
    published_at        TEXT,
    fetched_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    summary             TEXT NOT NULL DEFAULT '',
    ai_summary          TEXT,
    currencies          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(currencies)),
    category            TEXT NOT NULL DEFAULT 'other',
    nature              TEXT NOT NULL DEFAULT 'unknown',
    relevance           REAL NOT NULL DEFAULT 0,
    interpretation      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(interpretation)),
    confidence          TEXT NOT NULL DEFAULT 'low',
    uncertainty         TEXT NOT NULL DEFAULT '',
    historical_context  TEXT,
    timestamp_note      TEXT,
    duplicate_count     INTEGER NOT NULL DEFAULT 0,
    alerted             INTEGER NOT NULL DEFAULT 0 CHECK (alerted IN (0, 1))
);
CREATE INDEX ix_news_published ON news_items(published_at DESC);
CREATE INDEX ix_news_fetched ON news_items(fetched_at DESC);
CREATE INDEX ix_news_relevance ON news_items(relevance DESC);

CREATE TABLE economic_events (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    source            TEXT NOT NULL,
    source_event_id   TEXT,
    dedup_key         TEXT NOT NULL UNIQUE,
    event_name        TEXT NOT NULL,
    country           TEXT NOT NULL,
    currency          TEXT,
    scheduled_at      TEXT NOT NULL,
    importance        INTEGER NOT NULL CHECK (importance BETWEEN 1 AND 3),
    previous          TEXT,
    forecast          TEXT,
    actual            TEXT,
    unit              TEXT,
    source_url        TEXT,
    updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    pre_alert_sent    INTEGER NOT NULL DEFAULT 0 CHECK (pre_alert_sent IN (0, 1)),
    result_alert_sent INTEGER NOT NULL DEFAULT 0 CHECK (result_alert_sent IN (0, 1))
);
CREATE INDEX ix_events_time ON economic_events(scheduled_at);
CREATE INDEX ix_events_ccy_time ON economic_events(currency, scheduled_at);

-- ------------------------------------------------------------ research
CREATE TABLE strategies (
    slug        TEXT PRIMARY KEY,
    enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    params      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(params)),
    timeframes  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(timeframes)),
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE research_snapshots (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    scan_id            TEXT NOT NULL,
    created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    pair               TEXT NOT NULL,
    direction          TEXT NOT NULL,
    score              REAL NOT NULL,
    confidence         TEXT NOT NULL,
    qualifies          INTEGER NOT NULL CHECK (qualifies IN (0, 1)),
    payload            TEXT NOT NULL CHECK (json_valid(payload)),
    explanation        TEXT,
    explanation_source TEXT
);
CREATE INDEX ix_research_scan ON research_snapshots(created_at DESC, score DESC);
CREATE INDEX ix_research_scan_id ON research_snapshots(scan_id);

CREATE TABLE scenarios (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_id  INTEGER NOT NULL REFERENCES research_snapshots(id) ON DELETE CASCADE,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    pair         TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('bullish','bearish','neutral')),
    payload      TEXT NOT NULL CHECK (json_valid(payload))
);
CREATE INDEX ix_scenarios_snapshot ON scenarios(snapshot_id);

CREATE TABLE backtest_runs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
    mode           TEXT NOT NULL DEFAULT 'train_test' CHECK (mode IN ('full','train_test','walk_forward')),
    strategy_slug  TEXT NOT NULL,
    pair           TEXT NOT NULL,
    timeframe      TEXT NOT NULL,
    params         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(params)),
    config         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config)),
    metrics        TEXT,
    oos_metrics    TEXT,
    folds          TEXT,
    equity_curve   TEXT,
    data_from      TEXT,
    data_to        TEXT,
    data_provider  TEXT,
    error          TEXT,
    started_at     TEXT,
    finished_at    TEXT
);
CREATE INDEX ix_bt_lookup ON backtest_runs(strategy_slug, pair, timeframe, finished_at DESC);
CREATE INDEX ix_bt_status ON backtest_runs(status, id);

CREATE TABLE backtest_trades (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id       INTEGER NOT NULL REFERENCES backtest_runs(id) ON DELETE CASCADE,
    sample       TEXT NOT NULL,
    direction    TEXT NOT NULL,
    entry_ts     TEXT NOT NULL,
    entry_price  REAL NOT NULL,
    stop         REAL,
    target       REAL,
    exit_ts      TEXT,
    exit_price   REAL,
    exit_reason  TEXT,
    pips         REAL,
    r_multiple   REAL,
    bars_held    INTEGER
);
CREATE INDEX ix_bt_trades_run ON backtest_trades(run_id);

-- ------------------------------------------------------------ virtual portfolio (simulated funds only)
CREATE TABLE paper_accounts (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    name              TEXT NOT NULL UNIQUE,
    base_currency     TEXT NOT NULL DEFAULT 'USD' CHECK (length(base_currency) = 3),
    starting_balance  REAL NOT NULL CHECK (starting_balance > 0),
    created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE paper_positions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id    INTEGER NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    pair          TEXT NOT NULL,
    direction     TEXT NOT NULL CHECK (direction IN ('long','short')),
    units         REAL NOT NULL CHECK (units > 0),
    entry_price   REAL NOT NULL,
    opened_at     TEXT NOT NULL,
    stop          REAL,
    target        REAL,
    strategy_slug TEXT,
    status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
    exit_price    REAL,
    closed_at     TEXT,
    exit_reason   TEXT,
    pnl           REAL,
    created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX ix_paper_positions ON paper_positions(account_id, status);

CREATE TABLE paper_transactions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id   INTEGER NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    ts           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    type         TEXT NOT NULL,
    position_id  INTEGER REFERENCES paper_positions(id) ON DELETE SET NULL,
    details      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details))
);

CREATE TABLE paper_equity (
    account_id  INTEGER NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
    ts          TEXT NOT NULL,
    equity      REAL NOT NULL,
    PRIMARY KEY (account_id, ts)
);

-- ------------------------------------------------------------ alerts & reports
CREATE TABLE alert_rules (
    category          TEXT PRIMARY KEY,
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    cooldown_minutes  INTEGER NOT NULL DEFAULT 60 CHECK (cooldown_minutes >= 0),
    threshold         TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(threshold)),
    recipients        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(recipients)),
    updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE notifications (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    category    TEXT NOT NULL,
    dedup_key   TEXT NOT NULL,
    subject     TEXT NOT NULL,
    body_html   TEXT NOT NULL,
    body_text   TEXT NOT NULL,
    recipients  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(recipients)),
    status      TEXT NOT NULL CHECK (status IN ('queued','sent','failed','suppressed')),
    reason      TEXT,
    error       TEXT,
    attempts    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    sent_at     TEXT
);
CREATE INDEX ix_notif_dedup ON notifications(dedup_key, created_at DESC);
CREATE INDEX ix_notif_sent ON notifications(status, sent_at DESC);

CREATE TABLE reports (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    kind          TEXT NOT NULL CHECK (kind IN ('daily','weekly')),
    period_start  TEXT NOT NULL,
    period_end    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    subject       TEXT NOT NULL,
    payload       TEXT NOT NULL CHECK (json_valid(payload)),
    html          TEXT NOT NULL,
    UNIQUE (kind, period_start)
);

-- ------------------------------------------------------------ operations
CREATE TABLE job_schedules (
    name              TEXT PRIMARY KEY,
    task              TEXT NOT NULL,
    description       TEXT NOT NULL DEFAULT '',
    interval_seconds  INTEGER NOT NULL CHECK (interval_seconds >= 30),
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    is_analysis       INTEGER NOT NULL DEFAULT 1 CHECK (is_analysis IN (0, 1)),
    next_run_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_enqueued_at  TEXT,
    last_status       TEXT,
    last_finished_at  TEXT
);

-- Replaces PostgreSQL advisory locks: a lease row, taken for the duration of a run and
-- reclaimable after it expires, so a worker that dies never blocks a job forever.
CREATE TABLE job_locks (
    name        TEXT PRIMARY KEY,
    holder      TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at  TEXT NOT NULL
);

CREATE TABLE job_runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    job_name     TEXT NOT NULL,
    task_id      TEXT,
    started_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    finished_at  TEXT,
    status       TEXT NOT NULL CHECK (status IN ('running','ok','partial','failed','skipped_overlap','skipped_paused')),
    error        TEXT,
    details      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details))
);
CREATE INDEX ix_job_runs ON job_runs(job_name, started_at DESC);

CREATE TABLE agent_heartbeats (
    agent      TEXT PRIMARY KEY,
    last_seen  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    status     TEXT NOT NULL DEFAULT 'ok',
    details    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details))
);

CREATE TABLE system_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    level      TEXT NOT NULL CHECK (level IN ('DEBUG','INFO','WARNING','ERROR','CRITICAL')),
    component  TEXT NOT NULL,
    message    TEXT NOT NULL,
    details    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details))
);
CREATE INDEX ix_sysevents_ts ON system_events(ts DESC);
CREATE INDEX ix_sysevents_level ON system_events(level, id DESC);

-- ------------------------------------------------------------ BUY / SELL / WAIT research signals
-- Research labels only: nothing here represents a broker order, and no order is ever placed.
CREATE TABLE research_signals (
    id                       INTEGER PRIMARY KEY AUTOINCREMENT,
    pair                     TEXT NOT NULL CHECK (length(pair) = 7 AND substr(pair, 4, 1) = '/'),
    timeframe                TEXT NOT NULL CHECK (timeframe IN ('1m','5m','15m','30m','1h','4h','1d','1w')),
    classification           TEXT NOT NULL CHECK (classification IN ('BUY','SELL','WAIT')),
    previous_classification  TEXT CHECK (previous_classification IN ('BUY','SELL','WAIT')),
    change_type              TEXT NOT NULL CHECK (change_type IN ('initial','new_scenario','reversal','evidence_update','withdrawn')),
    confidence               REAL NOT NULL DEFAULT 0 CHECK (confidence BETWEEN 0 AND 100),
    fingerprint              TEXT NOT NULL,
    detected_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_confirmed_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    is_current               INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
    superseded_at            TEXT,
    observed_price           REAL,
    observed_at              TEXT,
    provider                 TEXT,
    freshness                TEXT,
    main_reason              TEXT NOT NULL DEFAULT '',
    explanation              TEXT NOT NULL DEFAULT '',
    payload                  TEXT NOT NULL CHECK (json_valid(payload)),
    latest                   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(latest)),
    notify_state             TEXT NOT NULL DEFAULT 'none' CHECK (notify_state IN ('none','pending','sent','failed','skipped')),
    notify_after             TEXT,
    notify_attempts          INTEGER NOT NULL DEFAULT 0,
    notified_at              TEXT,
    notify_note              TEXT,
    episode_notified         INTEGER NOT NULL DEFAULT 0 CHECK (episode_notified IN (0, 1))
);
-- exactly one current classification per pair and timeframe
CREATE UNIQUE INDEX ux_signals_current ON research_signals(pair, timeframe) WHERE is_current = 1;
CREATE INDEX ix_signals_detected ON research_signals(detected_at DESC);
CREATE INDEX ix_signals_filter ON research_signals(classification, pair, timeframe, detected_at DESC);
CREATE INDEX ix_signals_notify ON research_signals(is_current, notify_state);
