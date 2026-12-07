"""Signal Classification Agent (#12): BUY / SELL / WAIT research labels with change-based email alerts.

Thin orchestration only — every rule lives in ``core/signals.py`` (pure and unit-tested). This agent gathers the
readings from stored provider data, classifies each enabled pair, stores a row only when the classification or
its material evidence changes, and delivers any emails that are owed (including retries after failures).

RESEARCH-ONLY: a label is never turned into an order. There is no execution code path in this project.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

from pydantic import BaseModel

from ..config import get_settings
from ..core import mtf as mtfmod
from ..core import news as newsmod
from ..core.alerts import AlertCandidate, make_key
from ..core.candles import detect_gaps, freshness
from ..core.indicators import IndicatorConfig
from ..core.security import redact
from ..core.signal_email import render_signal_email
from ..core.signals import (MAX_NOTIFY_ATTEMPTS, NO_SETUP_MESSAGE, SignalConfig, SignalInputs, SignalRule, classify, deliver_pending,
                            process_signal, strategy_stance, technical_snapshot)
from ..core.strategies import ALL_STRATEGIES, get_strategy
from ..core.timeframes import Timeframe
from ..db import repo
from ..db.engine import tx
from ..providers.email_ai import explain
from . import context
from .base import Agent, AgentOutput
from .notify import notify

OHLCV = ["open", "high", "low", "close", "volume"]
GAP_WINDOW = 300   # recent bars checked for missing candles


class SignalScanInput(BaseModel):
    pairs: list[str] | None = None


class SignalScanOutput(AgentOutput):
    evaluated: int = 0
    buy: int = 0
    sell: int = 0
    wait: int = 0
    changes: int = 0
    skipped_market_closed: int = 0
    emails: dict = {}
    summary: str = ""


class DbSignalStore:
    """PostgreSQL-backed SignalStore. With a connection it joins that transaction; without one each call commits."""

    def __init__(self, conn=None):
        self.conn = conn

    @contextmanager
    def _c(self):
        if self.conn is not None:
            yield self.conn
        else:
            with tx() as c:
                yield c

    def current(self, pair, timeframe):
        with self._c() as c:
            return repo.current_signal(c, pair, timeframe)

    def last_notified_at(self, pair, timeframe):
        with self._c() as c:
            return repo.last_signal_notified_at(c, pair, timeframe)

    def insert(self, sig, change_type, previous_classification, notify_state, notify_after, episode_notified):
        with self._c() as c:
            return repo.insert_signal(c, sig, change_type, previous_classification, notify_state, notify_after, episode_notified)

    def touch(self, row_id, sig, replace_payload):
        with self._c() as c:
            repo.touch_signal(c, row_id, sig, replace_payload)

    def pending(self, now):
        with self._c() as c:
            return repo.pending_signal_notifications(c, MAX_NOTIFY_ATTEMPTS)

    def set_notify(self, row_id, state, note, count_attempt):
        with self._c() as c:
            repo.set_signal_notify(c, row_id, state, note, count_attempt)


def send_signal_email(row: dict) -> tuple[str, str | None]:
    """Render one stored signal and pass it through the existing alert gate + Gmail sender."""
    link = f"{get_settings().app_base_url}/#/signals"
    subject, html, text = render_signal_email(row["payload"], row["change_type"], row.get("previous_classification"), link)
    res = notify(AlertCandidate("research_signal", make_key("signal", row["id"]), subject, html, text).to_dict())
    if not res.results:
        return "failed", "notification agent returned no result"
    return res.results[0]["status"], res.results[0].get("reason")


class SignalScanAgent(Agent[SignalScanInput, SignalScanOutput]):
    name = "signal_scan"

    def _run(self, inp: SignalScanInput) -> SignalScanOutput:
        out = SignalScanOutput(agent=self.name)
        now = datetime.now(timezone.utc)
        with tx() as conn:
            pairs = [p for p in repo.pairs(conn) if not inp.pairs or p["symbol"] in inp.pairs]
            try:
                cfg = SignalConfig.from_dict(repo.get_setting(conn, "signal_config", {}) or {})
            except (ValueError, TypeError) as e:
                cfg = SignalConfig()
                out.warnings.append(f"stored signal_config is invalid ({e}); defaults were used")
            ctx = {
                "cfg": cfg, "now": now,
                "tfs": [Timeframe.parse(t).value for t in (repo.get_setting(conn, "signal_timeframes", ["1h"]) or ["1h"])],
                "mtf_tfs": repo.get_setting(conn, "analysis_timeframes", ["1d", "4h", "1h", "15m"]),
                "ind_cfg": IndicatorConfig.from_dict(repo.get_setting(conn, "indicators", {})),
                "strategies": [r for r in repo.strategies(conn) if r["enabled"] and r["slug"] in ALL_STRATEGIES],
                "news": repo.news(conn, hours=cfg.news_lookback_hours, limit=150, min_relevance=cfg.news_min_relevance),
                "events": repo.events(conn, now - timedelta(hours=1), now + timedelta(hours=cfg.event_warn_hours), 2),
                "quotes": {q["symbol"]: q for q in repo.quotes(conn)},
                "ai": context.ai_provider(conn),
            }
            rule_row = next((r for r in repo.alert_rules(conn) if r["category"] == "research_signal"), None)
            ctx["rule"] = SignalRule.from_dict((rule_row or {}).get("threshold") or {})
            cal_ts, news_ts = repo.calendar_last_success(conn), repo.news_last_fetch(conn)
            ctx["calendar_available"] = cal_ts is not None and now - cal_ts < timedelta(hours=24)
            ctx["news_checked_at"] = news_ts.isoformat() if news_ts else None
        for p in pairs:
            try:
                self._scan_pair(p, ctx, out)
            except Exception as e:  # noqa: BLE001 - one bad pair must not stop the others
                err = redact(f"{p['symbol']}: {type(e).__name__}: {e}")
                out.errors.append(err)
                with tx() as conn:
                    repo.system_event(conn, "ERROR", self.name, err)
        # deliver everything that is owed: new scenarios, due updates, and retries from earlier failed scans
        out.emails = deliver_pending(DbSignalStore(), send_signal_email, now)
        out.summary = f"{out.buy} BUY, {out.sell} SELL, {out.wait} WAIT from {out.evaluated} pair/timeframe evaluations."
        if out.evaluated and not (out.buy or out.sell):
            out.summary += f" {NO_SETUP_MESSAGE}"
        out.ok = not out.errors or out.evaluated > 0
        return out

    def _scan_pair(self, p: dict, ctx: dict, out: SignalScanOutput) -> None:
        sym, cfg, now = p["symbol"], ctx["cfg"], ctx["now"]
        base, quote = sym.split("/")
        needed = set(ctx["tfs"]) | set(ctx["mtf_tfs"]) | {tf for r in ctx["strategies"] for tf in r["timeframes"]}
        with tx() as conn:
            frames = {tf: repo.load_candles(conn, p["id"], tf, limit=1500) for tf in needed}
            backtests = repo.signal_backtests(conn, sym)
            current = {tf: repo.current_signal(conn, sym, tf) for tf in ctx["tfs"]}
        ohlc = {tf: (df[OHLCV].astype(float) if len(df) else df) for tf, df in frames.items()}

        # shared evidence for every signal timeframe of this pair
        mtf = mtfmod.multi_timeframe({Timeframe.parse(tf): ohlc[tf].iloc[-400:] for tf in ctx["mtf_tfs"] if len(ohlc[tf])})
        stances, evaluated = [], 0
        for r in ctx["strategies"]:
            strat = get_strategy(r["slug"], r["params"])
            for tf_s in r["timeframes"]:
                tf, df = Timeframe.parse(tf_s), ohlc[tf_s]
                if len(df) < 250 or not strat.supports(tf):
                    continue
                evaluated += 1
                st = strategy_stance(strat.signals(df, tf), cfg.strategy_max_stance_bars)
                stances.append({"slug": r["slug"], "name": strat.meta.name, "timeframe": tf_s, "direction": st["direction"],
                                "bars_since_entry": st["bars_since_entry"], "entry_bar": st["entry_bar"]})
        news = []
        for n in ctx["news"]:
            if base in n["currencies"] or quote in n["currencies"]:
                item = newsmod.NewsItem(n["headline"], n["publisher"], n["url"], n["published_at"])
                item.interpretation = n["interpretation"]
                news.append({"headline": n["headline"], "publisher": n["publisher"], "url": n["url"], "nature": n["nature"],
                             "published_at": n["published_at"].isoformat() if n["published_at"] else None,
                             "bias": newsmod.pair_bias(item, sym), "relevance": n["relevance"]})
        events = [{"event": e["event_name"], "currency": e["currency"], "importance": e["importance"],
                   "scheduled_at": e["scheduled_at"].isoformat(), "hours_until": round((e["scheduled_at"] - now).total_seconds() / 3600, 2)}
                  for e in ctx["events"] if e["currency"] in (base, quote)]
        q = ctx["quotes"].get(sym) or {}
        latest_quote = None
        if q.get("quote_ts"):
            mid = q["last"] if q.get("bid") is None else (q["bid"] + q["ask"]) / 2
            latest_quote = {"price": mid, "ts": q["quote_ts"].isoformat()}

        for tf_s in ctx["tfs"]:
            tf, df = Timeframe.parse(tf_s), frames[tf_s]
            last_ts = df.index[-1].to_pydatetime() if len(df) else None
            fresh = freshness(last_ts, tf, now)["status"]
            cur = current[tf_s]
            if fresh == "market_closed" and cur is not None:
                out.skipped_market_closed += 1      # weekend: keep the stored state, change nothing, send nothing
                continue
            tech, missing_ratio = None, 0.0
            if len(df):
                tech = technical_snapshot(ohlc[tf_s].iloc[-600:], ctx["ind_cfg"])
                recent = ohlc[tf_s].iloc[-GAP_WINDOW:]
                missing = detect_gaps(recent, tf)[0]
                missing_ratio = missing / (missing + len(recent)) if len(recent) else 0.0
            inp = SignalInputs(
                pair=sym, timeframe=tf_s, detected_at=now.isoformat(), tech=tech, mtf=mtf, news=news, events=events,
                calendar_available=ctx["calendar_available"], strategy_signals=stances, strategies_evaluated=evaluated,
                backtests=backtests, freshness=fresh, missing_ratio=round(missing_ratio, 4),
                provider=df["provider"].iloc[-1] if len(df) else None, price_mode=q.get("price_mode") or "unknown",
                latest_quote=latest_quote, news_checked_at=ctx["news_checked_at"])
            sig = classify(inp, cfg, previous=cur["classification"] if cur else None)
            if ctx["ai"] is not None and sig["classification"] != "WAIT" and (cur is None or cur["fingerprint"] != sig["fingerprint"]):
                text_, src = explain(ctx["ai"], sig["explanation"], "")
                if src.startswith("ai:") and text_:
                    sig["ai_summary"] = text_       # wording only; rejected automatically if it adds numbers or certainty
            with tx() as conn:
                res = process_signal(DbSignalStore(conn), sig, now, ctx["rule"])
            out.evaluated += 1
            out.changes += int(res["action"] == "insert")
            key = sig["classification"].lower()
            setattr(out, key, getattr(out, key) + 1)
