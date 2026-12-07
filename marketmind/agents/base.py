"""Agent base: structured input/output (Pydantic) + heartbeat + structured logging."""
from __future__ import annotations

import logging
import time
from typing import Generic, TypeVar

from pydantic import BaseModel

from ..db import repo
from ..db.engine import tx

I = TypeVar("I", bound=BaseModel)
O = TypeVar("O", bound=BaseModel)


class AgentOutput(BaseModel):
    agent: str
    ok: bool = True
    warnings: list[str] = []
    errors: list[str] = []
    duration_ms: int = 0


class Agent(Generic[I, O]):
    name: str = "agent"

    def __init__(self):
        self.log = logging.getLogger(f"marketmind.agents.{self.name}")

    def run(self, inp: I) -> O:
        t0 = time.monotonic()
        out = self._run(inp)
        out.duration_ms = int((time.monotonic() - t0) * 1000)
        status = "ok" if out.ok and not out.errors else ("degraded" if out.ok else "error")
        with tx() as conn:
            repo.heartbeat(conn, self.name, status, {"warnings": out.warnings[:10], "errors": out.errors[:10],
                                                      "duration_ms": out.duration_ms})
        self.log.info("agent run finished", extra={"agent": self.name})
        return out

    def _run(self, inp: I) -> O:  # pragma: no cover - interface
        raise NotImplementedError
