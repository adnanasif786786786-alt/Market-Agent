"""Candle normalisation, validation, gap detection, freshness and volatility.

Rules that are enforced here:
* Timestamps are normalised to timezone-aware UTC; each timestamp marks the *start* of the bar.
* Rows that violate OHLC consistency are removed and reported — never repaired by guessing.
* Duplicates are removed (exact duplicates silently, conflicting duplicates keep the latest ingested row
  and are counted).
* Missing candles are *detected and reported*, never filled with synthetic data.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd

from .sessions import NY
from .timeframes import Timeframe

OHLC = ["open", "high", "low", "close"]


@dataclass
class ValidationReport:
    rows_in: int = 0
    rows_out: int = 0
    exact_duplicates: int = 0
    conflicting_duplicates: int = 0
    invalid_rows: int = 0
    invalid_examples: list[str] = field(default_factory=list)
    missing_candles: int = 0
    gaps: list[dict] = field(default_factory=list)
    first_ts: str | None = None
    last_ts: str | None = None

    def to_dict(self) -> dict:
        return asdict(self)


def normalize_candles(df: pd.DataFrame, source_tz: str = "UTC") -> tuple[pd.DataFrame, ValidationReport]:
    """Return a clean, UTC-indexed OHLCV frame plus a validation report.

    ``df`` must contain a ``ts`` column (or a DatetimeIndex) and open/high/low/close columns.
    ``volume`` is optional. Naive timestamps are interpreted in ``source_tz``.
    """
    rep = ValidationReport(rows_in=len(df))
    if df.empty:
        out = pd.DataFrame(columns=OHLC + ["volume"], index=pd.DatetimeIndex([], tz="UTC", name="ts"))
        return out, rep

    d = df.copy()
    if "ts" not in d.columns:
        d = d.reset_index().rename(columns={d.index.name or "index": "ts"})
    ts = pd.to_datetime(d["ts"], utc=False)
    if getattr(ts.dt, "tz", None) is None:
        ts = ts.dt.tz_localize(source_tz, ambiguous="raise", nonexistent="raise")
    d["ts"] = ts.dt.tz_convert("UTC")

    for c in OHLC:
        d[c] = pd.to_numeric(d[c], errors="coerce")
    if "volume" in d.columns:
        d["volume"] = pd.to_numeric(d["volume"], errors="coerce")
    else:
        d["volume"] = np.nan

    before = len(d)
    d = d.drop_duplicates(subset=["ts"] + OHLC + ["volume"], keep="last")
    rep.exact_duplicates = before - len(d)
    before = len(d)
    d = d.drop_duplicates(subset=["ts"], keep="last")
    rep.conflicting_duplicates = before - len(d)

    bad = (
        d[OHLC].isna().any(axis=1)
        | (d[OHLC] <= 0).any(axis=1)
        | (d["high"] < d[["open", "close", "low"]].max(axis=1))
        | (d["low"] > d[["open", "close", "high"]].min(axis=1))
        | (d["volume"] < 0)
    )
    rep.invalid_rows = int(bad.sum())
    rep.invalid_examples = [str(t) for t in d.loc[bad, "ts"].head(5)]
    d = d.loc[~bad]

    d = d.sort_values("ts").set_index("ts")[OHLC + ["volume"]]
    d.index.name = "ts"
    rep.rows_out = len(d)
    if len(d):
        rep.first_ts = d.index[0].isoformat()
        rep.last_ts = d.index[-1].isoformat()
    return d, rep


def market_open_mask(index: pd.DatetimeIndex) -> np.ndarray:
    """Vectorised version of sessions.is_market_open for a UTC DatetimeIndex."""
    local = index.tz_convert(NY)
    wd = local.weekday
    minutes = local.hour * 60 + local.minute
    closed = (wd == 5) | ((wd == 4) & (minutes >= 17 * 60)) | ((wd == 6) & (minutes < 17 * 60))
    return ~np.asarray(closed)


def detect_gaps(df: pd.DataFrame, timeframe: Timeframe, max_listed: int = 50) -> tuple[int, list[dict]]:
    """Count candles missing during market hours. Returns (missing_count, gap_ranges)."""
    if len(df) < 2:
        return 0, []
    idx = df.index
    if timeframe in (Timeframe.D1, Timeframe.W1):
        limit = timedelta(days=4) if timeframe is Timeframe.D1 else timedelta(days=8)
        diffs = idx[1:] - idx[:-1]
        gaps, missing = [], 0
        for i in np.where(diffs > limit)[0]:
            n = int(diffs[i] / timedelta(days=1 if timeframe is Timeframe.D1 else 7)) - 1
            missing += max(n, 1)
            if len(gaps) < max_listed:
                gaps.append({"from": idx[i].isoformat(), "to": idx[i + 1].isoformat(), "missing": max(n, 1)})
        return missing, gaps

    expected = pd.date_range(idx[0], idx[-1], freq=timeframe.pandas_freq, tz="UTC")
    expected = expected[market_open_mask(expected)]
    missing_idx = expected.difference(idx)
    if len(missing_idx) == 0:
        return 0, []
    # Collapse consecutive missing timestamps into ranges.
    step = pd.Timedelta(minutes=timeframe.minutes)
    gaps: list[dict] = []
    start = prev = missing_idx[0]
    count = 1
    for t in missing_idx[1:]:
        if t - prev == step:
            prev, count = t, count + 1
            continue
        gaps.append(_gap(start, prev, count))
        start = prev = t
        count = 1
    gaps.append(_gap(start, prev, count))
    return len(missing_idx), gaps[:max_listed]


def _gap(start: pd.Timestamp, end: pd.Timestamp, count: int) -> dict:
    holiday = (start.month, start.day) in {(12, 25), (1, 1)} or (end.month, end.day) in {(12, 25), (1, 1)}
    return {"from": start.isoformat(), "to": end.isoformat(), "missing": count, "possible_holiday": holiday}


def validate(df_raw: pd.DataFrame, timeframe: Timeframe, source_tz: str = "UTC") -> tuple[pd.DataFrame, ValidationReport]:
    clean, rep = normalize_candles(df_raw, source_tz)
    rep.missing_candles, rep.gaps = detect_gaps(clean, timeframe)
    return clean, rep


def freshness(last_ts: datetime | None, timeframe: Timeframe, now: datetime | None = None) -> dict:
    """Classify how current the latest stored candle is."""
    now = now or datetime.now(timezone.utc)
    from .sessions import is_market_open

    if last_ts is None:
        return {"status": "no_data", "lag_seconds": None}
    bar_end = last_ts + timedelta(minutes=timeframe.minutes)
    lag = (now - bar_end).total_seconds()
    if not is_market_open(now):
        return {"status": "market_closed", "lag_seconds": max(lag, 0)}
    grace = max(120, timeframe.seconds * 0.5)
    allowed = timeframe.seconds + grace  # the in-progress bar is never stored
    status = "fresh" if lag <= allowed else "stale"
    return {"status": status, "lag_seconds": max(lag, 0)}


def historical_volatility(close: pd.Series, window: int, bars_per_year: float) -> pd.Series:
    """Annualised close-to-close volatility (std of log returns, ddof=1)."""
    r = np.log(close / close.shift(1))
    return r.rolling(window, min_periods=window).std() * np.sqrt(bars_per_year)


def resample_closed(df: pd.DataFrame, source: Timeframe, target: Timeframe) -> pd.DataFrame:
    """Aggregate lower-timeframe candles into higher-timeframe bars, emitting only *complete* bars.

    A target bar is complete when the source data extends to the end of the target period. Bars are labelled
    by their start time (UTC alignment; daily bars use the UTC day).
    """
    if target.minutes <= source.minutes:
        raise ValueError("target timeframe must be higher than source")
    if df.empty:
        return df.copy()
    agg = df.resample(target.pandas_freq, label="left", closed="left").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}
    ).dropna(subset=["open", "close"])
    last_covered = df.index[-1] + pd.Timedelta(minutes=source.minutes)
    if target is Timeframe.W1:
        ends = agg.index + pd.Timedelta(days=7)
    else:
        ends = agg.index + pd.Timedelta(minutes=target.minutes)
    return agg[ends <= last_covered]
