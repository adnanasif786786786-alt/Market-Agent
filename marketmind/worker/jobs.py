"""Job registry, DB-driven dispatcher and the locked job runner."""
from __future__ import annotations

import logging
import traceback

from sqlalchemy import text

from ..agents.intel import CalendarInput, EconomicCalendarAgent, NewsInput, NewsIntelligenceAgent
from ..agents.market import MarketDataAgent, MarketInput
from ..agents.ops import HealthInput, ReportGenerationAgent, ReportInput, SystemHealthAgent, mark_paper_portfolio
from ..agents.research import BacktestInput, BacktestingAgent, ResearchScan, ScanInput, strategy_validation
from ..agents.signals import SignalScanAgent, SignalScanInput
from ..core.alerts import volatility_spike, make_key
from ..core.security import redact
from ..db import repo
from ..db.engine import connect, tx
from . import sql
from .celery_app import celery

log = logging.getLogger("marketmind.jobs")


def _volatility_watch() -> dict:
    from ..agents.notify import candidate, notify
    with tx() as conn:
        rule = next((r for r in repo.alert_rules(conn) if r["category"] == "volatility"), None)
        thr = (rule or {}).get("threshold") or {}
        tf = thr.get("timeframe", "15m")
        cands = []
        for p in repo.pairs(conn):
            df = repo.load_candles(conn, p["id"], tf, limit=60)
            if len(df) < 20:
                continue
            spike = volatility_spike(df[["open", "high", "low", "close", "volume"]].astype(float), float(thr.get("range_atr_multiple", 2.5)))
            if spike:
                cands.append(candidate("volatility", make_key("vol", p["symbol"], spike["bar"]), f"Volatility spike: {p['symbol']} ({tf})", [
                    ("Bar (UTC)", spike["bar"]), ("Range", f"{spike['range'] / p['pip_size']:.1f} pips"),
                    ("ATR(14) before bar", f"{spike['atr'] / p['pip_size']:.1f} pips"), ("Range / ATR", str(spike["ratio"])),
                    ("Direction of bar", spike["direction"]), ("Data provider", df["provider"].iloc[-1])],
                    "Observed fact from closed candles. Large ranges often coincide with news; check the News page.", "/#/market"))
    if cands:
        notify(*cands)
    return {"spikes": len(cands)}


def _housekeeping() -> dict:
    with tx() as conn:
        repo.prune(conn)
    return {"pruned": True}


JOB_FUNCS = {
    "marketmind.jobs.market_quotes": lambda: MarketDataAgent().run(MarketInput(mode="quotes")),
    "marketmind.jobs.market_candles": lambda: MarketDataAgent().run(MarketInput(mode="candles")),
    "marketmind.jobs.history_backfill": lambda: MarketDataAgent().run(MarketInput(mode="backfill", max_requests=60)),
    "marketmind.jobs.news": lambda: NewsIntelligenceAgent().run(NewsInput()),
    "marketmind.jobs.calendar": lambda: EconomicCalendarAgent().run(CalendarInput()),
    "marketmind.jobs.research_scan": lambda: ResearchScan().run(ScanInput()),
    "marketmind.jobs.signal_scan": lambda: SignalScanAgent().run(SignalScanInput()),
    "marketmind.jobs.volatility_watch": _volatility_watch,
    "marketmind.jobs.strategy_validation": strategy_validation,
    "marketmind.jobs.paper_portfolio": mark_paper_portfolio,
    "marketmind.jobs.reports": lambda: [ReportGenerationAgent().run(ReportInput(kind=k)) for k in ("daily", "weekly")],
    "marketmind.jobs.system_health": lambda: SystemHealthAgent().run(HealthInput()),
    "marketmind.jobs.housekeeping": _housekeeping,
}


def _summary(result) -> tuple[str, dict]:
    items = result if isinstance(result, list) else [result]
    details, status = [], "ok"
    for r in items:
        if hasattr(r, "model_dump"):
            d = r.model_dump()
            if not d.get("ok", True):
                status = "failed"
            elif d.get("errors") and status == "ok":
                status = "partial"
            details.append(d)
        else:
            details.append(r)
    return status, {"results": details}


@celery.task(name="marketmind.dispatch_due_jobs")
def dispatch_due_jobs() -> list[str]:
    with tx() as conn:
        due = conn.execute(text(sql.CLAIM_DUE_JOBS)).all()
        repo.heartbeat(conn, "scheduler", "ok", {"dispatched": [r.name for r in due]})
    for r in due:
        run_job.apply_async(args=[r.name, r.task], queue="celery")
    return [r.name for r in due]


@celery.task(name="marketmind.run_job", bind=True)
def run_job(self, name: str, task: str) -> dict:
    func = JOB_FUNCS.get(task)
    if func is None:
        with tx() as conn:
            repo.system_event(conn, "ERROR", "scheduler", f"unknown task {task} for job {name}")
        return {"status": "failed"}
    with connect() as lockconn:
        got = lockconn.execute(text(sql.TRY_JOB_LOCK), {"name": name}).scalar()
        lockconn.commit()
        if not got:
            with tx() as conn:
                conn.execute(text("INSERT INTO job_runs(job_name, task_id, status, finished_at) VALUES (:n, :t, 'skipped_overlap', now())"),
                             {"n": name, "t": self.request.id})
            return {"status": "skipped_overlap"}
        try:
            with tx() as conn:
                run_id = conn.execute(text("INSERT INTO job_runs(job_name, task_id, status) VALUES (:n, :t, 'running') RETURNING id"),
                                      {"n": name, "t": self.request.id}).scalar()
            status, details, err = "failed", {}, None
            try:
                status, details = _summary(func())
            except Exception as e:  # noqa: BLE001 - recorded, surfaced on the dashboard and via health alerts
                err = redact(f"{type(e).__name__}: {e}\n{traceback.format_exc()[-1500:]}")
                log.exception("job failed", extra={"job": name})
            with tx() as conn:
                conn.execute(text("UPDATE job_runs SET status=:s, finished_at=now(), error=:e, details=CAST(:d AS jsonb) WHERE id=:i"),
                             {"s": status, "e": err, "d": repo.J(details, default=str), "i": run_id})
                conn.execute(text("UPDATE job_schedules SET last_status=:s, last_finished_at=now() WHERE name=:n"), {"s": status, "n": name})
                if err:
                    repo.system_event(conn, "ERROR", f"job:{name}", err.splitlines()[0])
            return {"status": status}
        finally:
            lockconn.execute(text(sql.RELEASE_JOB_LOCK), {"name": name})
            lockconn.commit()


@celery.task(name="marketmind.run_backtest")
def run_backtest_task(run_id: int) -> dict:
    return BacktestingAgent().run(BacktestInput(run_id=run_id)).model_dump()


@celery.task(name="marketmind.generate_report")
def generate_report_task(kind: str, send: bool = True) -> dict:
    return ReportGenerationAgent().run(ReportInput(kind=kind, force=True, send=send)).model_dump()


@celery.task(name="marketmind.run_now")
def run_now(name: str) -> dict:
    """Manual trigger from the dashboard: same lock, same bookkeeping."""
    with tx() as conn:
        row = conn.execute(text("SELECT task FROM job_schedules WHERE name=:n"), {"n": name}).first()
    if not row:
        return {"status": "unknown job"}
    return run_job(name, row.task)
