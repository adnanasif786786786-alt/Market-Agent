"""Runs the real agent code (signal scan, email notification, release alerts, data-reliability check) with the
database layer replaced by in-memory fakes.

Purpose: prove the glue code is wired correctly — readings flow from candles to the classifier, unchanged scenarios
are not re-sent, a failing pair does not stop the scan, stale data gives WAIT. The candle series are deterministic
synthetic test data used only here; the application itself only ever classifies provider data.

When SQLAlchemy is not installed (the build sandbox), a minimal import stub is used; the SQL itself is tested
against real PostgreSQL in tests/test_signals_postgres.py and tests/test_sql_statements.py.
"""
from __future__ import annotations

import re
import sys
import types
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd
import pytest

try:
    import sqlalchemy  # noqa: F401
except ImportError:   # pragma: no cover - sandbox only
    _sa, _eng = types.ModuleType("sqlalchemy"), types.ModuleType("sqlalchemy.engine")
    _sa.text = lambda s: s
    _sa.create_engine = lambda *a, **k: None
    _eng.Connection = _eng.Engine = type("Stub", (), {})
    _sa.engine = _eng
    sys.modules["sqlalchemy"], sys.modules["sqlalchemy.engine"] = _sa, _eng

from marketmind.agents import intel, notify as notify_mod, ops, signals as agent  # noqa: E402
from marketmind.core import signals as S  # noqa: E402
from marketmind.core.alerts import AlertCandidate  # noqa: E402
from marketmind.core.candles import resample_closed  # noqa: E402
from marketmind.core.signal_email import render_signal_email  # noqa: E402
from marketmind.core.timeframes import Timeframe  # noqa: E402
from tests.conftest import synthetic_ohlc  # noqa: E402
from tests.core.test_signals import FakeStore  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime(2024, 6, 12, 10, 5, tzinfo=timezone.utc)          # a Wednesday, London session
EMPTY = pd.DataFrame(columns=["open", "high", "low", "close", "volume", "provider"], index=pd.DatetimeIndex([], tz="UTC", name="ts"))
PERMISSIVE = {"min_confirmations": 3, "max_contradictions": 12, "min_confidence": 10, "factors": {f: {"mode": "optional"} for f in S.FACTORS}}


@contextmanager
def fake_tx():
    yield object()


def frames_for(drift: float, seed: int, last_bar: datetime) -> dict:
    h1 = synthetic_ohlc(n=3200, freq="1h", start="2024-01-01 00:00", seed=seed, drift=drift, vol=0.0004, regime=False)
    h1 = h1[h1.index <= pd.Timestamp(last_bar)].iloc[-1500:]
    out = {"1h": h1, "4h": resample_closed(h1, Timeframe.H1, Timeframe.H4), "1d": resample_closed(h1, Timeframe.H1, Timeframe.D1)}
    return {tf: df.assign(provider="testfeed") for tf, df in out.items()}


class World:
    """In-memory stand-in for everything the agent reads from PostgreSQL."""

    def __init__(self, config=None):
        self.now = NOW
        self.store = FakeStore()
        self.settings = {"signal_config": config or {}, "signal_timeframes": ["1h"], "analysis_timeframes": ["1d", "4h", "1h", "15m"], "indicators": {}}
        self.pairs = [{"id": 1, "symbol": "EUR/USD", "pip_size": 0.0001}]
        self.frames = {1: frames_for(0.0010, 1, NOW.replace(minute=0) - timedelta(hours=1))}
        self.broken: set[int] = set()
        self.sent: list[str] = []
        self.mail_down = False
        self.events_log: list[str] = []

    def install(self, mp):
        w = self

        class FixedDT(datetime):
            @classmethod
            def now(cls, tz=None):
                return w.now
        mp.setattr(agent, "datetime", FixedDT)
        mp.setattr(agent, "tx", fake_tx)
        mp.setattr(agent, "DbSignalStore", lambda conn=None: w.store)
        mp.setattr(agent, "send_signal_email", w.send)
        mp.setattr(agent.context, "ai_provider", lambda conn: None)
        r = agent.repo
        mp.setattr(r, "pairs", lambda conn, enabled_only=True: w.pairs)
        mp.setattr(r, "get_setting", lambda conn, key, default=None: w.settings.get(key, default))
        mp.setattr(r, "strategies", lambda conn: [{"slug": s, "enabled": True, "params": {}, "timeframes": ["1h", "4h"]}
                                                  for s in ("ema_trend", "ma_crossover", "supertrend", "macd_momentum", "momentum")])
        mp.setattr(r, "news", lambda conn, **kw: [
            {"headline": "ECB statement", "publisher": "European Central Bank", "url": "https://example.org/ecb", "published_at": w.now - timedelta(hours=3),
             "currencies": ["EUR"], "interpretation": {"EUR": {"bias": 1.0, "reading": "conventionally supportive"}}, "relevance": 0.9, "nature": "confirmed_announcement"},
            {"headline": "BoJ statement", "publisher": "Bank of Japan", "url": "https://example.org/boj", "published_at": w.now - timedelta(hours=2),
             "currencies": ["JPY"], "interpretation": {"JPY": {"bias": 1.0, "reading": "x"}}, "relevance": 0.9, "nature": "confirmed_announcement"}])
        mp.setattr(r, "events", lambda conn, a, b, imp: [
            {"event_name": "CPI", "currency": "USD", "importance": 3, "scheduled_at": w.now + timedelta(hours=10)},
            {"event_name": "Tankan", "currency": "JPY", "importance": 3, "scheduled_at": w.now + timedelta(hours=1)}])
        mp.setattr(r, "quotes", lambda conn: [{"symbol": "EUR/USD", "quote_ts": w.now, "bid": 1.1, "ask": 1.1002, "last": 1.1001, "price_mode": "realtime"}])
        mp.setattr(r, "alert_rules", lambda conn: [{"category": "research_signal", "threshold": {"min_minutes_between_updates": 120}}])
        mp.setattr(r, "calendar_last_success", lambda conn: w.now - timedelta(minutes=10))
        mp.setattr(r, "news_last_fetch", lambda conn: w.now - timedelta(minutes=4))
        mp.setattr(r, "signal_backtests", lambda conn, pair: [])
        mp.setattr(r, "current_signal", lambda conn, pair, tf: w.store.current(pair, tf))
        mp.setattr(r, "system_event", lambda conn, level, comp, msg, details=None: w.events_log.append(msg))
        mp.setattr(r, "load_candles", w.load)
        return self

    def load(self, conn, pair_id, tf, limit=None, since=None, until=None):
        if pair_id in self.broken:
            raise ConnectionError("database connection lost")
        return self.frames[pair_id].get(tf, EMPTY)

    def send(self, row):
        if self.mail_down:
            return "failed", "SMTP down"
        self.sent.append(render_signal_email(row["payload"], row["change_type"], row["previous_classification"])[0])
        return "sent", None

    def scan(self, minutes=0):
        self.now = self.store.now = self.now + timedelta(minutes=minutes)
        return agent.SignalScanAgent()._run(agent.SignalScanInput())


def test_scan_classifies_from_candles_and_wires_all_evidence(monkeypatch):
    w = World().install(monkeypatch)
    out = w.scan()
    assert out.ok and out.evaluated == 1 and out.buy + out.sell + out.wait == 1 and not out.errors
    sig = w.store.rows[0]["payload"]
    assert sig["pair"] == "EUR/USD" and sig["timeframe"] == "1h" and sig["provider"] == "testfeed" and sig["freshness"] == "fresh"
    assert sig["observed_at"] == "2024-06-12T09:00:00+00:00" and sig["price_mode"] == "realtime"
    assert sig["trend"] == "uptrend" and sig["lean"] == "bullish" and len(sig["factors"]) == 12
    assert [n["headline"] for n in sig["news"]] == ["ECB statement"]                    # other currencies' news is not attached
    assert [e["event"] for e in sig["events"]] == ["CPI"] and sig["events"][0]["hours_until"] == 10.0
    assert next(f for f in sig["factors"] if f["factor"] == "multi_timeframe")["status"] != "unavailable"
    assert sig["latest_quote"]["price"] == pytest.approx(1.1001) and sig["calendar_available"] is True
    assert sig["classification"] == "WAIT"                                               # default rules are strict; nothing is forced
    assert w.sent == []


def test_end_to_end_scenario_email_is_sent_once_then_withdrawn_on_stale_data(monkeypatch):
    w = World(config=PERMISSIVE).install(monkeypatch)
    first = w.scan()
    assert first.buy == 1 and first.changes == 1 and first.emails["sent"] == 1
    assert w.sent == ["[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD"]
    stances = [s for s in w.store.rows[0]["payload"]["supporting_strategies"]]
    assert stances and all("1h" in s["timeframes"] or "4h" in s["timeframes"] for s in stances)
    for _ in range(3):                                                                    # same candles, later scans
        again = w.scan(minutes=5)
        assert again.changes == 0 and again.emails["sent"] == 0
    assert len(w.sent) == 1 and len(w.store.rows) == 1 and w.store.rows[0]["touched"] == 3
    stale = w.scan(minutes=6 * 60)                                                        # no new candles for six hours while the market is open
    cur = w.store.current("EUR/USD", "1h")
    assert stale.wait == 1 and cur["classification"] == "WAIT" and cur["payload"]["data_problem"] is True
    assert any("STALE" in r for r in cur["payload"]["wait_reasons"])
    assert len(w.sent) == 1                                                               # covered by the data-feed alert, not one email per pair


def test_failed_email_is_retried_by_a_later_scan(monkeypatch):
    w = World(config=PERMISSIVE).install(monkeypatch)
    w.mail_down = True
    out = w.scan()
    assert out.buy == 1 and out.emails["failed"] == 1 and w.sent == []
    w.mail_down = False
    out = w.scan(minutes=5)
    assert out.changes == 0 and out.emails["sent"] == 1 and len(w.sent) == 1


def test_one_failing_pair_does_not_stop_the_scan(monkeypatch):
    w = World().install(monkeypatch)
    w.pairs.append({"id": 2, "symbol": "GBP/USD", "pip_size": 0.0001})
    w.frames[2] = frames_for(-0.0010, 2, NOW.replace(minute=0) - timedelta(hours=1))
    w.broken = {1}
    out = w.scan()
    assert out.evaluated == 1 and out.ok and len(out.errors) == 1 and "EUR/USD: ConnectionError" in out.errors[0]
    assert w.store.current("GBP/USD", "1h")["payload"]["lean"] == "bearish" and w.events_log
    w.broken = set()                                                                      # temporary failure over → next scan covers both pairs
    assert w.scan(minutes=5).evaluated == 2


def test_weekend_freezes_state_and_missing_history_is_wait(monkeypatch):
    w = World(config=PERMISSIVE).install(monkeypatch)
    w.scan()
    w.now = w.store.now = datetime(2024, 6, 15, 12, 0, tzinfo=timezone.utc)               # Saturday
    out = w.scan()
    assert out.skipped_market_closed == 1 and out.evaluated == 0 and w.store.current("EUR/USD", "1h")["classification"] == "BUY"
    w2 = World().install(monkeypatch)
    w2.frames[1] = {}
    out = w2.scan()
    cur = w2.store.current("EUR/USD", "1h")
    assert out.wait == 1 and cur["payload"]["freshness"] == "no_data" and cur["payload"]["confidence"]["score"] == 0


def test_invalid_stored_config_falls_back_to_defaults(monkeypatch):
    w = World(config={"min_confirmations": 1}).install(monkeypatch)
    out = w.scan()
    assert out.evaluated == 1 and any("invalid" in x for x in out.warnings)


# ------------------------------------------------------------------ email notification agent: per-candidate results
def test_notification_agent_reports_each_result(monkeypatch):
    sent_keys, log = {"old"}, []

    class Sender:
        def send(self, to, subject, html, text):
            if "boom" in subject:
                raise OSError("connection reset")
            sent_keys.add(subject)
    monkeypatch.setattr(notify_mod, "tx", fake_tx)
    monkeypatch.setattr(notify_mod.context, "email_sender", lambda conn, s: Sender())
    r = notify_mod.repo
    monkeypatch.setattr(r, "alert_rules", lambda conn: [{"category": "research_signal", "enabled": True, "cooldown_minutes": 0, "threshold": {}, "recipients": ["me@example.org"]},
                                                        {"category": "volatility", "enabled": False, "cooldown_minutes": 0, "threshold": {}, "recipients": ["me@example.org"]}])
    monkeypatch.setattr(r, "was_sent", lambda conn, key, since: key in sent_keys)
    monkeypatch.setattr(r, "sent_count", lambda conn, since: 0)
    monkeypatch.setattr(r, "log_notification", lambda conn, c, recips, status, reason=None, error=None: log.append((c.dedup_key, status, reason)))
    monkeypatch.setattr(r, "system_event", lambda *a, **k: None)
    cands = [AlertCandidate("research_signal", "new", "[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD", "<p>h</p>", "t").to_dict(),
             AlertCandidate("research_signal", "old", "dup", "", "").to_dict(),
             AlertCandidate("research_signal", "bad", "boom", "", "").to_dict(),
             AlertCandidate("volatility", "v", "vol", "", "").to_dict()]
    out = notify_mod.EmailNotificationAgent()._run(notify_mod.NotifyInput(candidates=cands))
    assert [(x["dedup_key"], x["status"], x["reason"]) for x in out.results][:2] == [("new", "sent", None), ("old", "suppressed", "duplicate")]
    assert out.results[2]["status"] == "failed" and "connection reset" in out.results[2]["reason"]
    assert out.results[3] == {"dedup_key": "v", "status": "suppressed", "reason": "rule_disabled"}
    assert out.sent == 1 and out.failed == 1 and ("old", "suppressed", "duplicate") not in log
    assert notify_mod.candidate("volatility", "k", "Volatility spike", [("a", "b")])["subject"] == "[MARKETMIND AI] Volatility spike"


# ------------------------------------------------------------------ economic release alerts (UK / US priority)
def test_release_alerts_prioritise_uk_and_us_and_retry_failures(monkeypatch):
    rows = [{"id": 1, "dedup_key": "a", "event_name": "CPI YoY", "country": "United Kingdom", "currency": "GBP", "importance": 2, "actual": "3.9%",
             "forecast": "4.0%", "previous": "4.0%", "scheduled_at": NOW, "source": "test"},
            {"id": 2, "dedup_key": "b", "event_name": "ZEW", "country": "Germany", "currency": "EUR", "importance": 2, "actual": "10", "forecast": "9",
             "previous": "8", "scheduled_at": NOW, "source": "test"},
            {"id": 3, "dedup_key": "c", "event_name": "Non Farm Payrolls", "country": "United States", "currency": "USD", "importance": 3, "actual": "275K",
             "forecast": "200K", "previous": "229K", "scheduled_at": NOW, "source": "test"}]
    captured, marked = [], []

    def fake_notify(*cands):
        captured.extend(cands)
        return types.SimpleNamespace(results=[{"dedup_key": c["dedup_key"], "status": "failed" if "Payrolls" in c["subject"] else "sent", "reason": None} for c in cands])
    monkeypatch.setattr(intel, "tx", fake_tx)
    monkeypatch.setattr(intel, "notify", fake_notify)
    monkeypatch.setattr(intel.repo, "released_events", lambda conn, hours, min_imp: rows if (hours, min_imp) == (6, 2) else [])
    monkeypatch.setattr(intel.repo, "pairs", lambda conn: [{"symbol": "GBP/USD"}, {"symbol": "EUR/GBP"}, {"symbol": "USD/JPY"}])
    monkeypatch.setattr(intel.repo, "mark_results_sent", lambda conn, ids: marked.extend(ids))
    n = intel.EconomicCalendarAgent.release_alerts({"min_importance": 3, "priority_currencies": ["GBP", "USD"], "priority_min_importance": 2, "max_age_hours": 6})
    subjects = [c["subject"] for c in captured]
    assert subjects == ["[MARKETMIND AI] UK ECONOMIC UPDATE — GBP CPI YoY: actual 3.9%", "[MARKETMIND AI] ECONOMIC RELEASE — USD Non Farm Payrolls: actual 275K"]
    assert n == 1 and marked == [1, 2]                                    # the failed one (id 3) stays queued for the next sync
    assert "Actual minus forecast: -0.1" in captured[0]["text"] and "GBP/USD, EUR/GBP" in captured[0]["text"]


def test_news_alert_topics():
    from marketmind.core import news
    mk = lambda pub, ccy: news.NewsItem("h", pub, "https://x.y/z", None, source_type="official", currencies=ccy)  # noqa: E731
    assert news.alert_topic(mk("Federal Reserve", ["USD"])) == "US FEDERAL RESERVE ANNOUNCEMENT"
    assert news.alert_topic(mk("Bank of England", ["GBP"])) == "BANK OF ENGLAND ANNOUNCEMENT"
    assert news.alert_topic(mk("Office for National Statistics", ["GBP"])) == "UK ECONOMIC UPDATE"
    assert news.alert_topic(mk("European Central Bank", ["EUR"])) == "HIGH-IMPACT FOREX NEWS"


# ------------------------------------------------------------------ "market data unreliable" detection
def test_data_reliability_states(monkeypatch):
    wed, sat = datetime(2024, 6, 12, 10, 5, tzinfo=timezone.utc), datetime(2024, 6, 15, 12, 0, tzinfo=timezone.utc)
    fresh, old = datetime(2024, 6, 12, 9, 0, tzinfo=timezone.utc), datetime(2024, 6, 12, 2, 0, tzinfo=timezone.utc)
    rows = []
    monkeypatch.setattr(ops.repo, "get_setting", lambda conn, key, default=None: default)
    monkeypatch.setattr(ops.repo, "alert_rules", lambda conn: [{"category": "data_feed_failure", "threshold": {"stale_pairs_fraction": 0.5}}])
    monkeypatch.setattr(ops.repo, "last_candle_per_pair", lambda conn, tf: rows)
    rows[:] = [{"symbol": "EUR/USD", "last_ts": fresh}, {"symbol": "GBP/USD", "last_ts": fresh}, {"symbol": "USD/JPY", "last_ts": old}]
    assert ops.data_reliability(None, wed)["state"] == "ok"                 # one stale pair of three is below the threshold
    rows[:] = [{"symbol": "EUR/USD", "last_ts": old}, {"symbol": "GBP/USD", "last_ts": old}, {"symbol": "USD/JPY", "last_ts": fresh}]
    rel = ops.data_reliability(None, wed)
    assert rel["state"] == "unreliable" and rel["stale_pairs"] == ["EUR/USD", "GBP/USD"]
    assert ops.data_reliability(None, sat)["state"] == "ok"                 # weekend: old candles are expected
    rows[:] = [{"symbol": "EUR/USD", "last_ts": None}]
    assert ops.data_reliability(None, wed)["state"] == "no_data_yet"        # never had data → provider alert covers it


# ------------------------------------------------------------------ scheduler registration (static)
def test_every_scheduled_task_has_a_registered_job_function():
    seeded = set()
    for f in (ROOT / "migrations/sql").glob("*.sql"):
        seeded |= set(re.findall(r"'(marketmind\.jobs\.[a-z_]+)'", f.read_text()))
    registered = set(re.findall(r'"(marketmind\.jobs\.[a-z_]+)":', (ROOT / "marketmind/worker/jobs.py").read_text()))
    assert "marketmind.jobs.signal_scan" in seeded and seeded <= registered, seeded - registered
