# Data providers — where to configure, what they provide, and their limits

Credentials can be set as environment variables (`.env`) **or** in the dashboard under *Data Providers*
(admin only, write-only, encrypted with `MARKETMIND_SECRETS_KEY`). A database value overrides the environment.
If a credential is missing, the affected agent records a `NotConfigured` message naming the exact variable,
the dashboard shows it, and **no simulated data is substituted**.

## Market data (`MARKET_DATA_PROVIDER`)

| | Twelve Data (`twelvedata`) | OANDA v20 (`oanda`) | CSV import |
|---|---|---|---|
| Key | `TWELVEDATA_API_KEY` | `OANDA_API_TOKEN`, `OANDA_ACCOUNT_ID` | none (admin upload) |
| Timeframes | 1m 5m 15m 30m 1h 4h 1d 1w | 1m 5m 15m 30m 1h 4h 1d 1w | any (you choose) |
| Bid / ask | **Not provided** → spread shown as "not provided"; backtests/portfolio use per-pair spread assumptions | Yes (pricing endpoint, needs account id) | No |
| Volume | None for FX | Tick volume (count of price changes) | Tick volume (HistData/Dukascopy) |
| Real-time | Depends on your plan → set `TWELVEDATA_PRICE_MODE` | Real-time | Historical only |
| History | Plan-dependent for intraday | Years of history | Whatever you import |
| Rate limits | Free tier ≈ 8 requests/min, 800/day | Generous | n/a |

**Rate-limit reality on free tiers.** 14 pairs × several timeframes exceeds 800 requests/day. MarketMind only
requests a series when a new closed bar can exist, enforces `TWELVEDATA_REQUESTS_PER_MINUTE` across all workers,
and spreads backfills over many runs — but on the free tier you should either enable fewer pairs, store fewer
timeframes (`stored_timeframes` setting) or upgrade the plan. OANDA is the better choice for many pairs.

**OANDA safety note.** OANDA API tokens are not scope-restricted (a token could technically trade). MarketMind
only implements GET endpoints and a test enforces that, but use a **practice (demo) account** token anyway.

**Long 1-minute history.** API plans rarely give 2 years of 1-minute data. Download real history from
HistData.com (ASCII M1, EST without DST) or Dukascopy (export in GMT) and upload it on *Data Providers → Import*.

## Economic calendar (`CALENDAR_PROVIDER`)

* **Trading Economics** — `TRADINGECONOMICS_API_KEY`. Endpoint `/calendar/country/All/{from}/{to}`; importance 1–3;
  forecast falls back to TE's own forecast, labelled "(TE)".
* **Financial Modeling Prep** — `FMP_API_KEY`, base URL `FMP_BASE_URL` (endpoint `/economic-calendar`). Verify the
  endpoint is included in your plan.
* Times are stored in UTC and displayed in the timezone selected in the dashboard (defaults to the browser's).

## News

Official RSS/Atom feeds are seeded (Fed, BLS, ECB, BoE, ONS, BoJ, RBA, BoC, RBNZ, SNB, IMF, World Bank).
Publishers change feed URLs occasionally: each source's last status and error are shown on *Data Providers*,
where admins can disable, delete or add feeds. **Reuters / Bloomberg / Dow Jones** require a commercial licence;
if your licence provides an RSS/Atom endpoint, add it as a `licensed` source. Nothing is scraped.

## Email (`EMAIL_BACKEND`)

* **Gmail via SMTP (simplest):** enable 2-Step Verification on the Google account → create an *App Password* →
  `SMTP_USERNAME=you@gmail.com`, `SMTP_PASSWORD=<16-char app password>`, host `smtp.gmail.com`, port 587.
* **Gmail API:** create an OAuth client (Google Cloud Console), authorise scope
  `https://www.googleapis.com/auth/gmail.send` once to obtain a refresh token, then set `GMAIL_CLIENT_ID`,
  `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `GMAIL_SENDER`.
* Any transactional provider with SMTP (SendGrid, Mailgun, SES) works with the SMTP backend.
* Use *Email Alerts → Send test email* to verify.

## AI (optional)

`AI_PROVIDER=ollama | openai_compatible | anthropic`. AI only rewrites explanations. Output that introduces numbers
not present in the computed facts, or uses certainty language, is rejected and the deterministic template is used.
With `AI_PROVIDER=none` everything works.
