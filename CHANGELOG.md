# Changelog

## 1.1 — BUY / SELL / WAIT research alert engine (database revision 0003)

Research-only, as before: no broker or order-execution code was added, and the build guard
(`tests/core/test_research_only.py`) still passes. Nothing existing was removed; the 204 tests from 1.0 pass
unchanged alongside 81 new ones (285 total).

### New files

| File | Purpose |
|---|---|
| `marketmind/core/signals.py` | The engine: 12 configurable evidence factors, BUY/SELL/WAIT classification, confidence breakdown, plain-English explanation, hold rules, fingerprint/change detection, owed-email state machine, dashboard board |
| `marketmind/core/signal_email.py` | Email subject + HTML/text rendering with all 18 required fields |
| `marketmind/db/signal_sql.py` | SQL for signal storage, history filters, release alerts, data-reliability check |
| `marketmind/agents/signals.py` | Signal Classification Agent (#12) and PostgreSQL-backed store |
| `migrations/sql/0003_signals.sql`, `migrations/versions/0003_signals.py` | `research_signals` table, `economic_events.result_alert_sent`, alert rules `research_signal` and `economic_release`, job `signal_scan`, settings `signal_config` and `signal_timeframes` |
| `docs/SIGNALS.md` | How classification, confidence, hold rules, emails and configuration work |
| `tests/core/test_signals.py` | 37 tests: BUY, SELL, WAIT, conflicting indicators, stale data, news impact, event warnings, single-indicator guard, hold rules, duplicate prevention, retry and crash recovery, email content |
| `tests/test_signals_postgres.py` | 10 tests running the real SQL and migration on PostgreSQL |
| `tests/test_signal_agent_wiring.py` | 11 tests running the real agent code against in-memory fakes |
| `tests/test_dashboard_signals.py`, `tests/web/run_dashboard.js` | 6 tests executing the new dashboard page in Node |

### Modified files

| File | Change |
|---|---|
| `marketmind/core/alerts.py` | Two new alert categories: `research_signal`, `economic_release` |
| `marketmind/core/news.py` | `alert_topic()` labels for alert subjects (Federal Reserve / Bank of England / UK / high-impact) |
| `marketmind/core/reports.py` | Daily/weekly report gains a "BUY / SELL / WAIT research signals" section |
| `marketmind/agents/notify.py` | Per-email results returned (needed for retries); subject prefix is now `[MARKETMIND AI]` |
| `marketmind/agents/intel.py` | Labelled news alert subjects; optional `priority_min_relevance`; economic release (actual value) alerts with retry |
| `marketmind/agents/ops.py` | "Market data unreliable" detection + email and recovery email; signal agent heartbeat; signals in report data |
| `marketmind/db/repo.py` | Signal storage/query functions (appended; existing functions untouched) |
| `marketmind/worker/jobs.py` | Registers the `signal_scan` job |
| `marketmind/api/routers/data.py` | `GET /api/signals`, `/api/signals/board`, `/api/signals/{id}` |
| `marketmind/api/routers/actions.py` | `POST /api/signals/run`; validated settings `signal_config`, `signal_timeframes`; test-email subject prefix |
| `marketmind/web/static/app.js`, `app.css` | New page "BUY / SELL Research Signals" (board, filters, history, details, admin rules); signals card on Overview |
| `scripts/smoke_test.py` | Adds a live signal-scan check |
| `tests/test_sql_statements.py` | Applies every migration before checking statements (now 130 statements) |
| `README.md`, `ARCHITECTURE.md`, `docs/TROUBLESHOOTING.md` | Documentation |

### Behaviour changes to be aware of

* All email subjects now start with `[MARKETMIND AI]` (was `[MarketMind]`).
* The health status shown on the dashboard also turns "degraded" when market data is unreliable.
* Upgrade: `docker compose up -d --build` — the existing `migrate` step applies revision 0003.

### Not verified in the build sandbox

The running web service, Celery worker, Docker stack, live provider calls and real Gmail delivery (packages could
not be installed and no credentials were available). Run `docker compose exec worker python scripts/smoke_test.py --email`
after deploying.
