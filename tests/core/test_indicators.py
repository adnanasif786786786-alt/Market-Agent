import numpy as np
import pandas as pd
import pytest

from marketmind.core import indicators as ind
from tests.conftest import synthetic_ohlc

# Wilder RSI reference data (as published in the StockCharts "RSI" ChartSchool worked example).
RSI_CLOSES = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28,
              46.28, 46.00, 46.03, 46.41, 46.22, 45.64]


def _reference_rsi(closes, n=14):
    """Independent plain-Python Wilder RSI (no pandas) used as the oracle."""
    ch = [b - a for a, b in zip(closes, closes[1:])]
    g = sum(max(c, 0) for c in ch[:n]) / n
    l_ = sum(max(-c, 0) for c in ch[:n]) / n
    out = [100 - 100 / (1 + g / l_)]
    for c in ch[n:]:
        g = (g * (n - 1) + max(c, 0)) / n
        l_ = (l_ * (n - 1) + max(-c, 0)) / n
        out.append(100 - 100 / (1 + g / l_))
    return out


def test_rsi_matches_wilder_reference():
    r = ind.rsi(pd.Series(RSI_CLOSES), 14)
    assert r.iloc[:14].isna().all()
    # Published worked example rounds intermediate averages (0.24/0.10 → 70.53); exact arithmetic gives 70.46.
    assert r.iloc[14] == pytest.approx(70.46, abs=0.01)
    assert np.allclose(r.iloc[14:].to_numpy(), _reference_rsi(RSI_CLOSES))


def test_rsi_bounds_and_flat_series():
    assert ind.rsi(pd.Series([1.0] * 30)).iloc[-1] == 50.0
    assert ind.rsi(pd.Series(np.arange(1, 40, dtype=float))).iloc[-1] == 100.0


def test_sma_and_ema():
    s = pd.Series([1, 2, 3, 4, 5, 6], dtype=float)
    assert ind.sma(s, 3).tolist()[2:] == [2.0, 3.0, 4.0, 5.0]
    e = ind.ema(s, 3)
    assert np.isnan(e.iloc[1])
    assert e.iloc[2] == pytest.approx(2.0)          # seeded with SMA
    assert e.iloc[3] == pytest.approx(4 * 0.5 + 2 * 0.5)


def test_macd_is_ema_difference(h1):
    m = ind.macd(h1["close"])
    diff = ind.ema(h1["close"], 12) - ind.ema(h1["close"], 26)
    pd.testing.assert_series_equal(m["macd"], diff, check_names=False)
    assert m["signal"].first_valid_index() > m["macd"].first_valid_index()


def test_true_range_and_atr():
    df = pd.DataFrame({"open": [10, 11, 12.0], "high": [11, 13, 12.5], "low": [9, 10.5, 10.0], "close": [10.5, 12, 11.0]})
    tr = ind.true_range(df)
    assert tr.tolist() == [2.0, 2.5, 2.5]  # bar2: max(2.5, |12.5-12|, |10-12|) = 2.5
    a = ind.atr(df, 2)
    assert a.iloc[1] == pytest.approx(2.25)
    assert a.iloc[2] == pytest.approx((2.25 * 1 + 2.5) / 2)


def test_bollinger_definition(h1):
    bb = ind.bollinger(h1["close"], 20, 2)
    pd.testing.assert_series_equal(bb["mid"], ind.sma(h1["close"], 20), check_names=False)
    sd = h1["close"].rolling(20).std(ddof=0)
    assert np.allclose((bb["upper"] - bb["lower"]).dropna(), (4 * sd).dropna())


def test_adx_trending_series():
    df = synthetic_ohlc(n=400, drift=0.0015, vol=0.0005, regime=False)
    a = ind.adx(df)
    assert a["adx"].dropna().between(0, 100).all()
    assert a["adx"].iloc[-1] > 25
    assert a["plus_di"].iloc[-1] > a["minus_di"].iloc[-1]
    st = ind.supertrend(df)
    assert st["direction"].iloc[-1] == 1


def test_oscillator_ranges(h1):
    so = ind.stochastic(h1)
    assert so["k"].dropna().between(0, 100).all()
    assert ind.cci(h1).dropna().abs().max() < 1000
    assert ind.roc(pd.Series([100.0] * 12 + [110.0]), 12).iloc[-1] == pytest.approx(10.0)


def test_obv_and_volume_handling(h1):
    o = ind.obv(h1)
    assert o.iloc[1] == np.sign(h1["close"].iloc[1] - h1["close"].iloc[0]) * h1["volume"].iloc[1]
    no_vol = h1.assign(volume=np.nan)
    assert ind.obv(no_vol).isna().all()
    assert not ind.volume_is_meaningful(no_vol)


def test_indicator_config_validation():
    assert ind.IndicatorConfig.from_dict({"rsi_n": 21}).rsi_n == 21
    with pytest.raises(ValueError):
        ind.IndicatorConfig.from_dict({"rsi_n": -3})


def test_all_indicators_are_causal(h1):
    """Values for past bars must not change when future bars are appended (no look-ahead)."""
    full = ind.compute_all(h1)
    for cut in (400, 777, 1200):
        part = ind.compute_all(h1.iloc[:cut])
        pd.testing.assert_frame_equal(part, full.iloc[:cut], check_exact=False, rtol=1e-9, atol=1e-12)
