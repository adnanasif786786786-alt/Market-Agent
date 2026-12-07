# Troubleshooting

Start with **System Monitoring** (agent heartbeats, job runs, recent errors) and **Data Providers** (provider and
feed status). Container logs are structured JSON: `docker compose logs -f worker | jq .` — secrets are redacted.

| Symptom | Likely cause | Fix |
|---|---|---|
| Login page says "No users"/cannot sign in | `ADMIN_EMAIL`/`ADMIN_INITIAL_PASSWORD` unset at first start, or password too weak (12+ chars, 3 character classes) | Set both, `docker compose restart api`, check `docker compose logs api` |
| Login works over http but session immediately lost | `COOKIE_SECURE=true` on plain http (non-localhost) | Use HTTPS, or `COOKIE_SECURE=false` only for private testing |
| Every page shows "no data" | No market provider key | Data Providers page → status says which variable is missing |
| `twelvedata: rate limited` / budget exhausted warnings | Free tier limits | Fewer pairs/timeframes, set `TWELVEDATA_REQUESTS_PER_MINUTE`, upgrade plan, or use OANDA |
| Spread shows "not provided" | Twelve Data has no bid/ask | Expected; use OANDA for bid/ask. Backtests use per-pair spread assumptions (Settings) |
| Freshness `stale` during market hours | Provider failing or jobs not running | Check `market_candles` runs and provider errors |
| Freshness `market_closed` | Weekend (Fri 17:00 → Sun 17:00 New York) | Expected |
| Research page: "No pair met the criteria" | Normal outcome; or insufficient history / no OOS stats yet | Wait for backfill and `strategy_validation`; criteria are editable in Settings (`research_criteria`) |
| Signals page: every pair is WAIT | Normal when evidence is mixed; or history/backtests still loading | Open *Details* on a pair — the missing confirmations are listed. Rules are editable on the page (admin) |
| No BUY/SELL email although the page shows one | Rule `research_signal` disabled, no recipients, hourly cap, or Gmail failing | Email Alerts → Notification log; the signal's *Details* shows its email state and retries |
| Signals stop changing at the weekend | By design: state is frozen while the market is closed | Resumes at the Sunday open |
| "Market data unreliable" email | ≥ 50% of enabled pairs have stale candles while the market is open | Check Data Providers; signals show WAIT until data is fresh |
| Backtest fails "only N stored candles" | History not yet backfilled | Run `history_backfill` (System Monitoring → Run now) or import CSV |
| News source status `error` | Feed URL moved / blocked | Update or disable it on Data Providers |
| Calendar empty | `CALENDAR_PROVIDER` key missing or plan lacks endpoint | See docs/PROVIDERS.md |
| Emails not arriving | Wrong app password, recipients empty, rule disabled, hourly cap | Email Alerts → Send test email; check Notification log `reason`/`error` |
| "Scheduler/worker stopped" email | beat or worker container down | `docker compose ps`; `docker compose up -d worker beat` |
| Jobs show `skipped_overlap` | Previous run still going (by design) | Lengthen the interval if it persists |
| `cannot decrypt secret` | `MARKETMIND_SECRETS_KEY` changed | Restore the old key or re-enter credentials |
| Migrations fail | DB unreachable / wrong `DATABASE_URL` scheme | Use `postgresql+psycopg2://…`; `docker compose logs migrate` |

Useful commands:
```bash
docker compose exec worker python scripts/smoke_test.py          # live end-to-end checks
docker compose exec db psql -U marketmind -c "select name,last_status,next_run_at from job_schedules"
docker compose exec worker celery -A marketmind.worker.celery_app:celery inspect active
```
