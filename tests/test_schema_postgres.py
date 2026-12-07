"""Applies the real migrations to a real PostgreSQL and exercises scheduler SQL.

Requires a reachable server: set TEST_PG_DSN-style psql args via env PGHOST/PGPORT/PGUSER (e.g. a local
socket). Skipped automatically when psql or a server is not available.
"""
from __future__ import annotations

import shutil
import subprocess
import time
import uuid
from pathlib import Path

import pytest

from marketmind.worker import sql as wsql

ROOT = Path(__file__).resolve().parents[1]
PSQL = shutil.which("psql")


def _psql(db: str, sql: str, check: bool = True) -> str:
    r = subprocess.run([PSQL, "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", sql],
                       capture_output=True, text=True, timeout=60)
    if check and r.returncode != 0:
        raise AssertionError(r.stderr)
    return r.stdout.strip()


def _server_up() -> bool:
    if not PSQL:
        return False
    return subprocess.run([PSQL, "-X", "-At", "-d", "postgres", "-c", "select 1"], capture_output=True, timeout=10).returncode == 0


pytestmark = pytest.mark.skipif(not _server_up(), reason="PostgreSQL not reachable (set PGHOST/PGPORT/PGUSER)")


@pytest.fixture(scope="module")
def db():
    name = f"mm_test_{uuid.uuid4().hex[:8]}"
    _psql("postgres", f"CREATE DATABASE {name}")
    for f in ("0001_initial.sql", "0002_seed.sql", "0002_seed.sql"):  # seed twice → must be idempotent
        r = subprocess.run([PSQL, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", name, "-f", str(ROOT / "migrations/sql" / f)],
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
    yield name
    _psql("postgres", f"DROP DATABASE {name} WITH (FORCE)")


def test_seed_counts(db):
    assert _psql(db, "select count(*) from currency_pairs") == "14"
    assert int(_psql(db, "select count(*) from strategies")) >= 14
    assert _psql(db, "select count(*) from alert_rules") == "9"


def test_candle_constraints(db):
    _psql(db, "insert into candles(pair_id,timeframe,ts,open,high,low,close,provider) values (1,'1h','2024-01-02T00:00Z',1.1,1.2,1.0,1.15,'t')")
    bad = subprocess.run([PSQL, "-X", "-d", db, "-v", "ON_ERROR_STOP=1", "-c",
                          "insert into candles(pair_id,timeframe,ts,open,high,low,close,provider) values (1,'1h','2024-01-02T01:00Z',1.1,1.0,1.05,1.15,'t')"],
                         capture_output=True, text=True)
    assert bad.returncode != 0 and "check constraint" in bad.stderr
    # upsert does not duplicate
    _psql(db, "insert into candles(pair_id,timeframe,ts,open,high,low,close,provider) values (1,'1h','2024-01-02T00:00Z',1.1,1.3,1.0,1.2,'t') "
              "on conflict (pair_id,timeframe,ts) do update set high=excluded.high, close=excluded.close")
    assert _psql(db, "select count(*), max(high) from candles") == "1|1.3"


def test_dispatcher_claims_each_due_job_once(db):
    _psql(db, "update job_schedules set next_run_at = now() - interval '1 minute'")
    first = _psql(db, wsql.CLAIM_DUE_JOBS).splitlines()
    assert len(first) == 12
    assert _psql(db, wsql.CLAIM_DUE_JOBS) == ""  # nothing due any more
    assert _psql(db, "select count(*) from job_schedules where next_run_at <= now()") == "0"


def test_pause_switch_skips_analysis_jobs(db):
    _psql(db, "update settings set value='true' where key='analysis_paused'; update job_schedules set next_run_at = now() - interval '1 minute'")
    names = {l.split("|")[0] for l in _psql(db, wsql.CLAIM_DUE_JOBS).splitlines()}
    assert names == {"system_health", "housekeeping"}
    _psql(db, "update settings set value='false' where key='analysis_paused'")


def test_skip_locked_between_concurrent_dispatchers(db):
    _psql(db, "update job_schedules set next_run_at = now() - interval '1 minute'")
    # Session A claims inside an open transaction and holds row locks for 3 s.
    a = subprocess.Popen([PSQL, "-X", "-At", "-d", db, "-c",
                          f"BEGIN; {wsql.CLAIM_DUE_JOBS.strip()}; SELECT pg_sleep(3); COMMIT;"],
                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    time.sleep(1.0)
    b = _psql(db, wsql.CLAIM_DUE_JOBS)  # must not block and must not re-claim A's rows
    out_a, err_a = a.communicate(timeout=20)
    assert a.returncode == 0, err_a
    assert b == ""
    assert len([l for l in out_a.splitlines() if "|marketmind.jobs." in l]) == 12


def test_advisory_lock_prevents_overlap(db):
    lock = wsql.TRY_JOB_LOCK.replace(":name", "'research_scan'")
    holder = subprocess.Popen([PSQL, "-X", "-At", "-d", db, "-c", f"{lock}; SELECT pg_sleep(3);"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    time.sleep(1.0)
    assert _psql(db, lock) == "f"           # second runner is refused while the first holds the lock
    holder.communicate(timeout=20)
    assert _psql(db, lock) == "t"           # released when the holder's session ends (also on crash)
