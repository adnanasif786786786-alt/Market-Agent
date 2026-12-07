"""Authentication (server-side sessions), RBAC, CSRF, rate limiting and security headers."""
from __future__ import annotations

import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from fastapi import Depends, HTTPException, Request
from sqlalchemy import text
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse

from ..config import get_settings
from ..core.security import new_token, token_hash, verify_password
from ..db.engine import tx

COOKIE = "mm_session"
ROLE_RANK = {"viewer": 1, "analyst": 2, "admin": 3}
UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}


@dataclass
class User:
    id: int
    email: str
    role: str
    csrf: str


def create_session(user_id: int, ip: str | None, ua: str | None) -> tuple[str, str]:
    token, csrf = new_token(), new_token(16)
    hours = get_settings().session_hours
    with tx() as conn:
        conn.execute(text("""INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at, ip, user_agent)
                             VALUES (:h, :u, :c, now() + make_interval(hours => :hrs), :ip, :ua)"""),
                     {"h": token_hash(token), "u": user_id, "c": csrf, "hrs": hours, "ip": ip, "ua": (ua or "")[:300]})
    return token, csrf


def authenticate(email: str, password: str) -> tuple[dict | None, str]:
    with tx() as conn:
        u = conn.execute(text("SELECT * FROM users WHERE lower(email) = lower(:e)"), {"e": email}).first()
        if not u:
            verify_password(password, "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA")  # equalise timing
            return None, "invalid credentials"
        u = dict(u._mapping)
        if not u["is_active"]:
            return None, "account disabled"
        if u["locked_until"] and u["locked_until"] > datetime.now(timezone.utc):
            return None, "account temporarily locked after repeated failures"
        if not verify_password(password, u["password_hash"]):
            fails = u["failed_logins"] + 1
            conn.execute(text("UPDATE users SET failed_logins = :f, locked_until = CASE WHEN :f >= 5 THEN now() + interval '15 minutes' END WHERE id = :i"),
                         {"f": fails, "i": u["id"]})
            return None, "invalid credentials"
        conn.execute(text("UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = :i"), {"i": u["id"]})
        return u, "ok"


def current_user(request: Request) -> User:
    token = request.cookies.get(COOKIE)
    if not token:
        raise HTTPException(401, "not authenticated")
    with tx() as conn:
        r = conn.execute(text("""SELECT u.id, u.email, u.role, s.csrf_token FROM sessions s JOIN users u ON u.id = s.user_id
                                 WHERE s.token_hash = :h AND NOT s.revoked AND s.expires_at > now() AND u.is_active"""),
                         {"h": token_hash(token)}).first()
        if not r:
            raise HTTPException(401, "session expired")
        conn.execute(text("UPDATE sessions SET last_seen_at = now() WHERE token_hash = :h"), {"h": token_hash(token)})
    user = User(r.id, r.email, r.role, r.csrf_token)
    if request.method in UNSAFE and request.headers.get("X-CSRF-Token") != user.csrf:
        raise HTTPException(403, "CSRF token missing or invalid")
    request.state.user_id = user.id
    return user


def require(role: str):
    def dep(user: User = Depends(current_user)) -> User:
        if ROLE_RANK[user.role] < ROLE_RANK[role]:
            raise HTTPException(403, f"{role} role required")
        return user
    return dep


def revoke(token: str | None) -> None:
    if token:
        with tx() as conn:
            conn.execute(text("UPDATE sessions SET revoked = TRUE WHERE token_hash = :h"), {"h": token_hash(token)})


def client_ip(request: Request) -> str:
    fwd = request.headers.get("X-Forwarded-For")  # set by our Nginx; first hop is the client
    return fwd.split(",")[0].strip() if fwd else (request.client.host if request.client else "unknown")


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Per-IP fixed-window limits (Redis when available, otherwise per-process memory)."""

    def __init__(self, app):
        super().__init__(app)
        self.mem: dict[str, int] = defaultdict(int)
        self.redis = None
        try:
            import redis
            self.redis = redis.Redis.from_url(get_settings().redis_url, socket_timeout=0.5)
            self.redis.ping()
        except Exception:  # noqa: BLE001
            self.redis = None

    def _hit(self, key: str) -> int:
        if self.redis is not None:
            try:
                n = self.redis.incr(key)
                if n == 1:
                    self.redis.expire(key, 70)
                return int(n)
            except Exception:  # noqa: BLE001
                pass
        if len(self.mem) > 50_000:
            self.mem.clear()
        self.mem[key] += 1
        return self.mem[key]

    async def dispatch(self, request, call_next):
        if request.url.path.startswith("/api/"):
            s = get_settings()
            login = request.url.path == "/api/auth/login"
            cap = s.login_rate_limit_per_minute if login else s.rate_limit_per_minute
            key = f"mm:api:{'login' if login else 'all'}:{client_ip(request)}:{int(time.time() // 60)}"
            if self._hit(key) > cap:
                return JSONResponse({"detail": "rate limit exceeded"}, status_code=429, headers={"Retry-After": "60"})
        return await call_next(request)


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        resp = await call_next(request)
        resp.headers.setdefault("Content-Security-Policy",
                                "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
                                "connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("X-Frame-Options", "DENY")
        resp.headers.setdefault("Referrer-Policy", "same-origin")
        resp.headers.setdefault("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
        if get_settings().cookie_secure:
            resp.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        if request.url.path.startswith("/api/"):
            resp.headers.setdefault("Cache-Control", "no-store")
        return resp


def session_expiry() -> datetime:
    return datetime.now(timezone.utc) + timedelta(hours=get_settings().session_hours)
