"""Strategy interface, metadata and look-ahead guard.

A strategy produces boolean signal columns from closed bars only:
    long_entry, short_entry, long_exit, short_exit
The backtester acts on a signal at bar t by filling at the OPEN of bar t+1. Stops and targets are derived
from ATR at the signal bar (``stop_atr`` × ATR, target = ``rr`` × stop distance).
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field

import numpy as np
import pandas as pd

from ..timeframes import Timeframe

SIGNAL_COLS = ["long_entry", "short_entry", "long_exit", "short_exit"]
RISK_DEFAULTS = {"stop_atr": 1.5, "rr": 2.0, "max_bars": 100, "atr_n": 14}


@dataclass(frozen=True)
class StrategyMeta:
    slug: str
    name: str
    description: str
    entry_rules: str
    exit_rules: str
    indicators: list[str]
    timeframes: list[str]
    market_conditions: str
    limitations: str
    default_params: dict = field(default_factory=dict)
    intraday_only: bool = False

    def to_dict(self) -> dict:
        return asdict(self)


class Strategy(ABC):
    meta: StrategyMeta

    def __init__(self, params: dict | None = None):
        merged = {**RISK_DEFAULTS, **self.meta.default_params, **(params or {})}
        for k, v in merged.items():
            if isinstance(v, (int, float)) and not isinstance(v, bool) and v < 0:
                raise ValueError(f"parameter {k} must be non-negative")
        self.params = merged

    @property
    def slug(self) -> str:
        return self.meta.slug

    def supports(self, tf: Timeframe) -> bool:
        return not (self.meta.intraday_only and not tf.is_intraday)

    @abstractmethod
    def _signals(self, df: pd.DataFrame, tf: Timeframe) -> pd.DataFrame: ...

    def signals(self, df: pd.DataFrame, tf: Timeframe) -> pd.DataFrame:
        if not self.supports(tf):
            return pd.DataFrame(False, index=df.index, columns=SIGNAL_COLS)
        s = self._signals(df, tf)
        for c in SIGNAL_COLS:
            if c not in s.columns:
                s[c] = False
        s = s[SIGNAL_COLS].fillna(False).astype(bool)
        # Never enter long and short on the same bar.
        both = s["long_entry"] & s["short_entry"]
        s.loc[both, ["long_entry", "short_entry"]] = False
        return s


def cross_above(a: pd.Series, b: pd.Series | float) -> pd.Series:
    b_prev = b.shift(1) if isinstance(b, pd.Series) else b
    return (a > b) & (a.shift(1) <= b_prev)


def cross_below(a: pd.Series, b: pd.Series | float) -> pd.Series:
    b_prev = b.shift(1) if isinstance(b, pd.Series) else b
    return (a < b) & (a.shift(1) >= b_prev)


def check_causality(strategy: Strategy, df: pd.DataFrame, tf: Timeframe, checkpoints: int = 6,
                    min_bars: int = 250) -> list[str]:
    """Recompute signals on truncated history; any change in a past signal is look-ahead. Returns problems."""
    full = strategy.signals(df, tf)
    problems: list[str] = []
    if len(df) <= min_bars:
        return problems
    for cut in np.linspace(min_bars, len(df) - 1, checkpoints).astype(int):
        part = strategy.signals(df.iloc[:cut], tf)
        diff = (part != full.iloc[:cut])
        if diff.any().any():
            first = diff.any(axis=1).idxmax()
            problems.append(f"{strategy.slug}: signal at {first} changes when future bars are added (cut={cut})")
    return problems
