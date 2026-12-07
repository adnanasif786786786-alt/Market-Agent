
import pandas as pd

from marketmind.core import mtf, ranking, scenarios
from marketmind.core.candles import resample_closed
from marketmind.core.price_action import Level, candlestick_patterns, confirmed_swings, market_structure, support_resistance
from marketmind.core.strategies import check_causality
from marketmind.core.strategies.base import Strategy, StrategyMeta
from marketmind.core.timeframes import Timeframe
from tests.conftest import synthetic_ohlc


class Leaky(Strategy):
    meta = StrategyMeta("leaky", "Leaky", "uses tomorrow's close", "", "", ["x"], ["1h"], "", "")

    def _signals(self, df, tf):
        up = df["close"].shift(-1) > df["close"]
        return pd.DataFrame({"long_entry": up, "short_entry": ~up})


def test_causality_guard_catches_lookahead(h1):
    assert check_causality(Leaky(), h1, Timeframe.H1)


def test_confirmed_swings_are_causal(h1):
    full = confirmed_swings(h1)
    part = confirmed_swings(h1.iloc[:700])
    pd.testing.assert_frame_equal(part, full.iloc[:700])


def test_support_resistance_and_structure(h1):
    lv = support_resistance(h1)
    assert lv and all(l.kind in ("support", "resistance") for l in lv)
    last = h1["close"].iloc[-1]
    assert all((l.price < last) == (l.kind == "support") for l in lv)
    assert market_structure(h1)["structure"] in {"uptrend", "downtrend", "range"}


def test_engulfing_pattern():
    df = pd.DataFrame({"open": [1.10, 1.0950], "high": [1.1010, 1.1080], "low": [1.0940, 1.0945], "close": [1.0950, 1.1060]},
                      index=pd.date_range("2024-01-02", periods=2, freq="1h", tz="UTC"))
    p = candlestick_patterns(df)
    assert p["bullish_engulfing"].iloc[1] and not p["bearish_engulfing"].iloc[1]


def test_mtf_detects_conflict():
    up = synthetic_ohlc(n=900, drift=0.0012, vol=0.0004, regime=False, seed=1)
    down = synthetic_ohlc(n=300, drift=-0.0015, vol=0.0004, regime=False, seed=2)
    r = mtf.multi_timeframe({Timeframe.D1: up, Timeframe.H1: down})
    assert r["status"] == "ok"
    assert r["conflicts"] and r["label"] == "conflicting"
    aligned = mtf.multi_timeframe({Timeframe.D1: up, Timeframe.H4: resample_closed(up, Timeframe.H1, Timeframe.H4)})
    assert aligned["label"] in ("aligned_bullish", "mixed")
    assert mtf.multi_timeframe({Timeframe.H1: up.iloc[:10]})["status"] == "insufficient_data"


def _ev(**kw):
    base = dict(pair="EUR/USD", observed_price=1.1, observed_at="2024-03-06T12:00:00+00:00", provider="test",
                trend_score=0.8, momentum_score=0.6, mtf={"status": "ok", "agreement": 0.7, "conflicts": []},
                atr_percentile=0.5, freshness="fresh", strategies_evaluated=10,
                signals=[ranking.StrategySignal(s, 1, "1h", 1.4, 60) for s in ("a", "b", "c")])
    base.update(kw)
    return ranking.PairEvidence(**base)


def test_ranking_qualifies_strong_aligned_evidence():
    r = ranking.rank_pair(_ev())
    assert r["qualifies"] and r["direction"] == "bullish" and r["confidence"] in ("medium", "high")
    assert r["supporting"] and "components" in r and "weights" in r


def test_ranking_refuses_weak_or_risky_evidence():
    stale = ranking.rank_pair(_ev(freshness="stale"))
    assert not stale["qualifies"] and any("Data quality" in a for a in stale["reasons_to_avoid"])
    event = ranking.rank_pair(_ev(events=[{"event": "NFP", "currency": "USD", "importance": 3, "hours_until": 1.0}]))
    assert not event["qualifies"] and any("event risk" in a for a in event["reasons_to_avoid"])
    conflict = ranking.rank_pair(_ev(mtf={"status": "ok", "agreement": 0.1, "conflicts": [{"explanation": "D1 vs H1"}]}))
    assert not conflict["qualifies"]
    lonely = ranking.rank_pair(_ev(signals=[ranking.StrategySignal("a", 1, "1h", 1.4, 60)]))
    assert not lonely["qualifies"]


def test_rank_all_manufactures_nothing():
    weak = [_ev(pair=p, trend_score=0.05, momentum_score=-0.05, signals=[], mtf={"status": "ok", "agreement": 0.0, "conflicts": []})
            for p in ("EUR/USD", "GBP/USD")]
    out = ranking.rank_all(weak)
    assert out["opportunities"] == [] and "No pair met" in out["summary"]


def test_scenarios_are_labelled_and_consistent():
    r = ranking.rank_pair(_ev())
    levels = [Level(1.0950, "support", 3, ""), Level(1.1080, "resistance", 2, ""), Level(1.1150, "resistance", 2, "")]
    sc = scenarios.build_scenarios(r, 1.1000, 0.0020, levels, 0.0001)
    assert [s["kind"] for s in sc] == ["bullish", "bearish", "neutral"] and sc[0]["role"] == "primary"
    bull = sc[0]
    assert bull["invalidation"] < bull["entry_zone"][0] < bull["entry_zone"][1] < bull["targets"][0]
    assert all(rr and rr > 0 for rr in bull["risk_reward"])
    assert all("not a trade instruction" in s["label"] for s in sc)
    assert scenarios.build_scenarios(r, 1.1, 0, levels, 0.0001) == []
