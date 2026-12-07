"""Provider interfaces and the shared HTTP helper.

RESEARCH-ONLY: market-data providers expose read methods only (candles, quotes). There is deliberately no
order, trade or position method anywhere in this package.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field
from datetime import datetime
from typing import Callable

import pandas as pd
import requests

from ..core.retry import TransientError, retry_call
from ..core.security import redact
from ..core.timeframes import Timeframe

USER_AGENT = "MarketMindAI/1.0 (+research-only)"


class ProviderError(Exception):
    """Non-retryable provider error (bad key, unsupported request, malformed response)."""


class NotConfigured(ProviderError):
    """Raised when a required credential is missing. Message says exactly what to set."""


@dataclass
class ProviderCapabilities:
    timeframes: list[str]
    bid_ask: bool
    volume: str                 # none | tick | real
    price_mode: str             # realtime | delayed | unknown
    delay_minutes: int | None = None
    max_candles_per_request: int = 5000
    notes: list[str] = field(default_factory=list)

    def supports(self, tf: Timeframe) -> bool:
        return tf.value in self.timeframes

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class CandleBatch:
    pair: str
    timeframe: Timeframe
    df: pd.DataFrame            # columns ts, open, high, low, close, volume (ts UTC-aware or naive in source_tz)
    provider: str
    price_type: str = "mid"     # mid | bid | ask
    source_tz: str = "UTC"
    volume_type: str = "none"


@dataclass
class ProviderQuote:
    pair: str
    ts: datetime
    provider: str
    bid: float | None = None
    ask: float | None = None
    last: float | None = None
    price_mode: str = "unknown"

    @property
    def mid(self) -> float | None:
        if self.bid is not None and self.ask is not None:
            return (self.bid + self.ask) / 2
        return self.last


RateLimiter = Callable[[str], None]  # called with provider name before each request; may sleep or raise TransientError


class MarketDataProvider(ABC):
    name: str
    capabilities: ProviderCapabilities

    @abstractmethod
    def get_candles(self, pair: str, timeframe: Timeframe, start: datetime, end: datetime) -> CandleBatch: ...

    @abstractmethod
    def get_quotes(self, pairs: list[str]) -> list[ProviderQuote]: ...


class HttpClient:
    def __init__(self, provider: str, limiter: RateLimiter | None = None, timeout: float = 20.0,
                 session: requests.Session | None = None):
        self.provider, self.limiter, self.timeout = provider, limiter, timeout
        self.session = session or requests.Session()
        self.session.headers["User-Agent"] = USER_AGENT

    def get(self, url: str, params: dict | None = None, headers: dict | None = None, raw: bool = False):
        def once():
            if self.limiter:
                self.limiter(self.provider)
            try:
                r = self.session.get(url, params=params, headers=headers, timeout=self.timeout)
            except (requests.ConnectionError, requests.Timeout) as e:
                raise TransientError(f"{self.provider}: network error {type(e).__name__}") from e
            return self._check(r, raw)
        return retry_call(once, retries=3, base=2.0)

    def post(self, url: str, json: dict | None = None, data: dict | None = None, headers: dict | None = None):
        def once():
            if self.limiter:
                self.limiter(self.provider)
            try:
                r = self.session.post(url, json=json, data=data, headers=headers, timeout=max(self.timeout, 60))
            except (requests.ConnectionError, requests.Timeout) as e:
                raise TransientError(f"{self.provider}: network error {type(e).__name__}") from e
            return self._check(r, False)
        return retry_call(once, retries=2, base=2.0)

    def _check(self, r: requests.Response, raw: bool):
        if r.status_code == 429:
            ra = r.headers.get("Retry-After")
            raise TransientError(f"{self.provider}: rate limited (429)", float(ra) if ra and ra.isdigit() else None)
        if r.status_code >= 500:
            raise TransientError(f"{self.provider}: server error {r.status_code}")
        if r.status_code in (401, 403):
            raise ProviderError(f"{self.provider}: authentication failed ({r.status_code}) — check the API key")
        if r.status_code >= 400:
            raise ProviderError(redact(f"{self.provider}: HTTP {r.status_code}: {r.text[:300]}"))
        if raw:
            return r.content
        try:
            return r.json()
        except ValueError as e:
            raise ProviderError(f"{self.provider}: non-JSON response") from e
