from datetime import datetime, timezone

import pytest

from marketmind.core import ai_guard, alerts, reports, security
from marketmind.core.portfolio import ConversionUnavailable, PaperPortfolio, Quote, convert
from marketmind.core.retry import CircuitBreaker, CircuitOpen, TransientError, retry_call
from tests.conftest import synthetic_ohlc

MIDS = {"USD/JPY": 150.0, "EUR/USD": 1.10, "GBP/USD": 1.25}


def test_conversion():
    assert convert(150.0, "JPY", "USD", MIDS) == pytest.approx(1.0)
    assert convert(1.0, "EUR", "USD", MIDS) == pytest.approx(1.10)
    assert convert(1.0, "EUR", "GBP", MIDS) == pytest.approx(1.10 / 1.25)
    with pytest.raises(ConversionUnavailable):
        convert(1.0, "NZD", "USD", MIDS)


def test_paper_portfolio_round_trip_jpy():
    pf = PaperPortfolio("USD", 10_000)
    p = pf.open("USD/JPY", "long", 10_000, Quote("USD/JPY", 149.99, 150.01, "t0"), "t0", stop=149.0, target=152.0)
    assert p.entry_price == 150.01  # long fills at ask
    pf.close(p.id, Quote("USD/JPY", 151.01, 151.03, "t1"), "t1", {"USD/JPY": 151.02})
    assert p.pnl == pytest.approx(10_000 * 1.0 / 151.02, abs=0.01)
    snap = pf.snapshot({}, MIDS, "t2")
    assert snap["balance"] == pytest.approx(10_000 + p.pnl, abs=0.01) and "VIRTUAL" in snap["label"]
    assert pf.strategy_stats()["manual"]["trades"] == 1
    assert "USD/JPY" in pf.export_csv()


def test_paper_portfolio_validation_and_stops():
    pf = PaperPortfolio()
    q = Quote("EUR/USD", 1.0999, 1.1001, "t")
    with pytest.raises(ValueError):
        pf.open("EUR/USD", "long", 1000, q, "t", stop=1.2)
    p = pf.open("EUR/USD", "short", 1000, q, "t", stop=1.1050)
    closed = pf.check_stops({"EUR/USD": Quote("EUR/USD", 1.1049, 1.1051, "t2")}, MIDS, "t2")
    assert closed and closed[0].exit_reason == "stop" and p.pnl < 0


def _gate(sent=None, count=0, **rule_kw):
    sent = sent or set()
    rules = {c: alerts.AlertRule(c, cooldown_minutes=alerts.DEFAULT_COOLDOWN[c], recipients=["a@b.c"], **rule_kw)
             for c in alerts.CATEGORIES}
    return alerts.AlertGate(rules, lambda k, since: k in sent, lambda since: count, max_per_hour=5)


def test_alert_gate():
    now = datetime(2024, 3, 6, tzinfo=timezone.utc)
    c = alerts.AlertCandidate("breaking_news", "k1", "s", "<p>", "t")
    assert _gate().decide(c, now) == (True, "ok")
    assert _gate(sent={"k1"}).decide(c, now) == (False, "duplicate")
    assert _gate(count=5).decide(c, now) == (False, "hourly_cap")
    sysc = alerts.AlertCandidate("data_feed_failure", "k2", "s", "", "")
    assert _gate(count=99).decide(sysc, now)[0]  # failures are never hidden by the cap
    assert _gate(enabled=False).decide(c, now) == (False, "rule_disabled")
    with pytest.raises(ValueError):
        alerts.AlertRule("nonsense")


def test_volatility_spike():
    df = synthetic_ohlc(n=100, regime=False)
    assert alerts.volatility_spike(df) is None
    df.iloc[-1, df.columns.get_loc("high")] = df["close"].iloc[-1] * 1.02
    spike = alerts.volatility_spike(df)
    assert spike and spike["ratio"] >= 2.5


def test_report_rendering_escapes_and_disclaims():
    subj, html, text = reports.render_report("daily", "2024-03-06", {
        "movements": [{"pair": "EUR/USD", "close": 1.1, "change_pct": 0.25, "range_pips": 55, "provider": "x", "freshness": "fresh"}],
        "gbp_usd_news": [{"headline": "<script>alert(1)</script>", "publisher": "p", "published_at": "t", "nature": "n", "url": "u", "summary": ""}],
        "research": []})
    assert "<script>" not in html and "&lt;script&gt;" in html
    assert "not a trade instruction" in html.lower() or "trade instruction" in html
    assert "No pair met the research criteria" in text


def test_password_hashing_and_policy():
    h = security.hash_password("Correct-Horse-9")
    assert security.verify_password("Correct-Horse-9", h) and not security.verify_password("wrong-Horse-9", h)
    assert h != security.hash_password("Correct-Horse-9")  # salted
    with pytest.raises(ValueError):
        security.hash_password("short")
    assert not security.verify_password("x", "garbage")


def test_secret_box_and_redaction():
    box = security.SecretBox(security.generate_secrets_key())
    enc = box.encrypt("my-api-key-123")
    assert "my-api-key" not in enc and box.decrypt(enc) == "my-api-key-123"
    with pytest.raises(ValueError):
        security.SecretBox(security.generate_secrets_key()).decrypt(enc)
    s = security.redact('GET /time_series?apikey=abc123&symbol=EUR/USD Authorization: Bearer eyJhbGc.x "password": "hunter2"')
    assert "abc123" not in s and "eyJhbGc" not in s and "hunter2" not in s
    assert security.mask("abcdefghijkl").endswith("ijkl")


def test_ai_guard():
    facts = "EUR/USD score 0.62, RSI 58.3, 3 strategies agree"
    assert ai_guard.check("Momentum is constructive with RSI at 58.3 and 3 agreeing strategies.", facts)[0]
    assert not ai_guard.check("Price will reach 1.1250 next week.", facts)[0]
    assert not ai_guard.check("This setup is guaranteed to work.", facts)[0]


def test_retry_and_circuit_breaker():
    calls = {"n": 0}

    def flaky():
        calls["n"] += 1
        if calls["n"] < 3:
            raise TransientError("503")
        return "ok"

    assert retry_call(flaky, sleep=lambda s: None) == "ok" and calls["n"] == 3
    t = [0.0]
    cb = CircuitBreaker(failure_threshold=2, reset_after=10, clock=lambda: t[0])
    for _ in range(2):
        with pytest.raises(RuntimeError):
            cb.call(lambda: (_ for _ in ()).throw(RuntimeError("x")))
    with pytest.raises(CircuitOpen):
        cb.call(lambda: 1)
    t[0] = 11
    assert cb.state == "half_open" and cb.call(lambda: 1) == 1 and cb.state == "closed"
