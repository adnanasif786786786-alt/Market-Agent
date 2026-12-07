"""The documented strategy library (14 research strategies).

These are well-known, publicly documented rule sets implemented for historical research. They are not a
claim to cover every trading strategy, and none is presented as profitable — see each strategy's
``limitations`` and the backtest results produced on your own data.
"""
from __future__ import annotations

from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from .. import indicators as ind
from ..candles import resample_closed
from ..price_action import candlestick_patterns, confirmed_swings
from ..timeframes import Timeframe
from .base import Strategy, StrategyMeta, cross_above, cross_below

LONDON = ZoneInfo("Europe/London")
NEW_YORK = ZoneInfo("America/New_York")
ALL_TF = [tf.value for tf in Timeframe]
INTRADAY_TF = [tf.value for tf in Timeframe if tf.is_intraday]


def _frame(**cols) -> pd.DataFrame:
    return pd.DataFrame(cols)


class MovingAverageCrossover(Strategy):
    meta = StrategyMeta(
        slug="ma_crossover", name="Moving Average Crossover",
        description="Trend-following: a fast SMA crossing a slow SMA marks a possible change in trend.",
        entry_rules="Long when SMA(fast) crosses above SMA(slow); short when it crosses below.",
        exit_rules="Opposite crossover, ATR stop, R-multiple target or max holding period.",
        indicators=["SMA", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Sustained directional trends.",
        limitations="Lagging; many false signals (whipsaws) in ranging markets.",
        default_params={"fast": 20, "slow": 50})

    def _signals(self, df, tf):
        f, s = ind.sma(df["close"], self.params["fast"]), ind.sma(df["close"], self.params["slow"])
        up, dn = cross_above(f, s), cross_below(f, s)
        return _frame(long_entry=up, short_entry=dn, long_exit=dn, short_exit=up)


class EmaTrendFollowing(Strategy):
    meta = StrategyMeta(
        slug="ema_trend", name="EMA Trend Following",
        description="Trades EMA(fast)/EMA(mid) crossovers only in the direction of the long EMA(slow) trend filter.",
        entry_rules="Long when EMA20 crosses above EMA50 while close > EMA200; short mirrored.",
        exit_rules="EMA20/EMA50 cross back, ATR stop, target or max holding period.",
        indicators=["EMA", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Established trends with pullbacks.",
        limitations="Late entries; trend filter needs ~200 bars of history before any signal.",
        default_params={"fast": 20, "mid": 50, "slow": 200})

    def _signals(self, df, tf):
        c = df["close"]
        f, m, s = ind.ema(c, self.params["fast"]), ind.ema(c, self.params["mid"]), ind.ema(c, self.params["slow"])
        up, dn = cross_above(f, m), cross_below(f, m)
        return _frame(long_entry=up & (c > s), short_entry=dn & (c < s), long_exit=dn, short_exit=up)


class RsiReversal(Strategy):
    meta = StrategyMeta(
        slug="rsi_reversal", name="RSI Reversal",
        description="Mean reversion: RSI leaving oversold/overbought territory.",
        entry_rules="Long when RSI crosses back above the oversold level; short when it crosses back below overbought.",
        exit_rules="RSI crosses the mid level (50), ATR stop, target or max holding period.",
        indicators=["RSI", "ATR"], timeframes=["15m", "1h", "4h"],
        market_conditions="Range-bound, mean-reverting markets.",
        limitations="Strong trends can keep RSI extreme for long periods; counter-trend risk.",
        default_params={"n": 14, "oversold": 30, "overbought": 70, "mid": 50})

    def _signals(self, df, tf):
        r = ind.rsi(df["close"], self.params["n"])
        p = self.params
        return _frame(long_entry=cross_above(r, p["oversold"]), short_entry=cross_below(r, p["overbought"]),
                      long_exit=cross_above(r, p["mid"]) | (r >= p["overbought"]),
                      short_exit=cross_below(r, p["mid"]) | (r <= p["oversold"]))


class MacdMomentum(Strategy):
    meta = StrategyMeta(
        slug="macd_momentum", name="MACD Momentum",
        description="MACD line crossing its signal line on the same side of zero as the trend.",
        entry_rules="Long when MACD crosses above signal while MACD > 0; short when crossing below while MACD < 0.",
        exit_rules="Opposite MACD/signal crossover, ATR stop, target or max holding period.",
        indicators=["MACD", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Momentum phases within trends.",
        limitations="Lagging (built from EMAs); frequent small crossovers in quiet markets.",
        default_params={"fast": 12, "slow": 26, "signal": 9})

    def _signals(self, df, tf):
        m = ind.macd(df["close"], self.params["fast"], self.params["slow"], self.params["signal"])
        up, dn = cross_above(m["macd"], m["signal"]), cross_below(m["macd"], m["signal"])
        return _frame(long_entry=up & (m["macd"] > 0), short_entry=dn & (m["macd"] < 0), long_exit=dn, short_exit=up)


class BollingerReversion(Strategy):
    meta = StrategyMeta(
        slug="bollinger_reversion", name="Bollinger Band Reversion",
        description="Price closing back inside the bands after an excursion, filtered for low ADX (ranging).",
        entry_rules="Long when the prior close was below the lower band and this close is back inside, ADX < max_adx; short mirrored.",
        exit_rules="Close reaches the middle band, ATR stop, target or max holding period.",
        indicators=["Bollinger Bands", "ADX", "ATR"], timeframes=["15m", "1h", "4h"],
        market_conditions="Ranging, low-trend-strength markets.",
        limitations="Breakouts that continue will hit the stop; band width changes with volatility.",
        default_params={"n": 20, "k": 2.0, "max_adx": 25})

    def _signals(self, df, tf):
        c = df["close"]
        bb = ind.bollinger(c, self.params["n"], self.params["k"])
        a = ind.adx(df)["adx"]
        ranging = a < self.params["max_adx"]
        le = (c.shift(1) < bb["lower"].shift(1)) & (c > bb["lower"]) & ranging
        se = (c.shift(1) > bb["upper"].shift(1)) & (c < bb["upper"]) & ranging
        return _frame(long_entry=le, short_entry=se, long_exit=c >= bb["mid"], short_exit=c <= bb["mid"])


class DonchianBreakout(Strategy):
    meta = StrategyMeta(
        slug="breakout", name="Breakout (Donchian Channel)",
        description="Close beyond the prior N-bar high/low, exiting on a shorter opposite channel (turtle-style).",
        entry_rules="Long when close > highest high of the prior N bars; short when close < lowest low of the prior N bars.",
        exit_rules="Close beyond the opposite N/2 channel, ATR stop, target or max holding period.",
        indicators=["Donchian Channel", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Volatility expansion and trend initiation.",
        limitations="Many false breakouts; performance concentrated in a few large trends.",
        default_params={"n": 20, "exit_n": 10})

    def _signals(self, df, tf):
        n, en = int(self.params["n"]), int(self.params["exit_n"])
        c = df["close"]
        hh = df["high"].rolling(n, min_periods=n).max().shift(1)
        ll = df["low"].rolling(n, min_periods=n).min().shift(1)
        ehh = df["high"].rolling(en, min_periods=en).max().shift(1)
        ell = df["low"].rolling(en, min_periods=en).min().shift(1)
        return _frame(long_entry=c > hh, short_entry=c < ll, long_exit=c < ell, short_exit=c > ehh)


class SupportResistanceBounce(Strategy):
    meta = StrategyMeta(
        slug="support_resistance", name="Support and Resistance",
        description="Rejection from the most recent confirmed swing low (support) or swing high (resistance).",
        entry_rules="Long when the low probes within tol×ATR of the last confirmed swing low and the bar closes bullish above it; short mirrored at resistance.",
        exit_rules="Close reaches the opposite level, ATR stop, target or max holding period.",
        indicators=["Swing points", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Ranges and well-defined horizontal levels.",
        limitations="Levels are only known after confirmation (k bars) and can break without warning.",
        default_params={"k": 3, "tol_atr": 0.3})

    def _signals(self, df, tf):
        sw = confirmed_swings(df, int(self.params["k"]))
        a = ind.atr(df, int(self.params["atr_n"]))
        tol = self.params["tol_atr"] * a
        o, h, l, c = df["open"], df["high"], df["low"], df["close"]
        sup, res = sw["last_swing_low"], sw["last_swing_high"]
        le = (l <= sup + tol) & (c > sup) & (c > o)
        se = (h >= res - tol) & (c < res) & (c < o)
        return _frame(long_entry=le, short_entry=se, long_exit=c >= res, short_exit=c <= sup)


class TrendPullback(Strategy):
    meta = StrategyMeta(
        slug="trend_pullback", name="Trend Pullback",
        description="In an established trend, enter after price pulls back to the fast EMA and resumes.",
        entry_rules="Long when EMA50 > EMA200, ADX > min_adx, the low touches EMA20 and the close is back above it with RSI > 40; short mirrored.",
        exit_rules="Close crosses EMA50 against the trade, ATR stop, target or max holding period.",
        indicators=["EMA", "ADX", "RSI", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Trending markets with orderly retracements.",
        limitations="Deep pullbacks that become reversals; requires 200+ bars of history.",
        default_params={"min_adx": 20})

    def _signals(self, df, tf):
        c, l, h = df["close"], df["low"], df["high"]
        e20, e50, e200 = ind.ema(c, 20), ind.ema(c, 50), ind.ema(c, 200)
        a = ind.adx(df)["adx"]
        r = ind.rsi(c)
        strong = a > self.params["min_adx"]
        le = (e50 > e200) & strong & (l <= e20) & (c > e20) & (r > 40)
        se = (e50 < e200) & strong & (h >= e20) & (c < e20) & (r < 60)
        return _frame(long_entry=le, short_entry=se, long_exit=c < e50, short_exit=c > e50)


class PriceActionPatterns(Strategy):
    meta = StrategyMeta(
        slug="price_action", name="Price Action (Engulfing / Pin Bar at Levels)",
        description="Engulfing or pin-bar candles near the trend EMA or a confirmed swing level, with the trend.",
        entry_rules="Long on a bullish engulfing or bullish pin bar within 0.5×ATR of EMA50 or the last swing low while EMA50 > EMA200; short mirrored.",
        exit_rules="Opposite pattern, ATR stop, target or max holding period.",
        indicators=["Candlestick patterns", "EMA", "Swing points", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Trending markets near value areas.",
        limitations="Pattern definitions are subjective; small samples per pattern.",
        default_params={"near_atr": 0.5})

    def _signals(self, df, tf):
        c = df["close"]
        pat = candlestick_patterns(df)
        e50, e200 = ind.ema(c, 50), ind.ema(c, 200)
        a = ind.atr(df)
        sw = confirmed_swings(df)
        near = self.params["near_atr"] * a
        near_sup = ((df["low"] - e50).abs() <= near) | ((df["low"] - sw["last_swing_low"]).abs() <= near)
        near_res = ((df["high"] - e50).abs() <= near) | ((df["high"] - sw["last_swing_high"]).abs() <= near)
        bull = pat["bullish_engulfing"] | pat["bullish_pin"]
        bear = pat["bearish_engulfing"] | pat["bearish_pin"]
        return _frame(long_entry=bull & near_sup & (e50 > e200), short_entry=bear & near_res & (e50 < e200),
                      long_exit=bear, short_exit=bull)


class _SessionBreakout(Strategy):
    """Shared logic: range built in one window, first break traded in the next window, flat by exit time."""
    range_tz: ZoneInfo
    trade_tz: ZoneInfo

    def _range_mask(self, idx: pd.DatetimeIndex) -> np.ndarray: ...

    def _signals(self, df, tf):
        idx = df.index
        tl = idx.tz_convert(self.trade_tz)
        day = np.asarray(tl.date)
        in_range = self._range_mask(idx)
        rh = df["high"].where(in_range).groupby(day).transform("max")
        rl = df["low"].where(in_range).groupby(day).transform("min")
        p = self.params
        hour = tl.hour + tl.minute / 60
        # bar must *close* inside the entry window
        bar_close_hour = hour + tf.minutes / 60
        window = (hour >= p["entry_start"]) & (bar_close_hour <= p["entry_end"])
        c = df["close"]
        up = window & (c > rh)
        dn = window & (c < rl)
        first_up = up & (up.astype(int).groupby(day).cumsum() == 1)
        first_dn = dn & (dn.astype(int).groupby(day).cumsum() == 1)
        flat = pd.Series(np.asarray(bar_close_hour >= p["exit_hour"]), index=idx)
        # the range is only complete (and therefore usable) once the entry window has started
        after = pd.Series(np.asarray(hour >= p["entry_start"]), index=idx)
        return _frame(long_entry=first_up, short_entry=first_dn,
                      long_exit=flat | (after & (c < rl)), short_exit=flat | (after & (c > rh)))


class LondonSessionBreakout(_SessionBreakout):
    trade_tz = LONDON
    meta = StrategyMeta(
        slug="london_session", name="London Session Analysis (Asian Range Breakout)",
        description="Builds the Asian-session range (00:00–07:00 London time) and studies the first break during the London morning.",
        entry_rules="First close above the Asian high (long) or below the Asian low (short) between entry_start and entry_end London time.",
        exit_rules="Flat by exit_hour London time, re-entry into the range, ATR stop or target.",
        indicators=["Session range", "ATR"], timeframes=["5m", "15m", "30m", "1h"],
        market_conditions="Volatility expansion at the London open.",
        limitations="Intraday only; sensitive to spread and slippage; news at the open can cause whipsaws.",
        default_params={"entry_start": 8, "entry_end": 11, "exit_hour": 16, "rr": 1.5}, intraday_only=True)

    def _range_mask(self, idx):
        h = idx.tz_convert(LONDON).hour
        return np.asarray(h < 7)


class NewYorkSessionBreakout(_SessionBreakout):
    trade_tz = NEW_YORK
    meta = StrategyMeta(
        slug="new_york_session", name="New York Session Analysis (London-Morning Range Breakout)",
        description="Range from the London open until the New York open; studies the first break in the New York morning.",
        entry_rules="First close beyond the London-morning range between entry_start and entry_end New York time.",
        exit_rules="Flat by exit_hour New York time, re-entry into the range, ATR stop or target.",
        indicators=["Session range", "ATR"], timeframes=["5m", "15m", "30m", "1h"],
        market_conditions="US data releases and the London/New York overlap.",
        limitations="Intraday only; US releases at 08:30 ET can gap through stops.",
        default_params={"entry_start": 8, "entry_end": 11, "exit_hour": 16, "rr": 1.5}, intraday_only=True)

    def _range_mask(self, idx):
        lh = idx.tz_convert(LONDON).hour
        nh = idx.tz_convert(NEW_YORK).hour
        return np.asarray((lh >= 8) & (nh < 8))


_HIGHER = {Timeframe.M1: Timeframe.M15, Timeframe.M5: Timeframe.H1, Timeframe.M15: Timeframe.H1,
           Timeframe.M30: Timeframe.H4, Timeframe.H1: Timeframe.H4, Timeframe.H4: Timeframe.D1,
           Timeframe.D1: Timeframe.W1}


def higher_tf_series(df: pd.DataFrame, tf: Timeframe, values_fn) -> tuple[pd.Series, Timeframe | None]:
    """Compute ``values_fn`` on the next-higher timeframe and align it causally to ``df``'s bars."""
    htf = _HIGHER.get(tf)
    if htf is None:
        return pd.Series(np.nan, index=df.index), None
    h = resample_closed(df, tf, htf)
    if h.empty:
        return pd.Series(np.nan, index=df.index), htf
    vals = values_fn(h)
    span = pd.Timedelta(days=7) if htf is Timeframe.W1 else pd.Timedelta(minutes=htf.minutes)
    # value of a higher bar becomes known when the last lower bar inside it closes
    vals.index = vals.index + span - pd.Timedelta(minutes=tf.minutes)
    vals = vals[~vals.index.duplicated(keep="last")]
    return vals.reindex(df.index.union(vals.index)).ffill().reindex(df.index), htf


class MultiTimeframeTrend(Strategy):
    meta = StrategyMeta(
        slug="multi_timeframe", name="Multi-Timeframe Analysis",
        description="Higher-timeframe EMA trend filter with a lower-timeframe RSI pullback trigger.",
        entry_rules="Long when the higher-timeframe close > its EMA(htf_ema) and the trading-timeframe RSI crosses back above 40; short mirrored (RSI below 60).",
        exit_rules="Higher-timeframe trend flips, ATR stop, target or max holding period.",
        indicators=["EMA (higher TF)", "RSI", "ATR"], timeframes=["15m", "1h", "4h"],
        market_conditions="Aligned trends across timeframes.",
        limitations="Higher-timeframe values update only when that bar completes; slower to react.",
        default_params={"htf_ema": 50})

    def _signals(self, df, tf):
        n = int(self.params["htf_ema"])
        bias, _ = higher_tf_series(df, tf, lambda h: np.sign(h["close"] - ind.ema(h["close"], n)))
        r = ind.rsi(df["close"])
        return _frame(long_entry=(bias > 0) & cross_above(r, 40), short_entry=(bias < 0) & cross_below(r, 60),
                      long_exit=bias < 0, short_exit=bias > 0)


class AtrVolatilityBreakout(Strategy):
    meta = StrategyMeta(
        slug="atr_volatility", name="ATR-Based Volatility Analysis (Squeeze Release)",
        description="Bollinger Bands inside Keltner Channels mark compression; the release with an ATR expansion is studied.",
        entry_rules="Prior bar in squeeze, current bar not, ATR(14)/ATR(100) > min_ratio; long if close > BB mid, short if below.",
        exit_rules="Close crosses EMA20 against the trade, ATR stop, target or max holding period.",
        indicators=["ATR", "Bollinger Bands", "Keltner Channels", "EMA"], timeframes=["1h", "4h", "1d"],
        market_conditions="Transitions from low to high volatility.",
        limitations="Direction of the release is uncertain; false releases are common.",
        default_params={"min_ratio": 1.0})

    def _signals(self, df, tf):
        c = df["close"]
        bb, kc = ind.bollinger(c), ind.keltner(df)
        squeeze = (bb["upper"] < kc["upper"]) & (bb["lower"] > kc["lower"])
        release = squeeze.shift(1, fill_value=False) & ~squeeze
        ratio = ind.atr(df, 14) / ind.atr(df, 100)
        ok = release & (ratio > self.params["min_ratio"])
        e20 = ind.ema(c, 20)
        return _frame(long_entry=ok & (c > bb["mid"]), short_entry=ok & (c < bb["mid"]),
                      long_exit=cross_below(c, e20), short_exit=cross_above(c, e20))


class MomentumRoc(Strategy):
    meta = StrategyMeta(
        slug="momentum", name="Momentum (ROC + ADX)",
        description="Rate-of-change crossing a threshold while ADX confirms trend strength and DI confirms direction.",
        entry_rules="Long when ROC crosses above +threshold, ADX > min_adx and +DI > −DI; short mirrored.",
        exit_rules="ROC crosses zero against the trade, ATR stop, target or max holding period.",
        indicators=["ROC", "ADX", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Strong directional moves.",
        limitations="Buys strength/sells weakness — vulnerable to sharp mean reversion.",
        default_params={"n": 12, "threshold": 0.3, "min_adx": 25})

    def _signals(self, df, tf):
        r = ind.roc(df["close"], int(self.params["n"]))
        a = ind.adx(df)
        th = self.params["threshold"]
        strong = a["adx"] > self.params["min_adx"]
        return _frame(long_entry=cross_above(r, th) & strong & (a["plus_di"] > a["minus_di"]),
                      short_entry=cross_below(r, -th) & strong & (a["minus_di"] > a["plus_di"]),
                      long_exit=r < 0, short_exit=r > 0)


class SupertrendFollow(Strategy):
    meta = StrategyMeta(
        slug="supertrend", name="Supertrend Trend Following",
        description="Follows Supertrend direction flips.",
        entry_rules="Long when Supertrend flips bullish; short when it flips bearish.",
        exit_rules="Opposite flip, ATR stop, target or max holding period.",
        indicators=["Supertrend", "ATR"], timeframes=["1h", "4h", "1d"],
        market_conditions="Trending markets.",
        limitations="Whipsaws in ranges; ATR multiplier strongly affects results.",
        default_params={"n": 10, "mult": 3.0})

    def _signals(self, df, tf):
        d = ind.supertrend(df, int(self.params["n"]), self.params["mult"])["direction"]
        up = (d == 1) & (d.shift(1) == -1)
        dn = (d == -1) & (d.shift(1) == 1)
        return _frame(long_entry=up, short_entry=dn, long_exit=dn, short_exit=up)


ALL_STRATEGIES: dict[str, type[Strategy]] = {cls.meta.slug: cls for cls in [
    MovingAverageCrossover, EmaTrendFollowing, RsiReversal, MacdMomentum, BollingerReversion,
    DonchianBreakout, SupportResistanceBounce, TrendPullback, PriceActionPatterns, LondonSessionBreakout,
    NewYorkSessionBreakout, MultiTimeframeTrend, AtrVolatilityBreakout, MomentumRoc, SupertrendFollow,
]}


def get_strategy(slug: str, params: dict | None = None) -> Strategy:
    try:
        return ALL_STRATEGIES[slug](params)
    except KeyError:
        raise KeyError(f"unknown strategy {slug!r}") from None
