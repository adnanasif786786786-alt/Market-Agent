"""FastAPI application: API routers, dashboard static files, health probes and the scheduler watchdog."""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text

from ..config import get_settings
from ..core.alerts import make_key
from ..core.security import hash_password
from ..db import repo
from ..db.engine import tx
from ..logging_setup import setup_logging
from .routers import actions, auth, data
from .security import RateLimitMiddleware, SecurityHeadersMiddleware

log = logging.getLogger("marketmind.api")
STATIC = Path(__file__).resolve().parents[1] / "web" / "static"


def bootstrap_admin() -> None:
    s = get_settings()
    with tx() as conn:
        n = conn.execute(text("SELECT count(*) FROM users")).scalar()
        if n == 0:
            if not (s.admin_email and s.admin_initial_password):
                log.warning("No users exist. Set ADMIN_EMAIL and ADMIN_INITIAL_PASSWORD to create the first administrator.")
                return
            conn.execute(text("INSERT INTO users(email, password_hash, role) VALUES (:e, :h, 'admin')"),
                         {"e": s.admin_email.lower(), "h": hash_password(s.admin_initial_password)})
            repo.audit(conn, None, "bootstrap_admin_created", s.admin_email)
            log.info("Initial administrator created; change the password after first login.")


async def watchdog() -> None:
    """Runs in the API process so that a dead worker/scheduler is still reported."""
    from ..agents.notify import candidate, notify
    alerted = False
    while True:
        await asyncio.sleep(60)
        try:
            with tx() as conn:
                hb = {h["agent"]: h for h in repo.heartbeats(conn)}
                rule = next((r for r in repo.alert_rules(conn) if r["category"] == "server_failure"), None)
            limit_min = ((rule or {}).get("threshold") or {}).get("heartbeat_timeout_minutes", 10)
            sched = hb.get("scheduler")
            age = sched["age_seconds"] if sched else None
            now = datetime.now(timezone.utc)
            if sched is not None and age > limit_min * 60 and not alerted:
                await asyncio.to_thread(notify, candidate(
                    "server_failure", make_key("scheduler_down", now.isoformat()[:13]), "Scheduler/worker stopped",
                    [("Last scheduler heartbeat", f"{int(age // 60)} minutes ago"), ("Threshold", f"{limit_min} minutes")],
                    "Background monitoring is not running. Check the worker and beat containers (docker compose ps / logs).", "/#/system"))
                alerted = True
            elif sched is not None and age <= limit_min * 60 and alerted:
                await asyncio.to_thread(notify, candidate("system_recovery", make_key("scheduler_up", now.isoformat()[:16]),
                                                          "Scheduler/worker recovered", [("Heartbeat age", f"{int(age)} s")]))
                alerted = False
        except Exception:  # noqa: BLE001 - the watchdog must never die
            log.exception("watchdog iteration failed")


@asynccontextmanager
async def lifespan(app: FastAPI):
    setup_logging(get_settings().log_level)
    try:
        bootstrap_admin()
    except Exception:  # noqa: BLE001
        log.exception("bootstrap failed (is the database migrated? run: alembic upgrade head)")
    task = asyncio.create_task(watchdog())
    yield
    task.cancel()


app = FastAPI(title="MarketMind AI", version="1.0.0", lifespan=lifespan, docs_url="/api/docs", redoc_url=None, openapi_url="/api/openapi.json")
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(RateLimitMiddleware)
app.include_router(auth.router)
app.include_router(data.router)
app.include_router(actions.router)


@app.get("/health", include_in_schema=False)
def health():
    return {"status": "alive"}


@app.get("/ready", include_in_schema=False)
def ready():
    checks = {}
    try:
        with tx() as conn:
            checks["database"] = conn.execute(text("SELECT 1")).scalar() == 1
    except Exception as e:  # noqa: BLE001
        checks["database"] = f"error: {type(e).__name__}"
    try:
        import redis
        checks["redis"] = bool(redis.Redis.from_url(get_settings().redis_url, socket_timeout=2).ping())
    except Exception as e:  # noqa: BLE001
        checks["redis"] = f"error: {type(e).__name__}"
    ok = all(v is True for v in checks.values())
    return JSONResponse({"ready": ok, **checks}, status_code=200 if ok else 503)


app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(STATIC / "index.html")
