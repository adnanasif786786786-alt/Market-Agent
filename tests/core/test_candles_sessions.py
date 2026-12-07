from datetime import datetime, timezone

import pandas as pd
import pytest

from marketmind.core.candles import detect_gaps, freshness, historical_volatility, normalize_candles, resample_closed, validate
from marketmind.core.sessions import SESSION_BY_NAME, active_sessions, is_market_open
from marketmind.core.timeframes import Pair, Timeframe


def _raw():
    return pd.DataFrame({
        "ts": ["2024-03-04 10:00", "2024-03-04 11:00", "2024-03-04 11:00", "2024-03-04 12:00", "2024-03-04 12:00",
               "2024-03-04 13:00", "2024-03-04 14:00"],
        "open": [1.0, 1.1, 1.1, 1.2, 1.25, 1.3, 1.3],
        "high": [1.2, 1.2, 1.2, 1.3, 1.3, 1.2, 1.4],  # 13:00 high < open → invalid
        "low": [0.9, 1.0, 1.0, 1.1, 1.1, 1.1, 1.2],
        "close": [1.1, 1.2, 1.2, 1.25, 1.28, 1.15, 1.35],
    })


def test_normalize_dedup_invalid_and_tz():
    df, rep = normalize_candles(_raw(), source_tz="America/New_York")
    assert str(df.index.tz) == "UTC"
    assert df.index[0] == pd.Timestamp("2024-03-04 15:00", tz="UTC")  # 10:00 EST = 15:00 UTC
    assert rep.exact_duplicates == 1 and rep.conflicting_duplicates == 1
    assert rep.invalid_rows == 1
    assert len(df) == 4 and df.index.is_monotonic_increasing
    assert df.loc[pd.Timestamp("2024-03-04 17:00", tz="UTC"), "close"] == 1.28  # latest duplicate kept


def test_gap_detection_ignores_weekend_and_finds_real_gap():
    idx = pd.date_range("2024-03-07 00:00", "2024-03-12 00:00", freq="1h", tz="UTC")
    idx = idx[[is_market_open(t.to_pydatetime()) for t in idx]]
    df = pd.DataFrame({"open": 1.0, "high": 1.1, "low": 0.9, "close": 1.0, "volume": 1.0}, index=idx)
    assert detect_gaps(df, Timeframe.H1)[0] == 0
    holed = df.drop(idx[30:33])
    missing, gaps = detect_gaps(holed, Timeframe.H1)
    assert missing == 3 and gaps[0]["missing"] == 3


def test_validate_reports_missing():
    idx = pd.date_range("2024-03-05", periods=10, freq="15min", tz="UTC").delete([4])
    df = pd.DataFrame({"ts": idx, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0})
    _, rep = validate(df, Timeframe.M15)
    assert rep.missing_candles == 1


def test_freshness():
    now = datetime(2024, 3, 6, 12, 7, tzinfo=timezone.utc)  # Wednesday
    assert freshness(datetime(2024, 3, 6, 11, 0, tzinfo=timezone.utc), Timeframe.H1, now)["status"] == "fresh"
    assert freshness(datetime(2024, 3, 6, 8, 0, tzinfo=timezone.utc), Timeframe.H1, now)["status"] == "stale"
    sat = datetime(2024, 3, 9, 12, 0, tzinfo=timezone.utc)
    assert freshness(datetime(2024, 3, 8, 21, 0, tzinfo=timezone.utc), Timeframe.H1, sat)["status"] == "market_closed"
    assert freshness(None, Timeframe.H1, now)["status"] == "no_data"


def test_resample_only_complete_bars():
    idx = pd.date_range("2024-03-05 00:00", periods=10, freq="1h", tz="UTC")
    df = pd.DataFrame({"open": range(10), "high": [x + 1 for x in range(10)], "low": range(10),
                       "close": [x + 0.5 for x in range(10)], "volume": 1.0}, index=idx)
    h4 = resample_closed(df, Timeframe.H1, Timeframe.H4)
    assert len(h4) == 2  # 00-04, 04-08 complete; 08-12 incomplete
    assert h4.iloc[0].tolist() == [0, 4, 0, 3.5, 4.0]


def test_historical_volatility_positive(h1):
    hv = historical_volatility(h1["close"], 20, 6240)
    assert (hv.dropna() > 0).all()


def test_sessions_and_dst():
    winter = datetime(2024, 1, 10, 8, 30, tzinfo=timezone.utc)
    summer = datetime(2024, 7, 10, 7, 30, tzinfo=timezone.utc)
    assert "London" in active_sessions(winter)
    assert "London" in active_sessions(summer)          # 08:30 BST
    assert "London" not in active_sessions(datetime(2024, 1, 10, 7, 30, tzinfo=timezone.utc))
    assert SESSION_BY_NAME["London"].window_utc(summer)[0].hour == 7
    assert not is_market_open(datetime(2024, 3, 9, 12, tzinfo=timezone.utc))      # Saturday
    assert is_market_open(datetime(2024, 3, 10, 22, tzinfo=timezone.utc))         # Sunday 18:00 NY (EDT)
    assert not is_market_open(datetime(2024, 3, 8, 22, 30, tzinfo=timezone.utc))  # Friday 17:30 NY
    with pytest.raises(ValueError):
        is_market_open(datetime(2024, 3, 8))


def test_pair_parsing():
    assert Pair.parse("eurusd").symbol == "EUR/USD"
    assert Pair.parse("USD_JPY").pip_size == 0.01
    with pytest.raises(ValueError):
        Pair.parse("EURO/USD")
    assert Timeframe.parse("4h") is Timeframe.H4 and Timeframe.parse("1day") is Timeframe.D1
