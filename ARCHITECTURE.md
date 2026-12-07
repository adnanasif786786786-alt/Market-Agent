# MARKETMIND AI — Architecture & Development Plan

> **Operating mode: RESEARCH-ONLY.** MarketMind has no order-execution code path. No module talks to a
> broker's order, trade or position endpoints, and an automated test (`tests/core/test_research_only.py`)
> fails the build if such code appears.

## 1. System overview

```
                         ┌───────────────────────────── Nginx (HTTPS, gzip, rate-limit) ─────────────────────────────┐
                         │                                                                                             │
 Browser (SPA) ──────────┤  FastAPI  "api" container                                                                   │
                         │   • REST API (/api/*), auth, RBAC, CSRF, audit                                              │
                         │   • serves dashboard static files                                                           │
                         │   • watchdog loop: emails "Server Failure" if worker heartbeats stop                         │
                         └──────────────┬──────────────────────────────────────┬────────────────────────────────────────┘
                                        │ SQL                                  │ enqueue (backtests, manual runs)
                                ┌───────▼────────┐                      ┌──────▼──────┐
                                │  PostgreSQL    │◄─────────────────────┤   Redis     │ broker, rate-limit counters,
                                │  (all state)   │                      └──────▲──────┘ alert throttles
                                └───────▲────────┘                             │
                                        │                                      │
               ┌────────────────────────┴───────────────┐            ┌─────────┴──────────┐
               │ Celery "worker" (N replicas)           │◄───────────┤ Celery "beat" (1)  │ fires `dispatch_due_jobs`
               │  runs agents; one job at a time per    │            │ every 30 s only     │ every 30 s; the real
               │  job name (Postgres advisory locks)    │            └────────────────────┘ schedule lives in Postgres
               └────────────────────────┬───────────────┘
                                        │ HTTPS (read-only)
     ┌──────────────────┬───────────────┼──────────────────┬─────────────────────┬──────────────────────┐
  Twelve Data      OANDA v20        CSV import        Central-bank /        Trading Economics /     SMTP (Gmail app
  (candles,quotes) (candles,        (HistData,        statistics RSS        FMP calendar            password) or
                   bid/ask) GET-only Dukascopy)        feeds                                          Gmail API
```

**Design rule:** every number shown to a user (indicator, statistic, price, R:R) comes from deterministic
code in `marketmind/core`. AI providers (optional: Ollama, OpenAI-compatible, Anthropic) only write prose
summaries/explanations, and an output guard rejects AI text that introduces numbers not present in the facts
it was given. With no AI provider configured, deterministic template text is used and everything still works.

## 2. Folder structure

```
marketmind/
├── marketmind/
│   ├── config.py                 env-driven settings (no secrets in code)
│   ├── logging_setup.py          JSON structured logs + secret redaction filter
│   ├── core/                     PURE analytics — no I/O, fully unit-tested
│   │   ├── timeframes.py  sessions.py  candles.py      data model, FX sessions (DST-aware), validation
│   │   ├── indicators.py  price_action.py              SMA…Supertrend, swings, S/R, structure, patterns
│   │   ├── strategies/ (base.py, library.py)           14 documented strategies, registry, look-ahead guard
│   │   ├── backtest.py                                 next-bar execution, spread/slippage/commission, walk-forward
│   │   ├── mtf.py  ranking.py  scenarios.py            multi-timeframe, transparent ranking, hypothetical scenarios
│   │   ├── news.py  rss.py  econ_calendar.py           normalisation, dedup, currency tagging, interpretation
│   │   ├── portfolio.py  alerts.py  reports.py         virtual portfolio, alert gate, report builders
│   │   ├── ai_guard.py  retry.py  security.py          AI numeric guard, backoff/circuit breaker, hashing/crypto
│   ├── providers/                adapters behind interfaces (market data, news, calendar, email, AI)
│   ├── db/                       SQLAlchemy models, session, repositories, seed
│   ├── agents/                   11 logical agents (structured in/out) that combine core + providers + db
│   ├── worker/                   Celery app, DB-driven scheduler/dispatcher, task wrappers
│   ├── api/                      FastAPI app, security middleware, routers
│   └── web/static/               dashboard SPA (HTML/CSS/vanilla JS, no build step)
├── migrations/                   Alembic env + versions; schema in migrations/sql/*.sql
├── tests/                        pytest suite (core + research-only guard + SQL schema test)
├── docs/                         DEPLOYMENT, PROVIDERS, BACKUP, TROUBLESHOOTING
├── nginx/  scripts/              reverse proxy config; backup/restore scripts
├── Dockerfile  docker-compose.yml  requirements.txt  .env.example  README.md
```

## 3. Agents (logical responsibilities, structured I/O)

| # | Agent | Input | Output (persisted) |
|---|-------|-------|--------------------|
| 1 | Market Data | enabled pairs, timeframes, provider | validated candles, latest quotes, data-quality reports |
| 2 | News Intelligence | enabled news sources | deduplicated `news_items` with currencies, nature, relevance, bias, uncertainty |
| 3 | Economic Calendar | date window, provider | upserted `economic_events`; pre-event alerts |
| 4 | Technical Analysis | pair, timeframe, indicator settings | indicator snapshot (latest values + series on demand) |
| 5 | Strategy Research | pair, timeframes, enabled strategies | active signals per strategy on the latest closed bar |
| 6 | Multi-Timeframe | pair, D1/H4/H1/M15 candles | per-timeframe bias, agreement score, explicit conflicts |
| 7 | Backtesting | strategy, pair, timeframe, costs, split/walk-forward | `backtest_runs` + `backtest_trades` (IS and OOS separated) |
| 8 | Risk Analysis | pair, events, volatility | event-risk and volatility-regime scores; scenario invalidation levels |
| 9 | Report Generation | period | daily/weekly report payload + HTML |
| 10 | Email Notification | notification candidates | gated (dedup, cooldown, hourly cap) emails + `notifications` log |
| 11 | System Health | heartbeats, job runs, provider status, candle freshness | health summary; failure/recovery and "market data unreliable" alerts |
| 12 | Signal Classification | enabled pairs, signal timeframes, signal rules | `research_signals` rows on change only; BUY / SELL / WAIT emails (see docs/SIGNALS.md) |

Each agent is a class with `run(inp: <Agent>Input) -> <Agent>Output` (Pydantic models) — see `marketmind/agents/`.

## 4. Database schema (PostgreSQL)

Defined in `migrations/sql/0001_initial.sql` (applied by Alembic revision `0001`), seed data in `0002_seed.sql`.

* **Auth & admin:** `users`, `sessions`, `audit_logs`, `settings`, `provider_credentials` (Fernet-encrypted)
* **Market:** `currency_pairs`, `candles` (PK pair/timeframe/ts), `quotes`, `data_quality_reports`
* **News & calendar:** `news_sources`, `news_items` (unique fingerprint), `economic_events` (unique dedup key)
* **Research:** `strategies`, `research_snapshots`, `scenarios`, `backtest_runs`, `backtest_trades`,
  `research_signals` (revision 0003: one current BUY/SELL/WAIT row per pair and timeframe, plus change history)
* **Virtual portfolio:** `paper_accounts`, `paper_positions`, `paper_transactions`
* **Alerts & reports:** `alert_rules`, `notifications`, `reports`
* **Operations:** `job_schedules`, `job_runs`, `agent_heartbeats`, `system_events`

## 5. Background processing — surviving restarts, no duplicates

1. **Schedule lives in Postgres** (`job_schedules`: interval, `next_run_at`, enabled, paused). Admins change scan
   frequency from the dashboard; nothing is lost on restart.
2. **Celery beat** only fires `dispatch_due_jobs` every 30 s. The dispatcher claims due rows with
   `SELECT … FOR UPDATE SKIP LOCKED` and advances `next_run_at` in the same transaction, so two dispatchers can
   never enqueue the same run.
3. **Execution lock:** each job runs under `pg_try_advisory_lock(hashtext(job_name))`. If a previous run is still
   going, the new one exits as `skipped_overlap`. Locks release automatically if a worker dies.
4. **Delivery:** `acks_late=True`, `task_reject_on_worker_lost=True`, `prefetch_multiplier=1` → a crash re-queues
   the task instead of losing it. Every run is recorded in `job_runs`.
5. **Rate limits:** shared Redis fixed-window counters per provider; `429`/5xx retried with exponential backoff and
   jitter; a circuit breaker stops hammering a failing provider and raises a **Data Feed Failure** alert; its
   recovery raises a **System Recovery** alert.
6. **Watchdog:** agents write heartbeats; the API container checks them every minute and emails a **Server
   Failure** alert if the scheduler/worker stops. For whole-host outages, configure an external dead-man's switch
   (`HEALTHCHECK_PING_URL`, e.g. healthchecks.io) which the worker pings each cycle.

## 6. Provider interfaces

```python
class MarketDataProvider:           # providers/base.py
    capabilities: ProviderCapabilities   # timeframes, bid/ask?, volume type, realtime/delayed, history limits
    def get_candles(pair, timeframe, start, end) -> CandleBatch
    def get_quotes(pairs) -> list[Quote]
class NewsProvider:     def fetch(source) -> list[RawNewsItem]
class CalendarProvider: def fetch(start, end) -> list[EconEvent]
class EmailSender:      def send(to, subject, html, text) -> None
class AIProvider:       def complete(system, prompt) -> str
```

Unsupported timeframes are declared in `capabilities`; the Market Data agent skips them and records why.
Implemented adapters: Twelve Data, OANDA v20 (GET-only), CSV import (HistData / Dukascopy / generic),
RSS/Atom, Trading Economics, Financial Modeling Prep, SMTP, Gmail API, Ollama, OpenAI-compatible, Anthropic.

## 7. REST API (summary — full list in README)

`/health`, `/ready`, `/api/auth/*`, `/api/overview`, `/api/market/*`, `/api/news*`, `/api/calendar`,
`/api/technical/{pair}`, `/api/strategies`, `/api/research/*`, `/api/scenarios`, `/api/backtests*`,
`/api/portfolio*`, `/api/alerts/*`, `/api/reports*`, `/api/providers`, `/api/system/*`, `/api/admin/*`.
Roles: `viewer` (read), `analyst` (run research/backtests, virtual portfolio), `admin` (everything + config).

## 8. Testing strategy

* **Unit (pure core):** indicator values against published reference calculations; OHLC validation, dedup, gap
  detection incl. weekends; session/DST handling; news dedup/tagging; calendar parsing; alert gating; portfolio
  P&L incl. currency conversion; AI numeric guard.
* **Look-ahead tests:** every indicator and every strategy is recomputed on truncated history and must produce
  identical values for past bars. The backtester fills at the *next* bar's open only.
* **Backtest correctness:** hand-constructed price paths with known stop/target outcomes and known costs.
* **Research-only guard:** scans source for order/trade/position endpoints or execution verbs.
* **Schema test:** applies the SQL migrations to a real PostgreSQL and exercises dispatcher claim + advisory
  locks (`tests/test_schema_postgres.py`, skipped if no Postgres binary available).
* **Integration (needs running stack + credentials):** `scripts/smoke_test.py` hits a configured provider, sends a
  test email, and runs one full cycle — this is acceptance tests 1, 10 and 12, which need *your* keys.

## 9. Delivery phases

1. Core analytics + tests  2. Providers  3. Schema/migrations  4. Agents + worker  5. API + security
6. Dashboard  7. Docker/deployment/docs  8. Smoke test against live providers with real credentials.

## 10. BUY / SELL / WAIT signal engine (added in revision 0003)

```
signal_scan job (existing scheduler, advisory lock)
  └─ SignalScanAgent                      agents/signals.py  — thin glue
       ├─ stored candles ─► technical_snapshot()   ┐
       ├─ multi_timeframe(), strategy_stance()     │ core/signals.py — pure, deterministic, unit-tested
       ├─ news + calendar + backtest statistics    │
       ├─ classify()  → BUY / SELL / WAIT, 12 factors, confidence breakdown, explanation
       ├─ process_signal()  → insert only when the fingerprint changes (else touch)
       └─ deliver_pending() → render_signal_email() → existing alert gate → Gmail
```

Reused unchanged: indicators, price action, MTF engine, strategy library, scenario builder, news/calendar storage,
alert gate, email senders, scheduler, locks. New: `core/signals.py`, `core/signal_email.py`, `db/signal_sql.py`,
`agents/signals.py`, migration 0003, three API endpoints, one dashboard page.
