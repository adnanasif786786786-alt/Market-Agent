"""Database engine (SQLAlchemy Core with explicit SQL — the schema lives in migrations/sql)."""
from __future__ import annotations

from contextlib import contextmanager
from functools import lru_cache
from typing import Iterator

from sqlalchemy import create_engine
from sqlalchemy.engine import Connection, Engine

from ..config import get_settings


@lru_cache
def get_engine() -> Engine:
    s = get_settings()
    return create_engine(s.database_url, pool_pre_ping=True, pool_size=5, max_overflow=10, pool_recycle=1800, future=True)


@contextmanager
def tx() -> Iterator[Connection]:
    """Transaction: commits on success, rolls back on error."""
    with get_engine().begin() as conn:
        yield conn


@contextmanager
def connect() -> Iterator[Connection]:
    """Plain connection (caller manages commits) — used for session-level advisory locks."""
    with get_engine().connect() as conn:
        yield conn
