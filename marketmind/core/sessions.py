"""Forex market hours and trading sessions (DST-aware via zoneinfo).

The spot FX week is conventionally defined in New York time: it opens Sunday 17:00 and closes
Friday 17:00 America/New_York. Sessions are defined in each centre's local time so that DST
transitions are handled automatically.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")


@dataclass(frozen=True)
class Session:
    name: str
    tz: str
    open: time
    close: time

    def window_utc(self, day: datetime) -> tuple[datetime, datetime]:
        """Session window (UTC) for the local calendar day containing ``day``."""
        z = ZoneInfo(self.tz)
        local = day.astimezone(z)
        start = datetime.combine(local.date(), self.open, tzinfo=z)
        end = datetime.combine(local.date(), self.close, tzinfo=z)
        if end <= start:
            end += timedelta(days=1)
        return start.astimezone(timezone.utc), end.astimezone(timezone.utc)

    def is_active(self, ts: datetime) -> bool:
        if not is_market_open(ts):
            return False
        z = ZoneInfo(self.tz)
        local = ts.astimezone(z)
        t = local.time()
        if self.open < self.close:
            return self.open <= t < self.close
        return t >= self.open or t < self.close


SESSIONS = [
    Session("Sydney", "Australia/Sydney", time(7, 0), time(16, 0)),
    Session("Tokyo", "Asia/Tokyo", time(9, 0), time(18, 0)),
    Session("London", "Europe/London", time(8, 0), time(17, 0)),
    Session("New York", "America/New_York", time(8, 0), time(17, 0)),
]
SESSION_BY_NAME = {s.name: s for s in SESSIONS}


def _ensure_aware(ts: datetime) -> datetime:
    if ts.tzinfo is None:
        raise ValueError("timestamp must be timezone-aware")
    return ts


def is_market_open(ts: datetime) -> bool:
    """True if spot FX is trading at ``ts`` (Sun 17:00 – Fri 17:00 New York time)."""
    local = _ensure_aware(ts).astimezone(NY)
    wd = local.weekday()  # Mon=0 … Sun=6
    t = local.time()
    if wd == 5:  # Saturday
        return False
    if wd == 4 and t >= time(17, 0):  # Friday after close
        return False
    if wd == 6 and t < time(17, 0):  # Sunday before open
        return False
    return True


def active_sessions(ts: datetime) -> list[str]:
    return [s.name for s in SESSIONS if s.is_active(ts)]


def market_status(ts: datetime) -> dict:
    open_ = is_market_open(ts)
    return {
        "timestamp_utc": ts.astimezone(timezone.utc).isoformat(),
        "market_open": open_,
        "active_sessions": active_sessions(ts) if open_ else [],
        "overlap": len(active_sessions(ts)) > 1 if open_ else False,
    }
