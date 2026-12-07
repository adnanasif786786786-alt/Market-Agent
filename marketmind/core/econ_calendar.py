"""Economic calendar model, value parsing, dedup keys and alert windows."""
from __future__ import annotations

import hashlib
import re
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone

COUNTRY_CURRENCY = {
    "united states": "USD", "us": "USD", "usa": "USD", "euro area": "EUR", "eurozone": "EUR", "european union": "EUR",
    "germany": "EUR", "france": "EUR", "italy": "EUR", "spain": "EUR", "netherlands": "EUR", "united kingdom": "GBP",
    "uk": "GBP", "japan": "JPY", "switzerland": "CHF", "canada": "CAD", "australia": "AUD", "new zealand": "NZD",
}
IMPORTANCE_LABEL = {1: "low", 2: "medium", 3: "high"}
_MULT = {"K": 1e3, "M": 1e6, "B": 1e9, "T": 1e12}


@dataclass
class EconEvent:
    source: str
    source_event_id: str | None
    event_name: str
    country: str
    currency: str | None
    scheduled_at: datetime
    importance: int
    previous: str | None = None
    forecast: str | None = None
    actual: str | None = None
    unit: str | None = None
    source_url: str | None = None

    @property
    def dedup_key(self) -> str:
        if self.source_event_id:
            raw = f"{self.source}|{self.source_event_id}"
        else:
            raw = f"{self.source}|{self.country.lower()}|{self.event_name.lower()}|{self.scheduled_at.isoformat()}"
        return hashlib.sha1(raw.encode()).hexdigest()

    def to_dict(self) -> dict:
        d = asdict(self)
        d["scheduled_at"] = self.scheduled_at.isoformat()
        d["importance_label"] = IMPORTANCE_LABEL.get(self.importance, "low")
        d["dedup_key"] = self.dedup_key
        d["surprise"] = surprise(self.actual, self.forecast)
        return d


def currency_for(country: str, given: str | None = None) -> str | None:
    if given and re.fullmatch(r"[A-Z]{3}", given.strip()):
        return given.strip()
    return COUNTRY_CURRENCY.get((country or "").strip().lower())


def parse_value(v) -> float | None:
    """Parse strings such as '204K', '3.1%', '-0.2', '1.2B', '£3.4B' → float (in base units)."""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().replace(",", "")
    m = re.search(r"(-?\d+(?:\.\d+)?)\s*([KMBT])?", s, re.I)
    if not m:
        return None
    x = float(m.group(1))
    if m.group(2):
        x *= _MULT[m.group(2).upper()]
    return x


def surprise(actual, forecast) -> float | None:
    a, f = parse_value(actual), parse_value(forecast)
    if a is None or f is None:
        return None
    return round(a - f, 6)


def normalize_importance(v) -> int:
    if isinstance(v, str):
        m = {"low": 1, "medium": 2, "moderate": 2, "high": 3}.get(v.strip().lower())
        if m:
            return m
        try:
            v = int(v)
        except ValueError:
            return 1
    try:
        return min(3, max(1, int(v)))
    except (TypeError, ValueError):
        return 1


def upcoming(events: list[EconEvent], now: datetime | None = None, within: timedelta = timedelta(hours=24),
             min_importance: int = 3) -> list[EconEvent]:
    now = now or datetime.now(timezone.utc)
    return sorted((e for e in events if e.importance >= min_importance and now <= e.scheduled_at <= now + within),
                  key=lambda e: e.scheduled_at)
