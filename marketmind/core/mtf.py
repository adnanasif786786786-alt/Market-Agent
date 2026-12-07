"""Multi-timeframe analysis: per-timeframe bias, weighted agreement and explicit conflicts."""
from __future__ import annotations

import numpy as np
import pandas as pd

from . import indicators as ind
from .price_action import trend_state
from .timeframes import Timeframe

ROLES = {Timeframe.W1: "long-term context", Timeframe.D1: "broader trend", Timeframe.H4: "intermediate market structure",
         Timeframe.H1: "momentum", Timeframe.M15: "short-term conditions", Timeframe.M5: "execution-level noise",
         Timeframe.M30: "short-term conditions", Timeframe.M1: "execution-level noise"}
WEIGHTS = {Timeframe.W1: 0.10, Timeframe.D1: 0.35, Timeframe.H4: 0.25, Timeframe.H1: 0.20, Timeframe.M30: 0.10,
           Timeframe.M15: 0.10, Timeframe.M5: 0.05, Timeframe.M1: 0.02}
MIN_BARS = 60


def _label(x: float) -> str:
    return "bullish" if x > 0.2 else "bearish" if x < -0.2 else "neutral"


def analyze_timeframe(df: pd.DataFrame, tf: Timeframe) -> dict:
    if len(df) < MIN_BARS:
        return {"timeframe": tf.value, "status": "insufficient_data", "bars": len(df)}
    close = df["close"]
    ts = trend_state(df) if len(df) >= 205 else None
    if ts and ts.get("trend") != "insufficient_data":
        trend_score = float(np.clip(ts["score"], -1, 1))
    else:
        e20, e50 = ind.ema(close, 20), ind.ema(close, 50)
        trend_score = 0.6 if e20.iloc[-1] > e50.iloc[-1] else -0.6
    r = ind.rsi(close).iloc[-1]
    hist = ind.macd(close)["hist"].iloc[-1]
    roc = ind.roc(close, 12).iloc[-1]
    mom = 0.0
    if not np.isnan(r):
        mom += 0.5 * float(np.clip((r - 50) / 20, -1, 1))
    if not np.isnan(hist):
        mom += 0.3 * float(np.sign(hist))
    if not np.isnan(roc):
        mom += 0.2 * float(np.sign(roc))
    atr = ind.atr(df).dropna()
    vol_pct = float((atr.iloc[-200:] <= atr.iloc[-1]).mean()) if len(atr) else None
    bias = 0.6 * trend_score + 0.4 * mom
    return {
        "timeframe": tf.value, "role": ROLES.get(tf, ""), "status": "ok", "bars": len(df),
        "last_bar": df.index[-1].isoformat(), "trend_score": round(trend_score, 3), "momentum_score": round(mom, 3),
        "bias": round(bias, 3), "label": _label(bias), "rsi": None if np.isnan(r) else round(float(r), 2),
        "macd_hist": None if np.isnan(hist) else float(hist),
        "atr": float(atr.iloc[-1]) if len(atr) else None, "atr_percentile": None if vol_pct is None else round(vol_pct, 3),
        "structure": ts.get("structure") if ts else None,
    }


def multi_timeframe(frames: dict[Timeframe, pd.DataFrame]) -> dict:
    results = {tf: analyze_timeframe(df, tf) for tf, df in frames.items()}
    ok = {tf: r for tf, r in results.items() if r["status"] == "ok"}
    if len(ok) < 2:
        return {"status": "insufficient_data", "timeframes": [results[t] for t in sorted(results, key=lambda t: -t.minutes)],
                "agreement": 0.0, "label": "insufficient_data", "conflicts": [],
                "explanation": "Fewer than two timeframes have enough history for comparison."}
    wsum = sum(WEIGHTS[tf] for tf in ok)
    agreement = sum(WEIGHTS[tf] * r["bias"] for tf, r in ok.items()) / wsum
    conflicts = []
    ordered = sorted(ok, key=lambda t: -t.minutes)
    for i, hi in enumerate(ordered):
        for lo in ordered[i + 1:]:
            bh, bl = ok[hi]["bias"], ok[lo]["bias"]
            if abs(bh) > 0.3 and abs(bl) > 0.3 and np.sign(bh) != np.sign(bl):
                conflicts.append({"higher": hi.value, "lower": lo.value,
                                  "explanation": f"{hi.value} {ROLES.get(hi, '')} is {_label(bh)} ({bh:+.2f}) while "
                                                 f"{lo.value} {ROLES.get(lo, '')} is {_label(bl)} ({bl:+.2f})."})
    signs = [np.sign(r["bias"]) for r in ok.values() if abs(r["bias"]) > 0.2]
    aligned = len(signs) == len(ok) and len(set(signs)) == 1
    if aligned:
        label = "aligned_bullish" if signs[0] > 0 else "aligned_bearish"
    elif conflicts:
        label = "conflicting"
    else:
        label = "mixed"
    expl = f"Weighted agreement {agreement:+.2f} across {len(ok)} timeframes."
    if conflicts:
        expl += " Conflicts: " + " ".join(c["explanation"] for c in conflicts)
    return {"status": "ok", "timeframes": [results[t] for t in sorted(results, key=lambda t: -t.minutes)],
            "agreement": round(float(agreement), 3), "label": label, "conflicts": conflicts, "explanation": expl}
