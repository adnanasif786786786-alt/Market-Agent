"""BUY / SELL / WAIT research-scenario engine — pure and deterministic (no I/O, no AI).

A classification is a *research label* that says how much of the configured evidence agrees. It is never a
trade instruction. The confidence score is an evidence-agreement score, NOT a probability of profit, and it
has not been statistically calibrated.

Rules enforced here
-------------------
* Twelve evidence factors, each configurable as ``required`` / ``no_contradiction`` / ``optional`` / ``off``.
* A BUY or SELL label can never come from a single indicator (hard floor of 3 confirming factors).
* Stale or missing market data always gives WAIT.
* Every contradicting, cautionary or unavailable factor is reported — nothing is hidden.
* All text is generated from the readings passed in; nothing is invented.
"""
from __future__ import annotations

import hashlib
import math
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
from typing import Callable, Protocol

import pandas as pd

from . import indicators as ind
from .price_action import Level, breakouts, candlestick_patterns, market_structure, support_resistance, trend_state
from .scenarios import build_scenarios
from .timeframes import pip_size

FACTORS = ["trend", "ema", "macd", "rsi", "adx", "atr", "support_resistance", "price_action", "multi_timeframe",
           "news", "economic_calendar", "strategy_agreement"]
FACTOR_LABELS = {
    "trend": "Trend analysis", "ema": "EMA alignment", "macd": "MACD", "rsi": "RSI", "adx": "ADX trend strength",
    "atr": "ATR volatility regime", "support_resistance": "Support and resistance", "price_action": "Price action",
    "multi_timeframe": "Multi-timeframe analysis", "news": "Financial news", "economic_calendar": "Economic calendar",
    "strategy_agreement": "Strategy agreement"}
MODES = ("required", "no_contradiction", "optional", "off")
DEFAULT_FACTORS = {
    "trend": {"mode": "required", "weight": 12}, "ema": {"mode": "required", "weight": 8},
    "macd": {"mode": "no_contradiction", "weight": 8}, "rsi": {"mode": "no_contradiction", "weight": 6},
    "adx": {"mode": "optional", "weight": 6}, "atr": {"mode": "no_contradiction", "weight": 4},
    "support_resistance": {"mode": "no_contradiction", "weight": 8}, "price_action": {"mode": "optional", "weight": 6},
    "multi_timeframe": {"mode": "required", "weight": 14}, "news": {"mode": "no_contradiction", "weight": 8},
    "economic_calendar": {"mode": "no_contradiction", "weight": 8}, "strategy_agreement": {"mode": "required", "weight": 12}}
MIN_CONFIRMATIONS_FLOOR = 3   # a label can never rest on one or two indicators, whatever the configuration says
MAX_NOTIFY_ATTEMPTS = 6
NO_SETUP_MESSAGE = "No sufficiently strong research scenario detected."
SIGNAL_DISCLAIMER = ("Hypothetical research scenario for education only — not a prediction, not financial advice and not a "
                     "trade instruction. MarketMind AI never places orders. The confidence score measures agreement of evidence; "
                     "it is not a probability of profit. Backtested statistics are historical simulations, not live results.")
HYPOTHETICAL_LABEL = "HYPOTHETICAL RESEARCH CALCULATIONS ONLY — illustrative levels, not trade instructions."


# ------------------------------------------------------------------ configuration
@dataclass
class SignalConfig:
    factors: dict = field(default_factory=lambda: {k: dict(v) for k, v in DEFAULT_FACTORS.items()})
    min_confirmations: int = 7
    max_contradictions: int = 1
    min_confidence: float = 60.0
    hold_margin: float = 10.0              # an ACTIVE scenario is kept until confidence drops this far below the minimum
    hold_confirmation_slack: int = 2       # …or confirmations drop this far below the minimum (prevents flip-flopping)
    hold_through_events: bool = True       # an imminent release blocks NEW scenarios; an active one is kept, with the event listed
    min_bars: int = 250
    max_missing_ratio: float = 0.2
    rsi_buy_min: float = 52.0
    rsi_buy_max: float = 70.0
    rsi_sell_min: float = 30.0
    rsi_sell_max: float = 48.0
    rsi_extreme_contradicts: bool = False  # overbought/oversold: caution by default, contradiction if True
    ema_require_slow: bool = False         # also require EMA(mid) vs EMA(slow) alignment
    adx_min: float = 20.0
    atr_pct_min: float = 0.10
    atr_pct_max: float = 0.90
    sr_min_room_atr: float = 1.0
    mtf_min_agreement: float = 0.25
    mtf_allow_conflicts: bool = False
    news_lookback_hours: int = 24
    news_min_relevance: float = 0.5
    news_min_score: float = 0.2
    event_block_hours: float = 2.0
    event_warn_hours: float = 24.0
    event_block_importance: int = 3
    min_agreeing_strategies: int = 2
    strategy_scope: str = "all"            # all | same_timeframe
    strategy_max_stance_bars: int = 30

    def __post_init__(self):
        self.validate()

    @classmethod
    def from_dict(cls, d: dict | None) -> "SignalConfig":
        d = dict(d or {})
        known = set(cls.__dataclass_fields__)
        unknown = set(d) - known
        if unknown:
            raise ValueError(f"unknown signal setting(s): {sorted(unknown)}")
        factors = {k: dict(v) for k, v in DEFAULT_FACTORS.items()}
        for name, spec in (d.pop("factors", None) or {}).items():
            if name not in factors:
                raise ValueError(f"unknown factor {name!r}; valid factors: {FACTORS}")
            if not isinstance(spec, dict) or set(spec) - {"mode", "weight"}:
                raise ValueError(f"factor {name!r} must be an object with 'mode' and/or 'weight'")
            factors[name].update(spec)
        return cls(factors=factors, **d)

    def validate(self) -> None:
        if set(self.factors) != set(FACTORS):
            raise ValueError(f"factors must be exactly: {FACTORS}")
        for name, spec in self.factors.items():
            if spec.get("mode") not in MODES:
                raise ValueError(f"factor {name!r}: mode must be one of {MODES}")
            w = spec.get("weight")
            if not isinstance(w, (int, float)) or isinstance(w, bool) or w < 0 or w > 100:
                raise ValueError(f"factor {name!r}: weight must be a number between 0 and 100")
        if len(self.enabled()) < MIN_CONFIRMATIONS_FLOOR:
            raise ValueError(f"at least {MIN_CONFIRMATIONS_FLOOR} factors must be enabled — a BUY/SELL label may not rest on a single indicator")
        if sum(self.factors[f]["weight"] for f in self.enabled()) <= 0:
            raise ValueError("enabled factors must have a positive total weight")
        if not isinstance(self.min_confirmations, int) or self.min_confirmations < MIN_CONFIRMATIONS_FLOOR:
            raise ValueError(f"min_confirmations must be an integer >= {MIN_CONFIRMATIONS_FLOOR} (never a single indicator)")
        if self.min_confirmations > len(self.enabled()):
            raise ValueError("min_confirmations cannot exceed the number of enabled factors")
        if self.max_contradictions < 0 or self.hold_confirmation_slack < 0 or self.hold_margin < 0:
            raise ValueError("max_contradictions, hold_confirmation_slack and hold_margin must be >= 0")
        if not 0 <= self.min_confidence <= 100:
            raise ValueError("min_confidence must be between 0 and 100")
        if not (0 < self.rsi_sell_min < self.rsi_sell_max <= self.rsi_buy_min < self.rsi_buy_max < 100):
            raise ValueError("RSI ranges must satisfy 0 < sell_min < sell_max <= buy_min < buy_max < 100")
        if not 0 <= self.atr_pct_min < self.atr_pct_max <= 1:
            raise ValueError("ATR percentile bounds must satisfy 0 <= min < max <= 1")
        if self.event_block_hours < 0 or self.event_warn_hours < self.event_block_hours:
            raise ValueError("event_warn_hours must be >= event_block_hours >= 0")
        if self.event_block_importance not in (2, 3):
            raise ValueError("event_block_importance must be 2 (medium) or 3 (high)")
        if self.strategy_scope not in ("all", "same_timeframe"):
            raise ValueError("strategy_scope must be 'all' or 'same_timeframe'")
        if self.min_agreeing_strategies < 1 or self.min_bars < 60 or self.strategy_max_stance_bars < 1:
            raise ValueError("min_agreeing_strategies >= 1, min_bars >= 60 and strategy_max_stance_bars >= 1 are required")
        if not 0 <= self.max_missing_ratio <= 1 or not 0 < self.mtf_min_agreement <= 1 or not 0 < self.news_min_score <= 1:
            raise ValueError("max_missing_ratio, mtf_min_agreement and news_min_score are out of range")

    def enabled(self) -> list[str]:
        return [f for f in FACTORS if self.factors[f]["mode"] != "off"]

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class SignalInputs:
    pair: str
    timeframe: str
    detected_at: str
    tech: dict | None = None                                  # technical_snapshot() output
    mtf: dict = field(default_factory=dict)                   # mtf.multi_timeframe() output
    news: list[dict] = field(default_factory=list)            # headline, publisher, url, published_at, bias, relevance, nature
    events: list[dict] = field(default_factory=list)          # event, currency, importance, hours_until, scheduled_at
    calendar_available: bool = True
    strategy_signals: list[dict] = field(default_factory=list)  # slug, name, timeframe, direction, bars_since_entry
    strategies_evaluated: int = 0
    backtests: list[dict] = field(default_factory=list)       # strategy, timeframe, mode, is_oos, metrics…
    freshness: str = "no_data"                                # fresh | stale | market_closed | no_data
    missing_ratio: float = 0.0
    provider: str | None = None
    price_mode: str = "unknown"                               # realtime | delayed | unknown
    latest_quote: dict | None = None                          # price, ts
    news_checked_at: str | None = None


# ------------------------------------------------------------------ technical snapshot (from closed candles)
def _num(x) -> float | None:
    if x is None:
        return None
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(v) else v


def technical_snapshot(df: pd.DataFrame, cfg: ind.IndicatorConfig | None = None) -> dict | None:
    """Everything the classifier needs from one timeframe's closed candles. Causal: uses bars <= the last bar."""
    if df is None or len(df) < 30:
        return None
    c = cfg or ind.IndicatorConfig()
    allind = ind.compute_all(df, c)
    last = allind.iloc[-1]
    atr_series = allind["atr"].dropna()
    atr_pct = float((atr_series.iloc[-200:] <= atr_series.iloc[-1]).mean()) if len(atr_series) >= 20 else None
    pats = candlestick_patterns(df).iloc[-1]
    bo = breakouts(df, 20).iloc[-1]
    keys = ("ema_fast", "ema_mid", "ema_slow", "rsi", "macd", "macd_signal", "macd_hist", "adx", "plus_di", "minus_di",
            "atr", "supertrend_dir", "stoch_k", "cci", "roc", "bb_upper", "bb_lower")
    return {
        "bars": int(len(df)), "last_bar": df.index[-1].isoformat(), "close": float(df["close"].iloc[-1]),
        "indicators": {k: _num(last[k]) for k in keys},
        "periods": {"ema_fast": c.ema_fast, "ema_mid": c.ema_mid, "ema_slow": c.ema_slow, "rsi": c.rsi_n, "adx": c.adx_n,
                    "atr": c.atr_n, "macd": [c.macd_fast, c.macd_slow, c.macd_signal]},
        "trend": trend_state(df, c.ema_mid, c.ema_slow),
        "structure": market_structure(df),
        "levels": [lv.to_dict() for lv in support_resistance(df)],
        "patterns": [k for k, v in pats.items() if bool(v)],
        "breakout": bool(bo["breakout"]), "breakdown": bool(bo["breakdown"]),
        "atr_percentile": atr_pct,
    }


def strategy_stance(sig: pd.DataFrame, max_age_bars: int = 30, lookback: int = 400) -> dict:
    """Current rule-based stance of a strategy from its causal signal columns.

    A stance starts at an entry signal and ends at the strategy's own exit signal or an opposite entry
    (stops/targets are not simulated here). Stances older than ``max_age_bars`` are treated as expired.
    """
    s = sig.iloc[-lookback:]
    le, se = s["long_entry"].to_numpy(), s["short_entry"].to_numpy()
    lx, sx = s["long_exit"].to_numpy(), s["short_exit"].to_numpy()
    state, entry = 0, -1
    for i in range(len(s)):
        if state > 0 and (lx[i] or se[i]):
            state = 0
        elif state < 0 and (sx[i] or le[i]):
            state = 0
        if state == 0:
            if le[i]:
                state, entry = 1, i
            elif se[i]:
                state, entry = -1, i
    if state == 0:
        return {"direction": 0, "bars_since_entry": None, "entry_bar": None, "expired": False}
    age = len(s) - 1 - entry
    if age > max_age_bars:
        return {"direction": 0, "bars_since_entry": age, "entry_bar": s.index[entry].isoformat(), "expired": True}
    return {"direction": state, "bars_since_entry": age, "entry_bar": s.index[entry].isoformat(), "expired": False}


# ------------------------------------------------------------------ factor evaluation
def _res(status: str, reading: str, text: str, caution: str | None = None) -> dict:
    return {"status": status, "reading": reading, "text": text, "caution": caution}


def _side(d: int) -> str:
    return "bullish" if d > 0 else "bearish"


def _digits(pair: str) -> int:
    return 3 if pip_size(pair) == 0.01 else 5


def _px(v, pair: str) -> str:
    return "n/a" if v is None else f"{v:.{_digits(pair)}f}"


def _f_trend(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    t = (inp.tech or {}).get("trend") or {}
    label, tf = t.get("trend"), inp.timeframe
    if label in (None, "insufficient_data"):
        return _res("unavailable", "n/a", f"Not enough {tf} history to determine the trend (about 205 closed bars are needed).")
    p = inp.tech["periods"]
    rel = "above" if t.get("ma_bias", 0) > 0 else "below"
    desc = f"EMA{p['ema_mid']} is {rel} EMA{p['ema_slow']}; swing structure: {t.get('structure')}"
    reading = f"{label} (trend score {t.get('score', 0):+.2f}; structure {t.get('structure')})"
    if label == "mixed":
        return _res("neutral", reading, f"The {tf} trend is mixed ({desc}) — there is no clear direction.")
    is_up = label == "uptrend"
    word = "upward" if is_up else "downward"
    if (d > 0) == is_up:
        return _res("confirms", reading, f"The {tf} timeframe shows an {word} trend ({desc})." if is_up
                    else f"The {tf} timeframe shows a {word} trend ({desc}).")
    return _res("contradicts", reading, f"The {tf} trend is {word} ({desc}), which is against a {_side(d)} scenario.")


def _f_ema(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    if not inp.tech:
        return _res("unavailable", "n/a", "No candle data to compute EMAs.")
    i, p, c = inp.tech["indicators"], inp.tech["periods"], inp.tech["close"]
    ef, em, es = i.get("ema_fast"), i.get("ema_mid"), i.get("ema_slow")
    if ef is None or em is None:
        return _res("unavailable", "n/a", f"Not enough history to compute EMA{p['ema_fast']} and EMA{p['ema_mid']}.")
    px = lambda v: _px(v, inp.pair)  # noqa: E731
    reading = f"close {px(c)}; EMA{p['ema_fast']} {px(ef)}; EMA{p['ema_mid']} {px(em)}" + (f"; EMA{p['ema_slow']} {px(es)}" if es is not None else "")
    up, dn = c > ef > em, c < ef < em
    if cfg.ema_require_slow:
        if es is None:
            return _res("unavailable", reading, f"EMA{p['ema_slow']} needs more history.")
        up, dn = up and em > es, dn and em < es
    if up or dn:
        rel = "above" if up else "below"
        text = (f"Price ({px(c)}) is {rel} EMA{p['ema_fast']} ({px(ef)}), which is {rel} EMA{p['ema_mid']} ({px(em)}) — "
                f"the EMAs are aligned {'upward' if up else 'downward'}.")
        return _res("confirms" if (d > 0) == up else "contradicts", reading, text)
    return _res("neutral", reading, f"Price and EMAs are not cleanly aligned ({reading}).")


def _f_macd(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    i = (inp.tech or {}).get("indicators") or {}
    m, s, h = i.get("macd"), i.get("macd_signal"), i.get("macd_hist")
    if m is None or s is None or h is None:
        return _res("unavailable", "n/a", "Not enough history to compute MACD.")
    dg = _digits(inp.pair) + 1
    reading = f"MACD {m:+.{dg}f}; signal {s:+.{dg}f}; histogram {h:+.{dg}f}"
    if h == 0:
        return _res("neutral", reading, "MACD is exactly on its signal line — momentum is flat.")
    pos = h > 0
    text = (f"MACD is {'above' if pos else 'below'} its signal line (histogram {h:+.{dg}f}): momentum is "
            f"{'positive' if pos else 'negative'}.")
    return _res("confirms" if (d > 0) == pos else "contradicts", reading, text)


def _f_rsi(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    r = ((inp.tech or {}).get("indicators") or {}).get("rsi")
    if r is None:
        return _res("unavailable", "n/a", "Not enough history to compute RSI.")
    n = inp.tech["periods"]["rsi"]
    reading = f"RSI({n}) {r:.1f}"
    lo, hi = (cfg.rsi_buy_min, cfg.rsi_buy_max) if d > 0 else (cfg.rsi_sell_min, cfg.rsi_sell_max)
    if lo <= r <= hi:
        return _res("confirms", reading, f"RSI({n}) is {r:.1f}, within the configured {_side(d)} momentum range ({lo:g}–{hi:g}).")
    stretched = (d > 0 and r > hi) or (d < 0 and r < lo)
    if stretched:
        word = "overbought" if d > 0 else "oversold"
        text = (f"RSI({n}) is {r:.1f}, {'above' if d > 0 else 'below'} {hi if d > 0 else lo:g}: momentum is strong but "
                f"stretched ({word}), so a pullback is more likely than usual.")
        return _res("contradicts", reading, text) if cfg.rsi_extreme_contradicts else _res("neutral", reading, text, caution=text)
    opposite = (d > 0 and r <= cfg.rsi_sell_max) or (d < 0 and r >= cfg.rsi_buy_min)
    if opposite:
        return _res("contradicts", reading, f"RSI({n}) is {r:.1f}, in the {_side(-d)} momentum zone — against a {_side(d)} scenario.")
    return _res("neutral", reading, f"RSI({n}) is {r:.1f}, in the neutral zone between {cfg.rsi_sell_max:g} and {cfg.rsi_buy_min:g}.")


def _f_adx(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    i = (inp.tech or {}).get("indicators") or {}
    a, pdi, mdi = i.get("adx"), i.get("plus_di"), i.get("minus_di")
    if a is None or pdi is None or mdi is None:
        return _res("unavailable", "n/a", "Not enough history to compute ADX.")
    n = inp.tech["periods"]["adx"]
    reading = f"ADX({n}) {a:.1f}; +DI {pdi:.1f}; −DI {mdi:.1f}"
    if a < cfg.adx_min:
        text = f"ADX is {a:.1f}, below {cfg.adx_min:g}: trend strength is weak, so directional signals are less reliable."
        return _res("neutral", reading, text, caution=text)
    up = pdi > mdi
    text = (f"ADX is {a:.1f} (above {cfg.adx_min:g}) with {'+DI above −DI' if up else '−DI above +DI'}: the "
            f"{'upward' if up else 'downward'} move has strength.")
    return _res("confirms" if (d > 0) == up else "contradicts", reading, text)


def _f_atr(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    tech = inp.tech or {}
    p, a = tech.get("atr_percentile"), (tech.get("indicators") or {}).get("atr")
    if p is None or a is None:
        return _res("unavailable", "n/a", "Not enough history to assess the volatility regime.")
    n = tech["periods"]["atr"]
    reading = f"ATR({n}) {_px(a, inp.pair)} ({a / pip_size(inp.pair):.1f} pips); percentile {p:.2f} of the last 200 bars"
    if p > cfg.atr_pct_max:
        return _res("contradicts", reading, f"Volatility is extreme (ATR percentile {p:.2f}, limit {cfg.atr_pct_max:.2f}): "
                                            "whipsaw and gap risk are elevated.")
    if p < cfg.atr_pct_min:
        text = f"Volatility is unusually low (ATR percentile {p:.2f}): moves may lack follow-through."
        return _res("neutral", reading, text, caution=text)
    return _res("confirms", reading, f"Volatility is in a normal range (ATR percentile {p:.2f} of recent bars).")


def _f_sr(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    tech = inp.tech or {}
    levels, a, c = tech.get("levels") or [], (tech.get("indicators") or {}).get("atr"), tech.get("close")
    if not levels or not a or c is None:
        return _res("neutral", "no confirmed levels", "No confirmed support or resistance levels were found in recent swings.")
    px = lambda v: _px(v, inp.pair)  # noqa: E731
    above = sorted(lv["price"] for lv in levels if lv["price"] > c)
    below = sorted((lv["price"] for lv in levels if lv["price"] < c), reverse=True)
    res, sup = (above[0] if above else None), (below[0] if below else None)
    reading = f"nearest support {px(sup)}; nearest resistance {px(res)}"
    barrier, backing, bname, kname = (res, sup, "resistance", "support") if d > 0 else (sup, res, "support", "resistance")
    room = abs(barrier - c) / a if barrier is not None else None
    if room is not None and room < cfg.sr_min_room_atr:
        return _res("contradicts", reading, f"Price ({px(c)}) is only {room:.1f} ATR from {bname} at {px(barrier)} — there is "
                                            f"limited room for a {_side(d)} move (minimum {cfg.sr_min_room_atr:g} ATR).")
    tail = f"the nearest {bname} ({px(barrier)}) is {room:.1f} ATR away" if barrier is not None else f"no {bname} level is identified beyond price"
    if backing is not None:
        return _res("confirms", reading, f"Price is {abs(c - backing) / a:.1f} ATR from {kname} at {px(backing)}, and {tail}.")
    return _res("neutral", reading, f"No {kname} level is identified {'below' if d > 0 else 'above'} price; {tail}.")


_BULL_PATTERNS = {"bullish_engulfing": "bullish engulfing candle", "hammer": "hammer candle", "bullish_pin": "bullish pin bar"}
_BEAR_PATTERNS = {"bearish_engulfing": "bearish engulfing candle", "shooting_star": "shooting-star candle", "bearish_pin": "bearish pin bar"}


def _f_price_action(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    tech = inp.tech
    if not tech:
        return _res("unavailable", "n/a", "No candle data for price-action analysis.")
    st, pats = (tech.get("structure") or {}).get("structure"), tech.get("patterns") or []
    bull = (["higher highs and higher lows"] if st == "uptrend" else []) + [_BULL_PATTERNS[p] + " on the last closed bar" for p in pats if p in _BULL_PATTERNS]
    bear = (["lower highs and lower lows"] if st == "downtrend" else []) + [_BEAR_PATTERNS[p] + " on the last closed bar" for p in pats if p in _BEAR_PATTERNS]
    if tech.get("breakout"):
        bull.append("a close above the prior 20-bar high")
    if tech.get("breakdown"):
        bear.append("a close below the prior 20-bar low")
    reading = f"structure {st}; last-bar patterns: {', '.join(pats) or 'none'}" + ("; breakout" if tech.get("breakout") else "") + ("; breakdown" if tech.get("breakdown") else "")
    if st == "insufficient_data" and not bull and not bear:
        return _res("unavailable", reading, "Not enough confirmed swings for price-action analysis.")
    mine, theirs = (bull, bear) if d > 0 else (bear, bull)
    if mine and not theirs:
        return _res("confirms", reading, f"Price action is {_side(d)}: {'; '.join(mine)}.")
    if theirs and not mine:
        return _res("contradicts", reading, f"Price action is {_side(-d)}: {'; '.join(theirs)}.")
    if mine and theirs:
        text = f"Price action is mixed: {'; '.join(mine)}, but also {'; '.join(theirs)}."
        return _res("neutral", reading, text, caution=text)
    return _res("neutral", reading, "Price action gives no clear signal (range-bound structure and no notable candle pattern).")


def _f_mtf(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    m = inp.mtf or {}
    if m.get("status") != "ok":
        return _res("unavailable", "n/a", "Multi-timeframe comparison is unavailable (fewer than two timeframes have enough history).")
    ag = float(m.get("agreement", 0.0))
    oks = [t for t in m.get("timeframes", []) if t.get("status") == "ok"]
    per = ", ".join(f"{t['timeframe']} {t['label']}" for t in oks)
    reading = f"weighted agreement {ag:+.2f} ({per})"
    conflicts = m.get("conflicts") or []
    ctext = " ".join(c["explanation"] for c in conflicts)
    if d * ag >= cfg.mtf_min_agreement:
        if conflicts and not cfg.mtf_allow_conflicts:
            text = f"Timeframes lean {_side(d)} overall (agreement {ag:+.2f}) but conflict with each other: {ctext}"
            return _res("neutral", reading, text, caution=text)
        others = [f"{t['timeframe']} is {t['label']}" for t in oks if t["label"] != _side(d)]
        caution = None
        if conflicts:
            caution = f"Timeframes conflict: {ctext}"
        elif others:
            caution = f"Not every timeframe confirms the {_side(d)} bias: {', '.join(others)}."
        return _res("confirms", reading, f"Multiple timeframes agree on a {_side(d)} bias (weighted agreement {ag:+.2f}: {per}).", caution)
    if d * ag <= -cfg.mtf_min_agreement:
        return _res("contradicts", reading, f"The multi-timeframe picture is {_side(-d)} (weighted agreement {ag:+.2f}: {per}).")
    text = f"Timeframes show no clear shared direction (weighted agreement {ag:+.2f}: {per})." + (f" {ctext}" if ctext else "")
    return _res("neutral", reading, text, caution=text if conflicts else None)


def news_score(items: list[dict]) -> float:
    raw = sum(float(n.get("bias", 0)) * float(n.get("relevance", 0)) * (0.5 if n.get("nature") == "rumor" else 1.0) for n in items)
    return math.tanh(raw)


def _f_news(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    items = inp.news or []
    if not items:
        return _res("neutral", "0 relevant items", f"No relevant news for {inp.pair.replace('/', ' or ')} in the last {cfg.news_lookback_hours} hours.")
    score = news_score(items)
    reading = f"{len(items)} relevant item(s); directional news score {score:+.2f} (keyword-based conventional reading)"

    def top(sign: int) -> str:
        best = sorted((n for n in items if n.get("bias", 0) * sign > 0.1), key=lambda n: -n.get("relevance", 0))
        if not best:
            return ""
        n = best[0]
        tag = " [UNCONFIRMED]" if n.get("nature") == "rumor" else ""
        return f"“{n.get('headline', '')[:140]}” ({n.get('publisher', 'unknown source')}){tag}"
    if d * score >= cfg.news_min_score:
        return _res("confirms", reading, f"Recent news leans {_side(d)} for {inp.pair} by its conventional reading: {top(d)}.")
    if d * score <= -cfg.news_min_score:
        return _res("contradicts", reading, f"Recent news leans against a {_side(d)} scenario for {inp.pair}: {top(-d)}.")
    against = top(-d)
    caution = f"At least one recent news item leans the other way: {against}." if against else None
    return _res("neutral", reading, f"{len(items)} relevant news item(s) with no clear directional reading for {inp.pair}.", caution)


def _fmt_event(e: dict) -> str:
    h = float(e.get("hours_until", 0))
    when = f"in {h:.1f} h" if h >= 0 else f"released {abs(h) * 60:.0f} min ago"
    return f"{e.get('currency')} {e.get('event')} ({when})"


def _f_calendar(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    if not inp.calendar_available:
        return _res("unavailable", "calendar unavailable", "Economic calendar data is unavailable, so scheduled event risk is unknown.")
    evs = [e for e in inp.events if e.get("hours_until") is not None and -0.5 <= float(e["hours_until"]) <= cfg.event_warn_hours]
    block = [e for e in evs if int(e.get("importance", 1)) >= cfg.event_block_importance and float(e["hours_until"]) <= cfg.event_block_hours]
    later = [e for e in evs if int(e.get("importance", 1)) >= cfg.event_block_importance and float(e["hours_until"]) > cfg.event_block_hours]
    medium = [e for e in evs if int(e.get("importance", 1)) == 2 and cfg.event_block_importance > 2 and float(e["hours_until"]) <= cfg.event_block_hours]
    reading = (f"{len(block)} high-impact event(s) within {cfg.event_block_hours:g} h; {len(later)} more within {cfg.event_warn_hours:g} h")
    if block:
        return _res("contradicts", reading, f"A high-impact economic event is imminent: {'; '.join(_fmt_event(e) for e in block[:3])}. "
                                            "Spreads can widen and prices can gap around the release.")
    if later or medium:
        text = f"Upcoming economic announcements could increase volatility: {'; '.join(_fmt_event(e) for e in (later + medium)[:4])}."
        return _res("neutral", reading, text, caution=text)
    cur = inp.pair.replace("/", " or ")
    return _res("confirms", reading, f"No high-impact economic events for {cur} are scheduled in the next {cfg.event_warn_hours:g} hours.")


def strategy_votes(inp: SignalInputs, cfg: SignalConfig) -> tuple[list[dict], list[dict], list[dict]]:
    """Group per-timeframe stances by strategy → (long, short, mixed). A strategy long on one timeframe and short on
    another counts for neither side."""
    per: dict[str, dict] = {}
    for s in inp.strategy_signals:
        if cfg.strategy_scope == "same_timeframe" and s.get("timeframe") != inp.timeframe:
            continue
        if not s.get("direction"):
            continue
        e = per.setdefault(s["slug"], {"slug": s["slug"], "name": s.get("name") or s["slug"], "long": [], "short": []})
        e["long" if s["direction"] > 0 else "short"].append(s.get("timeframe"))
    vals = sorted(per.values(), key=lambda v: v["slug"])
    return ([v for v in vals if v["long"] and not v["short"]], [v for v in vals if v["short"] and not v["long"]],
            [v for v in vals if v["long"] and v["short"]])


def _names(votes: list[dict], key: str) -> str:
    return ", ".join(f"{v['name']} ({'/'.join(v[key])})" for v in votes)


def _f_strategy(inp: SignalInputs, d: int, cfg: SignalConfig) -> dict:
    if inp.strategies_evaluated == 0:
        return _res("unavailable", "0 strategies evaluated", "No enabled strategy could be evaluated (not enough stored history).")
    long, short, mixed = strategy_votes(inp, cfg)
    agree, oppose, key, okey = (long, short, "long", "short") if d > 0 else (short, long, "short", "long")
    reading = f"{len(long)} long, {len(short)} short, {len(mixed)} mixed stance(s) from {inp.strategies_evaluated} strategy/timeframe evaluations"
    if len(agree) >= cfg.min_agreeing_strategies and len(agree) > len(oppose):
        caution = f"{len(oppose)} enabled strategy(ies) take the opposite stance: {_names(oppose, okey)}." if oppose else None
        return _res("confirms", reading, f"{len(agree)} enabled strategies agree on a {_side(d)} stance: {_names(agree, key)}.", caution)
    if len(oppose) > len(agree):
        return _res("contradicts", reading, f"More enabled strategies take the opposite stance ({len(oppose)}: {_names(oppose, okey)}) "
                                            f"than a {_side(d)} one ({len(agree)}).")
    if not agree:
        return _res("neutral", reading, f"No enabled strategy currently holds a {_side(d)} stance (minimum {cfg.min_agreeing_strategies}).")
    return _res("neutral", reading, f"Only {len(agree)} enabled strateg{'y holds' if len(agree) == 1 else 'ies hold'} a {_side(d)} stance: "
                                    f"{_names(agree, key)} (minimum {cfg.min_agreeing_strategies}).")


FACTOR_FUNCS: dict[str, Callable[[SignalInputs, int, SignalConfig], dict]] = {
    "trend": _f_trend, "ema": _f_ema, "macd": _f_macd, "rsi": _f_rsi, "adx": _f_adx, "atr": _f_atr,
    "support_resistance": _f_sr, "price_action": _f_price_action, "multi_timeframe": _f_mtf, "news": _f_news,
    "economic_calendar": _f_calendar, "strategy_agreement": _f_strategy}


# ------------------------------------------------------------------ classification
def _band(score: float) -> str:
    return "high" if score >= 80 else "moderate" if score >= 60 else "low"


def fingerprint(pair: str, timeframe: str, classification: str, factors: list[dict], strategies: list[str]) -> str:
    """Identity of a scenario's MATERIAL evidence: the label, each factor's status and the supporting strategies.
    Prices and indicator decimals are deliberately excluded so an unchanged scenario never looks 'new'."""
    if classification == "WAIT":
        raw = f"{pair}|{timeframe}|WAIT"
    else:
        raw = "|".join([pair, timeframe, classification, ",".join(f"{f['factor']}:{f['status']}" for f in factors),
                        ",".join(sorted(strategies))])
    return hashlib.sha1(raw.encode()).hexdigest()


def classify(inp: SignalInputs, cfg: SignalConfig | None = None, previous: str | None = None) -> dict:
    """Classify one pair/timeframe as BUY, SELL or WAIT with full, transparent reasoning.

    ``previous`` is the currently stored classification; an active BUY/SELL is held with slightly relaxed
    thresholds (``hold_margin`` / ``hold_confirmation_slack``) so that it does not flip on and off at the edge.
    """
    cfg = cfg or SignalConfig()
    enabled = cfg.enabled()
    total_w = float(sum(cfg.factors[f]["weight"] for f in enabled))
    evals = {d: {f: FACTOR_FUNCS[f](inp, d, cfg) for f in enabled} for d in (1, -1)}

    def tally(d: int) -> tuple[float, int, int]:
        pts, conf, contra = 0.0, 0, 0
        for f in enabled:
            w, s = cfg.factors[f]["weight"], evals[d][f]["status"]
            if s == "confirms":
                pts, conf = pts + w, conf + 1
            elif s == "contradicts":
                pts, contra = pts - w / 2, contra + 1
        return pts, conf, contra
    tallies = {d: tally(d) for d in (1, -1)}
    lean = 1 if tallies[1][0] > tallies[-1][0] else -1 if tallies[-1][0] > tallies[1][0] else 0
    d = lean or 1
    fac, (pts, n_conf, n_contra) = evals[d], tallies[d]
    tf, pair = inp.timeframe, inp.pair

    # ---- data gates
    data_reasons: list[str] = []
    usable = True
    if inp.tech is None:
        data_reasons.append(f"No {tf} candle history is stored for {pair}, so nothing can be evaluated.")
        usable = False
    elif inp.tech["bars"] < cfg.min_bars:
        data_reasons.append(f"Only {inp.tech['bars']} closed {tf} bars are stored; at least {cfg.min_bars} are needed for reliable readings.")
    if inp.freshness == "stale":
        data_reasons.append("Market data is STALE (the latest closed bar is older than expected while the market is open). "
                            "No BUY or SELL label is assigned on stale data.")
        usable = False
    elif inp.freshness == "no_data":
        data_reasons.append("No market data is available. No BUY or SELL label can be assigned.")
        usable = False
    if inp.missing_ratio > cfg.max_missing_ratio:
        data_reasons.append(f"{inp.missing_ratio:.0%} of expected candles are missing (limit {cfg.max_missing_ratio:.0%}) — data quality is too low.")
    data_problem = bool(data_reasons)
    quality = (1 - min(max(inp.missing_ratio, 0.0), 0.5)) if usable else 0.0
    raw_score = 100 * max(pts, 0.0) / total_w if total_w else 0.0
    score = round(raw_score * quality, 1)

    # ---- classification gates (entry rules, or relaxed hold rules for an already-active scenario)
    target = {1: "BUY", -1: "SELL"}.get(lean)
    holding = previous in ("BUY", "SELL") and previous == target
    reasons = list(data_reasons)
    if inp.freshness == "market_closed":
        reasons.append("The market is closed — no new classification is made until trading resumes.")
    if lean == 0:
        reasons.append("Bullish and bearish evidence are balanced — there is no directional lean.")
    for f in enabled:
        mode, r = cfg.factors[f]["mode"], fac[f]
        if mode == "required" and (r["status"] == "contradicts" or (not holding and r["status"] != "confirms")):
            reasons.append(f"Required confirmation missing — {FACTOR_LABELS[f]}: {r['text']}")
        elif mode == "no_contradiction" and r["status"] == "contradicts":
            if holding and f == "economic_calendar" and cfg.hold_through_events:
                continue    # kept through the release; the event stays listed under "Evidence against"
            reasons.append(f"{FACTOR_LABELS[f]} contradicts the scenario: {r['text']}")
    need_conf = max(MIN_CONFIRMATIONS_FLOOR, cfg.min_confirmations - (cfg.hold_confirmation_slack if holding else 0))
    if n_conf < need_conf:
        reasons.append(f"Only {n_conf} of {len(enabled)} evidence factors confirm; the configured minimum is {need_conf}.")
    if n_contra > cfg.max_contradictions:
        reasons.append(f"{n_contra} evidence factors contradict the scenario; the configured maximum is {cfg.max_contradictions}.")
    need_score = max(0.0, cfg.min_confidence - (cfg.hold_margin if holding else 0.0))
    if score < need_score:
        reasons.append(f"The confidence score is {score:.0f}/100, below the required {need_score:.0f}.")
    classification = target if (target and not reasons) else "WAIT"
    active = classification != "WAIT"

    # ---- evidence lists (nothing hidden)
    breakdown = []
    for f in enabled:
        r, w = fac[f], cfg.factors[f]["weight"]
        p = w if r["status"] == "confirms" else -w / 2 if r["status"] == "contradicts" else 0.0
        breakdown.append({"factor": f, "label": FACTOR_LABELS[f], "mode": cfg.factors[f]["mode"], "weight": w, "status": r["status"],
                          "points": p, "reading": r["reading"], "text": r["text"], "caution": r["caution"]})
    evidence_for = [b["text"] for b in breakdown if b["status"] == "confirms"]
    evidence_against = [b["text"] for b in breakdown if b["status"] == "contradicts"]
    evidence_against += [b["caution"] for b in breakdown if b["caution"] and b["status"] != "contradicts"]
    evidence_against += [f"{b['label']} could not be evaluated: {b['text']}" for b in breakdown if b["status"] == "unavailable"]
    neutral = [b["text"] for b in breakdown if b["status"] == "neutral" and not b["caution"]]

    long, short, mixed = strategy_votes(inp, cfg)
    agree, oppose = ((long, short) if d > 0 else (short, long)) if lean else ([], [])
    akey = "long" if d > 0 else "short"
    supporting = [{"slug": v["slug"], "name": v["name"], "timeframes": v[akey]} for v in agree]
    opposing = [{"slug": v["slug"], "name": v["name"], "timeframes": v["short" if d > 0 else "long"]} for v in oppose]
    agree_keys = {(v["slug"], t) for v in agree for t in v[akey]}
    backtests = [b for b in inp.backtests if (b.get("strategy"), b.get("timeframe")) in agree_keys]
    validated = [b for b in backtests if b.get("is_oos") and (b.get("total_trades") or 0) >= 30]
    if agree and not validated:
        evidence_against.append("None of the agreeing strategies has a 30-trade out-of-sample backtest for this pair, so their "
                                "historical reliability here is unknown.")
    if mixed:
        evidence_against.append("Some strategies disagree with themselves across timeframes: " + ", ".join(v["name"] for v in mixed) + ".")
    if inp.price_mode != "realtime":
        evidence_against.append(f"Price data mode is '{inp.price_mode}' — prices may be delayed relative to the live market.")
    evidence_against = list(dict.fromkeys(evidence_against))

    # ---- hypothetical levels, alternative scenario, invalidation
    tech = inp.tech or {}
    price, atr = tech.get("close"), (tech.get("indicators") or {}).get("atr")
    px = lambda v: _px(v, pair)  # noqa: E731
    hypothetical, alternative, invalidation = None, {}, []
    scen = []
    if price is not None and atr:
        lv = [Level(x["price"], x["kind"], x.get("touches", 1), x.get("last_touch", "")) for x in tech.get("levels") or []]
        scen = build_scenarios({"pair": pair, "observed_at": tech.get("last_bar"), "provider": inp.provider, "supporting": evidence_for,
                                "direction": _side(d) if lean else None, "confidence": _band(score)}, price, atr, lv, pip_size(pair), inp.news)
    by_kind = {s["kind"]: s for s in scen}
    keep = ("entry_zone", "invalidation", "targets", "risk_reward", "target_basis")
    if active:
        if by_kind:
            mine, other = by_kind[_side(d)], by_kind[_side(-d)]
            hypothetical = {"label": HYPOTHETICAL_LABEL, "kind": _side(d), **{k: mine[k] for k in keep}}
            rng = by_kind["neutral"]["range"]
            alternative = {
                "opposite": {"kind": _side(-d), **{k: other[k] for k in keep}}, "range": rng,
                "text": (f"{_side(-d).capitalize()} alternative: if a {tf} bar closes {'below' if d > 0 else 'above'} {px(mine['invalidation'])}, the "
                         f"{_side(d)} scenario is invalid and a {_side(-d)} scenario (illustrative targets {', '.join(px(t) for t in other['targets'])}) "
                         f"becomes the working hypothesis. Neutral alternative: price rotates between {px(rng[0])} and {px(rng[1])} with no directional view.")}
            invalidation.append(f"A {tf} close {'below' if d > 0 else 'above'} {px(mine['invalidation'])} (hypothetical level derived from the "
                                f"nearest {'support' if d > 0 else 'resistance'} and ATR).")
        else:
            alternative = {"text": f"{_side(-d).capitalize()} alternative: the evidence listed under 'Evidence against' strengthening until the "
                                   f"{_side(d)} confirmations are lost. No price levels could be computed (ATR unavailable)."}
        p = tech.get("periods") or {}
        em = (tech.get("indicators") or {}).get("ema_mid")
        invalidation += [
            f"The {tf} trend state no longer being {'upward' if d > 0 else 'downward'}.",
            f"Price closing {'below' if d > 0 else 'above'} EMA{p.get('ema_mid', '')}" + (f" (currently {px(em)})." if em is not None else "."),
            f"MACD histogram turning {'negative' if d > 0 else 'positive'}.",
            f"Multi-timeframe agreement moving {'below +' if d > 0 else 'above −'}{cfg.mtf_min_agreement:g}, or timeframes coming into conflict.",
            f"A high-impact economic release within {cfg.event_block_hours:g} hours, or news that clearly leans the other way.",
            "Market data becoming stale or unreliable.",
        ]
    elif by_kind:
        rng = by_kind["neutral"]["range"]
        alternative = {"range": rng, "text": (f"While no scenario qualifies, the neutral working view is that price rotates between "
                                              f"{px(rng[0])} and {px(rng[1])}. A BUY or SELL scenario would require the missing confirmations listed above.")}
    else:
        alternative = {"text": "No alternative price scenario can be described without usable market data."}

    # ---- confidence explanation
    confidence = {
        "score": score, "band": _band(score), "direction": _side(d) if lean else "none",
        "points_earned": round(max(pts, 0.0), 2), "points_raw": round(pts, 2), "points_available": total_w, "data_quality_multiplier": round(quality, 3),
        "breakdown": [{k: b[k] for k in ("factor", "label", "mode", "weight", "status", "points")} for b in breakdown],
        "formula": "score = 100 × (points earned ÷ points available) × data-quality multiplier",
        "explanation": (f"{n_conf} of {len(enabled)} evidence factors confirm and {n_contra} contradict. Each factor earns its weight when it confirms, "
                        f"nothing when neutral or unavailable, and loses half its weight when it contradicts: {max(pts, 0.0):g} of {total_w:g} points "
                        f"= {raw_score:.1f}. Data-quality multiplier {quality:.2f} → {score:.1f}/100."),
        "note": ("This score measures how much of the configured evidence agrees. It is NOT a probability of profit and has not been "
                 "statistically calibrated against outcomes."),
    }

    # ---- plain-English explanation
    label = {"BUY": "BUY Scenario", "SELL": "SELL Scenario", "WAIT": "WAIT / NO CLEAR SETUP"}[classification]
    if active:
        why = [f"All required confirmations are present ({', '.join(FACTOR_LABELS[f] for f in enabled if cfg.factors[f]['mode'] == 'required') or 'none configured'}).",
               f"{n_conf} of {len(enabled)} evidence factors confirm (minimum {need_conf}) and {n_contra} contradict (maximum {cfg.max_contradictions}).",
               f"The confidence score is {score:.0f}/100 (minimum {need_score:.0f})."]
        if holding:
            why.append("This scenario was already active and is being held under the configured hold rules.")
        conclusion = f"This is a hypothetical {_side(d)} research scenario, not a guaranteed prediction."
        main_reason = (f"{n_conf} of {len(enabled)} factors confirm a {_side(d)} scenario; {len(supporting)} "
                       f"strateg{'y' if len(supporting) == 1 else 'ies'} agree; {n_contra} contradict.")
    else:
        why = list(reasons)
        lean_txt = f"The evidence currently leans {_side(d)} ({n_conf} of {len(enabled)} factors confirm), but not strongly enough." if lean else ""
        conclusion = f"{NO_SETUP_MESSAGE} No BUY or SELL label is assigned to {pair} on the {tf} timeframe. {lean_txt}".strip()
        main_reason = reasons[0] if reasons else NO_SETUP_MESSAGE
    lines = [f"Currency Pair: {pair}", f"Research Classification: {label}", f"Timeframe: {tf}", "", "Reason:"]
    lines += [f"- {t}" for t in (evidence_for if active else why)] or ["- (none)"]
    if not active and evidence_for:
        lines += ["", f"Evidence that does support a {_side(d)} view:"] + [f"- {t}" for t in evidence_for]
    lines += ["", "Conflicting Evidence:"] + ([f"- {t}" for t in evidence_against] or ["- None recorded among the evaluated factors."])
    lines += ["", "Conclusion:", conclusion]
    explanation = "\n".join(lines)

    data_note = (f"Market data: {inp.provider or 'no provider'} (mode: {inp.price_mode}); last closed {tf} bar starts {tech.get('last_bar', 'n/a')} UTC; "
                 f"freshness: {inp.freshness}; missing candles: {inp.missing_ratio:.1%}. News comes from polled feeds and may lag publication; "
                 "each item shows its own publication time.")
    readings = [{"name": b["label"], "value": b["reading"]} for b in breakdown if b["factor"] in ("trend", "ema", "macd", "rsi", "adx", "atr", "support_resistance", "price_action", "multi_timeframe")]
    conflict_summary = [b["text"] for b in breakdown if b["status"] == "contradicts"] + [c["explanation"] for c in (inp.mtf or {}).get("conflicts") or []]
    return {
        "pair": pair, "timeframe": tf, "classification": classification, "classification_label": label,
        "lean": _side(d) if lean else "none", "rule_set": "hold" if holding else "entry", "detected_at": inp.detected_at,
        "observed_price": price, "observed_at": tech.get("last_bar"), "latest_quote": inp.latest_quote,
        "provider": inp.provider, "price_mode": inp.price_mode, "freshness": inp.freshness, "missing_ratio": inp.missing_ratio,
        "data_problem": data_problem, "data_note": data_note,
        "trend": (tech.get("trend") or {}).get("trend", "unknown"), "readings": readings, "factors": breakdown,
        "confirmations": n_conf, "contradictions": n_contra, "enabled_factors": len(enabled),
        "supporting_strategies": supporting, "opposing_strategies": opposing,
        "news": [{k: n.get(k) for k in ("headline", "publisher", "url", "published_at", "nature", "bias", "relevance")} for n in
                 sorted(inp.news, key=lambda n: -float(n.get("relevance", 0)))[:6]],
        "news_checked_at": inp.news_checked_at,
        "events": sorted((e for e in inp.events if e.get("hours_until") is not None and float(e["hours_until"]) >= -0.5),
                         key=lambda e: e["hours_until"])[:8],
        "calendar_available": inp.calendar_available,
        "why": why, "wait_reasons": [] if active else reasons, "evidence_for": evidence_for, "evidence_against": evidence_against,
        "neutral_evidence": neutral, "conflict_summary": conflict_summary,
        "invalidation": invalidation, "alternative": alternative, "hypothetical_levels": hypothetical,
        "backtests": backtests, "backtest_note": ("BACKTESTED statistics: historical simulations on stored data that include the listed spread, "
                                                  "slippage and commission assumptions. They are not live results and do not predict future performance."),
        "confidence": confidence, "main_reason": main_reason, "conclusion": conclusion, "explanation": explanation,
        "fingerprint": fingerprint(pair, tf, classification, breakdown, [s["slug"] for s in supporting]),
        "config": {"min_confirmations": cfg.min_confirmations, "max_contradictions": cfg.max_contradictions, "min_confidence": cfg.min_confidence,
                   "hold_margin": cfg.hold_margin, "factor_modes": {f: cfg.factors[f]["mode"] for f in FACTORS}},
        "disclaimer": SIGNAL_DISCLAIMER,
    }


# ------------------------------------------------------------------ change detection and notification state
@dataclass
class SignalRule:
    """Notification behaviour for the ``research_signal`` alert rule (stored in alert_rules.threshold)."""
    notify_on_withdrawal: bool = True
    notify_on_data_withdrawal: bool = False     # withdrawals caused by stale data are covered by the data-feed alert
    min_minutes_between_updates: int = 120      # evidence-only updates for one pair/timeframe are spaced at least this far apart
    min_confidence_to_email: float = 0.0

    @classmethod
    def from_dict(cls, d: dict | None) -> "SignalRule":
        d = d or {}
        return cls(**{k: d[k] for k in cls.__dataclass_fields__ if k in d})


def decide_transition(prev: dict | None, sig: dict, now: datetime, rule: SignalRule | None = None,
                      last_notified_at: datetime | None = None) -> dict:
    """Compare a fresh classification with the stored current one.

    Returns ``action`` (insert | touch), ``change_type`` and ``notify`` (now | deferred | none).
    An unchanged fingerprint never produces a new row or a new email.
    """
    rule = rule or SignalRule()
    cls = sig["classification"]
    if prev is not None and prev["fingerprint"] == sig["fingerprint"]:
        return {"action": "touch", "change_type": None, "notify": "none", "notify_after": None, "reason": "unchanged scenario",
                "previous_classification": None, "episode_notified": None}
    prev_cls = prev["classification"] if prev else None
    # has the reader already received an email about the scenario that is currently stored?
    told = prev is not None and (bool(prev.get("episode_notified")) or prev.get("notify_state") == "sent")
    out = {"action": "insert", "notify": "none", "notify_after": None, "reason": "", "previous_classification": prev_cls,
           "episode_notified": told and prev_cls == cls}
    if cls == "WAIT":
        if prev_cls in ("BUY", "SELL"):
            out["change_type"] = "withdrawn"
            if not rule.notify_on_withdrawal:
                out["reason"] = "withdrawal emails disabled"
            elif not told:
                out["reason"] = "the withdrawn scenario was never emailed, so no withdrawal email is needed"
            elif sig.get("data_problem") and not rule.notify_on_data_withdrawal:
                out["reason"] = "withdrawn because of a data problem — covered by the data-feed alert"
            else:
                out["notify"] = "now"
        else:
            out["change_type"], out["reason"] = "initial", "WAIT is not emailed"
        return out
    if prev_cls == cls:
        out["change_type"] = "evidence_update"
        if prev is not None and not told and prev.get("change_type") in ("new_scenario", "reversal"):
            # the scenario itself was never delivered → this email is still the first one the reader sees
            out["change_type"], out["previous_classification"] = prev["change_type"], prev.get("previous_classification")
    elif prev_cls in ("BUY", "SELL"):
        out["change_type"] = "reversal"
    else:
        out["change_type"] = "new_scenario"
    if sig["confidence"]["score"] < rule.min_confidence_to_email:
        out["reason"] = "below min_confidence_to_email"
        return out
    out["notify"] = "now"
    if out["change_type"] == "evidence_update" and last_notified_at is not None:
        due = last_notified_at + timedelta(minutes=rule.min_minutes_between_updates)
        if due > now:
            out["notify"], out["notify_after"], out["reason"] = "deferred", due, "evidence update spaced out"
    return out


class SignalStore(Protocol):
    def current(self, pair: str, timeframe: str) -> dict | None: ...
    def last_notified_at(self, pair: str, timeframe: str) -> datetime | None: ...
    def insert(self, sig: dict, change_type: str, previous_classification: str | None, notify_state: str,
               notify_after: datetime | None, episode_notified: bool) -> int: ...
    def touch(self, row_id: int, sig: dict, replace_payload: bool) -> None: ...
    def pending(self, now: datetime) -> list[dict]: ...
    def set_notify(self, row_id: int, state: str, note: str | None, count_attempt: bool) -> None: ...


def process_signal(store: SignalStore, sig: dict, now: datetime, rule: SignalRule | None = None) -> dict:
    """Persist a classification: touch the current row if nothing material changed, otherwise supersede it."""
    prev = store.current(sig["pair"], sig["timeframe"])
    t = decide_transition(prev, sig, now, rule, store.last_notified_at(sig["pair"], sig["timeframe"]))
    if t["action"] == "touch":
        store.touch(prev["id"], sig, replace_payload=sig["classification"] == "WAIT")
        return {**t, "row_id": prev["id"]}
    state = "none" if t["notify"] == "none" else "pending"
    row_id = store.insert(sig, t["change_type"], t["previous_classification"], state, t["notify_after"], bool(t["episode_notified"]))
    return {**t, "row_id": row_id}


def notify_outcome(status: str, reason: str | None) -> tuple[str, bool]:
    """Map an email attempt to (new notify_state, count_as_attempt)."""
    if status == "sent":
        return "sent", True
    if status == "suppressed":
        if reason == "duplicate":          # already delivered (e.g. the worker crashed after sending) → never send twice
            return "sent", False
        if reason == "hourly_cap":         # try again on a later scan
            return "pending", False
        return "skipped", False            # rule disabled / no recipients
    return "failed", True


def deliver_pending(store: SignalStore, send: Callable[[dict], tuple[str, str | None]], now: datetime) -> dict:
    """Send every due notification for CURRENT rows (new ones and retries after failures or restarts)."""
    out = {"sent": 0, "failed": 0, "deferred": 0, "skipped": 0}
    for row in store.pending(now):
        try:
            status, reason = send(row)
        except Exception as e:  # noqa: BLE001 - a failed send must never lose the pending state
            status, reason = "failed", f"{type(e).__name__}: {e}"
        state, count = notify_outcome(status, reason)
        if state == "failed" and row.get("notify_attempts", 0) + 1 >= MAX_NOTIFY_ATTEMPTS:
            state, reason = "skipped", f"gave up after {MAX_NOTIFY_ATTEMPTS} attempts: {reason}"
        store.set_notify(row["id"], state, reason, count)
        key = {"sent": "sent", "failed": "failed", "pending": "deferred", "skipped": "skipped"}[state]
        out[key] += 1
    return out


# ------------------------------------------------------------------ dashboard board
def build_board(current: list[dict], events: list[dict] | None = None) -> dict:
    """Group current signals for the dashboard: ranked BUY, ranked SELL, WAIT, conflicts, upcoming events."""
    def brief(r: dict) -> dict:
        p = r.get("payload") or {}
        return {"id": r.get("id"), "pair": r["pair"], "timeframe": r["timeframe"], "classification": r["classification"],
                "confidence": r.get("confidence", 0), "detected_at": r.get("detected_at"), "last_confirmed_at": r.get("last_confirmed_at"),
                "main_reason": r.get("main_reason") or p.get("main_reason"), "lean": p.get("lean"), "freshness": r.get("freshness"),
                "conflicts": p.get("conflict_summary") or []}
    rows = [brief(r) for r in current]
    rank = lambda cls: sorted((r for r in rows if r["classification"] == cls), key=lambda r: -float(r["confidence"] or 0))  # noqa: E731
    buy, sell = rank("BUY"), rank("SELL")
    wait = sorted((r for r in rows if r["classification"] == "WAIT"), key=lambda r: (r["pair"], r["timeframe"]))
    conflicting = [{"pair": r["pair"], "timeframe": r["timeframe"], "classification": r["classification"], "conflicts": r["conflicts"]}
                   for r in rows if r["conflicts"]]
    return {"buy": buy, "sell": sell, "wait": wait, "conflicting": conflicting, "upcoming_events": events or [],
            "evaluated": len(rows), "message": None if (buy or sell) else NO_SETUP_MESSAGE}


def signal_brief(r: dict) -> dict:
    """Compact row for lists (dashboard table / API); the full evidence stays in the stored payload."""
    p = r.get("payload") or {}
    return {
        "id": r["id"], "pair": r["pair"], "timeframe": r["timeframe"], "classification": r["classification"],
        "previous_classification": r.get("previous_classification"), "change_type": r.get("change_type"),
        "confidence": r["confidence"], "confidence_band": (p.get("confidence") or {}).get("band"), "detected_at": r["detected_at"],
        "last_confirmed_at": r.get("last_confirmed_at"), "is_current": r.get("is_current", True), "observed_price": r.get("observed_price"),
        "provider": r.get("provider"), "freshness": r.get("freshness"), "main_reason": r.get("main_reason"), "lean": p.get("lean"),
        "supporting_indicators": [f["label"] for f in p.get("factors") or [] if f.get("status") == "confirms"],
        "contradictory_evidence": (p.get("evidence_against") or [])[:5],
        "news_context": [n.get("headline") for n in (p.get("news") or [])[:3]],
        "supporting_strategies": [f"{x['name']} ({'/'.join(x['timeframes'])})" for x in p.get("supporting_strategies") or []],
        "historical_performance": [{k: b.get(k) for k in ("strategy", "timeframe", "is_oos", "total_trades", "win_rate", "profit_factor")}
                                   for b in (p.get("backtests") or [])[:4]],
        "notify_state": r.get("notify_state"), "notified_at": r.get("notified_at"), "latest": r.get("latest") or {},
    }
