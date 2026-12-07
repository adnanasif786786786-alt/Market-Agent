"""Test fixtures.

The synthetic price series below exist ONLY to exercise algorithms in unit tests (deterministic seeds).
They are never stored, displayed, or used by the application, which only works with provider data.
"""
from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from marketmind.core.candles import market_open_mask


def synthetic_ohlc(n: int = 1500, freq: str = "1h", start: str = "2024-01-01 00:00", seed: int = 7,
                   price: float = 1.10, vol: float = 0.0012, drift: float = 0.0, regime: bool = True) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    idx = pd.date_range(start, periods=int(n * 1.6) + 50, freq=freq, tz="UTC")
    idx = idx[market_open_mask(idx)][:n]
    steps = rng.normal(drift, vol, len(idx))
    if regime:  # alternate trending and ranging regimes so strategies fire
        phase = np.sin(np.arange(len(idx)) / 90.0)
        steps += 0.0006 * np.sign(phase) * (np.abs(phase) > 0.5)
    close = price * np.exp(np.cumsum(steps))
    open_ = np.r_[price, close[:-1]]
    wig = np.abs(rng.normal(0, vol * 0.6, len(idx)))
    high = np.maximum(open_, close) * (1 + wig)
    low = np.minimum(open_, close) * (1 - np.abs(rng.normal(0, vol * 0.6, len(idx))))
    vol_ = rng.integers(100, 1000, len(idx)).astype(float)
    return pd.DataFrame({"open": open_, "high": high, "low": low, "close": close, "volume": vol_}, index=pd.DatetimeIndex(idx, name="ts"))


@pytest.fixture
def h1() -> pd.DataFrame:
    return synthetic_ohlc()


@pytest.fixture
def m15() -> pd.DataFrame:
    return synthetic_ohlc(n=3000, freq="15min", vol=0.0006, seed=11)
