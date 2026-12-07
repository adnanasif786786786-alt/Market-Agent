"""Price-action analysis: swings, support/resistance, structure, breakouts, candlestick patterns.

Swing points need ``k`` bars on each side, so a swing at bar *i* is only *known* at bar *i + k*.
Functions used by strategies return the *confirmed* version (shifted by k) to prevent look-ahead.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from .indicators import atr, ema


def swing_points(df: pd.DataFrame, k: int = 3) -> pd.DataFrame:
    """Mark swing highs/lows at the pivot bar (NOT causal — use for display only)."""
    h, l = df["high"], df["low"]
    win = 2 * k + 1
    hmax = h.rolling(win, center=True, min_periods=win).max()
    lmin = l.rolling(win, center=True, min_periods=win).min()
    return pd.DataFrame({"swing_high": (h == hmax), "swing_low": (l == lmin)}, index=df.index)


def confirmed_swings(df: pd.DataFrame, k: int = 3) -> pd.DataFrame:
    """Causal swing levels: at bar t, the most recent swing high/low that was confirmed by bar t."""
    sp = swing_points(df, k)
    sh_level = df["high"].where(sp["swing_high"]).shift(k)
    sl_level = df["low"].where(sp["swing_low"]).shift(k)
    return pd.DataFrame({
        "last_swing_high": sh_level.ffill(),
        "last_swing_low": sl_level.ffill(),
        "new_swing_high": sh_level.notna(),
        "new_swing_low": sl_level.notna(),
    }, index=df.index)


@dataclass
class Level:
    price: float
    kind: str  # "support" | "resistance"
    touches: int
    last_touch: str

    def to_dict(self) -> dict:
        return {"price": self.price, "kind": self.kind, "touches": self.touches, "last_touch": self.last_touch}


def support_resistance(df: pd.DataFrame, k: int = 3, tolerance_atr: float = 0.5, max_levels: int = 6,
                       lookback: int = 300) -> list[Level]:
    """Cluster confirmed swing points (within tolerance × ATR) into S/R levels, as known at the last bar."""
    if len(df) < 2 * k + 15:
        return []
    d = df.iloc[-lookback:]
    sp = swing_points(d, k)
    # only pivots confirmed by the last bar
    valid = np.arange(len(d)) <= len(d) - 1 - k
    a = atr(d, 14).iloc[-1]
    if np.isnan(a) or a <= 0:
        return []
    tol = tolerance_atr * a
    pts = [(float(d["high"].iloc[i]), d.index[i]) for i in np.where(sp["swing_high"].to_numpy() & valid)[0]]
    pts += [(float(d["low"].iloc[i]), d.index[i]) for i in np.where(sp["swing_low"].to_numpy() & valid)[0]]
    pts.sort(key=lambda x: x[0])
    clusters: list[list[tuple[float, pd.Timestamp]]] = []
    for p in pts:
        if clusters and abs(p[0] - np.mean([q[0] for q in clusters[-1]])) <= tol:
            clusters[-1].append(p)
        else:
            clusters.append([p])
    last = float(d["close"].iloc[-1])
    levels = []
    for c in clusters:
        price = float(np.mean([q[0] for q in c]))
        levels.append(Level(price=round(price, 6), kind="support" if price < last else "resistance",
                            touches=len(c), last_touch=max(q[1] for q in c).isoformat()))
    levels.sort(key=lambda lv: (-lv.touches, abs(lv.price - last)))
    chosen = levels[:max_levels]
    chosen.sort(key=lambda lv: lv.price)
    return chosen


def market_structure(df: pd.DataFrame, k: int = 3, n_swings: int = 4) -> dict:
    """Classify structure from recent confirmed swings: uptrend (HH+HL), downtrend (LH+LL) or range."""
    sp = swing_points(df, k)
    valid = np.arange(len(df)) <= len(df) - 1 - k
    highs = df["high"].to_numpy()[sp["swing_high"].to_numpy() & valid][-n_swings:]
    lows = df["low"].to_numpy()[sp["swing_low"].to_numpy() & valid][-n_swings:]
    if len(highs) < 2 or len(lows) < 2:
        return {"structure": "insufficient_data", "swing_highs": highs.tolist(), "swing_lows": lows.tolist()}
    hh = highs[-1] > highs[-2]
    hl = lows[-1] > lows[-2]
    if hh and hl:
        s = "uptrend"
    elif not hh and not hl:
        s = "downtrend"
    else:
        s = "range"
    return {"structure": s, "higher_high": bool(hh), "higher_low": bool(hl),
            "swing_highs": [float(x) for x in highs], "swing_lows": [float(x) for x in lows]}


def breakouts(df: pd.DataFrame, n: int = 20) -> pd.DataFrame:
    """Close above the prior n-bar high (breakout) or below the prior n-bar low (breakdown)."""
    prior_high = df["high"].rolling(n, min_periods=n).max().shift(1)
    prior_low = df["low"].rolling(n, min_periods=n).min().shift(1)
    return pd.DataFrame({"breakout": df["close"] > prior_high, "breakdown": df["close"] < prior_low,
                         "prior_high": prior_high, "prior_low": prior_low}, index=df.index)


def candlestick_patterns(df: pd.DataFrame) -> pd.DataFrame:
    o, h, l, c = df["open"], df["high"], df["low"], df["close"]
    body = (c - o).abs()
    rng = (h - l).replace(0, np.nan)
    upper = h - pd.concat([o, c], axis=1).max(axis=1)
    lower = pd.concat([o, c], axis=1).min(axis=1) - l
    po, pc = o.shift(1), c.shift(1)
    out = pd.DataFrame(index=df.index)
    out["doji"] = body <= 0.1 * rng
    out["bullish_engulfing"] = (pc < po) & (c > o) & (o <= pc) & (c >= po) & (body > (pc - po).abs())
    out["bearish_engulfing"] = (pc > po) & (c < o) & (o >= pc) & (c <= po) & (body > (pc - po).abs())
    out["hammer"] = (lower >= 2 * body) & (upper <= 0.3 * body.where(body > 0, rng * 0.1)) & (body > 0.05 * rng)
    out["shooting_star"] = (upper >= 2 * body) & (lower <= 0.3 * body.where(body > 0, rng * 0.1)) & (body > 0.05 * rng)
    out["bullish_pin"] = (lower >= 0.6 * rng) & (body <= 0.3 * rng)
    out["bearish_pin"] = (upper >= 0.6 * rng) & (body <= 0.3 * rng)
    out["inside_bar"] = (h < h.shift(1)) & (l > l.shift(1))
    return out.fillna(False).astype(bool)


def trend_state(df: pd.DataFrame, fast: int = 50, slow: int = 200, k: int = 3) -> dict:
    """Combine moving-average position/slope with swing structure into a trend label."""
    if len(df) < slow + 5:
        return {"trend": "insufficient_data"}
    ef, es = ema(df["close"], fast), ema(df["close"], slow)
    slope = (ef.iloc[-1] - ef.iloc[-6]) / max(abs(ef.iloc[-6]), 1e-12)
    ma_bias = 1 if ef.iloc[-1] > es.iloc[-1] else -1
    struct = market_structure(df, k)["structure"]
    s_bias = {"uptrend": 1, "downtrend": -1}.get(struct, 0)
    score = 0.5 * ma_bias + 0.3 * s_bias + 0.2 * (1 if slope > 0 else -1)
    label = "uptrend" if score >= 0.5 else "downtrend" if score <= -0.5 else "mixed"
    return {"trend": label, "score": round(score, 3), "ma_bias": ma_bias, "structure": struct,
            "ema_fast": float(ef.iloc[-1]), "ema_slow": float(es.iloc[-1])}
