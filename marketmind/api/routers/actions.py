"""Analyst actions (research runs, backtests, virtual portfolio) and administrator controls."""
from __future__ import annotations

import csv
import io
from datetime import datetime, timezone

from typing import Any

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy import text

from ...agents.ops import bid_ask
from ...config import CREDENTIAL_NAMES
from ...core.alerts import CATEGORIES, AlertCandidate, make_key
from ...core.candles import freshness, validate
from ...core.indicators import IndicatorConfig
from ...core.portfolio import ConversionUnavailable, convert
from ...core.ranking import RankingWeights, ResearchCriteria
from ...core.reports import render_alert
from ...core.security import hash_password
from ...core.signals import SignalConfig
from ...core.strategies import ALL_STRATEGIES, check_causality, get_strategy
from ...core.timeframes import Pair, Timeframe
from ...db import repo
from ...db.engine import tx
from ...providers.market_data import parse_history_csv
from ...worker.celery_app import celery
from ..security import User, client_ip, require

router = APIRouter(prefix="/api", tags=["actions"])
analyst = require("analyst")
admin = require("admin")
TF_VALUES = [t.value for t in Timeframe]


def _audit(user: User, request: Request, action: str, target: str | None = None, details: dict | None = None):
    with tx() as conn:
        repo.audit(conn, user.id, action, target, details, client_ip(request))


# ------------------------------------------------------------------ research & backtests (analyst)
@router.post("/research/run")
def research_run(request: Request, user: User = Depends(analyst)):
    t = celery.send_task("marketmind.run_now", args=["research_scan"])
    _audit(user, request, "research_run")
    return {"queued": True, "task_id": t.id}


@router.post("/signals/run")
def signals_run(request: Request, user: User = Depends(analyst)):
    """Queue a BUY / SELL / WAIT research classification scan now (same job lock as the scheduled scan)."""
    t = celery.send_task("marketmind.run_now", args=["signal_scan"])
    _audit(user, request, "signal_scan_run")
    return {"queued": True, "task_id": t.id}


class BacktestIn(BaseModel):
    strategy: str
    pair: str
    timeframe: str
    mode: str = Field("train_test", pattern="^(full|train_test|walk_forward)$")
    params: dict = {}
    spread_pips: float | None = Field(None, ge=0, le=50)
    slippage_pips: float | None = Field(None, ge=0, le=50)
    commission_pips: float | None = Field(None, ge=0, le=50)
    risk_per_trade: float = Field(0.01, gt=0, le=0.1)
    train_frac: float = Field(0.7, ge=0.3, le=0.9)
    train_bars: int | None = Field(None, ge=200)
    test_bars: int | None = Field(None, ge=50)
    param_grid: dict[str, list[float]] | None = None
    date_from: datetime | None = None
    date_to: datetime | None = None

    @field_validator("strategy")
    @classmethod
    def _s(cls, v):
        if v not in ALL_STRATEGIES:
            raise ValueError("unknown strategy")
        return v

    @field_validator("pair")
    @classmethod
    def _p(cls, v):
        return Pair.parse(v).symbol

    @field_validator("timeframe")
    @classmethod
    def _t(cls, v):
        return Timeframe.parse(v).value


@router.post("/backtests")
def create_backtest(body: BacktestIn, request: Request, user: User = Depends(analyst)):
    try:
        get_strategy(body.strategy, body.params)
    except (ValueError, TypeError) as e:
        raise HTTPException(400, f"invalid params: {e}") from e
    if body.param_grid and len(body.param_grid) > 3:
        raise HTTPException(400, "at most 3 parameters in a grid")
    cfg = {k: v for k, v in body.model_dump(mode="json").items() if k in
           ("spread_pips", "slippage_pips", "commission_pips", "risk_per_trade", "train_frac", "train_bars", "test_bars", "param_grid") and v is not None}
    if body.date_from:
        cfg["from"] = body.date_from.isoformat()
    if body.date_to:
        cfg["to"] = body.date_to.isoformat()
    with tx() as conn:
        if not repo.pair_by_symbol(conn, body.pair):
            raise HTTPException(404, "pair not configured")
        rid = repo.create_backtest(conn, user.id, body.mode, body.strategy, body.pair, body.timeframe, body.params, cfg)
    celery.send_task("marketmind.run_backtest", args=[rid])
    _audit(user, request, "backtest_created", str(rid), body.model_dump(mode="json"))
    return {"id": rid, "status": "queued"}


# ------------------------------------------------------------------ virtual portfolio (analyst)
class PositionIn(BaseModel):
    pair: str
    direction: str = Field(pattern="^(long|short)$")
    units: float = Field(gt=0, le=1e8)
    stop: float | None = Field(None, gt=0)
    target: float | None = Field(None, gt=0)
    strategy: str | None = None

    @field_validator("pair")
    @classmethod
    def _p(cls, v):
        return Pair.parse(v).symbol


def _quote_for(conn, pair: str) -> dict:
    q = next((x for x in repo.quotes(conn) if x["symbol"] == pair), None)
    if not q or q.get("quote_ts") is None:
        raise HTTPException(409, f"no current quote stored for {pair} — the market data feed must be running")
    return q


@router.get("/portfolio")
def portfolio(user: User = Depends(require("viewer"))):
    with tx() as conn:
        acct = repo.paper_account(conn)
        pos = repo.paper_positions(conn, acct["id"])
        qs = {q["symbol"]: q for q in repo.quotes(conn) if q.get("quote_ts")}
        eq = [dict(r._mapping) for r in conn.execute(text("SELECT ts, equity FROM paper_equity WHERE account_id=:a ORDER BY ts DESC LIMIT 500"), {"a": acct["id"]})]
        tx_ = [dict(r._mapping) for r in conn.execute(text("SELECT * FROM paper_transactions WHERE account_id=:a ORDER BY id DESC LIMIT 200"), {"a": acct["id"]})]
    mids = {k: (q["last"] if q["bid"] is None else (q["bid"] + q["ask"]) / 2) for k, q in qs.items()}
    realized = sum(p["pnl"] or 0 for p in pos if p["status"] == "closed")
    unreal, missing = 0.0, []
    for p in pos:
        if p["status"] != "open":
            continue
        q = qs.get(p["pair"])
        if not q:
            missing.append(p["pair"]); continue
        b, a = bid_ask(q)
        px = b if p["direction"] == "long" else a
        try:
            p["unrealized"] = round(convert((1 if p["direction"] == "long" else -1) * (px - p["entry_price"]) * p["units"],
                                            Pair.parse(p["pair"]).quote, acct["base_currency"], mids), 2)
            unreal += p["unrealized"]
        except ConversionUnavailable:
            missing.append(p["pair"])
    by_strat = {}
    for p in pos:
        if p["status"] == "closed":
            s = by_strat.setdefault(p["strategy_slug"] or "manual", {"trades": 0, "wins": 0, "pnl": 0.0})
            s["trades"] += 1; s["wins"] += int((p["pnl"] or 0) > 0); s["pnl"] = round(s["pnl"] + (p["pnl"] or 0), 2)
    equity = acct["starting_balance"] + realized + unreal
    peak = max([acct["starting_balance"]] + [e["equity"] for e in eq] + [equity])
    return {"label": "VIRTUAL PAPER PORTFOLIO — simulated funds only; no broker connection exists.", "account": acct,
            "balance": round(acct["starting_balance"] + realized, 2), "unrealized": round(unreal, 2), "equity": round(equity, 2),
            "drawdown_pct": round(100 * (equity / peak - 1), 3), "positions": pos, "transactions": tx_, "equity_history": eq[::-1],
            "strategy_performance": by_strat, "valuation_missing_for": missing}


@router.post("/portfolio/positions")
def open_virtual_position(body: PositionIn, request: Request, user: User = Depends(analyst)):
    with tx() as conn:
        acct = repo.paper_account(conn)
        q = _quote_for(conn, body.pair)
        b, a = bid_ask(q)
        price = a if body.direction == "long" else b
        if body.stop and ((body.direction == "long" and body.stop >= price) or (body.direction == "short" and body.stop <= price)):
            raise HTTPException(400, "stop must be on the losing side of the entry price")
        if body.target and ((body.direction == "long" and body.target <= price) or (body.direction == "short" and body.target >= price)):
            raise HTTPException(400, "target must be on the winning side of the entry price")
        pid = conn.execute(text("""INSERT INTO paper_positions(account_id, pair, direction, units, entry_price, opened_at, stop, target, strategy_slug, created_by)
                                   VALUES (:a, :p, :d, :u, :px, now(), :s, :t, :st, :uid) RETURNING id"""),
                           {"a": acct["id"], "p": body.pair, "d": body.direction, "u": body.units, "px": price, "s": body.stop,
                            "t": body.target, "st": body.strategy, "uid": user.id}).scalar()
        conn.execute(text("INSERT INTO paper_transactions(account_id, type, position_id, details) VALUES (:a, 'open', :p, CAST(:d AS jsonb))"),
                     {"a": acct["id"], "p": pid, "d": repo.J({"price": price, "quote_ts": q["quote_ts"], "provider": q["provider"],
                                                             "spread_source": "provider" if q["bid"] is not None else "assumption"}, default=str)})
    _audit(user, request, "paper_open", str(pid), body.model_dump())
    return {"id": pid, "entry_price": price, "virtual": True}


@router.post("/portfolio/positions/{pid}/close")
def close_virtual_position(pid: int, request: Request, user: User = Depends(analyst)):
    with tx() as conn:
        acct = repo.paper_account(conn)
        pos = next((p for p in repo.paper_positions(conn, acct["id"]) if p["id"] == pid and p["status"] == "open"), None)
        if not pos:
            raise HTTPException(404, "no open virtual position with that id")
        q = _quote_for(conn, pos["pair"])
        b, a = bid_ask(q)
        px = b if pos["direction"] == "long" else a
        mids = {x["symbol"]: (x["last"] if x["bid"] is None else (x["bid"] + x["ask"]) / 2) for x in repo.quotes(conn) if x.get("quote_ts")}
        try:
            pnl = convert((1 if pos["direction"] == "long" else -1) * (px - pos["entry_price"]) * pos["units"], Pair.parse(pos["pair"]).quote,
                          acct["base_currency"], mids)
        except ConversionUnavailable as e:
            raise HTTPException(409, str(e)) from e
        conn.execute(text("UPDATE paper_positions SET status='closed', exit_price=:px, closed_at=now(), exit_reason='manual', pnl=:pnl WHERE id=:i"),
                     {"px": px, "pnl": round(pnl, 2), "i": pid})
        conn.execute(text("INSERT INTO paper_transactions(account_id, type, position_id, details) VALUES (:a, 'close', :p, CAST(:d AS jsonb))"),
                     {"a": acct["id"], "p": pid, "d": repo.J({"price": px, "pnl": round(pnl, 2), "reason": "manual"})})
    _audit(user, request, "paper_close", str(pid))
    return {"id": pid, "exit_price": px, "pnl": round(pnl, 2), "virtual": True}


@router.get("/portfolio/export.csv", response_class=PlainTextResponse)
def export_csv(user: User = Depends(require("viewer"))):
    with tx() as conn:
        acct = repo.paper_account(conn)
        rows = repo.paper_positions(conn, acct["id"])
    buf = io.StringIO()
    buf.write("# MarketMind AI virtual paper portfolio export - simulated funds only\n")
    if rows:
        w = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)
    return PlainTextResponse(buf.getvalue(), media_type="text/csv", headers={"Content-Disposition": "attachment; filename=virtual_portfolio.csv"})


@router.post("/portfolio/reset")
def reset_portfolio(request: Request, starting_balance: float = 100000, user: User = Depends(admin)):
    if not 100 <= starting_balance <= 1e9:
        raise HTTPException(400, "starting balance out of range")
    with tx() as conn:
        acct = repo.paper_account(conn)
        conn.execute(text("DELETE FROM paper_positions WHERE account_id=:a"), {"a": acct["id"]})
        conn.execute(text("DELETE FROM paper_transactions WHERE account_id=:a"), {"a": acct["id"]})
        conn.execute(text("DELETE FROM paper_equity WHERE account_id=:a"), {"a": acct["id"]})
        conn.execute(text("UPDATE paper_accounts SET starting_balance=:b WHERE id=:a"), {"b": starting_balance, "a": acct["id"]})
    _audit(user, request, "paper_reset", details={"starting_balance": starting_balance})
    return {"ok": True}


@router.post("/admin/reports/generate")
def generate_report(request: Request, kind: str = "daily", send: bool = True, user: User = Depends(admin)):
    if kind not in ("daily", "weekly"):
        raise HTTPException(400, "kind must be daily or weekly")
    t = celery.send_task("marketmind.generate_report", args=[kind, send])
    _audit(user, request, "report_generate", kind)
    return {"queued": True, "task_id": t.id}


# ------------------------------------------------------------------ admin: pairs
class PairIn(BaseModel):
    symbol: str
    spread_pips_assumption: float = Field(1.5, ge=0, le=100)


@router.post("/admin/pairs")
def add_pair(body: PairIn, request: Request, user: User = Depends(admin)):
    p = Pair.parse(body.symbol)
    with tx() as conn:
        conn.execute(text("""INSERT INTO currency_pairs(symbol, base, quote, pip_size, spread_pips_assumption) VALUES (:s, :b, :q, :pip, :sp)
                             ON CONFLICT (symbol) DO UPDATE SET enabled = TRUE"""),
                     {"s": p.symbol, "b": p.base, "q": p.quote, "pip": p.pip_size, "sp": body.spread_pips_assumption})
    _audit(user, request, "pair_added", p.symbol)
    return {"ok": True, "symbol": p.symbol}


class PairPatch(BaseModel):
    enabled: bool | None = None
    spread_pips_assumption: float | None = Field(None, ge=0, le=100)


@router.patch("/admin/pairs/{pid}")
def patch_pair(pid: int, body: PairPatch, request: Request, user: User = Depends(admin)):
    with tx() as conn:
        conn.execute(text("UPDATE currency_pairs SET enabled = COALESCE(:e, enabled), spread_pips_assumption = COALESCE(:s, spread_pips_assumption) WHERE id = :i"),
                     {"e": body.enabled, "s": body.spread_pips_assumption, "i": pid})
    _audit(user, request, "pair_updated", str(pid), body.model_dump())
    return {"ok": True}


@router.delete("/admin/pairs/{pid}")
def delete_pair(pid: int, request: Request, purge: bool = False, user: User = Depends(admin)):
    with tx() as conn:
        if purge:
            conn.execute(text("DELETE FROM currency_pairs WHERE id = :i"), {"i": pid})  # cascades to stored candles
        else:
            conn.execute(text("UPDATE currency_pairs SET enabled = FALSE WHERE id = :i"), {"i": pid})
    _audit(user, request, "pair_removed", str(pid), {"purge": purge})
    return {"ok": True}


@router.get("/admin/pairs")
def list_pairs(user: User = Depends(admin)):
    with tx() as conn:
        return {"pairs": repo.pairs(conn, enabled_only=False)}


# ------------------------------------------------------------------ admin: strategies & settings
class StrategyPatch(BaseModel):
    enabled: bool | None = None
    params: dict | None = None
    timeframes: list[str] | None = None


@router.patch("/admin/strategies/{slug}")
def patch_strategy(slug: str, body: StrategyPatch, request: Request, user: User = Depends(admin)):
    if slug not in ALL_STRATEGIES:
        raise HTTPException(404, "unknown strategy")
    if body.params is not None:
        try:
            get_strategy(slug, body.params)
        except (ValueError, TypeError) as e:
            raise HTTPException(400, str(e)) from e
    if body.timeframes is not None and any(t not in TF_VALUES for t in body.timeframes):
        raise HTTPException(400, f"timeframes must be among {TF_VALUES}")
    with tx() as conn:
        repo.update_strategy(conn, slug, body.enabled, body.params, body.timeframes)
    _audit(user, request, "strategy_updated", slug, body.model_dump())
    return {"ok": True}


def _signal_timeframes(v) -> list[str]:
    if not isinstance(v, list) or not 1 <= len(v) <= 4:
        raise ValueError("signal_timeframes must be a list of 1 to 4 timeframes")
    return list(dict.fromkeys(Timeframe.parse(x).value for x in v))


SETTING_VALIDATORS = {
    "signal_config": lambda v: SignalConfig.from_dict(v) and v,
    "signal_timeframes": _signal_timeframes,
    "indicators": lambda v: IndicatorConfig.from_dict(v) and v,
    "ranking_weights": lambda v: RankingWeights(**v) and v,
    "research_criteria": lambda v: ResearchCriteria(**v) and v,
    "primary_timeframe": lambda v: Timeframe.parse(v).value,
    "analysis_timeframes": lambda v: [Timeframe.parse(x).value for x in v][:6],
    "stored_timeframes": lambda v: [Timeframe.parse(x).value for x in v][:8],
    "backtest_costs": lambda v: {k: float(v[k]) for k in ("slippage_pips", "commission_pips") if k in v and 0 <= float(v[k]) <= 50},
    "display_timezone": lambda v: __import__("zoneinfo").ZoneInfo(v) and v,
}


@router.get("/admin/settings")
def get_settings_all(user: User = Depends(admin)):
    with tx() as conn:
        return {k: repo.get_setting(conn, k) for k in list(SETTING_VALIDATORS) + ["analysis_paused"]}


@router.put("/admin/settings/{key}")
def put_setting(key: str, request: Request, value: Any = Body(...), user: User = Depends(admin)):
    if key not in SETTING_VALIDATORS:
        raise HTTPException(400, f"setting {key!r} is not editable")
    try:
        v = SETTING_VALIDATORS[key](value)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"invalid value: {e}") from e
    with tx() as conn:
        repo.set_setting(conn, key, v, user.id)
    _audit(user, request, "setting_updated", key, {"value": v})
    return {"ok": True, "value": v}


@router.post("/admin/analysis/{action}")
def pause_resume(action: str, request: Request, user: User = Depends(admin)):
    if action not in ("pause", "resume"):
        raise HTTPException(400, "action must be pause or resume")
    with tx() as conn:
        repo.set_setting(conn, "analysis_paused", action == "pause", user.id)
    _audit(user, request, f"analysis_{action}")
    return {"analysis_paused": action == "pause"}


# ------------------------------------------------------------------ admin: jobs
class JobPatch(BaseModel):
    interval_seconds: int | None = Field(None, ge=30, le=7 * 86400)
    enabled: bool | None = None


@router.patch("/admin/jobs/{name}")
def patch_job(name: str, body: JobPatch, request: Request, user: User = Depends(admin)):
    with tx() as conn:
        n = conn.execute(text("""UPDATE job_schedules SET interval_seconds = COALESCE(:i, interval_seconds), enabled = COALESCE(:e, enabled),
                                 next_run_at = LEAST(next_run_at, now() + make_interval(secs => COALESCE(:i, interval_seconds))) WHERE name = :n"""),
                         {"i": body.interval_seconds, "e": body.enabled, "n": name}).rowcount
    if not n:
        raise HTTPException(404, "unknown job")
    _audit(user, request, "job_updated", name, body.model_dump())
    return {"ok": True}


@router.post("/admin/jobs/{name}/run")
def run_job_now(name: str, request: Request, user: User = Depends(admin)):
    t = celery.send_task("marketmind.run_now", args=[name])
    _audit(user, request, "job_run_now", name)
    return {"queued": True, "task_id": t.id}


# ------------------------------------------------------------------ admin: news sources
class SourceIn(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    url: str = Field(pattern=r"^https?://", max_length=500)
    publisher: str = Field(min_length=1, max_length=120)
    region: str | None = None
    source_type: str = Field("official", pattern="^(official|licensed|other)$")
    currencies: list[str] = []
    enabled: bool = True


@router.post("/admin/news-sources")
def add_source(body: SourceIn, request: Request, user: User = Depends(admin)):
    with tx() as conn:
        sid = conn.execute(text("""INSERT INTO news_sources(name, url, publisher, region, source_type, currencies, enabled)
                                   VALUES (:n, :u, :p, :r, :t, :c, :e) RETURNING id"""),
                           {"n": body.name, "u": body.url, "p": body.publisher, "r": body.region, "t": body.source_type,
                            "c": [c.upper()[:3] for c in body.currencies], "e": body.enabled}).scalar()
    _audit(user, request, "news_source_added", body.url)
    return {"id": sid}


@router.patch("/admin/news-sources/{sid}")
def toggle_source(sid: int, enabled: bool, request: Request, user: User = Depends(admin)):
    with tx() as conn:
        conn.execute(text("UPDATE news_sources SET enabled = :e WHERE id = :i"), {"e": enabled, "i": sid})
    _audit(user, request, "news_source_updated", str(sid), {"enabled": enabled})
    return {"ok": True}


@router.delete("/admin/news-sources/{sid}")
def delete_source(sid: int, request: Request, user: User = Depends(admin)):
    with tx() as conn:
        conn.execute(text("DELETE FROM news_sources WHERE id = :i"), {"i": sid})
    _audit(user, request, "news_source_deleted", str(sid))
    return {"ok": True}


# ------------------------------------------------------------------ admin: alerts
class RuleIn(BaseModel):
    enabled: bool
    cooldown_minutes: int = Field(ge=0, le=10080)
    threshold: dict = {}
    recipients: list[EmailStr] = []


@router.put("/admin/alerts/{category}")
def put_rule(category: str, body: RuleIn, request: Request, user: User = Depends(admin)):
    if category not in CATEGORIES:
        raise HTTPException(404, "unknown category")
    with tx() as conn:
        conn.execute(text("""UPDATE alert_rules SET enabled=:e, cooldown_minutes=:c, threshold=CAST(:t AS jsonb), recipients=:r, updated_at=now()
                             WHERE category=:cat"""), {"e": body.enabled, "c": body.cooldown_minutes, "t": repo.J(body.threshold),
                                                       "r": [str(x) for x in body.recipients], "cat": category})
    _audit(user, request, "alert_rule_updated", category, body.model_dump(mode="json"))
    return {"ok": True}


@router.post("/admin/alerts/test")
def test_email(request: Request, user: User = Depends(admin)):
    from ...agents.notify import notify
    now = datetime.now(timezone.utc)
    html, text_ = render_alert("Test", "MarketMind test email", [("Sent at", now.isoformat()), ("Requested by", user.email)],
                               "If you can read this, email delivery is configured correctly.")
    res = notify(AlertCandidate("system_recovery", make_key("test", now.isoformat()), "[MARKETMIND AI] Test email", html, text_).to_dict())
    _audit(user, request, "test_email", details=res.model_dump())
    return res.model_dump()


# ------------------------------------------------------------------ admin: credentials (write-only; never returned)
class CredIn(BaseModel):
    name: str
    value: str = Field(min_length=1, max_length=4096)


@router.put("/admin/credentials/{provider}")
def put_cred(provider: str, body: CredIn, request: Request, user: User = Depends(admin)):
    if body.name not in CREDENTIAL_NAMES.get(provider, []):
        raise HTTPException(400, f"{body.name} is not a credential of {provider}")
    with tx() as conn:
        try:
            repo.set_credential(conn, provider, body.name, body.value.strip(), user.id)
        except ValueError as e:
            raise HTTPException(409, str(e)) from e
    _audit(user, request, "credential_set", f"{provider}:{body.name}")  # value is never logged
    return {"ok": True}


@router.delete("/admin/credentials/{provider}/{name}")
def del_cred(provider: str, name: str, request: Request, user: User = Depends(admin)):
    with tx() as conn:
        repo.delete_credential(conn, provider, name)
    _audit(user, request, "credential_deleted", f"{provider}:{name}")
    return {"ok": True}


# ------------------------------------------------------------------ admin: historical CSV import
@router.post("/admin/import-candles")
async def import_candles(request: Request, file: UploadFile = File(...), pair: str = Form(...), timeframe: str = Form(...),
                         fmt: str = Form("generic"), user: User = Depends(admin)):
    content = await file.read()
    if len(content) > 200 * 1024 * 1024:
        raise HTTPException(413, "file too large (200 MB max)")
    try:
        tf = Timeframe.parse(timeframe)
        batch = parse_history_csv(content, fmt, pair, tf)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, str(e)) from e
    clean, rep = validate(batch.df, tf, batch.source_tz)
    with tx() as conn:
        p = repo.pair_by_symbol(conn, batch.pair)
        if not p:
            raise HTTPException(404, "pair not configured")
        n = repo.upsert_candles(conn, p["id"], tf.value, clean, batch.provider, batch.price_type, batch.volume_type)
        last = repo.last_candle_ts(conn, p["id"], tf.value)
        repo.add_dq_report(conn, p["id"], tf.value, batch.provider, rep.to_dict(), freshness(last, tf)["status"], f"import {file.filename}")
    _audit(user, request, "candles_imported", f"{batch.pair} {tf.value}", {"rows": n, "file": file.filename, "format": fmt})
    return {"stored": n, "report": rep.to_dict()}


# ------------------------------------------------------------------ admin: users, logs, audit
class UserIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12, max_length=256)
    role: str = Field("viewer", pattern="^(viewer|analyst|admin)$")


@router.get("/admin/users")
def users(user: User = Depends(admin)):
    with tx() as conn:
        return {"users": [dict(r._mapping) for r in conn.execute(text("SELECT id, email, role, is_active, created_at, last_login_at FROM users ORDER BY id"))]}


@router.post("/admin/users")
def add_user(body: UserIn, request: Request, user: User = Depends(admin)):
    try:
        h = hash_password(body.password)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    with tx() as conn:
        uid = conn.execute(text("INSERT INTO users(email, password_hash, role) VALUES (:e, :h, :r) ON CONFLICT (email) DO NOTHING RETURNING id"),
                           {"e": str(body.email).lower(), "h": h, "r": body.role}).scalar()
    if uid is None:
        raise HTTPException(409, "user exists")
    _audit(user, request, "user_created", str(body.email), {"role": body.role})
    return {"id": uid}


@router.patch("/admin/users/{uid}")
def patch_user(uid: int, request: Request, role: str | None = None, is_active: bool | None = None, user: User = Depends(admin)):
    if role and role not in ("viewer", "analyst", "admin"):
        raise HTTPException(400, "bad role")
    if uid == user.id and (is_active is False or (role and role != "admin")):
        raise HTTPException(400, "you cannot demote or disable yourself")
    with tx() as conn:
        conn.execute(text("UPDATE users SET role = COALESCE(:r, role), is_active = COALESCE(:a, is_active) WHERE id = :i"), {"r": role, "a": is_active, "i": uid})
        if is_active is False:
            conn.execute(text("UPDATE sessions SET revoked = TRUE WHERE user_id = :i"), {"i": uid})
    _audit(user, request, "user_updated", str(uid), {"role": role, "is_active": is_active})
    return {"ok": True}


@router.get("/admin/logs")
def logs(level: str | None = None, limit: int = 200, user: User = Depends(admin)):
    with tx() as conn:
        return {"events": repo.system_events(conn, min(limit, 1000), level)}


@router.get("/admin/audit")
def audit(limit: int = 200, user: User = Depends(admin)):
    with tx() as conn:
        return {"audit": repo.audit_logs(conn, min(limit, 1000))}


@router.post("/admin/strategies/{slug}/causality-check")
def causality(slug: str, pair: str, timeframe: str = "1h", user: User = Depends(admin)):
    """Re-verify on stored data that the strategy has no look-ahead (signals unchanged when future bars are added)."""
    if slug not in ALL_STRATEGIES:
        raise HTTPException(404, "unknown strategy")
    tf = Timeframe.parse(timeframe)
    with tx() as conn:
        p = repo.pair_by_symbol(conn, Pair.parse(pair).symbol)
        df = repo.load_candles(conn, p["id"], tf.value, limit=2000) if p else None
    if df is None or len(df) < 300:
        raise HTTPException(409, "not enough stored candles")
    problems = check_causality(get_strategy(slug), df[["open", "high", "low", "close", "volume"]].astype(float), tf)
    return {"ok": not problems, "problems": problems}
