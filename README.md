# MarketMind AI — Autonomous Forex Market Intelligence & Research Agent

**Research-only.** MarketMind monitors FX markets, news and the economic calendar, computes indicators, evaluates
and backtests documented strategies, ranks research observations transparently, writes hypothetical
scenarios and emails alerts and reports. It has **no order-execution code path** — no broker order, trade or
position endpoint is called anywhere, and `tests/core/test_research_only.py` fails the build if one appears.
The virtual paper portfolio uses simulated funds only.

## Deployed on Cloudflare Workers

The application has been rebuilt on Cloudflare Workers (one Worker, D1, Queues, cron triggers,
server-rendered HTML, no SPA) and is live at **https://marketmind.adnanasif786786786.workers.dev**.
That stack is documented in **[docs/WORKERS.md](docs/WORKERS.md)**: what runs where, the commands,
the secrets, and the plan limits that shaped the deployment. The research rules, the strategies, the
backtester and the research-only guarantee are unchanged.

The Python/FastAPI/PostgreSQL service below is still in this repository and still runs under Docker;
the two do not share a database.

Architecture and design decisions: [ARCHITECTURE.md](ARCHITECTURE.md) · **BUY / SELL / WAIT research signals:
[docs/SIGNALS.md](docs/SIGNALS.md)** · Deployment: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) ·
Provider setup and limitations: [docs/PROVIDERS.md](docs/PROVIDERS.md) · Backups: [docs/BACKUP.md](docs/BACKUP.md) ·
Troubleshooting: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)

## Quick start (Docker, any VPS)

```bash
cp .env.example .env        # fill in POSTGRES_PASSWORD, DATABASE_URL, MARKETMIND_SECRETS_KEY, ADMIN_*, provider keys, SMTP
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"   # → MARKETMIND_SECRETS_KEY
docker compose up -d --build                 # db, redis, migrate, api, worker, beat
docker compose exec worker python scripts/smoke_test.py --email   # live acceptance checks with YOUR keys
```
Open `http://127.0.0.1:8000` (or your HTTPS domain once the `proxy` profile is configured) and sign in with
`ADMIN_EMAIL` / `ADMIN_INITIAL_PASSWORD`. Change the password under **Settings**.

First hours after start-up: quotes update every minute; candles sync incrementally; `history_backfill` pulls
up to `HISTORY_DAYS` of history in rate-limit-friendly chunks; `strategy_validation` builds out-of-sample
statistics daily. Research rankings become meaningful once ~250+ bars per timeframe are stored.

## What is implemented, and how it was verified

| Area | Status | Verification in this repo |
|---|---|---|
| Indicators: SMA, EMA, MACD, ADX(+DI/−DI), Supertrend, RSI, Stochastic, CCI, ROC, ATR, Bollinger, Keltner, OBV, relative volume | Implemented, configurable | Unit tests incl. Wilder RSI reference, and **look-ahead tests** (values unchanged when future bars are appended) |
| Price action: swings (confirmed, causal), S/R clustering, structure, breakouts, candlestick patterns, trend state | Implemented | Unit + causality tests |
| Strategy library (15 strategies incl. London/NY session, MTF, ATR squeeze), enable/disable/params | Implemented | Every strategy passes the causality guard; a deliberately leaky strategy is caught |
| Backtester: next-bar fills, spread/slippage/commission, stop-first ambiguity, gaps, train/test, walk-forward | Implemented | Hand-built price paths with exact expected fills, R-multiples and pips |
| Multi-timeframe analysis with explicit conflicts | Implemented | Unit tests (conflict detection) |
| Transparent ranking; refuses to manufacture setups | Implemented | Tests for stale data, event risk, MTF conflicts, too few strategies |
| Hypothetical scenarios (labelled simulated) | Implemented | Tests for ordering/labels/R:R |
| News: RSS/Atom (XXE-safe), dedup (URL + title similarity), currency tagging, rumor/opinion/official, cautious interpretation | Implemented | Unit tests |
| Economic calendar (Trading Economics, FMP), pre-event alerts | Implemented | Parser tests with documented response shapes |
| Market data: Twelve Data, OANDA v20 (GET only), CSV import (HistData/Dukascopy/generic) | Implemented | Adapter tests with mocked HTTP; **not called live from the build sandbox** |
| Data validation, dedup, gap detection (FX hours, DST), freshness, never fills gaps | Implemented | Unit tests |
| Alerts A–I with dedup, cooldown, hourly cap (system alerts exempt), SMTP/Gmail API | Implemented | Gate unit tests; sending requires your credentials (smoke test) |
| Daily/weekly reports | Implemented | Rendering/escaping test |
| Virtual paper portfolio (bid/ask fills, currency conversion, drawdown, CSV export) | Implemented | Unit tests (core) |
| PostgreSQL schema + migrations; DB-driven scheduler; `SKIP LOCKED` claim; advisory locks; pause switch | Implemented | **Run against real PostgreSQL 16**: migrations, constraints, concurrent dispatchers, overlap lock |
| All SQL embedded in the code | — | **Every statement is PREPAREd against the real schema** (`tests/test_sql_statements.py`) |
| FastAPI API, auth (scrypt), RBAC, CSRF, rate limiting, audit log, encrypted credentials | Implemented | Security primitives unit-tested; API layer syntax-checked only (see below) |
| **BUY / SELL / WAIT research signals** (12 configurable factors, confidence breakdown, plain-English explanation, hold rules) | Implemented | 37 unit tests: BUY, SELL, WAIT, conflicting indicators, stale data, news impact, event warnings, single-indicator guard |
| Signal alerts: change detection, duplicate prevention, retry after failures, all 18 email fields | Implemented | In-memory store/mailer flows + **real PostgreSQL** tests of the exact SQL (one current row per pair/timeframe, owed-email queue, job lock released when a worker dies) |
| Signal scan agent + labelled Fed / BoE / UK alerts, economic release alerts, "market data unreliable" email | Implemented | Real agent code run against in-memory fakes (11 tests); live sending needs your Gmail credentials |
| Dashboard (16 pages, responsive) | Implemented | New signals page **executed in Node** against engine output (6 tests); other pages syntax-checked; not browser-tested |
| Docker / compose / Nginx / backups | Provided | Not executed in the build sandbox (no Docker daemon) |

**Honest limits of the build environment:** the sandbox where this was written had no network access for
package installation and no Docker daemon, so FastAPI, SQLAlchemy, Celery and the Redis client could not be
installed and the running service was not exercised end-to-end. Everything pure-Python (all analytics) and
everything SQL was tested for real (285 tests, including the signal engine added later). Run `scripts/smoke_test.py` after deployment — that is where
acceptance tests 1, 2, 3, 4, 5, 10 and 12 are proven with your own provider keys and Gmail account.

## Acceptance tests → where they are covered

1. Real data from a configured provider — `smoke_test.py` (needs your key) · 2. Store history — schema test + smoke test ·
3. Monitor pairs — `market_quotes`/`market_candles` jobs · 4. Ingest + dedupe news — `test_news_calendar.py` + smoke ·
5. Track events — calendar parsers + smoke · 6. Indicators correct — `test_indicators.py` · 7. Evaluate strategies —
`test_strategies_backtest.py` · 8. Backtest without look-ahead — causality + next-bar-fill tests · 9. Transparent
reports — ranking/report tests · 10. Gmail — `smoke_test.py --email` · 11. Recover from failures — retry/circuit-breaker
tests, `acks_late`, advisory locks, provider failure → alert → recovery alert · 12. Persistent cloud service —
compose + docs · 13. System health — `/api/system/health`, watchdog · 14. No execution capability — `test_research_only.py`.

## Upgrading an existing deployment to the signal engine

```bash
git pull && docker compose up -d --build     # the migrate step applies revision 0003 automatically (no data is changed or removed)
docker compose exec worker python scripts/smoke_test.py
```
Revision 0003 adds the `research_signals` table, two alert rules, the `signal_scan` job and two settings. Email
subjects now use the prefix `[MARKETMIND AI]` everywhere (previously `[MarketMind]`) — update any mail filters.

## Running the tests

```bash
pip install -r requirements-dev.txt
pytest tests/core                               # analytics, providers (mocked), security, research-only guard
PGHOST=localhost PGPORT=5432 PGUSER=postgres pytest tests   # + real-PostgreSQL schema & SQL statement tests
```

## REST API (selected)

Auth: `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/change-password`.
Read (viewer): `/api/overview`, `/api/market/{status,quotes,data-quality}`, `/api/market/candles/{BASE}/{QUOTE}?tf=`,
`/api/market/pair/{BASE}/{QUOTE}`, `/api/news`, `/api/calendar`, `/api/technical/{BASE}/{QUOTE}`, `/api/strategies`,
`/api/research/latest`, `/api/research/{id}/scenarios`, `/api/signals`, `/api/signals/board`, `/api/signals/{id}`, `/api/backtests[/summary|/{id}|/{id}/trades]`, `/api/portfolio`,
`/api/portfolio/export.csv`, `/api/alerts/{rules,notifications}`, `/api/reports[/{id}]`, `/api/providers`,
`/api/system/{health,jobs}`. Analyst: `POST /api/research/run`, `POST /api/signals/run`, `POST /api/backtests`, `POST /api/portfolio/positions`,
`POST /api/portfolio/positions/{id}/close`. Admin: `/api/admin/*` (pairs, strategies, settings, pause/resume, jobs,
news sources, alert rules, test email, credentials, CSV import, users, logs, audit, reports/generate, causality check).
Interactive docs at `/api/docs`. Probes: `/health` (liveness), `/ready` (DB + Redis).

## Disclaimer

MarketMind AI distinguishes historical facts, current observations and hypothetical scenarios. It does not
predict markets, does not give financial advice and does not place trades. Past or simulated performance does
not indicate future results.
