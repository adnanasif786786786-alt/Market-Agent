"""Runs the signal engine's real SQL (marketmind/db/signal_sql.py) and migration 0003 against a real PostgreSQL.

Covers: one current classification per pair/timeframe, change history, owed-email queue (duplicate prevention and
retry after failures), the signal_scan job in the persistent scheduler, and release of the job lock when a worker
dies. Skipped automatically when PostgreSQL is not reachable (set PGHOST / PGPORT / PGUSER).
"""
from __future__ import annotations

import json
import re
import subprocess
import time
import uuid

import pytest

from marketmind.db import signal_sql as Q
from marketmind.worker import sql as wsql
from tests.test_schema_postgres import PSQL, ROOT, _psql, _server_up

pytestmark = pytest.mark.skipif(not _server_up(), reason="PostgreSQL not reachable (set PGHOST/PGPORT/PGUSER)")
BIND = re.compile(r"(?<![:\w]):([A-Za-z_]\w*)")
MIGRATIONS = ["0001_initial.sql", "0002_seed.sql", "0003_signals.sql", "0003_signals.sql"]   # 0003 twice → must be idempotent


def _lit(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, (list, tuple)):
        return "'{" + ",".join(str(x) for x in v) + "}'"
    return "'" + str(v).replace("'", "''") + "'"


def run(db: str, sql: str, check: bool = True, **params) -> str:
    """Execute an application SQL constant with its :binds replaced by literals (what the driver does at runtime)."""
    stmt = BIND.sub(lambda m: _lit(params[m.group(1)]), sql)
    r = subprocess.run([PSQL, "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db], input=stmt, capture_output=True, text=True, timeout=60)
    if check and r.returncode != 0:
        raise AssertionError(r.stderr + "\n" + stmt)
    return (r.stdout if r.returncode == 0 else "ERROR: " + r.stderr).strip()


def insert(db, pair="EUR/USD", cls="BUY", fp="fp1", state="pending", change="new_scenario", prev=None, after=None, told=False, tf="1h"):
    payload = json.dumps({"pair": pair, "classification": cls, "note": "it's a test"})
    return int(run(db, Q.INSERT_SIGNAL, pair=pair, timeframe=tf, classification=cls, previous_classification=prev, change_type=change,
                   confidence=72.5, fingerprint=fp, observed_price=1.085, observed_at="2026-03-04T09:00:00+00:00", provider="test",
                   freshness="fresh", main_reason="r", explanation="e", payload=payload, notify_state=state, notify_after=after,
                   episode_notified=told).splitlines()[0])


@pytest.fixture()
def db():
    name = f"mm_sig_{uuid.uuid4().hex[:8]}"
    _psql("postgres", f"CREATE DATABASE {name}")
    for f in MIGRATIONS:
        r = subprocess.run([PSQL, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", name, "-f", str(ROOT / "migrations/sql" / f)], capture_output=True, text=True)
        assert r.returncode == 0, f"{f}: {r.stderr}"
    yield name
    _psql("postgres", f"DROP DATABASE {name} WITH (FORCE)")


def test_migration_is_idempotent_and_seeds_configuration(db):
    assert _psql(db, "select count(*) from alert_rules") == "11"
    assert _psql(db, "select count(*) from job_schedules") == "13"
    assert _psql(db, "select interval_seconds, is_analysis from job_schedules where name='signal_scan'") == "300|t"
    assert _psql(db, "select value from settings where key='signal_timeframes'") == '["1h"]'
    assert _psql(db, "select threshold->>'stale_pairs_fraction' from alert_rules where category='data_feed_failure'") == "0.5"
    assert _psql(db, "select threshold->>'min_minutes_between_updates' from alert_rules where category='research_signal'") == "120"
    assert _psql(db, "select count(*) from currency_pairs") == "14"            # existing seed untouched


def test_migration_sql_has_no_accidental_bind_parameters():
    """Alembic executes these files through SQLAlchemy text(); a stray ':name' would be read as a bind parameter."""
    sa_bind = re.compile(r"(?<![:\w\x5c]):(\w+)(?!:)")
    for f in sorted((ROOT / "migrations/sql").glob("*.sql")):
        assert sa_bind.findall(f.read_text()) == [], f.name
        assert "%" not in f.read_text(), f.name


def test_only_one_current_classification_per_pair_and_timeframe(db):
    first = insert(db)
    assert run(db, Q.CURRENT_SIGNAL, pair="EUR/USD", timeframe="1h").split("|")[0] == str(first)
    dup = run(db, Q.INSERT_SIGNAL, check=False, pair="EUR/USD", timeframe="1h", classification="SELL", previous_classification="BUY",
              change_type="reversal", confidence=70, fingerprint="fp2", observed_price=None, observed_at=None, provider=None, freshness=None,
              main_reason="", explanation="", payload="{}", notify_state="pending", notify_after=None, episode_notified=False)
    assert "ux_signals_current" in dup                                            # the database itself refuses a second current row
    insert(db, pair="EUR/USD", tf="4h")                                          # another timeframe is independent
    insert(db, pair="GBP/USD")
    assert _psql(db, "select count(*) from research_signals where is_current") == "3"


def test_supersede_keeps_history_and_cancels_an_undelivered_email(db):
    old = insert(db, state="failed")
    run(db, Q.SUPERSEDE_SIGNAL, pair="EUR/USD", timeframe="1h")
    new = insert(db, cls="WAIT", fp="wait", state="none", change="withdrawn", prev="BUY")
    assert _psql(db, f"select is_current, notify_state, notify_note, superseded_at is not null from research_signals where id={old}") \
        == "f|skipped|superseded before delivery|t"
    assert run(db, Q.CURRENT_SIGNAL, pair="EUR/USD", timeframe="1h").split("|")[0] == str(new)
    assert _psql(db, "select count(*) from research_signals") == "2"             # history is kept


def test_owed_email_queue_prevents_duplicates_and_retries_failures(db):
    rid = insert(db)
    assert run(db, Q.PENDING_SIGNALS, max_attempts=6).split("|")[0] == str(rid)
    run(db, Q.SET_SIGNAL_NOTIFY, id=rid, state="failed", note="SMTP down", inc=1)
    assert run(db, Q.PENDING_SIGNALS, max_attempts=6).split("|")[0] == str(rid)   # a failed send is retried on the next scan
    run(db, Q.SET_SIGNAL_NOTIFY, id=rid, state="sent", note=None, inc=1)
    assert run(db, Q.PENDING_SIGNALS, max_attempts=6) == ""                       # once sent it is never queued again
    assert _psql(db, f"select notify_attempts, notified_at is not null from research_signals where id={rid}") == "2|t"
    assert run(db, Q.LAST_NOTIFIED, pair="EUR/USD", timeframe="1h") != ""
    run(db, Q.TOUCH_SIGNAL, id=rid, latest='{"confidence": 71}')                  # unchanged scenario on later scans
    assert run(db, Q.PENDING_SIGNALS, max_attempts=6) == ""
    assert _psql(db, f"select latest->>'confidence' from research_signals where id={rid}") == "71"


def test_deferred_and_exhausted_emails(db):
    later = insert(db, pair="GBP/USD", after="2999-01-01T00:00:00+00:00")
    due = insert(db, pair="USD/JPY", after="2020-01-01T00:00:00+00:00")
    worn = insert(db, pair="AUD/USD", state="failed")
    _psql(db, f"update research_signals set notify_attempts = 6 where id = {worn}")
    ids = [line.split("|")[0] for line in run(db, Q.PENDING_SIGNALS, max_attempts=6).splitlines()]
    assert ids == [str(due)] and str(later) not in ids


def test_wait_rows_are_refreshed_in_place_and_filters_work(db):
    w = insert(db, pair="NZD/USD", cls="WAIT", fp="w", state="none", change="initial")
    run(db, Q.TOUCH_SIGNAL_REPLACE, id=w, latest="{}", payload='{"main_reason": "stale"}', confidence=0, main_reason="stale", explanation="x",
        observed_price=0.61, observed_at="2026-03-04T10:00:00+00:00", provider="test", freshness="stale")
    assert _psql(db, f"select main_reason, freshness, payload->>'main_reason' from research_signals where id={w}") == "stale|stale|stale"
    insert(db, pair="EUR/USD", cls="BUY")
    insert(db, pair="EUR/USD", cls="SELL", tf="4h", fp="s")
    f = dict(cls=None, pair=None, tf=None, dfrom=None, dto=None, current_only=False, lim=50)
    count = lambda **kw: len(run(db, Q.SIGNALS_FILTERED, **{**f, **kw}).splitlines())  # noqa: E731
    assert count() == 3 and count(cls="BUY") == 1 and count(cls="WAIT") == 1 and count(pair="EUR/USD") == 2
    assert count(pair="EUR/USD", tf="4h") == 1 and count(dfrom="2999-01-01T00:00:00+00:00") == 0 and count(dto="2999-01-01T00:00:00+00:00") == 3
    assert count(current_only=True) == 3 and len(run(db, Q.CURRENT_SIGNALS).splitlines()) == 3
    bad = run(db, Q.INSERT_SIGNAL, check=False, pair="EUR/GBP", timeframe="1h", classification="HOLD", previous_classification=None,
              change_type="initial", confidence=10, fingerprint="x", observed_price=None, observed_at=None, provider=None, freshness=None,
              main_reason="", explanation="", payload="{}", notify_state="none", notify_after=None, episode_notified=False)
    assert "check constraint" in bad


def test_signal_scan_is_scheduled_persistently_and_respects_pause(db):
    _psql(db, "update job_schedules set next_run_at = now() - interval '1 minute'")
    claimed = {line.split("|")[0] for line in _psql(db, wsql.CLAIM_DUE_JOBS).splitlines()}
    assert "signal_scan" in claimed and len(claimed) == 13
    assert _psql(db, wsql.CLAIM_DUE_JOBS) == ""                                   # never enqueued twice
    _psql(db, "update job_schedules set interval_seconds = 120 where name = 'signal_scan'")   # scan frequency is configurable
    assert _psql(db, "select interval_seconds from job_schedules where name='signal_scan'") == "120"
    _psql(db, "update settings set value='true' where key='analysis_paused'; update job_schedules set next_run_at = now() - interval '1 minute'")
    assert "signal_scan" not in {line.split("|")[0] for line in _psql(db, wsql.CLAIM_DUE_JOBS).splitlines()}


def test_job_lock_is_released_when_the_worker_dies(db):
    lock = wsql.TRY_JOB_LOCK.replace(":name", "'signal_scan'")
    holder = subprocess.Popen([PSQL, "-X", "-At", "-d", db, "-c", f"{lock}; SELECT pg_sleep(60);"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        time.sleep(1.0)
        assert _psql(db, lock) == "f"                                             # a second scan cannot overlap the running one
        _psql(db, "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and query like '%pg_sleep(60)%' "
                  "and pid <> pg_backend_pid()")                                  # simulate the worker being killed mid-scan
        holder.communicate(timeout=20)
        assert _psql(db, lock) == "t"                                             # the next scheduled scan can run immediately
    finally:
        if holder.poll() is None:
            holder.kill()


def test_release_alert_queue_and_backtest_lookup(db):
    ev = ("insert into economic_events(source, dedup_key, event_name, country, currency, scheduled_at, importance, actual, forecast) values "
          "('t','k1','CPI YoY','United Kingdom','GBP', now() - interval '1 hour', 3, '3.9%', '4.0%'), "
          "('t','k2','GDP','United Kingdom','GBP', now() - interval '3 days', 3, '0.1%', '0.2%'), "
          "('t','k3','Retail Sales','United States','USD', now() - interval '30 minutes', 2, NULL, '0.3%')")
    _psql(db, ev)
    rows = run(db, Q.RELEASED_EVENTS, hours=6, min_importance=2).splitlines()
    assert len(rows) == 1 and "CPI YoY" in rows[0]                                # not history, not events without an actual value
    first_id = int(rows[0].split("|")[0])
    run(db, Q.MARK_RESULTS_SENT, ids=[first_id])
    assert run(db, Q.RELEASED_EVENTS, hours=6, min_importance=2) == ""            # each release is alerted once
    _psql(db, "insert into backtest_runs(status, mode, strategy_slug, pair, timeframe, oos_metrics, finished_at) values "
              "('done','walk_forward','ema_trend','EUR/USD','1h','{\"total_trades\": 40}', now() - interval '2 days'), "
              "('done','walk_forward','ema_trend','EUR/USD','1h','{\"total_trades\": 64}', now()), "
              "('failed','walk_forward','breakout','EUR/USD','1h',NULL, now())")
    bt = run(db, Q.SIGNAL_BACKTESTS, pair="EUR/USD").splitlines()
    assert len(bt) == 1 and '"total_trades": 64' in bt[0] and "|t|" in bt[0]      # latest completed run, flagged out-of-sample
    assert len(run(db, Q.LAST_CANDLE_PER_PAIR, tf="1h").splitlines()) == 14
    assert run(db, Q.CALENDAR_LAST_SUCCESS) == "" and run(db, Q.NEWS_LAST_FETCH) == ""
