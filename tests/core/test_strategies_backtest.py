import pandas as pd
import pytest

from marketmind.core.backtest import BacktestConfig, CostModel, run_backtest, train_test, walk_forward
from marketmind.core.strategies import ALL_STRATEGIES, check_causality, get_strategy
from marketmind.core.strategies.base import Strategy, StrategyMeta
from marketmind.core.timeframes import Timeframe


class Scripted(Strategy):
    """Test-only strategy with hand-placed signals."""
    meta = StrategyMeta("scripted", "Scripted", "test", "", "", [], [], "", "")

    def __init__(self, entries: dict[int, str], exits: tuple = (), **p):
        super().__init__({"stop_atr": 1.0, "rr": 2.0, "atr_n": 2, **p})
        self.entries, self.exits = entries, set(exits)

    def _signals(self, df, tf):
        n = len(df)
        s = pd.DataFrame(False, index=df.index, columns=["long_entry", "short_entry", "long_exit", "short_exit"])
        for i, d in self.entries.items():
            if i < n:
                s.iloc[i, 0 if d == "long" else 1] = True
        for i in self.exits:
            if i < n:
                s.iloc[i, 2] = s.iloc[i, 3] = True
        return s


def _flat_df(n=12, price=1.1000, rng=0.0010):
    idx = pd.date_range("2024-03-05", periods=n, freq="1h", tz="UTC")
    return pd.DataFrame({"open": price, "high": price + rng / 2, "low": price - rng / 2, "close": price, "volume": 1.0}, index=idx)


ZERO = BacktestConfig(costs=CostModel(0, 0, 0))


def test_strategy_metadata_complete():
    assert len(ALL_STRATEGIES) >= 14
    for slug, cls in ALL_STRATEGIES.items():
        m = cls.meta
        for f in ("name", "description", "entry_rules", "exit_rules", "market_conditions", "limitations"):
            assert getattr(m, f), f"{slug} missing {f}"
        assert m.indicators and m.timeframes


@pytest.mark.parametrize("slug", sorted(ALL_STRATEGIES))
def test_every_strategy_is_causal(slug, h1, m15):
    strat = get_strategy(slug)
    df, tf = (m15, Timeframe.M15) if strat.meta.intraday_only or slug == "multi_timeframe" else (h1, Timeframe.H1)
    assert check_causality(strat, df, tf) == []


def test_strategies_produce_signals(h1, m15):
    fired = 0
    for slug in ALL_STRATEGIES:
        s = get_strategy(slug)
        df, tf = (m15, Timeframe.M15) if s.meta.intraday_only else (h1, Timeframe.H1)
        fired += int(s.signals(df, tf)[["long_entry", "short_entry"]].any().any())
    assert fired >= 12


def test_session_strategy_inactive_on_daily(h1):
    s = get_strategy("london_session")
    assert not s.signals(h1, Timeframe.D1).any().any()


def test_entry_fills_next_open_and_target_r():
    df = _flat_df()
    df.iloc[5, df.columns.get_loc("high")] = 1.1000 + 0.0025  # bar 5 reaches target (2R, R = 1 ATR = 0.001)
    res = run_backtest(df, Scripted({3: "long"}), Timeframe.H1, "EUR/USD", ZERO)
    t = res.trades[0]
    assert t.entry_ts == df.index[4].isoformat() and t.entry_price == pytest.approx(1.1000)
    assert t.exit_reason == "target" and t.r_multiple == pytest.approx(2.0)
    assert t.pips == pytest.approx(20.0)


def test_stop_assumed_first_when_both_touched():
    df = _flat_df()
    df.iloc[5, df.columns.get_loc("high")] = 1.1030
    df.iloc[5, df.columns.get_loc("low")] = 1.0980
    t = run_backtest(df, Scripted({3: "long"}), Timeframe.H1, "EUR/USD", ZERO).trades[0]
    assert t.exit_reason == "stop" and t.r_multiple == pytest.approx(-1.0)


def test_costs_are_charged_on_both_sides():
    df = _flat_df()
    cfg = BacktestConfig(costs=CostModel(spread_pips=1.0, slippage_pips=0.5, commission_pips=0.0))
    t = run_backtest(df, Scripted({3: "long"}, exits=(6,)), Timeframe.H1, "EUR/USD", cfg).trades[0]
    assert t.entry_price == pytest.approx(1.1000 + 0.0001)
    assert t.exit_reason == "signal"
    assert t.pips == pytest.approx(-2.0)  # (0.5 spread + 0.5 slip) × 2 sides


def test_gap_through_stop_fills_at_open():
    df = _flat_df()
    df.iloc[6, df.columns.get_loc("open")] = 1.0950
    df.iloc[6, df.columns.get_loc("low")] = 1.0940
    df.iloc[6, df.columns.get_loc("high")] = 1.0955
    t = run_backtest(df, Scripted({3: "long"}), Timeframe.H1, "EUR/USD", ZERO).trades[0]
    assert t.exit_reason == "stop_gap" and t.exit_price == pytest.approx(1.0950)


def test_signal_on_last_bar_is_not_filled():
    df = _flat_df()
    assert run_backtest(df, Scripted({11: "long"}), Timeframe.H1, "EUR/USD", ZERO).trades == []
    assert run_backtest(df, Scripted({}), Timeframe.H1, "EUR/USD", ZERO).metrics["total_trades"] == 0


def test_jpy_pip_size():
    df = _flat_df(price=150.00, rng=0.10)
    df.iloc[5, df.columns.get_loc("high")] = 150.30
    t = run_backtest(df, Scripted({3: "long"}), Timeframe.H1, "USD/JPY", ZERO).trades[0]
    assert t.pips == pytest.approx(20.0)


def test_metrics_and_cost_monotonicity(h1):
    s = get_strategy("ma_crossover")
    cheap = run_backtest(h1, s, Timeframe.H1, "EUR/USD", BacktestConfig(costs=CostModel(0.2, 0, 0))).metrics
    dear = run_backtest(h1, s, Timeframe.H1, "EUR/USD", BacktestConfig(costs=CostModel(3.0, 1.0, 0))).metrics
    assert cheap["total_trades"] == dear["total_trades"] > 0
    assert dear["total_pips"] < cheap["total_pips"]
    for k in ("win_rate", "profit_factor", "max_drawdown_pct", "avg_return_pct", "sharpe"):
        assert k in cheap
    assert cheap["max_drawdown_pct"] <= 0


def test_walk_forward_oos_separation(h1):
    from marketmind.core.strategies.library import MovingAverageCrossover
    wf = walk_forward(h1, MovingAverageCrossover, Timeframe.H1, "EUR/USD", param_grid={"fast": [10, 20], "slow": [50, 100]},
                      train_bars=600, test_bars=300, min_trades=3)
    assert len(wf["folds"]) == 3
    for fold, nxt in zip(wf["folds"], wf["folds"][1:]):
        assert fold["test"][1] < nxt["test"][0]
    windows = [(pd.Timestamp(f["test"][0]), pd.Timestamp(f["test"][1])) for f in wf["folds"]]
    for t in wf["out_of_sample_trades"]:
        ts = pd.Timestamp(t["entry_ts"])
        assert any(a <= ts <= b for a, b in windows)
        assert t["sample"] == "out_of_sample"


def test_train_test_split(h1):
    out = train_test(h1, get_strategy("breakout"), Timeframe.H1, "EUR/USD")
    split = pd.Timestamp(out["split_at"])
    assert all(pd.Timestamp(t["entry_ts"]) >= split for t in out["out_of_sample"]["trades"])
    assert all(pd.Timestamp(t["entry_ts"]) < split for t in out["in_sample"]["trades"])


def test_param_validation():
    with pytest.raises(ValueError):
        get_strategy("ma_crossover", {"fast": -5})
    with pytest.raises(ValueError):
        BacktestConfig(risk_per_trade=0.5)
