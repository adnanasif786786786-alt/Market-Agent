"""Celery application. Beat only ticks the dispatcher; the real schedule lives in Postgres (job_schedules)."""
from __future__ import annotations

from celery import Celery
from celery.signals import worker_process_init

from ..config import get_settings
from ..logging_setup import setup_logging

s = get_settings()
celery = Celery("marketmind", broker=s.redis_url, backend=s.redis_url, include=["marketmind.worker.jobs"])
celery.conf.update(
    task_acks_late=True,                 # a task is acknowledged only after it finishes…
    task_reject_on_worker_lost=True,     # …so a crashed worker's task is re-queued, not lost
    worker_prefetch_multiplier=1,
    task_track_started=True,
    broker_connection_retry_on_startup=True,
    broker_transport_options={"visibility_timeout": 4 * 3600},
    result_expires=24 * 3600,
    task_soft_time_limit=3 * 3600,
    task_time_limit=3 * 3600 + 300,
    timezone="UTC",
    enable_utc=True,
    beat_schedule={"dispatch-due-jobs": {"task": "marketmind.dispatch_due_jobs", "schedule": 30.0}},
)


@worker_process_init.connect
def _init(**_):
    setup_logging(get_settings().log_level)
    from ..agents import context
    from .ratelimit import redis_rate_limiter
    context.set_rate_limiter(redis_rate_limiter())
