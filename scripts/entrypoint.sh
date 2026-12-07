#!/bin/sh
# Single image, several roles. Usage: entrypoint.sh api|worker|beat|migrate|all
set -e
ROLE="${1:-${ROLE:-api}}"
export ROLE

case "$ROLE" in
  migrate)
    exec alembic upgrade head ;;
  api)
    exec uvicorn marketmind.api.main:app --host 0.0.0.0 --port "${PORT:-8000}" --proxy-headers \
         --forwarded-allow-ips "${FORWARDED_ALLOW_IPS:-*}" --workers "${WEB_CONCURRENCY:-2}" ;;
  worker)
    exec celery -A marketmind.worker.celery_app:celery worker --loglevel "${LOG_LEVEL:-INFO}" \
         --concurrency "${WORKER_CONCURRENCY:-2}" --max-tasks-per-child 50 ;;
  beat)
    # beat only ticks the dispatcher every 30 s; the job schedule itself lives in PostgreSQL
    exec celery -A marketmind.worker.celery_app:celery beat --loglevel "${LOG_LEVEL:-INFO}" --schedule /tmp/celerybeat-schedule ;;
  all)
    # Single-container mode for PaaS plans that allow only one service (less resilient; see docs/DEPLOYMENT.md)
    alembic upgrade head
    celery -A marketmind.worker.celery_app:celery worker --beat --loglevel "${LOG_LEVEL:-INFO}" --concurrency 2 \
           --schedule /tmp/celerybeat-schedule &
    exec uvicorn marketmind.api.main:app --host 0.0.0.0 --port "${PORT:-8000}" --proxy-headers --forwarded-allow-ips "*" ;;
  *)
    exec "$@" ;;
esac
