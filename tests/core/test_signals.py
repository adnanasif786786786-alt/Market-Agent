"""BUY / SELL / WAIT research-signal engine tests.

The readings below are hand-built test fixtures used only to exercise the classifier's rules. They are never
stored or shown by the application, which classifies real provider data only.
"""
from datetime import datetime, timedelta, timezone

import pandas as pd
import pytest

from marketmind.core import signals as S
from marketmind.core.signal_email import render_signal_email, signal_subject
from tests.conftest import synthetic_ohlc

NOW = datetime(2026, 3, 4, 10, 5, tzinfo=timezone.utc)
PERIODS = {"ema_fast": 20, "ema_mid": 50, "ema_slow": 200, "rsi": 14, "adx": 14, "atr": 14, "macd": [12, 26, 9]}
STRATS = [("ema_trend", "EMA Trend Following"), ("macd_momentum", "MACD Momentum"), ("supertrend", "Supertrend Trend Following")]


def make_tech(d=1, **over):
    c, a = 1.1000, 0.0010
    t = {
        "bars": 600, "last_bar": "2026-03-04T09:00:00+00:00", "close": c,
        "indicators": {"ema_fast": c - d * 0.0010, "ema_mid": c - d * 0.0025, "ema_slow": c - d * 0.0050, "rsi": 60.0 if d > 0 else 40.0,
                       "macd": d * 0.0004, "macd_signal": d * 0.0002, "macd_hist": d * 0.0002, "adx": 28.0,
                       "plus_di": 27.0 if d > 0 else 12.0, "minus_di": 12.0 if d > 0 else 27.0, "atr": a},
        "periods": PERIODS,
        "trend": {"trend": "uptrend" if d > 0 else "downtrend", "score": 0.8 * d, "ma_bias": d, "structure": "uptrend" if d > 0 else "downtrend"},
        "structure": {"structure": "uptrend" if d > 0 else "downtrend"},
        # backing level 1.5 ATR behind price, opposing level 3 ATR ahead
        "levels": [{"price": c - d * 0.0015, "kind": "support" if d > 0 else "resistance", "touches": 3, "last_touch": ""},
                   {"price": c + d * 0.0030, "kind": "resistance" if d > 0 else "support", "touches": 2, "last_touch": ""}],
        "patterns": [], "breakout": False, "breakdown": False, "atr_percentile": 0.5,
    }
    ind_over = over.pop("indicators", {})
    t.update(over)
    t["indicators"] = {**t["indicators"], **ind_over}
    return t


def make_inputs(d=1, **over):
    lab = "bullish" if d > 0 else "bearish"
    base = dict(
        pair="EUR/USD", timeframe="1h", detected_at=NOW.isoformat(), tech=make_tech(d),
        mtf={"status": "ok", "agreement": 0.6 * d, "conflicts": [],
             "timeframes": [{"timeframe": tf, "status": "ok", "label": lab} for tf in ("1d", "4h", "1h", "15m")]},
        news=[{"headline": "Central bank statement", "publisher": "Test Publisher", "url": "https://example.org/n1",
               "published_at": "2026-03-04T08:00:00+00:00", "bias": 1.0 * d, "relevance": 0.9, "nature": "confirmed_announcement"}],
        events=[], calendar_available=True,
        strategy_signals=[{"slug": s, "name": n, "timeframe": "1h", "direction": d, "bars_since_entry": 2} for s, n in STRATS],
        strategies_evaluated=12,
        backtests=[{"strategy": "ema_trend", "timeframe": "1h", "mode": "walk_forward", "is_oos": True, "total_trades": 64, "win_rate": 0.44,
                    "profit_factor": 1.31, "expectancy_r": 0.12, "max_drawdown_pct": -6.2,
                    "costs": {"spread_pips": 0.8, "slippage_pips": 0.2, "commission_pips": 0.0}, "data_from": "2024-03-01", "data_to": "2026-03-01"}],
        freshness="fresh", missing_ratio=0.0, provider="oanda", price_mode="realtime")
    base.update(over)
    return S.SignalInputs(**base)


def status(sig, factor):
    return next(f["status"] for f in sig["factors"] if f["factor"] == factor)


# ------------------------------------------------------------------ BUY / SELL / WAIT
def test_buy_classification_with_full_explanation():
    sig = S.classify(make_inputs(1))
    assert sig["classification"] == "BUY" and sig["lean"] == "bullish"
    assert sig["confirmations"] == 12 and sig["contradictions"] == 0
    assert sig["confidence"]["score"] == 100.0 and sig["confidence"]["band"] == "high"
    assert "NOT a probability of profit" in sig["confidence"]["note"]
    assert "Research Classification: BUY Scenario" in sig["explanation"]
    assert "This is a hypothetical bullish research scenario, not a guaranteed prediction." in sig["explanation"]
    assert [s["slug"] for s in sig["supporting_strategies"]] == ["ema_trend", "macd_momentum", "supertrend"]
    assert sig["invalidation"] and sig["alternative"]["text"].startswith("Bearish alternative")
    hyp = sig["hypothetical_levels"]
    assert "HYPOTHETICAL" in hyp["label"] and hyp["invalidation"] < sig["observed_price"] < hyp["targets"][0]
    assert sig["backtests"][0]["costs"]["spread_pips"] == 0.8 and "BACKTESTED" in sig["backtest_note"]


def test_sell_classification_mirrors_buy():
    sig = S.classify(make_inputs(-1))
    assert sig["classification"] == "SELL" and sig["lean"] == "bearish" and sig["confidence"]["score"] == 100.0
    assert "Research Classification: SELL Scenario" in sig["explanation"]
    assert "hypothetical bearish research scenario, not a guaranteed prediction" in sig["explanation"]
    hyp = sig["hypothetical_levels"]
    assert hyp["invalidation"] > sig["observed_price"] > hyp["targets"][0]


def test_wait_when_evidence_is_insufficient():
    tech = make_tech(1, trend={"trend": "mixed", "score": 0.1, "ma_bias": 1, "structure": "range"}, structure={"structure": "range"},
                     indicators={"adx": 14.0, "rsi": 50.5})
    sig = S.classify(make_inputs(1, tech=tech, strategy_signals=[], news=[],
                                 mtf={"status": "ok", "agreement": 0.05, "conflicts": [], "timeframes": []}))
    assert sig["classification"] == "WAIT"
    assert S.NO_SETUP_MESSAGE in sig["conclusion"] and "WAIT / NO CLEAR SETUP" in sig["explanation"]
    assert any("Required confirmation missing" in r for r in sig["wait_reasons"])
    assert sig["hypothetical_levels"] is None and sig["invalidation"] == []


def test_balanced_evidence_has_no_lean():
    sig = S.classify(S.SignalInputs("EUR/USD", "1h", NOW.isoformat()))
    assert sig["classification"] == "WAIT" and sig["lean"] == "none" and sig["confidence"]["score"] == 0


def test_never_from_a_single_indicator():
    # only RSI points up; everything else is neutral or missing
    tech = make_tech(1, trend={"trend": "mixed", "score": 0, "ma_bias": 1, "structure": "range"}, structure={"structure": "range"}, levels=[],
                     indicators={"ema_fast": 1.1001, "ema_mid": 1.0999, "macd": 0.0, "macd_signal": 0.0, "macd_hist": 0.0, "adx": 10.0})
    loose = S.SignalConfig.from_dict({"min_confirmations": 3, "min_confidence": 0, "max_contradictions": 12,
                                      "factors": {f: {"mode": "optional"} for f in S.FACTORS}})
    sig = S.classify(make_inputs(1, tech=tech, mtf={}, news=[], strategy_signals=[], calendar_available=False), loose)
    assert sig["classification"] == "WAIT" and sig["confirmations"] < 3
    with pytest.raises(ValueError, match="single indicator"):
        S.SignalConfig.from_dict({"min_confirmations": 1})
    with pytest.raises(ValueError, match="single indicator"):
        S.SignalConfig.from_dict({"factors": {f: {"mode": "off"} for f in S.FACTORS if f != "rsi"}})


def test_config_validation_and_overrides():
    cfg = S.SignalConfig.from_dict({"adx_min": 25, "factors": {"news": {"mode": "optional", "weight": 4}}})
    assert cfg.adx_min == 25 and cfg.factors["news"] == {"mode": "optional", "weight": 4} and cfg.factors["trend"]["mode"] == "required"
    for bad in ({"nonsense": 1}, {"factors": {"moon_phase": {"mode": "required"}}}, {"factors": {"rsi": {"mode": "always"}}},
                {"rsi_buy_min": 40, "rsi_sell_max": 48}, {"min_confidence": 140}, {"strategy_scope": "some"}):
        with pytest.raises(ValueError):
            S.SignalConfig.from_dict(bad)


# ------------------------------------------------------------------ conflicting indicators are explained, never hidden
def test_conflicting_indicator_blocks_by_default_and_is_named():
    tech = make_tech(1, indicators={"macd": 0.0001, "macd_signal": 0.0003, "macd_hist": -0.0002})
    sig = S.classify(make_inputs(1, tech=tech))
    assert sig["classification"] == "WAIT" and status(sig, "macd") == "contradicts"
    assert any(r.startswith("MACD contradicts the scenario") for r in sig["wait_reasons"])
    assert any("momentum is negative" in e for e in sig["evidence_against"])


def test_conflicting_indicator_is_reported_inside_a_buy_when_allowed():
    tech = make_tech(1, indicators={"macd": 0.0001, "macd_signal": 0.0003, "macd_hist": -0.0002})
    cfg = S.SignalConfig.from_dict({"factors": {"macd": {"mode": "optional"}}})
    sig = S.classify(make_inputs(1, tech=tech), cfg)
    assert sig["classification"] == "BUY" and sig["contradictions"] == 1
    assert sig["confidence"]["score"] == 88.0          # 100 − 8 (lost) − 4 (half-weight penalty)
    assert any("momentum is negative" in e for e in sig["evidence_against"])
    assert "Conflicting Evidence:\n- MACD is below its signal line" in sig["explanation"]
    assert any("MACD" in c for c in sig["conflict_summary"])


def test_timeframe_conflict_and_overbought_are_surfaced():
    mtf = {"status": "ok", "agreement": 0.4, "timeframes": [{"timeframe": "1d", "status": "ok", "label": "bearish"}, {"timeframe": "1h", "status": "ok", "label": "bullish"}],
           "conflicts": [{"higher": "1d", "lower": "1h", "explanation": "1d broader trend is bearish (-0.50) while 1h momentum is bullish (+0.80)."}]}
    sig = S.classify(make_inputs(1, mtf=mtf))
    assert sig["classification"] == "WAIT" and status(sig, "multi_timeframe") == "neutral"
    assert any("1d broader trend is bearish" in e for e in sig["evidence_against"])
    hot = S.classify(make_inputs(1, tech=make_tech(1, indicators={"rsi": 76.0})))
    assert hot["classification"] == "BUY" and status(hot, "rsi") == "neutral"
    assert any("overbought" in e for e in hot["evidence_against"])
    strict = S.classify(make_inputs(1, tech=make_tech(1, indicators={"rsi": 76.0})), S.SignalConfig.from_dict({"rsi_extreme_contradicts": True}))
    assert strict["classification"] == "WAIT"


def test_support_resistance_room():
    tech = make_tech(1)
    tech["levels"][1]["price"] = 1.1004     # resistance only 0.4 ATR above price
    sig = S.classify(make_inputs(1, tech=tech))
    assert status(sig, "support_resistance") == "contradicts" and sig["classification"] == "WAIT"
    assert any("limited room" in r for r in sig["wait_reasons"])


# ------------------------------------------------------------------ stale data
@pytest.mark.parametrize("fresh", ["stale", "no_data"])
def test_stale_or_missing_data_is_always_wait(fresh):
    sig = S.classify(make_inputs(1, freshness=fresh))
    assert sig["classification"] == "WAIT" and sig["data_problem"] is True and sig["confidence"]["score"] == 0
    assert any("No BUY or SELL label" in r for r in sig["wait_reasons"])
    assert S.classify(make_inputs(1, freshness=fresh), previous="BUY")["classification"] == "WAIT"   # an active scenario is not held on bad data


def test_market_closed_and_missing_candles():
    assert S.classify(make_inputs(1, freshness="market_closed"))["classification"] == "WAIT"
    gaps = S.classify(make_inputs(1, missing_ratio=0.3))
    assert gaps["classification"] == "WAIT" and any("missing" in r for r in gaps["wait_reasons"])
    some = S.classify(make_inputs(1, missing_ratio=0.1))
    assert some["classification"] == "BUY" and some["confidence"]["score"] == 90.0 and some["confidence"]["data_quality_multiplier"] == 0.9


def test_delayed_prices_are_flagged():
    sig = S.classify(make_inputs(1, price_mode="delayed", provider="twelvedata"))
    assert any("may be delayed" in e for e in sig["evidence_against"]) and "mode: delayed" in sig["data_note"]


# ------------------------------------------------------------------ news impact
def test_news_impact():
    with_news = S.classify(make_inputs(1))
    no_news = S.classify(make_inputs(1, news=[]))
    assert status(with_news, "news") == "confirms" and status(no_news, "news") == "neutral"
    assert no_news["classification"] == "BUY" and no_news["confidence"]["score"] == 92.0 < with_news["confidence"]["score"]
    opposing = [{"headline": "Surprise rate cut announced", "publisher": "Test Bank", "url": "u", "published_at": None, "bias": -1.0,
                 "relevance": 0.9, "nature": "confirmed_announcement"}]
    against = S.classify(make_inputs(1, news=opposing))
    assert against["classification"] == "WAIT" and status(against, "news") == "contradicts"
    assert any("Financial news contradicts" in r and "Surprise rate cut announced" in r for r in against["wait_reasons"])
    assert against["news"][0]["headline"] == "Surprise rate cut announced"


def test_rumours_count_half_and_are_labelled():
    confirmed = [{"headline": "h", "publisher": "p", "bias": 0.3, "relevance": 0.8, "nature": "report"}]
    rumour = [{**confirmed[0], "nature": "rumor"}]
    assert S.news_score(rumour) < S.news_score(confirmed)
    sig = S.classify(make_inputs(1, news=[{**confirmed[0], "bias": 1.0, "nature": "rumor"}]))
    assert "[UNCONFIRMED]" in next(f["text"] for f in sig["factors"] if f["factor"] == "news")


# ------------------------------------------------------------------ economic event warnings
def test_imminent_high_impact_event_forces_wait():
    ev = [{"event": "Non Farm Payrolls", "currency": "USD", "importance": 3, "hours_until": 1.0, "scheduled_at": "2026-03-04T11:05:00+00:00"}]
    sig = S.classify(make_inputs(1, events=ev))
    assert sig["classification"] == "WAIT" and status(sig, "economic_calendar") == "contradicts"
    assert any("Non Farm Payrolls" in r for r in sig["wait_reasons"])
    assert sig["events"][0]["event"] == "Non Farm Payrolls"


def test_active_scenario_is_kept_through_an_event_unless_configured_otherwise():
    ev = [{"event": "Non Farm Payrolls", "currency": "USD", "importance": 3, "hours_until": 1.0, "scheduled_at": "2026-03-04T11:05:00+00:00"}]
    held = S.classify(make_inputs(1, events=ev), previous="BUY")
    assert held["classification"] == "BUY" and held["contradictions"] == 1 and held["confidence"]["score"] == 88.0
    assert any("Non Farm Payrolls" in e for e in held["evidence_against"])           # still shown as evidence against
    strict = S.SignalConfig.from_dict({"hold_through_events": False})
    assert S.classify(make_inputs(1, events=ev), strict, previous="BUY")["classification"] == "WAIT"
    assert S.classify(make_inputs(-1, events=ev), previous="BUY")["classification"] == "WAIT"   # never opens a new (opposite) scenario


def test_later_event_is_a_warning_not_a_block():
    ev = [{"event": "CPI", "currency": "EUR", "importance": 3, "hours_until": 10.0, "scheduled_at": "2026-03-04T20:05:00+00:00"}]
    sig = S.classify(make_inputs(1, events=ev))
    assert sig["classification"] == "BUY" and status(sig, "economic_calendar") == "neutral"
    assert any("could increase volatility" in e and "EUR CPI" in e for e in sig["evidence_against"])


def test_calendar_unavailable_is_stated():
    sig = S.classify(make_inputs(1, calendar_available=False))
    assert status(sig, "economic_calendar") == "unavailable"
    assert any("event risk is unknown" in e for e in sig["evidence_against"])


# ------------------------------------------------------------------ strategies
def test_strategy_agreement_rules():
    one = S.classify(make_inputs(1, strategy_signals=[{"slug": "ema_trend", "name": "EMA Trend Following", "timeframe": "1h", "direction": 1}]))
    assert one["classification"] == "WAIT" and status(one, "strategy_agreement") == "neutral"
    opp = [{"slug": s, "name": n, "timeframe": "1h", "direction": -1} for s, n in STRATS]
    assert status(S.classify(make_inputs(1, strategy_signals=opp)), "strategy_agreement") == "contradicts"
    mixed = [{"slug": "ema_trend", "name": "EMA", "timeframe": "1h", "direction": 1}, {"slug": "ema_trend", "name": "EMA", "timeframe": "4h", "direction": -1}]
    long, short, mx = S.strategy_votes(make_inputs(1, strategy_signals=mixed), S.SignalConfig())
    assert not long and not short and len(mx) == 1
    unvalidated = S.classify(make_inputs(1, backtests=[]))
    assert unvalidated["classification"] == "BUY" and any("historical reliability here is unknown" in e for e in unvalidated["evidence_against"])


def test_strategy_stance_state_machine():
    idx = pd.date_range("2026-03-02", periods=10, freq="1h", tz="UTC")
    sig = pd.DataFrame(False, index=idx, columns=["long_entry", "short_entry", "long_exit", "short_exit"])
    sig.iloc[2, 0] = True
    st = S.strategy_stance(sig)
    assert st["direction"] == 1 and st["bars_since_entry"] == 7 and st["entry_bar"] == idx[2].isoformat()
    assert S.strategy_stance(sig, max_age_bars=5)["direction"] == 0 and S.strategy_stance(sig, max_age_bars=5)["expired"]
    sig.iloc[6, 2] = True                                   # the strategy's own exit ends the stance
    assert S.strategy_stance(sig)["direction"] == 0
    sig.iloc[8, 1] = True                                   # later short entry
    assert S.strategy_stance(sig)["direction"] == -1


# ------------------------------------------------------------------ hold rules (no flip-flopping)
def test_active_scenario_is_held_within_margin_but_not_created():
    inp = make_inputs(1, strategy_signals=[], news=[])       # strategy agreement and news no longer confirm → 80 points
    inp.tech["indicators"]["adx"] = 12.0                     # ADX neutral → 74
    inp.tech["structure"] = {"structure": "range"}           # price action neutral → 68
    fresh = S.classify(inp)
    held = S.classify(inp, previous="BUY")
    assert fresh["classification"] == "WAIT" and held["classification"] == "BUY" and held["rule_set"] == "hold"
    assert held["confidence"]["score"] == 68.0
    assert any("already active" in w for w in held["why"])
    inp.tech["trend"] = {"trend": "downtrend", "score": -0.6, "ma_bias": -1, "structure": "downtrend"}
    assert S.classify(inp, previous="BUY")["classification"] == "WAIT"     # a required factor contradicting ends the hold


# ------------------------------------------------------------------ real candle path (deterministic synthetic series for the algorithm only)
def test_snapshot_from_candles_feeds_the_classifier():
    up = synthetic_ohlc(n=600, drift=0.0012, vol=0.0004, regime=False, seed=1)
    snap = S.technical_snapshot(up)
    assert snap["bars"] == 600 and snap["trend"]["trend"] == "uptrend" and snap["indicators"]["atr"] > 0
    sig = S.classify(S.SignalInputs("EUR/USD", "1h", NOW.isoformat(), tech=snap, freshness="fresh", provider="test"))
    assert sig["lean"] == "bullish" and status(sig, "trend") == "confirms"
    assert sig["classification"] == "WAIT"                   # a trend alone never produces BUY
    down = synthetic_ohlc(n=600, drift=-0.0012, vol=0.0004, regime=False, seed=2)
    sig_d = S.classify(S.SignalInputs("EUR/USD", "1h", NOW.isoformat(), tech=S.technical_snapshot(down), freshness="fresh"))
    assert sig_d["lean"] == "bearish" and status(sig_d, "trend") == "confirms"
    assert S.technical_snapshot(up.iloc[:10]) is None


# ------------------------------------------------------------------ fingerprints and change detection
def test_fingerprint_ignores_noise_and_tracks_material_change():
    a = S.classify(make_inputs(1))
    b = S.classify(make_inputs(1, tech=make_tech(1, close=1.1002, indicators={"rsi": 61.7})))
    assert a["fingerprint"] == b["fingerprint"]                                         # same statuses, different decimals
    c = S.classify(make_inputs(1, news=[]))
    assert c["classification"] == "BUY" and c["fingerprint"] != a["fingerprint"]        # a factor changed status
    d = S.classify(make_inputs(1, strategy_signals=make_inputs(1).strategy_signals[:2]))
    assert d["fingerprint"] != a["fingerprint"]                                         # supporting strategies changed
    w1, w2 = S.classify(make_inputs(1, freshness="stale")), S.classify(make_inputs(-1, strategy_signals=[]))
    assert w1["fingerprint"] == w2["fingerprint"]                                       # WAIT is one state


def test_decide_transition_rules():
    buy, buy2, wait, sell = (S.classify(make_inputs(1)), S.classify(make_inputs(1, news=[])), S.classify(make_inputs(1, strategy_signals=[])),
                             S.classify(make_inputs(-1)))
    row = lambda sig, **kw: {"id": 1, "classification": sig["classification"], "fingerprint": sig["fingerprint"], "notify_state": "sent",
                             "change_type": "new_scenario", "previous_classification": None, "episode_notified": False, **kw}  # noqa: E731
    assert S.decide_transition(None, wait, NOW)["notify"] == "none"
    new = S.decide_transition(None, buy, NOW)
    assert (new["action"], new["change_type"], new["notify"]) == ("insert", "new_scenario", "now")
    assert S.decide_transition(row(buy), buy, NOW)["action"] == "touch"
    soon = S.decide_transition(row(buy), buy2, NOW, last_notified_at=NOW - timedelta(minutes=30))
    assert (soon["change_type"], soon["notify"]) == ("evidence_update", "deferred") and soon["notify_after"] == NOW + timedelta(minutes=90)
    assert S.decide_transition(row(buy), buy2, NOW, last_notified_at=NOW - timedelta(hours=3))["notify"] == "now"
    rev = S.decide_transition(row(buy), sell, NOW, last_notified_at=NOW - timedelta(minutes=5))
    assert (rev["change_type"], rev["notify"], rev["previous_classification"]) == ("reversal", "now", "BUY")
    assert S.decide_transition(row(buy), wait, NOW)["notify"] == "now"
    assert S.decide_transition(row(buy), wait, NOW, S.SignalRule(notify_on_withdrawal=False))["notify"] == "none"
    stale = S.classify(make_inputs(1, freshness="stale"))
    assert S.decide_transition(row(buy), stale, NOW)["notify"] == "none"                # covered by the data-feed alert
    assert S.decide_transition(row(buy, notify_state="failed"), wait, NOW)["notify"] == "none"   # reader never saw the BUY
    inherit = S.decide_transition(row(buy, notify_state="failed"), buy2, NOW)
    assert inherit["change_type"] == "new_scenario" and inherit["notify"] == "now"
    assert S.decide_transition(None, buy, NOW, S.SignalRule(min_confidence_to_email=101))["notify"] == "none"


# ------------------------------------------------------------------ duplicate prevention and recovery (in-memory store + mailer)
class FakeStore:
    def __init__(self):
        self.rows, self.now = [], NOW

    def current(self, pair, timeframe):
        return next((r for r in self.rows if r["is_current"] and r["pair"] == pair and r["timeframe"] == timeframe), None)

    def last_notified_at(self, pair, timeframe):
        ts = [r["notified_at"] for r in self.rows if r["pair"] == pair and r["timeframe"] == timeframe and r["notified_at"]]
        return max(ts) if ts else None

    def insert(self, sig, change_type, previous_classification, notify_state, notify_after, episode_notified):
        for r in self.rows:
            if r["is_current"] and r["pair"] == sig["pair"] and r["timeframe"] == sig["timeframe"]:
                r["is_current"] = False
                if r["notify_state"] in ("pending", "failed"):
                    r["notify_state"] = "skipped"
        row = {"id": len(self.rows) + 1, "pair": sig["pair"], "timeframe": sig["timeframe"], "classification": sig["classification"],
               "fingerprint": sig["fingerprint"], "payload": sig, "change_type": change_type, "previous_classification": previous_classification,
               "notify_state": notify_state, "notify_after": notify_after, "notify_attempts": 0, "notified_at": None, "is_current": True,
               "episode_notified": episode_notified, "touched": 0}
        self.rows.append(row)
        return row["id"]

    def touch(self, row_id, sig, replace_payload):
        self.rows[row_id - 1]["touched"] += 1

    def pending(self, now):
        return [r for r in self.rows if r["is_current"] and r["notify_state"] in ("pending", "failed")
                and (r["notify_after"] is None or r["notify_after"] <= now) and r["notify_attempts"] < S.MAX_NOTIFY_ATTEMPTS]

    def set_notify(self, row_id, state, note, count_attempt):
        r = self.rows[row_id - 1]
        r["notify_state"], r["notify_note"] = state, note
        r["notify_attempts"] += int(count_attempt)
        if state == "sent":
            r["notified_at"] = self.now


class FakeMailer:
    """Stands in for the Gmail sender + alert gate: one delivery per dedup key (the signal row id)."""

    def __init__(self):
        self.delivered, self.subjects, self.down, self.crash_after_send = set(), [], False, False

    def __call__(self, row):
        if self.down:
            return "failed", "SMTP connection refused"
        if row["id"] in self.delivered:
            return "suppressed", "duplicate"
        self.delivered.add(row["id"])
        self.subjects.append(render_signal_email(row["payload"], row["change_type"], row["previous_classification"])[0])
        if self.crash_after_send:
            raise RuntimeError("worker killed after the email left")
        return "sent", None


def scan(store, mailer, sig, minutes=0):
    store.now = store.now + timedelta(minutes=minutes)
    S.process_signal(store, sig, store.now)
    return S.deliver_pending(store, mailer, store.now)


def test_unchanged_scenario_sends_exactly_one_email():
    store, mail = FakeStore(), FakeMailer()
    for i in range(6):                                           # six scans, price drifting slightly, evidence unchanged
        scan(store, mail, S.classify(make_inputs(1, tech=make_tech(1, close=1.1000 + i * 0.00002))), minutes=5)
    assert mail.subjects == ["[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD"]
    assert len(store.rows) == 1 and store.rows[0]["touched"] == 5 and store.rows[0]["notify_state"] == "sent"


def test_material_change_sends_one_spaced_update():
    store, mail = FakeStore(), FakeMailer()
    scan(store, mail, S.classify(make_inputs(1)))
    out = scan(store, mail, S.classify(make_inputs(1, news=[])), minutes=10)       # evidence changed 10 minutes later
    assert len(mail.subjects) == 1 and out["sent"] == 0                             # spaced out, not sent yet
    scan(store, mail, S.classify(make_inputs(1, news=[])), minutes=30)
    assert len(mail.subjects) == 1
    scan(store, mail, S.classify(make_inputs(1, news=[])), minutes=90)              # 130 minutes after the first email
    assert mail.subjects[1] == "[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD (evidence update)"
    scan(store, mail, S.classify(make_inputs(1, news=[])), minutes=5)
    assert len(mail.subjects) == 2


def test_classification_changes_are_sent_immediately():
    store, mail = FakeStore(), FakeMailer()
    scan(store, mail, S.classify(make_inputs(1)))
    scan(store, mail, S.classify(make_inputs(-1)), minutes=5)
    scan(store, mail, S.classify(make_inputs(-1, strategy_signals=[]), previous="SELL"), minutes=5)   # still held
    scan(store, mail, S.classify(make_inputs(-1, strategy_signals=[], mtf={})), minutes=5)            # withdrawn
    scan(store, mail, S.classify(make_inputs(-1, strategy_signals=[], mtf={})), minutes=5)            # WAIT → WAIT: silent
    assert mail.subjects[0] == "[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD"
    assert mail.subjects[1] == "[MARKETMIND AI] SELL RESEARCH SCENARIO — EUR/USD (reversal from BUY)"
    assert mail.subjects[-1] == "[MARKETMIND AI] WAIT / NO CLEAR SETUP — EUR/USD (SELL scenario withdrawn)"
    assert len([s for s in mail.subjects if "WAIT" in s]) == 1


def test_stale_data_withdrawal_is_not_emailed_per_pair():
    store, mail = FakeStore(), FakeMailer()
    scan(store, mail, S.classify(make_inputs(1)))
    scan(store, mail, S.classify(make_inputs(1, freshness="stale")), minutes=5)
    assert len(mail.subjects) == 1 and store.current("EUR/USD", "1h")["classification"] == "WAIT"
    assert store.current("EUR/USD", "1h")["change_type"] == "withdrawn"


def test_email_failure_is_retried_until_delivered():
    store, mail = FakeStore(), FakeMailer()
    mail.down = True
    out = scan(store, mail, S.classify(make_inputs(1)))
    assert out["failed"] == 1 and store.rows[0]["notify_state"] == "failed" and not mail.subjects
    scan(store, mail, S.classify(make_inputs(1)), minutes=5)                        # still down
    mail.down = False
    out = scan(store, mail, S.classify(make_inputs(1)), minutes=5)                  # Gmail back → delivered once
    assert out["sent"] == 1 and len(mail.subjects) == 1 and store.rows[0]["notify_attempts"] == 3
    scan(store, mail, S.classify(make_inputs(1)), minutes=5)
    assert len(mail.subjects) == 1


def test_worker_crash_after_sending_does_not_duplicate_the_email():
    store, mail = FakeStore(), FakeMailer()
    mail.crash_after_send = True
    scan(store, mail, S.classify(make_inputs(1)))                                   # email left, state update lost
    assert store.rows[0]["notify_state"] == "failed" and len(mail.subjects) == 1
    mail.crash_after_send = False
    scan(store, mail, S.classify(make_inputs(1)), minutes=5)                        # restart: gate reports duplicate
    assert store.rows[0]["notify_state"] == "sent" and len(mail.subjects) == 1


def test_worker_crash_before_sending_is_recovered_on_next_scan():
    store, mail = FakeStore(), FakeMailer()
    S.process_signal(store, S.classify(make_inputs(1)), NOW)                        # row stored, worker dies before delivery
    assert store.rows[0]["notify_state"] == "pending" and not mail.subjects
    scan(store, mail, S.classify(make_inputs(1)), minutes=5)                        # next scan: unchanged scenario, pending email goes out
    assert len(mail.subjects) == 1 and len(store.rows) == 1


def test_gives_up_after_repeated_failures_and_never_emails_stale_withdrawal():
    store, mail = FakeStore(), FakeMailer()
    mail.down = True
    for _ in range(S.MAX_NOTIFY_ATTEMPTS + 2):
        scan(store, mail, S.classify(make_inputs(1)), minutes=5)
    assert store.rows[0]["notify_state"] == "skipped" and "gave up" in store.rows[0]["notify_note"]
    mail.down = False
    scan(store, mail, S.classify(make_inputs(1, strategy_signals=[], mtf={})), minutes=5)   # BUY the reader never saw is withdrawn
    assert mail.subjects == []


def test_notify_outcome_mapping():
    assert S.notify_outcome("sent", None) == ("sent", True)
    assert S.notify_outcome("suppressed", "duplicate") == ("sent", False)
    assert S.notify_outcome("suppressed", "hourly_cap") == ("pending", False)
    assert S.notify_outcome("suppressed", "rule_disabled") == ("skipped", False)
    assert S.notify_outcome("failed", "x") == ("failed", True)


# ------------------------------------------------------------------ email and dashboard board
def test_email_contains_all_required_fields_and_is_escaped():
    inp = make_inputs(1)
    inp.news[0]["headline"] = "<script>alert(1)</script> Rate decision"
    subject, html, text = render_signal_email(S.classify(inp), link="https://mm.example/#/signals")
    assert subject == "[MARKETMIND AI] BUY RESEARCH SCENARIO — EUR/USD"
    for label in ("1. Currency pair", "2. Research classification", "3. Detection timestamp", "4. Observed market price", "5. Timeframe",
                  "6. Market trend", "7. Technical indicator readings", "8. Supporting strategies", "9. Relevant financial news",
                  "10. Upcoming economic events", "11. Why the scenario received this classification", "12. Evidence supporting the scenario",
                  "13. Evidence against the scenario", "14. Conditions that would invalidate the scenario", "15. Alternative market scenario",
                  "16. Historical backtesting statistics", "17. Confidence score", "18. Data provider and"):
        assert label in html and label in text, label
    assert "<script>" not in html and "&lt;script&gt;" in html
    assert "HYPOTHETICAL RESEARCH CALCULATIONS ONLY" in html and "BACKTESTED" in html
    assert "NOT a probability of profit" in html and "never places orders" in html
    assert "spread 0.8 + slippage 0.2 + commission 0.0 pips" in text and "EMA Trend Following (1h)" in text
    assert signal_subject(S.classify(make_inputs(-1))) == "[MARKETMIND AI] SELL RESEARCH SCENARIO — EUR/USD"


def test_board_groups_and_reports_no_setup():
    def row(i, pair, sig):
        return {"id": i, "pair": pair, "timeframe": "1h", "classification": sig["classification"], "confidence": sig["confidence"]["score"],
                "detected_at": NOW.isoformat(), "main_reason": sig["main_reason"], "freshness": "fresh", "payload": sig}
    weak = S.classify(make_inputs(1, news=[]))
    conflicted = S.classify(make_inputs(1, tech=make_tech(1, indicators={"macd_hist": -0.0002, "macd": 0.0001, "macd_signal": 0.0003})))
    board = S.build_board([row(1, "EUR/USD", weak), row(2, "GBP/USD", S.classify(make_inputs(1))), row(3, "USD/JPY", S.classify(make_inputs(-1))),
                           row(4, "AUD/USD", conflicted)], events=[{"event_name": "CPI"}])
    assert [r["pair"] for r in board["buy"]] == ["GBP/USD", "EUR/USD"] and board["sell"][0]["pair"] == "USD/JPY"
    assert board["wait"][0]["pair"] == "AUD/USD" and board["conflicting"][0]["pair"] == "AUD/USD" and board["message"] is None
    empty = S.build_board([row(4, "AUD/USD", conflicted)])
    assert empty["message"] == "No sufficiently strong research scenario detected." and not empty["buy"] and not empty["sell"]
