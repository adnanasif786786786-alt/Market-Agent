#!/bin/sh
# Restore a backup made by backup.sh.  Usage: ./scripts/restore.sh backups/marketmind_YYYYmmddTHHMMSSZ.dump
set -eu
FILE="${1:?usage: restore.sh <dumpfile>}"
echo "Stopping application services (database stays up)…"
docker compose stop api worker beat
docker compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner' < "$FILE"
docker compose up -d api worker beat
echo "restore complete from $FILE"
