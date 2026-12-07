"""Shared (multi-worker) provider rate limiting with Redis fixed-window counters."""
from __future__ import annotations

import os
import time

import redis

from ..config import get_settings
from ..core.retry import TransientError

DEFAULT_LIMITS = {"twelvedata": 8, "oanda": 100, "rss": 60, "tradingeconomics": 30, "fmp": 30,
                  "gmail_api": 60, "ollama": 60, "openai_compatible": 60, "anthropic": 30}


def limits() -> dict[str, int]:
    out = dict(DEFAULT_LIMITS)
    for k in out:
        v = os.environ.get(f"{k.upper()}_REQUESTS_PER_MINUTE")
        if v:
            out[k] = int(v)
    return out


def redis_rate_limiter():
    r = redis.Redis.from_url(get_settings().redis_url)
    lim = limits()

    def acquire(provider: str) -> None:
        cap = lim.get(provider, 60)
        for _ in range(2):
            window = int(time.time() // 60)
            key = f"mm:rl:{provider}:{window}"
            n = r.incr(key)
            if n == 1:
                r.expire(key, 75)
            if n <= cap:
                return
            time.sleep(60 - time.time() % 60 + 0.5)  # wait for the next window, then try once more
        raise TransientError(f"{provider}: local rate limit ({cap}/min) reached", retry_after=30)

    return acquire
