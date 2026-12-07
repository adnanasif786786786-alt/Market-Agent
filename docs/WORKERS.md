# MarketMind AI on Cloudflare Workers

This is the deployed stack: one Worker, D1, Queues and cron triggers, with server-rendered HTML. The
Python/FastAPI/PostgreSQL service that the rest of the documentation describes is still in the
repository (`marketmind/`), unchanged; nothing in this document runs it.

Live: **https://marketmind.adnanasif786786786.workers.dev**

The 7 December 2026 audit of the gold pipeline, with its evidence and its open items, is in
[AUDIT-2026-12-07.md](AUDIT-2026-12-07.md).

## What runs where

| Concern | Python service | This Worker |
| --- | --- | --- |
| HTTP, jobs, schedules | uvicorn + Celery worker + Celery beat | one Worker: `fetch`, `queue`, `scheduled` in `src/index.ts` |
| Routing, validation | FastAPI + Pydantic | Hono 4 + zod 4 (`@hono/zod-validator`) on every body and query |
| Database | PostgreSQL + Alembic | D1 (SQLite) + numbered SQL in `migrations/d1/` |
| Queue / locks | Redis + Celery + advisory locks | Cloudflare Queues + a `job_locks` lease table |
| Rate limits | Redis counters | Cloudflare Rate Limiting bindings (`LOGIN_RL`, `API_RL`) |
| Pages | Jinja + a small SPA | TypeScript template functions in `src/web/`, no SPA framework |
| Numerics | pandas / NumPy | `src/lib/series.ts` (hand-rolled, dependency-free) |
| Timezones | `zoneinfo` | `Intl.DateTimeFormat` with IANA zones |
| Passwords | passlib PBKDF2 | Web Crypto PBKDF2-SHA256 |
| Credential encryption | Fernet | AES-256-GCM (`SecretBox`) |
| Email | smtplib | worker-mailer over `connect()`, or the Gmail API |
| Tests | pytest | Vitest in the real workerd runtime against a throwaway D1 |

Nothing about the research rules changed: the same twelve-factor BUY/SELL/WAIT engine, the same
fifteen strategies, the same event-driven backtester with next-bar fills and stop-first intrabar
resolution, the same transparent ranking, and **no order-execution path anywhere**.

## Layout

```
src/index.ts        the Worker: fetch | queue | scheduled, the admin bootstrap, the R2 dump
src/api/            security (sessions, CSRF, roles, rate limits), auth, read endpoints, actions
src/web/            layout.ts, components.ts, icons.ts and one module per group of pages
src/agents/         market, intel, research, signals, notify, ops — the same agents as the Python app
src/core/           indicators, strategies, backtest, signals, ranking, news, calendar, portfolio
src/db/             repo.ts over sql.ts; sql.ts documents every PostgreSQL → SQLite translation
src/jobs/           the job registry, the D1-driven dispatcher and the locked runner
src/providers/      Twelve Data, OANDA, RSS, Trading Economics, FMP, SMTP, Gmail, AI (optional)
public/             bp.css, app.css, m-<area>.css, app.js (plain ES5), the PWA manifest, sw.js, fonts
migrations/d1/      0001_initial.sql, 0002_seed.sql
tests/*.test.ts     indicators, backtest + look-ahead, signals, SQL against D1, HTTP end to end,
                    the sign-in widgets, and the research-only guard over the source itself
```

## Commands

```bash
npm install
npm run fonts            # copy the self-hosted fonts into public/fonts and write fonts.css
npm run typecheck        # tsc --noEmit, strict
npm test                 # vitest in workerd, D1 built from migrations/d1
npm run migrate:local    # wrangler d1 migrations apply marketmind-db --local
npm run dev              # wrangler dev (reads .dev.vars)
npm run migrate:remote   # apply the migrations to the real D1 database
npm run deploy           # fonts + wrangler deploy
npm run tail             # live logs
```

## Secrets

`wrangler secret put <NAME>`; the same names work in `.dev.vars` for local development (see
`.dev.vars.example`). Nothing is read from a file at runtime.

| Secret | Needed for |
| --- | --- |
| `MARKETMIND_SECRETS_KEY` | AES-GCM encryption of provider credentials stored in D1 (32 bytes, base64) |
| `MARKETMIND_SECRETS_KEY_PREVIOUS` | set only during a key rotation, so rows written under the old key can still be read |
| `ADMIN_EMAIL`, `ADMIN_INITIAL_PASSWORD` | the first administrator, created on the first request while the users table is empty |
| `TWELVEDATA_API_KEY` or `OANDA_API_TOKEN` + `OANDA_ACCOUNT_ID` | quotes and candles |
| `TRADINGECONOMICS_API_KEY` or `FMP_API_KEY` | the economic calendar *with released figures*; the default ForexFactory feed needs no key |
| `SMTP_USERNAME`, `SMTP_PASSWORD`, `ALERT_RECIPIENTS` | email alerts and reports |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | optional AI wording; the template explanation is used otherwise |
| `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY` | optional Turnstile on the sign-in form |
| `FIREBASE_PROJECT_ID` and/or `GOOGLE_CLIENT_ID` | optional Google sign-in |

A credential stored through **Data Providers** in the dashboard is encrypted in D1 and takes
precedence over the matching Worker secret. Stored values are never shown again and never logged.

### Rotating a secret

Most secrets are replaced in one step: `wrangler secret put <NAME>`, then `npx wrangler deploy`.
Two need more care.

**Gmail App Password.** Revoke the old password at
<https://myaccount.google.com/apppasswords>, create a new one, then
`wrangler secret put SMTP_PASSWORD`. Revoking first is deliberate: an App Password is a bearer
credential with no second factor, so the old one must stop working before anything else happens.
Confirm with **Send test email** in Admin, and check `notifications` for a `sent` row.

**The admin password.** Change it from the dashboard (Admin -> Users), which re-hashes it with
PBKDF2 in place. `ADMIN_INITIAL_PASSWORD` is read only while the `users` table is empty, so once the
first administrator exists the secret has no further use and should be deleted:
`wrangler secret delete ADMIN_INITIAL_PASSWORD`.

**`MARKETMIND_SECRETS_KEY`.** Replacing this key makes every row in `provider_credentials`
undecryptable, so the old key has to stay readable until the rows have been rewritten:

1. `npx wrangler secret put MARKETMIND_SECRETS_KEY_PREVIOUS` -> the **current** key.
2. `npx wrangler secret put MARKETMIND_SECRETS_KEY` -> the **new** key
   (generate one with `generateSecretsKey()`, or `openssl rand -base64 32`).
3. `npx wrangler deploy`.
4. `POST /api/admin/credentials/rekey` (admin session + CSRF header). It decrypts each row with the
   current key, falling back to the previous one, and rewrites it under the current key. The
   response is counts plus the provider and field name of anything it could not open — never a
   value. A row it cannot open is left untouched, so restoring the old key recovers it.
5. When `failed` is empty: `npx wrangler secret delete MARKETMIND_SECRETS_KEY_PREVIOUS`, then
   deploy again.

With no rows in `provider_credentials` (keys held as Worker secrets instead), steps 1, 4 and 5 are
unnecessary — but running step 4 anyway is free and confirms it.

## Scheduling

One cron (`* * * * *`) claims every job that is due in `job_schedules` and puts it on the
`marketmind-jobs` queue. The queue consumer runs it under a `job_locks` lease, so an overlapping
dispatch is skipped rather than run twice, and a run whose isolate dies releases its job after the
lease expires (fifteen minutes — the housekeeping job then marks the orphaned run failed).

The hourly and nightly schedules the Worker also understands (`0 * * * *`, `20 2 * * *`) are not
deployed: the Workers Free plan allows five cron triggers per account and the rest of this account's
are in use. Nothing is lost — the hourly and nightly work are job rows, and the nightly R2 dump runs
from the minute tick that matches its wall-clock minute.

## Plan limits that shaped this deployment

* **CPU time.** `limits.cpu_ms` is rejected on the Free plan, so the Worker runs with the default
  budget. Long backtests (walk-forward over years of 15-minute candles) can exceed it and come back
  as a failed run with an error in **System → Recent job runs**; a paid plan plus
  `"limits": { "cpu_ms": 300000 }` in `wrangler.jsonc` removes the ceiling.
* **PBKDF2 iterations.** workerd refuses counts above 100,000, so `PBKDF2_ITERATIONS` is 100,000 —
  the platform maximum. The count is stored inside each hash, so raising it later re-hashes
  gradually instead of invalidating anyone's password.
* **Cron triggers.** Five per account on the Free plan (see above).
* **R2.** Not enabled on this account, so the `BACKUPS` binding stays commented out in
  `wrangler.jsonc`. The nightly dump is written and tested; enable R2, create the
  `marketmind-backups` bucket, uncomment the binding and redeploy to turn it on. Until then the
  nightly tick records a warning in **System → System events** rather than failing.

## Gold, and this deployment's watchlist

Gold is a research instrument like any pair: `XAU/USD`, base `XAU`, quote `USD`, added by
`migrations/d1/0003_gold.sql`. Only its measurement differs, and that matters — a pip on gold is ten
cents (`src/core/timeframes.ts`, `METALS`) and the spread assumption is 3 pips (30 cents), so stops,
targets, R-multiples and backtest costs come out in the numbers a gold trader recognises. Silver
(`XAG/USD`) is defined the same way but not enabled.

This deployment watches **XAU/USD only**: the other fourteen pairs are in the catalogue with
`enabled = 0`, because a free Twelve Data key allows 800 requests a day and fifteen instruments would
exhaust it before noon. For the same reason `market_quotes` runs every five minutes and
`market_candles` every fifteen, rather than every minute. All three are ordinary configuration —
re-enable a pair under **Admin → Pairs** and change an interval under **System → Jobs**; with a paid
data plan the minute cadence is fine.

The calendar comes from the ForexFactory weekly feed by default (`CALENDAR_PROVIDER=forexfactory`),
which needs no key but carries no released figures; set a Trading Economics or FMP key for those.
Pair pages link out to the TradingView chart and the ForexFactory page for the instrument. Nothing is
read from either site: a saved TradingView layout needs that user's own session, and ForexFactory
publishes no feed for its market pages.

## Optional sign-in widgets

Both are off until configured, and each turns itself on only when complete.

* **Turnstile.** With `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` set, the sign-in page renders
  the widget and `POST /api/auth/login` verifies the token *before* it looks at the password, so
  posting to the endpoint directly is stopped at the same gate as the form. A Turnstile that cannot
  be reached is a failed check, never a pass.
* **Google sign-in.** With `FIREBASE_PROJECT_ID` (a Firebase ID token) or `GOOGLE_CLIENT_ID` (the
  "Sign in with Google" button's own token), `POST /api/auth/google` verifies the token against
  Google's published JWK set — signature, algorithm, key id, issuer, audience, expiry and
  `email_verified` — and then signs in the **existing** user with that address. There is no
  self-registration: who may read this dashboard stays an administrator's decision. The session,
  CSRF token and roles afterwards are the ordinary ones.

Each widget adds exactly its own origins to the policy and nothing else; `'unsafe-inline'` is never
added, because both widgets run from a file on their own origin. `tests/auth.test.ts` checks the
refusals and the two policies.

## Browser contract

Every page is a complete document built on the server. The only script is `/app.js`, plain ES5, bound
by delegation and driven by `data-` attributes, under this policy:

```
default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self';
connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'
```

No inline script, no inline style, no `on*` attribute, anywhere — `tests/http.test.ts` asserts it
against the rendered HTML. Icons are inline SVG paths named after Lucide's. Fonts are self-hosted
(`npm run fonts`). The app installs as a PWA; the service worker caches only the static shell and
never a page, because a cached dashboard could show a stale BUY label as though it were current.

## Report HTML

A report's email HTML keeps its inline styles — mail clients strip `<style>` — so it is served from
`/api/reports/:id` under its own much stricter policy and shown in a sandboxed iframe, rather than
relaxing the application CSP.

## Not ported

The stack this was rebuilt onto came from a different product (gym management). Four of its items
have no counterpart here and were deliberately left out: ZKTeco/ADMS device endpoints and the ZKBio
Zlink portal, WhatsApp delivery, S3 image storage for member and receipt photos, and the Noto
Nastaliq Urdu font. Everything else in that stack is in place.
