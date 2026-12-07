"""Market Data Agent (#1) and Technical Analysis Agent (#4)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd
from pydantic import BaseModel

from ..config import get_settings
from ..core import indicators as ind
from ..core.alerts import make_key
from ..core.candles import freshness, validate
from ..core.price_action import candlestick_patterns, market_structure, support_resistance, trend_state
from ..core.retry import CircuitOpen
from ..core.security import redact
from ..core.timeframes import Timeframe
from ..db import repo
from ..db.engine import tx
from ..providers.base import NotConfigured
from . import context
from .base import Agent, AgentOutput
from .notify import candidate, notify

DEFAULT_STORED_TF = ["1w", "1d", "4h", "1h", "15m"]


class MarketInput(BaseModel):
    mode: str = "candles"  # quotes | candles | backfill
    max_requests: int = 40


class MarketOutput(AgentOutput):
    provider: str | None = None
    quotes_updated: int = 0
    candles_stored: int = 0
    series_checked: int = 0
    skipped_timeframes: list[str] = []


def _feed_failure(conn, provider: str, err: str) -> None:
    n = repo.provider_failed(conn, provider, "market_data", err, open_minutes=0)
    threshold = (next((r["threshold"] for r in repo.alert_rules(conn) if r["category"] == "data_feed_failure"), {}) or {}).get("consecutive_failures", 3)
    repo.system_event(conn, "ERROR", "market_data", f"{provider} failure #{n}: {err}")
    if n == threshold:
        notify(candidate("data_feed_failure", make_key("feed", provider, datetime.now(timezone.utc).date()),
                         f"Data feed failure: {provider}", [("Provider", provider), ("Consecutive failures", str(n)), ("Last error", err)],
                         "Market monitoring for this provider is degraded. Analysis will not use stale data as if it were current.",
                         "/#/providers"))


def _feed_ok(conn, provider: str, caps: dict) -> None:
    prev = repo.provider_ok(conn, provider, "market_data", caps)
    if prev and prev["consecutive_failures"] >= 3:
        notify(candidate("system_recovery", make_key("recover", provider, datetime.now(timezone.utc).isoformat()[:13]),
                         f"Recovered: {provider} data feed", [("Provider", provider), ("Failures before recovery", str(prev["consecutive_failures"]))]))


class MarketDataAgent(Agent[MarketInput, MarketOutput]):
    name = "market_data"

    def _run(self, inp: MarketInput) -> MarketOutput:
        out = MarketOutput(agent=self.name)
        with tx() as conn:
            try:
                prov = context.market_provider(conn)
            except NotConfigured as e:
                out.ok, out.errors = False, [str(e)]
                repo.system_event(conn, "WARNING", self.name, str(e))
                return out
            out.provider = prov.name
            pairs = repo.pairs(conn)
            stored_tf = repo.get_setting(conn, "stored_timeframes", DEFAULT_STORED_TF)
        try:
            if inp.mode == "quotes":
                self._quotes(prov, pairs, out)
            else:
                self._candles(prov, pairs, stored_tf, inp, out)
        except (CircuitOpen,) as e:
            out.warnings.append(str(e))
        return out

    def _quotes(self, prov, pairs, out):
        try:
            qs = prov.get_quotes([p["symbol"] for p in pairs])
        except Exception as e:  # noqa: BLE001
            with tx() as conn:
                _feed_failure(conn, prov.name, redact(str(e)))
            out.ok, out.errors = False, [redact(str(e))]
            return
        by = {p["symbol"]: p for p in pairs}
        with tx() as conn:
            for q in qs:
                p = by.get(q.pair)
                if p:
                    repo.upsert_quote(conn, p["id"], q, p["pip_size"])
                    out.quotes_updated += 1
            _feed_ok(conn, prov.name, prov.capabilities.to_dict())
        missing = set(by) - {q.pair for q in qs}
        if missing:
            out.warnings.append(f"no quote returned for: {', '.join(sorted(missing))}")

    def _candles(self, prov, pairs, stored_tf, inp, out):
        s = get_settings()
        now = datetime.now(timezone.utc)
        budget = inp.max_requests
        any_ok = False
        for tf_s in stored_tf:
            tf = Timeframe.parse(tf_s)
            if not prov.capabilities.supports(tf):
                out.skipped_timeframes.append(f"{tf.value} (not supported by {prov.name})")
                continue
            for p in pairs:
                if budget <= 0:
                    out.warnings.append("request budget for this run exhausted; remaining series continue next run")
                    break
                with tx() as conn:
                    last = repo.last_candle_ts(conn, p["id"], tf.value)
                    first = repo.first_candle_ts(conn, p["id"], tf.value)
                step = timedelta(minutes=tf.minutes) if tf is not Timeframe.W1 else timedelta(days=7)
                if inp.mode == "backfill":
                    target = now - timedelta(days=s.history_days)
                    if first is not None and first <= target + step * 2:
                        continue
                    end = (first - step) if first else now
                    start = max(target, end - step * 4800)
                else:
                    if last is not None and last + 2 * step > now:
                        continue  # no new closed bar can exist yet
                    start = (last - 2 * step) if last else now - min(timedelta(days=30), step * 3000)
                    end = now
                budget -= 1
                try:
                    batch = prov.get_candles(p["symbol"], tf, start, end)
                except Exception as e:  # noqa: BLE001
                    err = redact(str(e))
                    with tx() as conn:
                        _feed_failure(conn, prov.name, f"{p['symbol']} {tf.value}: {err}")
                    out.errors.append(f"{p['symbol']} {tf.value}: {err}")
                    continue
                any_ok = True
                clean, rep = validate(batch.df, tf, batch.source_tz)
                # never store an in-progress bar
                clean = clean[clean.index + step <= pd.Timestamp(now)]
                with tx() as conn:
                    n = repo.upsert_candles(conn, p["id"], tf.value, clean, batch.provider, batch.price_type, batch.volume_type)
                    last_ts = repo.last_candle_ts(conn, p["id"], tf.value)
                    fr = freshness(last_ts, tf, now)["status"]
                    repo.add_dq_report(conn, p["id"], tf.value, batch.provider, rep.to_dict(), fr,
                                       "backfill" if inp.mode == "backfill" else None)
                out.candles_stored += n
                out.series_checked += 1
        if any_ok:
            with tx() as conn:
                _feed_ok(conn, prov.name, prov.capabilities.to_dict())
        out.warnings = list(dict.fromkeys(out.warnings))
        out.ok = not out.errors or any_ok


# ------------------------------------------------------------------ Technical Analysis Agent
class TAInput(BaseModel):
    pair: str
    timeframe: str = "1h"
    bars: int = 600
    include_series: bool = False


class TAOutput(AgentOutput):
    pair: str
    timeframe: str
    data: dict = {}


def _f(x):
    return None if x is None or (isinstance(x, float) and np.isnan(x)) else float(x)


class TechnicalAnalysisAgent(Agent[TAInput, TAOutput]):
    name = "technical_analysis"

    def _run(self, inp: TAInput) -> TAOutput:
        out = TAOutput(agent=self.name, pair=inp.pair, timeframe=inp.timeframe)
        tf = Timeframe.parse(inp.timeframe)
        with tx() as conn:
            p = repo.pair_by_symbol(conn, inp.pair)
            if not p:
                out.ok, out.errors = False, [f"unknown pair {inp.pair}"]
                return out
            df = repo.load_candles(conn, p["id"], tf.value, limit=inp.bars)
            cfg = ind.IndicatorConfig.from_dict(repo.get_setting(conn, "indicators", {}))
        if len(df) < 50:
            out.ok, out.errors = False, [f"only {len(df)} stored {tf.value} candles for {inp.pair} — run the market data sync/backfill first"]
            return out
        ohlc = df[["open", "high", "low", "close", "volume"]].astype(float)
        allind = ind.compute_all(ohlc, cfg)
        last = allind.iloc[-1]
        pats = candlestick_patterns(ohlc).iloc[-1]
        out.data = {
            "last_bar": df.index[-1].isoformat(), "close": float(ohlc["close"].iloc[-1]), "provider": df["provider"].iloc[-1],
            "bars": len(df), "indicators": {k: _f(v) for k, v in last.items()},
            "volume_meaningful": ind.volume_is_meaningful(ohlc),
            "trend": trend_state(ohlc), "structure": market_structure(ohlc),
            "levels": [lv.to_dict() for lv in support_resistance(ohlc)],
            "patterns_last_bar": [k for k, v in pats.items() if v],
            "config": cfg.__dict__,
            "note": "Indicators are computed deterministically from stored closed candles; no single indicator is used alone.",
        }
        if inp.include_series:
            cols = ["ema_fast", "ema_mid", "ema_slow", "bb_upper", "bb_lower", "rsi", "macd", "macd_signal", "macd_hist", "atr", "adx"]
            ser = allind[cols].replace({np.nan: None})
            out.data["series"] = {"ts": [t.isoformat() for t in df.index], **{c: ser[c].tolist() for c in cols},
                                  "ohlc": ohlc[["open", "high", "low", "close"]].round(6).values.tolist()}
        return out
