"""Timeframe definitions and currency-pair helpers."""
from __future__ import annotations

from dataclasses import dataclass
from enum import Enum


class Timeframe(str, Enum):
    M1 = "1m"
    M5 = "5m"
    M15 = "15m"
    M30 = "30m"
    H1 = "1h"
    H4 = "4h"
    D1 = "1d"
    W1 = "1w"

    @property
    def minutes(self) -> int:
        return _MINUTES[self]

    @property
    def seconds(self) -> int:
        return self.minutes * 60

    @property
    def pandas_freq(self) -> str:
        return _PANDAS[self]

    @property
    def is_intraday(self) -> bool:
        return self.minutes < 1440

    @classmethod
    def parse(cls, value: str) -> "Timeframe":
        v = value.strip().lower()
        for tf in cls:
            if tf.value == v or tf.name.lower() == v:
                return tf
        aliases = {"1min": cls.M1, "5min": cls.M5, "15min": cls.M15, "30min": cls.M30,
                   "60m": cls.H1, "1hour": cls.H1, "240m": cls.H4, "d": cls.D1, "daily": cls.D1,
                   "1day": cls.D1, "w": cls.W1, "weekly": cls.W1, "1week": cls.W1}
        if v in aliases:
            return aliases[v]
        raise ValueError(f"Unknown timeframe: {value!r}")


_MINUTES = {Timeframe.M1: 1, Timeframe.M5: 5, Timeframe.M15: 15, Timeframe.M30: 30,
            Timeframe.H1: 60, Timeframe.H4: 240, Timeframe.D1: 1440, Timeframe.W1: 10080}
_PANDAS = {Timeframe.M1: "1min", Timeframe.M5: "5min", Timeframe.M15: "15min", Timeframe.M30: "30min",
           Timeframe.H1: "1h", Timeframe.H4: "4h", Timeframe.D1: "1D", Timeframe.W1: "W-SUN"}

# Approximate bars per year for annualisation (FX trades ~ 5 days x 24h, 52 weeks).
BARS_PER_YEAR = {tf: (52 * 5 * 1440) / tf.minutes for tf in Timeframe if tf.is_intraday}
BARS_PER_YEAR[Timeframe.D1] = 260
BARS_PER_YEAR[Timeframe.W1] = 52


@dataclass(frozen=True)
class Pair:
    base: str
    quote: str

    @property
    def symbol(self) -> str:
        return f"{self.base}/{self.quote}"

    @property
    def pip_size(self) -> float:
        return 0.01 if self.quote == "JPY" else 0.0001

    @classmethod
    def parse(cls, symbol: str) -> "Pair":
        s = symbol.strip().upper().replace("_", "/").replace("-", "/")
        if "/" not in s and len(s) == 6:
            s = f"{s[:3]}/{s[3:]}"
        base, _, quote = s.partition("/")
        if len(base) != 3 or len(quote) != 3 or not base.isalpha() or not quote.isalpha():
            raise ValueError(f"Invalid currency pair: {symbol!r}")
        return cls(base, quote)

    def __str__(self) -> str:  # pragma: no cover
        return self.symbol


DEFAULT_PAIRS = ["EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "USD/CAD", "AUD/USD", "NZD/USD",
                 "EUR/GBP", "EUR/JPY", "GBP/JPY", "GBP/CHF", "AUD/JPY", "EUR/AUD", "GBP/AUD"]


def pip_size(symbol: str) -> float:
    return Pair.parse(symbol).pip_size
