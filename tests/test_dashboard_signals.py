"""Runs the dashboard's real JavaScript (app.js) in Node against API responses produced by the Python signal engine.

This executes the new "BUY / SELL Research Signals" page, its filters, the detail view, the admin rule editor and
the overview card with a minimal stub DOM — a real run of the page code, though not a browser test.
Skipped when Node.js is not installed.
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from marketmind.core import signals as S
from tests.core.test_signals import NOW, make_inputs, make_tech

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="Node.js not available")


def _row(i, pair, sig, **kw):
    return {"id": i, "pair": pair, "timeframe": sig["timeframe"], "classification": sig["classification"], "previous_classification": None,
            "change_type": "new_scenario" if sig["classification"] != "WAIT" else "initial", "confidence": sig["confidence"]["score"],
            "detected_at": NOW.isoformat(), "last_confirmed_at": NOW.isoformat(), "is_current": True, "superseded_at": None,
            "observed_price": sig["observed_price"], "observed_at": sig["observed_at"], "provider": sig["provider"], "freshness": sig["freshness"],
            "main_reason": sig["main_reason"], "explanation": sig["explanation"], "payload": sig, "latest": {}, "notify_state": "sent",
            "notified_at": NOW.isoformat(), "notify_note": None, **kw}


@pytest.fixture(scope="module")
def rendered(tmp_path_factory):
    inp = make_inputs(1, events=[{"event": "CPI", "currency": "EUR", "importance": 3, "hours_until": 10.0, "scheduled_at": "2026-03-04T20:05:00+00:00"}])
    inp.news[0]["headline"] = "<img src=x onerror=alert(1)> Rate decision"
    inp.news[0]["url"] = "javascript:alert(1)"
    buy = S.classify(inp)
    sell = S.classify(make_inputs(-1))
    wait = S.classify(make_inputs(1, tech=make_tech(1, indicators={"macd": 0.0001, "macd_signal": 0.0003, "macd_hist": -0.0002})))
    rows = [_row(1, "EUR/USD", buy), _row(2, "USD/JPY", sell), _row(3, "GBP/USD", wait)]
    events = [{"scheduled_at": "2026-03-04T20:05:00+00:00", "currency": "EUR", "event_name": "CPI", "importance": 3}]
    extra = {"timeframes": ["1h"], "scan": {"interval_seconds": 300, "last_status": "ok", "last_finished_at": NOW.isoformat()},
             "config": S.SignalConfig().to_dict(), "config_error": None, "factor_labels": S.FACTOR_LABELS, "disclaimer": S.SIGNAL_DISCLAIMER}
    fixtures = {
        "/api/signals/board": {**S.build_board(rows, events), **extra},
        "__empty_board": {**S.build_board([rows[2]], []), **extra},
        "/api/signals": {"signals": [S.signal_brief(r) for r in rows], "count": 3, "disclaimer": S.SIGNAL_DISCLAIMER},
        "/api/signals/ID": rows[0],
        "/api/signals/run": {"queued": True},
        "/api/admin/settings/signal_config": {"ok": True},
        "/api/admin/settings/signal_timeframes": {"ok": True},
        "/api/overview": {"market": {"market_open": True, "active_sessions": ["London"]}, "analysis_paused": False, "primary_timeframe": "1h",
                          "pairs": [{"symbol": "EUR/USD", "freshness": "fresh"}], "quotes": [], "news": [], "events": [], "research": [],
                          "strategy_performance": [], "notifications": [], "health": "ok"},
    }
    fx = tmp_path_factory.mktemp("dash") / "fixtures.json"
    fx.write_text(json.dumps(fixtures, default=str))
    r = subprocess.run([NODE, str(ROOT / "tests/web/run_dashboard.js"), str(ROOT / "marketmind/web/static/app.js"), str(fx)],
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def test_page_is_registered_and_shows_the_board(rendered):
    html = rendered["signals_viewer"]
    assert rendered["page_registered"]
    for text in ("Highest-ranked", "WAIT</span> / no setup", "Conflicting market conditions", "Upcoming important economic events",
                 "1 BUY and 1 SELL research scenario(s) active", "not a trade instruction"):
        assert text in html, text
    assert "EUR/USD" in html and "USD/JPY" in html and "GBP/USD" in html
    assert "momentum is negative" in html                       # the conflicting indicator is displayed, not hidden


def test_history_table_has_required_columns_and_filters(rendered):
    html = rendered["signals_admin"]
    for col in ("Currency pair", "Classification", "Detection time", "Confidence", "Main reasoning", "Supporting indicators",
                "Contradictory evidence", "News context", "Historical performance (backtested)"):
        assert f">{col}</th>" in html, col
    for name in ('name="classification"', 'name="pair"', 'name="timeframe"', 'name="from"', 'name="to"'):
        assert name in html
    q = rendered["filter_request"]
    assert "classification=BUY" in q and "pair=EUR%2FUSD" in q and "timeframe=1h" in q
    assert "date_from=2026-03-01T00%3A00%3A00Z" in q and "date_to=2026-03-31T23%3A59%3A59Z" in q and "current_only=true" in q
    assert rendered["filter_hash"] == "#/signals/classification=SELL&pair=GBP%2FUSD&from=2026-03-02"
    assert "ema_trend 1h: 64 trades, win 44%, PF 1.31 (out-of-sample)" in html


def test_roles_control_buttons(rendered):
    assert "Run signal scan now" in rendered["signals_admin"] and "Classification rules (admin)" in rendered["signals_admin"]
    assert "Run signal scan now" not in rendered["signals_viewer"] and "Classification rules (admin)" not in rendered["signals_viewer"]


def test_detail_view_shows_all_evidence_and_is_escaped(rendered):
    d = rendered["detail"]
    assert rendered["detail_scrolled"]
    for text in ("Research Classification: BUY Scenario", "Technical indicator readings", "Supporting strategies", "Why this classification",
                 "Evidence supporting the scenario", "Evidence against the scenario", "Conditions that would invalidate it",
                 "Alternative market scenario", "HYPOTHETICAL RESEARCH CALCULATIONS ONLY", "Relevant financial news", "Upcoming economic events",
                 "BACKTESTED — not live results", "Confidence score", "NOT a probability of profit", "Data provider and freshness",
                 "Cost assumptions (pips)", "spread 0.8 + slippage 0.2 + commission 0", "EMA Trend Following (1h)"):
        assert text in d, text
    assert "<img src=x" not in d and "&lt;img src=x" in d       # headline from a feed is escaped
    assert 'href="javascript:' not in d                         # non-http links from feeds are never rendered as links


def test_actions_call_the_real_endpoints_with_csrf(rendered):
    assert rendered["run_call"]["method"] == "POST" and rendered["run_call"]["csrf"] == "csrf-token"
    assert rendered["config_call"]["method"] == "PUT" and rendered["config_call"]["body"] == {"min_confirmations": 8}
    assert rendered["tfs_call"]["body"] == ["1h", "4h"]
    assert rendered["bad_json_error"] == "rules must be valid JSON"


def test_no_setup_message_and_overview_card(rendered):
    assert "No sufficiently strong research scenario detected." in rendered["signals_empty"]
    assert "No signals match these filters yet." in rendered["signals_empty"]
    ov = rendered["overview"]
    assert "BUY / SELL research signals" in ov and "EUR/USD" in ov and "100/100" in ov
