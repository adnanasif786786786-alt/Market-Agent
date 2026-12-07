# Backup and recovery

**What matters:** PostgreSQL holds everything (users, settings, encrypted credentials, candles, news, research,
backtests, virtual portfolio, schedules). Redis holds only transient queues and counters (AOF enabled anyway).
**Also back up `.env`** separately and securely — without `MARKETMIND_SECRETS_KEY`, credentials stored in the
database cannot be decrypted (re-enter them if the key is lost).

## Automated daily backup (Compose deployment)

```bash
chmod +x scripts/backup.sh scripts/restore.sh
crontab -e
15 2 * * *  cd /opt/marketmind && ./scripts/backup.sh >> backups/backup.log 2>&1
```
`backup.sh` writes `backups/marketmind_<UTC timestamp>.dump` (pg_dump custom format), verifies it with
`pg_restore --list`, and deletes dumps older than `KEEP_DAYS` (14). Copy dumps off the server (rclone/S3/B2).

## Restore

```bash
./scripts/restore.sh backups/marketmind_20260101T021500Z.dump
```
Stops api/worker/beat, restores with `--clean --if-exists`, restarts them. Then check *System Monitoring*.

## Managed databases (Railway/Render/RDS/Cloud SQL)

Enable the provider's automated backups / point-in-time recovery, and still take a periodic `pg_dump` you control:
`pg_dump "$DATABASE_URL_WITHOUT_+psycopg2" -Fc -f marketmind.dump`.

## Test your backups

Restore into a scratch database monthly: `createdb mm_restore_test && pg_restore -d mm_restore_test <dump>` and
compare row counts of `candles`, `news_items`, `backtest_runs`.
