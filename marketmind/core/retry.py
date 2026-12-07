"""Retry with exponential backoff + jitter, and a simple circuit breaker."""
from __future__ import annotations

import random
import time
from dataclasses import dataclass, field
from typing import Callable, TypeVar

T = TypeVar("T")


class TransientError(Exception):
    """Errors worth retrying (timeouts, 5xx, 429)."""

    def __init__(self, msg: str, retry_after: float | None = None):
        super().__init__(msg)
        self.retry_after = retry_after


class CircuitOpen(Exception):
    pass


def retry_call(fn: Callable[[], T], retries: int = 4, base: float = 1.0, cap: float = 60.0,
               sleep: Callable[[float], None] = time.sleep, rng: random.Random | None = None) -> T:
    rng = rng or random.Random()
    attempt = 0
    while True:
        try:
            return fn()
        except TransientError as e:
            attempt += 1
            if attempt > retries:
                raise
            delay = e.retry_after if e.retry_after else min(cap, base * 2 ** (attempt - 1)) * (0.5 + rng.random() / 2)
            sleep(delay)


@dataclass
class CircuitBreaker:
    failure_threshold: int = 3
    reset_after: float = 300.0
    failures: int = 0
    opened_at: float | None = None
    clock: Callable[[], float] = field(default=time.monotonic, repr=False)

    @property
    def state(self) -> str:
        if self.opened_at is None:
            return "closed"
        if self.clock() - self.opened_at >= self.reset_after:
            return "half_open"
        return "open"

    def call(self, fn: Callable[[], T]) -> T:
        if self.state == "open":
            raise CircuitOpen("provider temporarily disabled after repeated failures")
        try:
            out = fn()
        except Exception:
            self.failures += 1
            if self.failures >= self.failure_threshold:
                self.opened_at = self.clock()
            raise
        self.failures, self.opened_at = 0, None
        return out
