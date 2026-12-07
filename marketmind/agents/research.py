"""Strategy Research (#5), Multi-Timeframe (#6), Backtesting (#7) and Risk Analysis (#8) agents, plus the
research-scan orchestration that combines them into transparent rankings and hypothetical scenarios."""
from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pandas as pd
from pydantic import BaseModel

from ..core import indicators as ind
from ..core import mtf as mtfmod
from ..core import news as newsmod
from ..core.alerts import make_key
from ..core.backtest import BacktestConfig, CostModel, run_backtest, train_test, walk_forward
from ..core.candles import freshness
from ..core.price_action import support_resistance
from ..core.ranking import PairEvidence, RankingWeights, ResearchCriteria, StrategySignal, rank_all
from ..core.scenarios import build_scenarios
from ..core.strategies import ALL_STRATEGIES, get_strategy
from ..core.timeframes import Timeframe
from ..db import repo
from ..db.engine import tx
from ..providers.email_ai import explain
from . import context
from .base import Agent, AgentOutput
from .notify import candidate, notify

RECENT_BARS = 3  # a strategy "agrees" if it signalled on one of the last N closed bars


def load(conn, pair_id: int, tf: str, bars: int = 1500) -> pd.DataFrame:
    df = repo.load_candles(conn, pair_id, tf, limit=bars)
    return df[["open", "high", "low", "close", "volume"]].astype(float) if len(df) else df


# ------------------------------------------------------------------ Strategy Research Agent
class StrategyInput(BaseModel):
    pair: str


class StrategyOutput(AgentOutput):
    pair: str
    signals: list[dict] = []
    evaluated: int = 0


class StrategyResearchAgent(Agent[StrategyInput, StrategyOutput]):
    name = "strategy_research"

    def _run(self, inp: StrategyInput) -> StrategyOutput:
        out = StrategyOutput(agent=self.name, pair=inp.pair)
        with tx() as conn:
            p = repo.pair_by_symbol(conn, inp.pair)
            rows = [r for r in repo.strategies(conn) if r["enabled"] and r["slug"] in ALL_STRATEGIES]
            frames = {}
            for r in rows:
                for tf in r["timeframes"]:
                    if tf not in frames:
                        frames[tf] = load(conn, p["id"], tf)
            stats = {(r["slug"], tf): repo.best_oos_stats(conn, r["slug"], inp.pair, tf) for r in rows for tf in r["timeframes"]}
        for r in rows:
            strat = get_strategy(r["slug"], r["params"])
            for tf_s in r["timeframes"]:
                df = frames.get(tf_s)
                tf = Timeframe.parse(tf_s)
                if df is None or len(df) < 250 or not strat.supports(tf):
                    continue
                out.evaluated += 1
                sig = strat.signals(df, tf).iloc[-RECENT_BARS:]
                d = 1 if sig["long_entry"].any() else -1 if sig["short_entry"].any() else 0
                if d == 0:
                    continue
                st = (stats.get((r["slug"], tf_s)) or {}).get("oos_metrics") or {}
                out.signals.append({"slug": r["slug"], "direction": d, "timeframe": tf_s, "bar": df.index[-1].isoformat(),
                                    "oos_profit_factor": st.get("profit_factor"), "oos_trades": st.get("total_trades", 0)})
        if out.evaluated == 0:
            out.warnings.append("no strategy could be evaluated (insufficient stored history)")
        return out


# ------------------------------------------------------------------ Multi-Timeframe Agent
class MTFInput(BaseModel):
    pair: str
    timeframes: list[str] = ["1d", "4h", "1h", "15m"]


class MTFOutput(AgentOutput):
    pair: str
    result: dict = {}


class MultiTimeframeAgent(Agent[MTFInput, MTFOutput]):
    name = "multi_timeframe"

    def _run(self, inp: MTFInput) -> MTFOutput:
        out = MTFOutput(agent=self.name, pair=inp.pair)
        with tx() as conn:
            p = repo.pair_by_symbol(conn, inp.pair)
            frames = {Timeframe.parse(tf): load(conn, p["id"], tf, 400) for tf in inp.timeframes}
        out.result = mtfmod.multi_timeframe({k: v for k, v in frames.items() if len(v)})
        return out


# ------------------------------------------------------------------ Risk Analysis Agent
class RiskInput(BaseModel):
    pair: str
    timeframe: str = "1h"


class RiskOutput(AgentOutput):
    pair: str
    events: list[dict] = []
    atr: float | None = None
    atr_percentile: float | None = None
    price: float | None = None
    price_ts: str | None = None
    provider: str | None = None
    levels: list[dict] = []
    freshness: str = "no_data"
    missing_ratio: float = 0.0


class RiskAnalysisAgent(Agent[RiskInput, RiskOutput]):
    name = "risk_analysis"

    def _run(self, inp: RiskInput) -> RiskOutput:
        out = RiskOutput(agent=self.name, pair=inp.pair)
        base, quote = inp.pair.split("/")
        now = datetime.now(timezone.utc)
        tf = Timeframe.parse(inp.timeframe)
        with tx() as conn:
            p = repo.pair_by_symbol(conn, inp.pair)
            evs = [e for e in repo.events(conn, now - timedelta(hours=1), now + timedelta(hours=24), 2) if e["currency"] in (base, quote)]
            df = repo.load_candles(conn, p["id"], tf.value, limit=600)
            dq = next((d for d in repo.latest_dq(conn) if d["symbol"] == inp.pair and d["timeframe"] == tf.value), None)
        out.events = [{"event": e["event_name"], "currency": e["currency"], "importance": e["importance"],
                       "hours_until": round((e["scheduled_at"] - now).total_seconds() / 3600, 2)} for e in evs]
        if len(df) == 0:
            out.warnings.append("no candles stored")
            return out
        o = df[["open", "high", "low", "close", "volume"]].astype(float)
        a = ind.atr(o).dropna()
        if len(a):
            out.atr = float(a.iloc[-1])
            out.atr_percentile = float((a.iloc[-200:] <= a.iloc[-1]).mean())
        out.price, out.price_ts, out.provider = float(o["close"].iloc[-1]), df.index[-1].isoformat(), df["provider"].iloc[-1]
        out.levels = [lv.to_dict() for lv in support_resistance(o)]
        out.freshness = freshness(df.index[-1].to_pydatetime(), tf, now)["status"]
        if dq and dq["rows_received"]:
            out.missing_ratio = min(1.0, dq["missing_candles"] / max(len(df), 1))
        return out


# ------------------------------------------------------------------ Research scan orchestration
class ScanInput(BaseModel):
    pairs: list[str] | None = None


class ScanOutput(AgentOutput):
    scan_id: str = ""
    ranked: int = 0
    opportunities: int = 0
    summary: str = ""


def _template_explanation(r: dict) -> str:
    if not r["qualifies"]:
        return (f"{r['pair']}: no research conclusion. " + " ".join(r["reasons_to_avoid"][:3])).strip()
    return (f"{r['pair']}: {r['direction']} research observation (score {r['score']}, confidence {r['confidence']}). "
            f"{r['agreeing_strategies']} strategies agree. Conflicting evidence: {len(r['conflicting'])} item(s). "
            "This is an observation from current and historical data, not a prediction.")


class ResearchScan(Agent[ScanInput, ScanOutput]):
    name = "research_scan"

    def _run(self, inp: ScanInput) -> ScanOutput:
        out = ScanOutput(agent=self.name, scan_id=str(uuid.uuid4()))
        with tx() as conn:
            pairs = [p for p in repo.pairs(conn) if not inp.pairs or p["symbol"] in inp.pairs]
            primary = repo.get_setting(conn, "primary_timeframe", "1h")
            mtf_tfs = repo.get_setting(conn, "analysis_timeframes", ["1d", "4h", "1h", "15m"])
            weights = RankingWeights(**(repo.get_setting(conn, "ranking_weights", {}) or {}))
            crit = ResearchCriteria(**(repo.get_setting(conn, "research_criteria", {}) or {}))
            ai = context.ai_provider(conn)
            rule = next((r for r in repo.alert_rules(conn) if r["category"] == "research_opportunity"), None)
        evidence, extras = [], {}
        for p in pairs:
            sym = p["symbol"]
            risk = RiskAnalysisAgent().run(RiskInput(pair=sym, timeframe=primary))
            mtf = MultiTimeframeAgent().run(MTFInput(pair=sym, timeframes=mtf_tfs)).result
            strat = StrategyResearchAgent().run(StrategyInput(pair=sym))
            prim = next((t for t in mtf.get("timeframes", []) if t.get("timeframe") == primary and t.get("status") == "ok"), {})
            with tx() as conn:
                items = repo.news(conn, hours=24, limit=50, min_relevance=0.3)
            base, quote = sym.split("/")
            pair_news = []
            for n in items:
                if base in n["currencies"] or quote in n["currencies"]:
                    fake = newsmod.NewsItem(n["headline"], n["publisher"], n["url"], n["published_at"])
                    fake.interpretation = n["interpretation"]
                    pair_news.append({"headline": n["headline"], "bias": newsmod.pair_bias(fake, sym), "relevance": n["relevance"],
                                      "nature": n["nature"], "url": n["url"]})
            evidence.append(PairEvidence(
                pair=sym, observed_price=risk.price, observed_at=risk.price_ts, provider=risk.provider,
                trend_score=prim.get("trend_score", 0.0), momentum_score=prim.get("momentum_score", 0.0), mtf=mtf,
                atr_percentile=risk.atr_percentile, news=pair_news, events=risk.events,
                signals=[StrategySignal(s["slug"], s["direction"], s["timeframe"], s["oos_profit_factor"], s["oos_trades"] or 0) for s in strat.signals],
                strategies_evaluated=strat.evaluated, freshness=risk.freshness, missing_ratio=risk.missing_ratio))
            extras[sym] = (risk, pair_news, p["pip_size"])
        result = rank_all(evidence, weights, crit)
        out.ranked, out.opportunities, out.summary = len(result["ranked"]), len(result["opportunities"]), result["summary"]
        alerts = []
        min_alert = ((rule or {}).get("threshold") or {}).get("min_score", 0.55)
        for r in result["ranked"]:
            risk, pair_news, pip = extras[r["pair"]]
            r["mtf"] = next(e.mtf for e in evidence if e.pair == r["pair"])
            r["events"] = risk.events
            r["levels"] = risk.levels
            facts = (f"Pair {r['pair']}; direction {r['direction']}; score {r['score']}; confidence {r['confidence']}; "
                     f"qualifies {r['qualifies']}; supporting: {'; '.join(r['supporting'][:5])}; conflicting: {'; '.join(r['conflicting'][:5])}; "
                     f"reasons to avoid: {'; '.join(r['reasons_to_avoid'][:5])}")
            text_, src = explain(ai, facts, _template_explanation(r))
            with tx() as conn:
                sid = repo.save_research(conn, out.scan_id, r, text_, src)
                if r["qualifies"] and risk.price and risk.atr:
                    from ..core.price_action import Level
                    lv = [Level(l["price"], l["kind"], l["touches"], l["last_touch"]) for l in risk.levels]
                    repo.save_scenarios(conn, sid, r["pair"], build_scenarios(r, risk.price, risk.atr, lv, pip, pair_news))
            if r["qualifies"] and r["score"] >= min_alert:
                alerts.append(candidate("research_opportunity", make_key("research", r["pair"], r["direction"]),
                                        f"Research observation: {r['pair']} {r['direction']} (confidence {r['confidence']})", [
                                            ("Score", str(r["score"])), ("Observed price", f"{r['observed_price']} at {r['observed_at']} ({r['provider']})"),
                                            ("Agreeing strategies", str(r["agreeing_strategies"])),
                                            ("Supporting", "; ".join(r["supporting"][:4]) or "—"), ("Conflicting", "; ".join(r["conflicting"][:4]) or "none recorded"),
                                            ("Reasons for caution", "; ".join(r["reasons_to_avoid"]) or "—")],
                                        text_ + " Scenarios on the dashboard are simulated research only.", "/#/research"))
        if alerts:
            notify(*alerts)
        return out


# ------------------------------------------------------------------ Backtesting Agent
class BacktestInput(BaseModel):
    run_id: int


class BacktestOutput(AgentOutput):
    run_id: int
    status: str = "failed"


class BacktestingAgent(Agent[BacktestInput, BacktestOutput]):
    name = "backtesting"

    def _run(self, inp: BacktestInput) -> BacktestOutput:
        out = BacktestOutput(agent=self.name, run_id=inp.run_id)
        with tx() as conn:
            run = repo.backtest(conn, inp.run_id)
            if not run:
                out.ok, out.errors = False, ["run not found"]
                return out
            repo.update_backtest(conn, inp.run_id, status="running", started_at=datetime.now(timezone.utc))
            p = repo.pair_by_symbol(conn, run["pair"])
            cfg_raw = run["config"] or {}
            since = cfg_raw.get("from")
            until = cfg_raw.get("to")
            df = repo.load_candles(conn, p["id"], run["timeframe"], since=since, until=until)
            costs_default = repo.get_setting(conn, "backtest_costs", {}) or {}
        try:
            if len(df) < 300:
                raise ValueError(f"only {len(df)} stored candles for {run['pair']} {run['timeframe']} — backfill history first")
            tf = Timeframe.parse(run["timeframe"])
            costs = CostModel(spread_pips=cfg_raw.get("spread_pips", p["spread_pips_assumption"]),
                              slippage_pips=cfg_raw.get("slippage_pips", costs_default.get("slippage_pips", 0.2)),
                              commission_pips=cfg_raw.get("commission_pips", costs_default.get("commission_pips", 0.0)))
            cfg = BacktestConfig(risk_per_trade=cfg_raw.get("risk_per_trade", 0.01), costs=costs)
            ohlc = df[["open", "high", "low", "close", "volume"]].astype(float)
            strat_cls = ALL_STRATEGIES[run["strategy_slug"]]
            fields = {"data_from": df.index[0].to_pydatetime(), "data_to": df.index[-1].to_pydatetime(), "data_provider": df["provider"].iloc[-1]}
            if run["mode"] == "walk_forward":
                n = len(ohlc)
                wf = walk_forward(ohlc, strat_cls, tf, run["pair"], cfg, run["params"], cfg_raw.get("param_grid"),
                                  train_bars=int(cfg_raw.get("train_bars", max(300, int(n * 0.4)))),
                                  test_bars=int(cfg_raw.get("test_bars", max(100, int(n * 0.15)))))
                fields.update(oos_metrics=wf["out_of_sample_metrics"], folds=wf["folds"], equity_curve=wf["equity_curve"])
                trades = wf["out_of_sample_trades"]
            elif run["mode"] == "train_test":
                tt = train_test(ohlc, strat_cls(run["params"]), tf, run["pair"], cfg, cfg_raw.get("train_frac", 0.7))
                fields.update(metrics=tt["in_sample"]["metrics"], oos_metrics=tt["out_of_sample"]["metrics"],
                              equity_curve=tt["out_of_sample"]["equity_curve"], folds=[{"split_at": tt["split_at"]}])
                trades = tt["in_sample"]["trades"] + tt["out_of_sample"]["trades"]
            else:
                res = run_backtest(ohlc, strat_cls(run["params"]), tf, run["pair"], cfg)
                fields.update(metrics=res.metrics, equity_curve=res.equity_curve)
                trades = [t.to_dict() for t in res.trades]
            with tx() as conn:
                repo.save_trades(conn, inp.run_id, trades)
                repo.update_backtest(conn, inp.run_id, status="done", finished_at=datetime.now(timezone.utc), **fields)
            out.status = "done"
        except Exception as e:  # noqa: BLE001
            with tx() as conn:
                repo.update_backtest(conn, inp.run_id, status="failed", error=f"{type(e).__name__}: {e}"[:1000],
                                     finished_at=datetime.now(timezone.utc))
            out.ok, out.errors = False, [str(e)]
        return out


def strategy_validation(max_runs: int = 60) -> dict:
    """Refresh out-of-sample statistics: walk-forward per enabled strategy × pair × configured timeframe."""
    with tx() as conn:
        rows = [r for r in repo.strategies(conn) if r["enabled"] and r["slug"] in ALL_STRATEGIES]
        pairs = repo.pairs(conn)
        last = {(x["strategy"], x["pair"], x["timeframe"]): x["finished_at"] for x in repo.performance_summary(conn)}
        combos = [(r, p["symbol"], tf) for r in rows for p in pairs for tf in r["timeframes"][:1]]
        oldest = datetime.min.replace(tzinfo=timezone.utc)
        combos.sort(key=lambda c: last.get((c[0]["slug"], c[1], c[2])) or oldest)  # never-validated first, then stalest
        ids = [repo.create_backtest(conn, None, "walk_forward", r["slug"], sym, tf, r["params"], {}) for r, sym, tf in combos[:max_runs]]
    created = len(ids)
    done = sum(BacktestingAgent().run(BacktestInput(run_id=i)).status == "done" for i in ids)
    return {"created": created, "done": done}
