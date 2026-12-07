#!/bin/sh
# Daily logical backup of PostgreSQL (custom format, compressed) with retention.
# Run on the Docker host, e.g. via cron:  15 2 * * *  cd /opt/marketmind && ./scripts/backup.sh >> backups/backup.log 2>&1
set -eu
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p backups
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -Z 6' > "backups/marketmind_${STAMP}.dump"
# verify the archive is readable before trusting it
docker compose exec -T db pg_restore --list < "backups/marketmind_${STAMP}.dump" > /dev/null
find backups -name 'marketmind_*.dump' -mtime +"$KEEP_DAYS" -delete
echo "backup ok: backups/marketmind_${STAMP}.dump"
# Off-site copy (recommended): e.g. rclone copy backups remote:marketmind-backups  or  aws s3 sync backups s3://bucket/marketmind/
