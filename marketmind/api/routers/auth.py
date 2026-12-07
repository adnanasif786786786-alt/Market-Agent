from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import text

from ...config import get_settings
from ...core.security import hash_password, verify_password
from ...db import repo
from ...db.engine import tx
from ..security import COOKIE, User, authenticate, client_ip, create_session, current_user, revoke

router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=256)


class PasswordIn(BaseModel):
    current: str = Field(max_length=256)
    new: str = Field(min_length=12, max_length=256)


@router.post("/login")
def login(body: LoginIn, request: Request, response: Response):
    user, msg = authenticate(body.email, body.password)
    ip = client_ip(request)
    with tx() as conn:
        repo.audit(conn, user["id"] if user else None, "login" if user else "login_failed", body.email, {"reason": msg} if not user else {}, ip)
    if not user:
        raise HTTPException(401, msg)
    token, csrf = create_session(user["id"], ip, request.headers.get("user-agent"))
    s = get_settings()
    response.set_cookie(COOKIE, token, httponly=True, secure=s.cookie_secure, samesite="strict", max_age=s.session_hours * 3600, path="/")
    return {"id": user["id"], "email": user["email"], "role": user["role"], "csrf": csrf}


@router.post("/logout")
def logout(request: Request, response: Response, user: User = Depends(current_user)):
    revoke(request.cookies.get(COOKIE))
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


@router.get("/me")
def me(user: User = Depends(current_user)):
    return {"id": user.id, "email": user.email, "role": user.role, "csrf": user.csrf}


@router.post("/change-password")
def change_password(body: PasswordIn, request: Request, user: User = Depends(current_user)):
    with tx() as conn:
        h = conn.execute(text("SELECT password_hash FROM users WHERE id = :i"), {"i": user.id}).scalar()
        if not verify_password(body.current, h):
            raise HTTPException(400, "current password is incorrect")
        try:
            new_hash = hash_password(body.new)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        conn.execute(text("UPDATE users SET password_hash = :h WHERE id = :i"), {"h": new_hash, "i": user.id})
        conn.execute(text("UPDATE sessions SET revoked = TRUE WHERE user_id = :i"), {"i": user.id})
        repo.audit(conn, user.id, "password_changed", user.email, ip=client_ip(request))
    return {"ok": True, "note": "All sessions were signed out; please log in again."}
