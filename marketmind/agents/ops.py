"""Report Generation Agent (#9), System Health Agent (#11) and the virtual-portfolio marker."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import requests
from pydantic import BaseModel
from sqlalchemy import text

from ..config import get_settings
from ..core.alerts import AlertCandidate, make_key
from ..core.candles import freshness
from ..core.portfolio import ConversionUnavailable, convert
from ..core.reports import movement_rows, render_report
from ..core.sessions import is_market_open
from ..core.timeframes import Pair, Timeframe
from ..db import repo
from ..db.engine import tx
from .base import Agent, AgentOutput
from .notify import candidate, notify

HEARTBEAT_AGENTS = {"market_data": 15, "research_scan": 45, "news_intelligence": 20, "system_health": 10, "signal_scan": 30}


# ------------------------------------------------------------------ Report Generation Agent
class ReportInput(BaseModel):
    kind: str = "daily"   # daily | weekly
    force: bool = False   # generate even if not yet due / already generated
    send: bool = True


class ReportOutput(AgentOutput):
    report_id: int | None = None
    generated: bool = False
    reason: str = ""


class ReportGenerationAgent(Agent[ReportInput, ReportOutput]):
    name = "report_generation"

    def _run(self, inp: ReportInput) -> ReportOutput:
        out = ReportOutput(agent=self.name)
        now = datetime.now(timezone.utc)
        with tx() as conn:
            rule = next((r for r in repo.alert_rules(conn) if r["category"] == f"{inp.kind}_report"), None)
        thr = (rule or {}).get("threshold") or {}
        hour = int(thr.get("hour_utc", 21))
        if inp.kind == "weekly":
            wd = int(thr.get("weekday", 4))
            if not inp.force and (now.weekday() != wd or now.hour < hour):
                out.reason = "not due"
                return out
            start = (now - timedelta(days=7)).replace(hour=hour, minute=0, second=0, microsecond=0)
        else:
            if not inp.force and (now.hour < hour or now.weekday() >= 5):
                out.reason = "not due"
                return out
            start = (now - timedelta(days=1)).replace(hour=hour, minute=0, second=0, microsecond=0)
        payload = self.build(start, now, inp.kind)
        subject, html, text_ = render_report(inp.kind, f"{start:%Y-%m-%d %H:%M} → {now:%Y-%m-%d %H:%M} UTC", payload)
        with tx() as conn:
            rid = repo.save_report(conn, inp.kind, start, now, subject, payload, html)
        if rid is None and not inp.force:
            out.reason = "already generated for this period"
            return out
        out.report_id, out.generated = rid, True
        if inp.send:
            notify(AlertCandidate(f"{inp.kind}_report", make_key(inp.kind, start.date(), "forced" if inp.force else ""), subject, html, text_).to_dict())
        return out

    @staticmethod
    def build(start: datetime, end: datetime, kind: str) -> dict:
        with tx() as conn:
            pairs = repo.pairs(conn)
            frames, meta, pips = {}, {}, {}
            for p in pairs:
                df = repo.load_candles(conn, p["id"], "1h", since=start, until=end)
                frames[p["symbol"]] = df if len(df) else None
                pips[p["symbol"]] = p["pip_size"]
                last = df.index[-1].to_pydatetime() if len(df) else None
                meta[p["symbol"]] = {"provider": df["provider"].iloc[-1] if len(df) else "none",
                                     "freshness": freshness(last, Timeframe.H1, end)["status"]}
            gbp_usd = [n for n in repo.news(conn, hours=int((end - start).total_seconds() // 3600) + 1, limit=60, min_relevance=0.4)
                       if {"GBP", "USD"} & set(n["currencies"])][:10]
            intl = [n for n in repo.news(conn, hours=int((end - start).total_seconds() // 3600) + 1, limit=60, min_relevance=0.4)
                    if not ({"GBP", "USD"} & set(n["currencies"]))][:8]
            evs = repo.events(conn, start, end + timedelta(days=1 if kind == "daily" else 7), 2)
            scan = repo.latest_scan(conn)
            perf = repo.performance_summary(conn)
            cov = repo.candle_coverage(conn)
            providers = repo.provider_statuses(conn)
            sig_rows = repo.current_signals(conn)
        signals = sorted(({"pair": r["pair"], "timeframe": r["timeframe"], "classification": r["classification"],
                           "confidence": round(r["confidence"]), "detected_at": r["detected_at"].strftime("%Y-%m-%d %H:%M"),
                           "main_reason": r["main_reason"]} for r in sig_rows if r["classification"] in ("BUY", "SELL")),
                         key=lambda r: -r["confidence"])
        research = [{**s["payload"], "score": round(s["score"], 3)} for s in scan if s["qualifies"]][:5]
        perf_rows = sorted(({"strategy": x["strategy"], "pair": x["pair"], "timeframe": x["timeframe"], **{k: (x["m"] or {}).get(k) for k in
                            ("total_trades", "win_rate", "profit_factor", "max_drawdown_pct")}} for x in perf if (x["m"] or {}).get("total_trades")),
                           key=lambda r: -(r["profit_factor"] or 0))[:10]
        unc = ["Rankings and readings describe current conditions; they are not forecasts."]
        conflicts = [s["pair"] for s in scan if (s["payload"].get("mtf") or {}).get("conflicts")]
        if conflicts:
            unc.append(f"Timeframe conflicts present for: {', '.join(conflicts[:8])}.")
        hi = [e for e in evs if e["importance"] == 3 and e["scheduled_at"] > end]
        if hi:
            unc.append(f"{len(hi)} high-impact events scheduled ahead — expect wider spreads and gap risk.")
        stale = [k for k, v in meta.items() if v["freshness"] in ("stale", "no_data")]
        avail = [f"{c['symbol']} {c['timeframe']}: {c['bars']} bars, {c['first_ts']:%Y-%m-%d} → {c['last_ts']:%Y-%m-%d %H:%M} ({c['provider']})"
                 for c in cov if c["timeframe"] in ("1h", "1d")][:28]
        if stale:
            avail.insert(0, f"Stale or missing 1h data: {', '.join(stale)}")
        for pr in providers:
            if pr["consecutive_failures"]:
                avail.insert(0, f"Provider {pr['provider']} has {pr['consecutive_failures']} consecutive failures: {pr['last_error']}")
        ser = lambda d: {k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in d.items()}  # noqa: E731
        return {
            "movements": movement_rows({k: v for k, v in frames.items() if v is not None}, pips, meta),
            "gbp_usd_news": [ser(n) for n in gbp_usd], "intl_news": [ser(n) for n in intl],
            "events": [{**ser(e), "importance_label": {1: "low", 2: "medium", 3: "high"}[e["importance"]]} for e in evs],
            "research": research, "strategy_perf": perf_rows, "uncertainty": unc, "data_availability": avail or ["No stored market data yet."],
            "signals": signals, "signals_wait": sum(r["classification"] == "WAIT" for r in sig_rows),
        }


# ------------------------------------------------------------------ System Health Agent
class HealthInput(BaseModel):
    send_alerts: bool = True


class HealthOutput(AgentOutput):
    status: str = "ok"
    components: dict = {}


def data_reliability(conn, now: datetime) -> dict:
    """Is market data arriving for the enabled pairs? 'unreliable' = market open and too many pairs stale or missing."""
    tf = Timeframe.parse(repo.get_setting(conn, "primary_timeframe", "1h"))
    rows = repo.last_candle_per_pair(conn, tf.value)
    rule = next((r for r in repo.alert_rules(conn) if r["category"] == "data_feed_failure"), None)
    frac = float(((rule or {}).get("threshold") or {}).get("stale_pairs_fraction", 0.5))
    stale = sorted(r["symbol"] for r in rows if freshness(r["last_ts"], tf, now)["status"] in ("stale", "no_data"))
    had_data = any(r["last_ts"] is not None for r in rows)
    market_open = is_market_open(now)
    if rows and had_data and market_open and len(stale) / len(rows) >= frac:
        state = "unreliable"
    else:
        state = "no_data_yet" if rows and not had_data else "ok"
    return {"state": state, "timeframe": tf.value, "pairs": len(rows), "stale_pairs": stale, "market_open": market_open,
            "threshold_fraction": frac}


def health_snapshot() -> dict:
    now = datetime.now(timezone.utc)
    with tx() as conn:
        reliability = data_reliability(conn, now)
        hb = repo.heartbeats(conn)
        prov = repo.provider_statuses(conn)
        jobs = repo.job_schedules(conn)
        failed = repo.system_events(conn, 20, "ERROR")
        paused = bool(repo.get_setting(conn, "analysis_paused", False))
        db_ok = conn.execute(text("SELECT 1")).scalar() == 1
    comps = {"database": "ok" if db_ok else "error", "analysis_paused": paused}
    stale_agents = []
    for h in hb:
        limit = HEARTBEAT_AGENTS.get(h["agent"])
        if limit and h["age_seconds"] > limit * 60 and not (paused and h["agent"] != "system_health"):
            stale_agents.append(f"{h['agent']} (last seen {int(h['age_seconds'] // 60)} min ago)")
    overdue = [j["name"] for j in jobs if j["enabled"] and j["next_run_at"] < now - timedelta(minutes=10) and not (paused and j["is_analysis"])]
    comps.update({"agents": [{k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in h.items()} for h in hb],
                  "stale_agents": stale_agents, "overdue_jobs": overdue,
                  "providers": [{k: (v.isoformat() if isinstance(v, datetime) else v) for k, v in p.items()} for p in prov],
                  "recent_errors": [{"ts": e["ts"].isoformat(), "component": e["component"], "message": e["message"]} for e in failed]})
    degraded = stale_agents or overdue or any(p["consecutive_failures"] >= 3 for p in prov)
    comps["data_reliability"] = reliability
    comps["monitoring_status"] = "degraded" if degraded else "ok"            # agents / jobs / providers
    comps["status"] = "degraded" if degraded or reliability["state"] == "unreliable" else "ok"
    return comps


class SystemHealthAgent(Agent[HealthInput, HealthOutput]):
    name = "system_health"

    def _run(self, inp: HealthInput) -> HealthOutput:
        snap = health_snapshot()
        out = HealthOutput(agent=self.name, status=snap["status"], components=snap)
        rel = snap["data_reliability"]
        rel_state = "unreliable" if rel["state"] == "unreliable" else "ok"
        with tx() as conn:
            was = repo.get_setting(conn, "health_state", "ok")
            repo.set_setting(conn, "health_state", snap["monitoring_status"])
            was_rel = repo.get_setting(conn, "data_reliability_state", "ok")
            repo.set_setting(conn, "data_reliability_state", rel_state)
        if inp.send_alerts:
            now = datetime.now(timezone.utc)
            if rel_state == "unreliable" and was_rel != "unreliable":
                notify(candidate("data_feed_failure", make_key("unreliable", now.isoformat()[:13]), "Market data unreliable — research signals on hold", [
                    ("Stale or missing pairs", f"{len(rel['stale_pairs'])} of {rel['pairs']} ({rel['timeframe']}): {', '.join(rel['stale_pairs'])}"),
                    ("Alert threshold", f"{rel['threshold_fraction']:.0%} of enabled pairs"), ("Market", "open")],
                    "The latest closed candles are older than expected while the market is open. No BUY or SELL research label is "
                    "assigned on stale data; affected pairs are shown as WAIT until fresh data arrives. Check the Data Providers page.",
                    "/#/providers"))
            elif rel_state == "ok" and was_rel == "unreliable":
                notify(candidate("system_recovery", make_key("data_ok", now.isoformat()[:16]), "Market data reliable again",
                                 [("Stale pairs now", str(len(rel["stale_pairs"]))), ("Timeframe", rel["timeframe"])]))
            if snap["monitoring_status"] == "degraded" and was != "degraded":
                notify(candidate("server_failure", make_key("degraded", now.isoformat()[:13]), "Monitoring degraded", [
                    ("Stale agents", ", ".join(snap["stale_agents"]) or "none"), ("Overdue jobs", ", ".join(snap["overdue_jobs"]) or "none"),
                    ("Providers failing", ", ".join(p["provider"] for p in snap["providers"] if p["consecutive_failures"] >= 3) or "none")],
                    "Some monitoring is not running as scheduled. Check the System Monitoring page and worker logs.", "/#/system"))
            elif snap["monitoring_status"] == "ok" and was == "degraded":
                notify(candidate("system_recovery", make_key("recovered", now.isoformat()[:16]), "Monitoring recovered",
                                 [("Status", "All agents and jobs reporting on schedule")]))
        s = get_settings()
        if s.healthcheck_ping_url:  # external dead-man's switch: alerts you if this ping STOPS arriving
            try:
                requests.get(s.healthcheck_ping_url + ("" if snap["status"] == "ok" else "/fail"), timeout=10)
            except requests.RequestException as e:
                out.warnings.append(f"healthcheck ping failed: {type(e).__name__}")
        return out


# ------------------------------------------------------------------ Virtual portfolio marker
def mark_paper_portfolio() -> dict:
    """Check virtual stops/targets against current quotes and record virtual equity. Simulated funds only."""
    now = datetime.now(timezone.utc)
    with tx() as conn:
        acct = repo.paper_account(conn)
        qs = {q["symbol"]: q for q in repo.quotes(conn) if q.get("quote_ts")}
        mids = {k: (q["last"] if q["bid"] is None else (q["bid"] + q["ask"]) / 2) for k, q in qs.items()}
        closed, unreal, missing = 0, 0.0, []
        for pos in [p for p in repo.paper_positions(conn, acct["id"]) if p["status"] == "open"]:
            q = qs.get(pos["pair"])
            if not q:
                missing.append(pos["pair"])
                continue
            bid, ask = bid_ask(q)
            px = bid if pos["direction"] == "long" else ask
            sign = 1 if pos["direction"] == "long" else -1
            pnl_q = sign * (px - pos["entry_price"]) * pos["units"]
            try:
                pnl = convert(pnl_q, Pair.parse(pos["pair"]).quote, acct["base_currency"], mids)
            except ConversionUnavailable:
                missing.append(pos["pair"])
                continue
            hit_stop = pos["stop"] is not None and ((sign > 0 and px <= pos["stop"]) or (sign < 0 and px >= pos["stop"]))
            hit_tgt = pos["target"] is not None and ((sign > 0 and px >= pos["target"]) or (sign < 0 and px <= pos["target"]))
            if hit_stop or hit_tgt:
                reason = "virtual_stop" if hit_stop else "virtual_target"
                conn.execute(text("""UPDATE paper_positions SET status='closed', exit_price=:px, closed_at=now(), exit_reason=:r, pnl=:pnl
                                     WHERE id=:id AND status='open'"""), {"px": px, "r": reason, "pnl": round(pnl, 2), "id": pos["id"]})
                conn.execute(text("""INSERT INTO paper_transactions(account_id, type, position_id, details) VALUES (:a, 'close', :p, CAST(:d AS jsonb))"""),
                             {"a": acct["id"], "p": pos["id"], "d": repo.J({"price": px, "reason": reason, "pnl": round(pnl, 2)})})
                closed += 1
            else:
                unreal += pnl
        realized = conn.execute(text("SELECT COALESCE(sum(pnl),0) FROM paper_positions WHERE account_id=:a AND status='closed'"), {"a": acct["id"]}).scalar()
        equity = acct["starting_balance"] + float(realized) + unreal
        conn.execute(text("INSERT INTO paper_equity(account_id, ts, equity) VALUES (:a, :ts, :e) ON CONFLICT DO NOTHING"),
                     {"a": acct["id"], "ts": now.replace(second=0, microsecond=0), "e": round(equity, 2)})
    return {"closed": closed, "equity": round(equity, 2), "valuation_missing_for": missing}


def bid_ask(q: dict) -> tuple[float, float]:
    """Provider bid/ask when available; otherwise last price ± half the configured spread assumption (flagged)."""
    if q.get("bid") is not None and q.get("ask") is not None:
        return q["bid"], q["ask"]
    half = q["spread_pips_assumption"] * q["pip_size"] / 2
    return q["last"] - half, q["last"] + half
