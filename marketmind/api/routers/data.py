"""Read-mostly endpoints for the dashboard (viewer role and above)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import HTMLResponse

from ...agents.market import TAInput, TechnicalAnalysisAgent
from ...agents.ops import health_snapshot
from ...agents.research import MTFInput, MultiTimeframeAgent
from ...config import CREDENTIAL_NAMES, get_settings
from ...core.alerts import CATEGORIES
from ...core.candles import freshness
from ...core.sessions import market_status
from ...core.signals import FACTOR_LABELS, SIGNAL_DISCLAIMER, SignalConfig, build_board, signal_brief
from ...core.strategies import ALL_STRATEGIES
from ...core.timeframes import Pair, Timeframe
from ...db import repo
from ...db.engine import tx
from ..security import User, require

router = APIRouter(prefix="/api", tags=["data"])
viewer = require("viewer")


def _pair(base: str, quote: str) -> str:
    try:
        return Pair.parse(f"{base}/{quote}").symbol
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


def _tf(tf: str) -> Timeframe:
    try:
        return Timeframe.parse(tf)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@router.get("/overview")
def overview(user: User = Depends(viewer)):
    now = datetime.now(timezone.utc)
    with tx() as conn:
        pairs = repo.pairs(conn)
        quotes = repo.quotes(conn)
        dq = repo.latest_dq(conn)
        news = repo.news(conn, hours=24, limit=8, min_relevance=0.5)
        events = repo.events(conn, now, now + timedelta(hours=48), 2)[:10]
        scan = repo.latest_scan(conn)[:5]
        perf = repo.performance_summary(conn)
        notes = repo.notifications(conn, 8)
        paused = repo.get_setting(conn, "analysis_paused", False)
        primary = repo.get_setting(conn, "primary_timeframe", "1h")
    fresh = {d["symbol"]: d["freshness"] for d in dq if d["timeframe"] == primary}
    top_perf = sorted((x for x in perf if (x["m"] or {}).get("total_trades", 0) >= 30), key=lambda x: -((x["m"] or {}).get("profit_factor") or 0))[:5]
    return {"market": market_status(now), "analysis_paused": paused, "primary_timeframe": primary,
            "pairs": [{"symbol": p["symbol"], "freshness": fresh.get(p["symbol"], "no_data")} for p in pairs],
            "quotes": quotes, "news": news, "events": events, "research": scan, "strategy_performance": top_perf,
            "notifications": notes, "health": health_snapshot()["status"]}


@router.get("/market/status")
def mstatus(user: User = Depends(viewer)):
    return market_status(datetime.now(timezone.utc))


@router.get("/market/quotes")
def quotes(user: User = Depends(viewer)):
    with tx() as conn:
        return {"quotes": repo.quotes(conn), "provider_mode": get_settings().market_data_provider}


@router.get("/market/candles/{base}/{quote}")
def candles(base: str, quote: str, tf: str = "1h", limit: int = Query(300, ge=10, le=5000), user: User = Depends(viewer)):
    sym, t = _pair(base, quote), _tf(tf)
    with tx() as conn:
        p = repo.pair_by_symbol(conn, sym)
        if not p:
            raise HTTPException(404, "pair not configured")
        df = repo.load_candles(conn, p["id"], t.value, limit=limit)
    last = df.index[-1].to_pydatetime() if len(df) else None
    return {"pair": sym, "timeframe": t.value, "timezone": "UTC (bar start time)", "provider": df["provider"].iloc[-1] if len(df) else None,
            "freshness": freshness(last, t), "candles": [{"ts": i.isoformat(), "o": r.open, "h": r.high, "l": r.low, "c": r.close,
                                                          "v": None if r.volume != r.volume else r.volume} for i, r in df.iterrows()]}


@router.get("/market/data-quality")
def data_quality(user: User = Depends(viewer)):
    with tx() as conn:
        return {"latest": repo.latest_dq(conn), "coverage": repo.candle_coverage(conn)}


@router.get("/market/pair/{base}/{quote}")
def pair_detail(base: str, quote: str, user: User = Depends(viewer)):
    sym = _pair(base, quote)
    now = datetime.now(timezone.utc)
    with tx() as conn:
        p = repo.pair_by_symbol(conn, sym)
        if not p:
            raise HTTPException(404, "pair not configured")
        primary = repo.get_setting(conn, "primary_timeframe", "1h")
        mtfs = repo.get_setting(conn, "analysis_timeframes", ["1d", "4h", "1h", "15m"])
        q = next((x for x in repo.quotes(conn) if x["symbol"] == sym), None)
        snap = next((s for s in repo.latest_scan(conn) if s["pair"] == sym), None)
        scen = repo.scenarios_for(conn, snap["id"]) if snap else []
        ev = [e for e in repo.events(conn, now - timedelta(hours=6), now + timedelta(days=3), 1) if e["currency"] in (sym[:3], sym[4:])]
        nw = [n for n in repo.news(conn, hours=72, limit=80) if sym[:3] in n["currencies"] or sym[4:] in n["currencies"]][:15]
    ta = TechnicalAnalysisAgent().run(TAInput(pair=sym, timeframe=primary))
    mtf = MultiTimeframeAgent().run(MTFInput(pair=sym, timeframes=mtfs))
    return {"pair": sym, "pip_size": p["pip_size"], "quote": q, "technical": ta.model_dump(), "mtf": mtf.result,
            "research": snap, "scenarios": scen, "events": ev, "news": nw}


@router.get("/news")
def news(currency: str | None = None, nature: str | None = None, hours: int = Query(72, ge=1, le=24 * 30),
         limit: int = Query(100, ge=1, le=500), min_relevance: float = 0.0, user: User = Depends(viewer)):
    with tx() as conn:
        return {"items": repo.news(conn, currency.upper() if currency else None, nature, hours, limit, min_relevance),
                "note": "Interpretations are conventional keyword readings with stated uncertainty — not forecasts."}


@router.get("/calendar")
def calendar(days_back: int = Query(1, ge=0, le=60), days_ahead: int = Query(7, ge=0, le=60), min_importance: int = Query(1, ge=1, le=3),
             currency: str | None = None, user: User = Depends(viewer)):
    now = datetime.now(timezone.utc)
    with tx() as conn:
        evs = repo.events(conn, now - timedelta(days=days_back), now + timedelta(days=days_ahead), min_importance, currency)
        tz = repo.get_setting(conn, "display_timezone", "UTC")
    return {"events": evs, "stored_timezone": "UTC", "display_timezone_default": tz, "provider": get_settings().calendar_provider}


@router.get("/technical/{base}/{quote}")
def technical(base: str, quote: str, tf: str = "1h", series: bool = False, bars: int = Query(400, ge=60, le=3000), user: User = Depends(viewer)):
    out = TechnicalAnalysisAgent().run(TAInput(pair=_pair(base, quote), timeframe=_tf(tf).value, bars=bars, include_series=series))
    if not out.ok:
        raise HTTPException(409, "; ".join(out.errors))
    return out.model_dump()


@router.get("/strategies")
def strategies(user: User = Depends(viewer)):
    with tx() as conn:
        rows = {r["slug"]: r for r in repo.strategies(conn)}
        perf = repo.performance_summary(conn)
    out = []
    for slug, cls in ALL_STRATEGIES.items():
        r = rows.get(slug, {})
        hist = [{"pair": x["pair"], "timeframe": x["timeframe"], "mode": x["mode"], **{k: (x["m"] or {}).get(k) for k in
                 ("total_trades", "win_rate", "profit_factor", "max_drawdown_pct", "expectancy_r", "sharpe")}} for x in perf if x["strategy"] == slug]
        out.append({**cls.meta.to_dict(), "enabled": r.get("enabled", False), "params": {**cls.meta.default_params, **(r.get("params") or {})},
                    "configured_timeframes": r.get("timeframes", []), "historical_performance": hist})
    return {"strategies": out, "note": "Historical performance is simulated on stored data and does not predict future results."}


@router.get("/research/latest")
def research_latest(user: User = Depends(viewer)):
    with tx() as conn:
        scan = repo.latest_scan(conn)
    opp = [s for s in scan if s["qualifies"]]
    return {"generated_at": scan[0]["created_at"] if scan else None, "ranked": scan, "opportunities": opp,
            "summary": (f"{len(opp)} of {len(scan)} pairs met the research criteria." if scan else "No research scan has run yet."),
            "disclaimer": "Research observations only — not predictions or trade instructions."}


@router.get("/research/{snapshot_id}/scenarios")
def research_scenarios(snapshot_id: int, user: User = Depends(viewer)):
    with tx() as conn:
        return {"scenarios": repo.scenarios_for(conn, snapshot_id)}


# ------------------------------------------------------------------ BUY / SELL / WAIT research signals
def _utc(dt: datetime | None) -> datetime | None:
    return dt if dt is None or dt.tzinfo else dt.replace(tzinfo=timezone.utc)


@router.get("/signals/board")
def signals_board(user: User = Depends(viewer)):
    now = datetime.now(timezone.utc)
    with tx() as conn:
        rows = repo.current_signals(conn)
        evs = repo.events(conn, now, now + timedelta(hours=48), 2)[:15]
        raw_cfg = repo.get_setting(conn, "signal_config", {}) or {}
        tfs = repo.get_setting(conn, "signal_timeframes", ["1h"])
        job = next((j for j in repo.job_schedules(conn) if j["name"] == "signal_scan"), None)
    try:
        cfg, cfg_error = SignalConfig.from_dict(raw_cfg).to_dict(), None
    except (ValueError, TypeError) as e:
        cfg, cfg_error = SignalConfig().to_dict(), f"stored signal_config is invalid ({e}); defaults are in use"
    scan = {k: (job or {}).get(k) for k in ("interval_seconds", "enabled", "next_run_at", "last_status", "last_finished_at")}
    return {**build_board(rows, evs), "timeframes": tfs, "scan": scan, "config": cfg, "config_error": cfg_error,
            "factor_labels": FACTOR_LABELS, "disclaimer": SIGNAL_DISCLAIMER}


@router.get("/signals")
def signals_list(classification: str | None = Query(None, pattern="^(BUY|SELL|WAIT)$"), pair: str | None = None, timeframe: str | None = None,
                 date_from: datetime | None = None, date_to: datetime | None = None, current_only: bool = False,
                 limit: int = Query(200, ge=1, le=1000), user: User = Depends(viewer)):
    try:
        sym = Pair.parse(pair).symbol if pair else None
        tf = Timeframe.parse(timeframe).value if timeframe else None
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    with tx() as conn:
        rows = repo.signals(conn, classification, sym, tf, _utc(date_from), _utc(date_to), current_only, limit)
    return {"signals": [signal_brief(r) for r in rows], "count": len(rows), "disclaimer": SIGNAL_DISCLAIMER}


@router.get("/signals/{signal_id}")
def signal_detail(signal_id: int, user: User = Depends(viewer)):
    with tx() as conn:
        r = repo.signal_by_id(conn, signal_id)
    if not r:
        raise HTTPException(404, "signal not found")
    return r


@router.get("/backtests")
def backtests(user: User = Depends(viewer)):
    with tx() as conn:
        return {"runs": repo.backtests(conn)}


@router.get("/backtests/summary")
def backtest_summary(user: User = Depends(viewer)):
    with tx() as conn:
        perf = repo.performance_summary(conn)
    by_pair, by_tf = {}, {}
    for x in perf:
        m = x["m"] or {}
        if not m.get("total_trades"):
            continue
        for key, bucket in ((x["pair"], by_pair), (x["timeframe"], by_tf)):
            b = bucket.setdefault(key, {"runs": 0, "trades": 0, "avg_profit_factor": 0.0, "avg_win_rate": 0.0})
            b["runs"] += 1
            b["trades"] += m["total_trades"]
            b["avg_profit_factor"] += m.get("profit_factor") or 0
            b["avg_win_rate"] += m.get("win_rate") or 0
    for bucket in (by_pair, by_tf):
        for b in bucket.values():
            b["avg_profit_factor"] = round(b["avg_profit_factor"] / b["runs"], 3)
            b["avg_win_rate"] = round(b["avg_win_rate"] / b["runs"], 3)
    return {"by_pair": by_pair, "by_timeframe": by_tf, "note": "Averages of the latest out-of-sample result per strategy."}


@router.get("/backtests/{run_id}")
def backtest(run_id: int, user: User = Depends(viewer)):
    with tx() as conn:
        r = repo.backtest(conn, run_id)
    if not r:
        raise HTTPException(404, "not found")
    return r


@router.get("/backtests/{run_id}/trades")
def backtest_trades(run_id: int, user: User = Depends(viewer)):
    with tx() as conn:
        return {"trades": repo.backtest_trades(conn, run_id)}


@router.get("/alerts/rules")
def alert_rules(user: User = Depends(viewer)):
    with tx() as conn:
        rules = repo.alert_rules(conn)
    s = get_settings()
    return {"rules": [{**r, "label": CATEGORIES.get(r["category"]), "effective_recipients": list(r["recipients"]) or s.alert_recipients} for r in rules],
            "max_emails_per_hour": s.max_emails_per_hour, "email_backend": s.email_backend}


@router.get("/alerts/notifications")
def notifications(limit: int = Query(100, le=500), user: User = Depends(viewer)):
    with tx() as conn:
        return {"notifications": repo.notifications(conn, limit)}


@router.get("/reports")
def reports(user: User = Depends(viewer)):
    from sqlalchemy import text
    with tx() as conn:
        rows = [dict(r._mapping) for r in conn.execute(text("SELECT id, kind, period_start, period_end, created_at, subject FROM reports ORDER BY id DESC LIMIT 60"))]
    return {"reports": rows}


@router.get("/reports/{rid}", response_class=HTMLResponse)
def report_html(rid: int, user: User = Depends(viewer)):
    from sqlalchemy import text
    with tx() as conn:
        h = conn.execute(text("SELECT html FROM reports WHERE id = :i"), {"i": rid}).scalar()
    if h is None:
        raise HTTPException(404, "not found")
    return HTMLResponse(h, headers={"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'",
                                    "X-Frame-Options": "SAMEORIGIN"})


@router.get("/providers")
def providers(user: User = Depends(viewer)):
    s = get_settings()
    with tx() as conn:
        status = repo.provider_statuses(conn)
        creds = repo.credential_status(conn)
        sources = repo.news_sources(conn, enabled_only=False)
    return {"selected": {"market_data": s.market_data_provider, "calendar": s.calendar_provider, "email": s.email_backend, "ai": s.ai_provider},
            "status": status, "credentials": creds if user.role == "admin" else {k: {n: ("set" if v != "missing" else "missing") for n, v in d.items()} for k, d in creds.items()},
            "credential_names": CREDENTIAL_NAMES, "news_sources": sources}


@router.get("/system/health")
def system_health(user: User = Depends(viewer)):
    return health_snapshot()


@router.get("/system/jobs")
def jobs(user: User = Depends(viewer)):
    with tx() as conn:
        return {"schedules": repo.job_schedules(conn), "runs": repo.job_runs(conn, 100)}
