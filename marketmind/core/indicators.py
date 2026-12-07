"""Deterministic technical indicators.

All functions are causal: the value at bar *t* depends only on bars <= t (verified by tests that recompute
on truncated history). Wilder-smoothed indicators (RSI, ATR, ADX) are seeded with a simple average of the
first *n* values, matching Wilder's original definition and common charting packages.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd


# ---------------------------------------------------------------- helpers
def wilder_smooth(s: pd.Series, n: int) -> pd.Series:
    """Wilder's RMA seeded with the SMA of the first n valid values."""
    vals = s.to_numpy(dtype=float)
    out = np.full(len(vals), np.nan)
    valid = np.where(~np.isnan(vals))[0]
    if len(valid) < n:
        return pd.Series(out, index=s.index)
    start = valid[0]
    seed_end = start + n - 1
    if np.isnan(vals[start:seed_end + 1]).any():
        return pd.Series(out, index=s.index)
    out[seed_end] = vals[start:seed_end + 1].mean()
    for i in range(seed_end + 1, len(vals)):
        v = vals[i]
        out[i] = out[i - 1] if np.isnan(v) else (out[i - 1] * (n - 1) + v) / n
    return pd.Series(out, index=s.index)


def true_range(df: pd.DataFrame) -> pd.Series:
    prev_close = df["close"].shift(1)
    tr = pd.concat([df["high"] - df["low"], (df["high"] - prev_close).abs(), (df["low"] - prev_close).abs()], axis=1).max(axis=1)
    tr.iloc[0] = df["high"].iloc[0] - df["low"].iloc[0]
    return tr


# ---------------------------------------------------------------- trend
def sma(s: pd.Series, n: int) -> pd.Series:
    return s.rolling(n, min_periods=n).mean()


def ema(s: pd.Series, n: int) -> pd.Series:
    """EMA seeded with SMA(n) at bar n-1 (standard charting convention)."""
    vals = s.to_numpy(dtype=float)
    out = np.full(len(vals), np.nan)
    if len(vals) >= n:
        k = 2.0 / (n + 1)
        out[n - 1] = vals[:n].mean()
        for i in range(n, len(vals)):
            out[i] = vals[i] * k + out[i - 1] * (1 - k)
    return pd.Series(out, index=s.index)


def macd(s: pd.Series, fast: int = 12, slow: int = 26, signal: int = 9) -> pd.DataFrame:
    line = ema(s, fast) - ema(s, slow)
    first = line.first_valid_index()
    sig = pd.Series(np.nan, index=s.index)
    if first is not None:
        pos = s.index.get_loc(first)
        sig.iloc[pos:] = ema(line.iloc[pos:], signal).to_numpy()
    return pd.DataFrame({"macd": line, "signal": sig, "hist": line - sig})


def adx(df: pd.DataFrame, n: int = 14) -> pd.DataFrame:
    up = df["high"].diff()
    down = -df["low"].diff()
    plus_dm = pd.Series(np.where((up > down) & (up > 0), up, 0.0), index=df.index)
    minus_dm = pd.Series(np.where((down > up) & (down > 0), down, 0.0), index=df.index)
    plus_dm.iloc[0] = np.nan
    minus_dm.iloc[0] = np.nan
    tr = true_range(df)
    tr.iloc[0] = np.nan
    atr_ = wilder_smooth(tr, n)
    plus_di = 100 * wilder_smooth(plus_dm, n) / atr_
    minus_di = 100 * wilder_smooth(minus_dm, n) / atr_
    denom = (plus_di + minus_di).replace(0, np.nan)
    dx = 100 * (plus_di - minus_di).abs() / denom
    return pd.DataFrame({"adx": wilder_smooth(dx, n), "plus_di": plus_di, "minus_di": minus_di})


def supertrend(df: pd.DataFrame, n: int = 10, mult: float = 3.0) -> pd.DataFrame:
    """Classic Supertrend. direction = +1 (bullish) / -1 (bearish)."""
    a = atr(df, n).to_numpy()
    hl2 = ((df["high"] + df["low"]) / 2).to_numpy()
    close = df["close"].to_numpy()
    m = len(df)
    upper = np.full(m, np.nan)
    lower = np.full(m, np.nan)
    st = np.full(m, np.nan)
    direction = np.zeros(m)
    for i in range(m):
        if np.isnan(a[i]):
            continue
        bu, bl = hl2[i] + mult * a[i], hl2[i] - mult * a[i]
        if i == 0 or np.isnan(upper[i - 1]):
            upper[i], lower[i] = bu, bl
            direction[i] = 1 if close[i] >= hl2[i] else -1
        else:
            upper[i] = bu if (bu < upper[i - 1] or close[i - 1] > upper[i - 1]) else upper[i - 1]
            lower[i] = bl if (bl > lower[i - 1] or close[i - 1] < lower[i - 1]) else lower[i - 1]
            if direction[i - 1] == -1 and close[i] > upper[i - 1]:
                direction[i] = 1
            elif direction[i - 1] == 1 and close[i] < lower[i - 1]:
                direction[i] = -1
            else:
                direction[i] = direction[i - 1]
        st[i] = lower[i] if direction[i] == 1 else upper[i]
    direction = np.where(np.isnan(st), np.nan, direction)
    return pd.DataFrame({"supertrend": st, "direction": direction}, index=df.index)


# ---------------------------------------------------------------- momentum
def rsi(s: pd.Series, n: int = 14) -> pd.Series:
    delta = s.diff()
    gain = delta.clip(lower=0)
    loss = (-delta).clip(lower=0)
    avg_gain = wilder_smooth(gain, n)
    avg_loss = wilder_smooth(loss, n)
    rs = avg_gain / avg_loss
    out = 100 - 100 / (1 + rs)
    out = out.where(avg_loss != 0, 100.0)
    out = out.where(~((avg_loss == 0) & (avg_gain == 0)), 50.0)
    return out.where(avg_gain.notna())


def stochastic(df: pd.DataFrame, k: int = 14, smooth_k: int = 3, d: int = 3) -> pd.DataFrame:
    ll = df["low"].rolling(k, min_periods=k).min()
    hh = df["high"].rolling(k, min_periods=k).max()
    raw = 100 * (df["close"] - ll) / (hh - ll).replace(0, np.nan)
    k_line = raw.rolling(smooth_k, min_periods=smooth_k).mean()
    return pd.DataFrame({"k": k_line, "d": k_line.rolling(d, min_periods=d).mean()})


def cci(df: pd.DataFrame, n: int = 20) -> pd.Series:
    tp = (df["high"] + df["low"] + df["close"]) / 3
    ma = tp.rolling(n, min_periods=n).mean()
    mad = tp.rolling(n, min_periods=n).apply(lambda x: np.mean(np.abs(x - x.mean())), raw=True)
    return (tp - ma) / (0.015 * mad.replace(0, np.nan))


def roc(s: pd.Series, n: int = 12) -> pd.Series:
    return 100 * (s / s.shift(n) - 1)


# ---------------------------------------------------------------- volatility
def atr(df: pd.DataFrame, n: int = 14) -> pd.Series:
    return wilder_smooth(true_range(df), n)


def bollinger(s: pd.Series, n: int = 20, k: float = 2.0) -> pd.DataFrame:
    mid = sma(s, n)
    sd = s.rolling(n, min_periods=n).std(ddof=0)
    upper, lower = mid + k * sd, mid - k * sd
    width = (upper - lower) / mid
    pct_b = (s - lower) / (upper - lower).replace(0, np.nan)
    return pd.DataFrame({"mid": mid, "upper": upper, "lower": lower, "width": width, "pct_b": pct_b})


def keltner(df: pd.DataFrame, n: int = 20, atr_n: int = 10, mult: float = 2.0) -> pd.DataFrame:
    mid = ema(df["close"], n)
    a = atr(df, atr_n)
    return pd.DataFrame({"mid": mid, "upper": mid + mult * a, "lower": mid - mult * a})


# ---------------------------------------------------------------- volume
def obv(df: pd.DataFrame) -> pd.Series:
    vol = df["volume"]
    if vol.isna().all():
        return pd.Series(np.nan, index=df.index)
    sign = np.sign(df["close"].diff()).fillna(0)
    return (sign * vol.fillna(0)).cumsum()


def relative_volume(df: pd.DataFrame, n: int = 20) -> pd.Series:
    vol = df["volume"]
    if vol.isna().all() or (vol.fillna(0) == 0).all():
        return pd.Series(np.nan, index=df.index)
    return vol / sma(vol, n)


def volume_is_meaningful(df: pd.DataFrame) -> bool:
    v = df.get("volume")
    return v is not None and v.notna().mean() > 0.9 and (v.fillna(0) > 0).mean() > 0.9


# ---------------------------------------------------------------- configuration + bundle
@dataclass
class IndicatorConfig:
    sma_fast: int = 20
    sma_slow: int = 50
    ema_fast: int = 20
    ema_mid: int = 50
    ema_slow: int = 200
    macd_fast: int = 12
    macd_slow: int = 26
    macd_signal: int = 9
    adx_n: int = 14
    supertrend_n: int = 10
    supertrend_mult: float = 3.0
    rsi_n: int = 14
    stoch_k: int = 14
    stoch_smooth: int = 3
    stoch_d: int = 3
    cci_n: int = 20
    roc_n: int = 12
    atr_n: int = 14
    bb_n: int = 20
    bb_k: float = 2.0
    kc_n: int = 20
    kc_atr_n: int = 10
    kc_mult: float = 2.0
    extra: dict = field(default_factory=dict)

    @classmethod
    def from_dict(cls, d: dict | None) -> "IndicatorConfig":
        d = d or {}
        known = {k: v for k, v in d.items() if k in cls.__dataclass_fields__ and k != "extra"}
        for k, v in known.items():
            if not isinstance(v, (int, float)) or v <= 0:
                raise ValueError(f"indicator parameter {k} must be a positive number")
        return cls(**known)


def compute_all(df: pd.DataFrame, cfg: IndicatorConfig | None = None) -> pd.DataFrame:
    """Compute the full indicator set; returns a frame aligned with ``df``."""
    c = cfg or IndicatorConfig()
    close = df["close"]
    out = pd.DataFrame(index=df.index)
    out["sma_fast"] = sma(close, c.sma_fast)
    out["sma_slow"] = sma(close, c.sma_slow)
    out["ema_fast"] = ema(close, c.ema_fast)
    out["ema_mid"] = ema(close, c.ema_mid)
    out["ema_slow"] = ema(close, c.ema_slow)
    m = macd(close, c.macd_fast, c.macd_slow, c.macd_signal)
    out["macd"], out["macd_signal"], out["macd_hist"] = m["macd"], m["signal"], m["hist"]
    a = adx(df, c.adx_n)
    out["adx"], out["plus_di"], out["minus_di"] = a["adx"], a["plus_di"], a["minus_di"]
    st = supertrend(df, c.supertrend_n, c.supertrend_mult)
    out["supertrend"], out["supertrend_dir"] = st["supertrend"], st["direction"]
    out["rsi"] = rsi(close, c.rsi_n)
    so = stochastic(df, c.stoch_k, c.stoch_smooth, c.stoch_d)
    out["stoch_k"], out["stoch_d"] = so["k"], so["d"]
    out["cci"] = cci(df, c.cci_n)
    out["roc"] = roc(close, c.roc_n)
    out["atr"] = atr(df, c.atr_n)
    bb = bollinger(close, c.bb_n, c.bb_k)
    for col in bb.columns:
        out[f"bb_{col}"] = bb[col]
    kc = keltner(df, c.kc_n, c.kc_atr_n, c.kc_mult)
    for col in kc.columns:
        out[f"kc_{col}"] = kc[col]
    out["obv"] = obv(df)
    out["rel_volume"] = relative_volume(df)
    return out
