"""Alert categories, thresholds and the anti-flooding gate."""
from __future__ import annotations

import hashlib
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta
from typing import Callable

import numpy as np
import pandas as pd

from . import indicators as ind

CATEGORIES = {
    "breaking_news": "A. Breaking News Alert",
    "high_impact_event": "B. High-Impact Economic Event Alert",
    "volatility": "C. Market Volatility Alert",
    "research_opportunity": "D. Research Opportunity Alert",
    "daily_report": "E. Daily Market Report",
    "weekly_report": "F. Weekly Research Report",
    "data_feed_failure": "G. Data Feed Failure Alert",
    "server_failure": "H. Server Failure Alert",
    "system_recovery": "I. System Recovery Alert",
    "research_signal": "J. BUY / SELL Research Scenario Alert",
    "economic_release": "K. Economic Release Alert",
}
SYSTEM_CATEGORIES = {"data_feed_failure", "server_failure", "system_recovery"}

DEFAULT_THRESHOLDS = {
    "breaking_news": {"min_relevance": 0.75, "official_only": True},
    "high_impact_event": {"lead_minutes": 60, "min_importance": 3},
    "volatility": {"range_atr_multiple": 2.5, "timeframe": "15m"},
    "research_opportunity": {"min_score": 0.55},
    "daily_report": {"hour_utc": 21},
    "weekly_report": {"weekday": 4, "hour_utc": 21},
    "data_feed_failure": {"consecutive_failures": 3},
    "server_failure": {"heartbeat_timeout_minutes": 10},
    "system_recovery": {},
    "research_signal": {"notify_on_withdrawal": True, "notify_on_data_withdrawal": False, "min_minutes_between_updates": 120,
                        "min_confidence_to_email": 0},
    "economic_release": {"min_importance": 3, "priority_currencies": ["GBP", "USD"], "priority_min_importance": 2, "max_age_hours": 6},
}
DEFAULT_COOLDOWN = {"breaking_news": 0, "high_impact_event": 0, "volatility": 120, "research_opportunity": 240,
                    "daily_report": 600, "weekly_report": 3000, "data_feed_failure": 60, "server_failure": 30,
                    "system_recovery": 0, "research_signal": 0, "economic_release": 0}


@dataclass
class AlertRule:
    category: str
    enabled: bool = True
    cooldown_minutes: int = 60
    threshold: dict = field(default_factory=dict)
    recipients: list[str] = field(default_factory=list)

    def __post_init__(self):
        if self.category not in CATEGORIES:
            raise ValueError(f"unknown alert category {self.category}")
        if self.cooldown_minutes < 0:
            raise ValueError("cooldown must be >= 0")


@dataclass
class AlertCandidate:
    category: str
    dedup_key: str
    subject: str
    html: str
    text: str
    details: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return asdict(self)


def make_key(*parts) -> str:
    return hashlib.sha1("|".join(str(p) for p in parts).encode()).hexdigest()


class AlertGate:
    """Decides whether a candidate may be sent.

    ``was_sent(dedup_key, since)`` → bool and ``sent_count(since)`` → int are injected (DB-backed in production).
    Order: rule enabled → exact duplicate ever (one-shot categories) or within cooldown → hourly cap
    (system alerts are exempt from the cap so failures are never hidden).
    """

    def __init__(self, rules: dict[str, AlertRule], was_sent: Callable[[str, datetime | None], bool],
                 sent_count: Callable[[datetime], int], max_per_hour: int = 12):
        self.rules, self.was_sent, self.sent_count, self.max_per_hour = rules, was_sent, sent_count, max_per_hour

    def decide(self, c: AlertCandidate, now: datetime) -> tuple[bool, str]:
        rule = self.rules.get(c.category)
        if rule is None or not rule.enabled:
            return False, "rule_disabled"
        if not rule.recipients:
            return False, "no_recipients"
        since = None if rule.cooldown_minutes == 0 else now - timedelta(minutes=rule.cooldown_minutes)
        if self.was_sent(c.dedup_key, since):
            return False, "duplicate"
        if c.category not in SYSTEM_CATEGORIES and self.sent_count(now - timedelta(hours=1)) >= self.max_per_hour:
            return False, "hourly_cap"
        return True, "ok"


def volatility_spike(df: pd.DataFrame, multiple: float = 2.5, atr_n: int = 14) -> dict | None:
    """Flag the last closed bar if its range is >= multiple × ATR of the preceding bars."""
    if len(df) < atr_n + 2:
        return None
    a = ind.atr(df.iloc[:-1], atr_n).iloc[-1]
    last = df.iloc[-1]
    rng = float(last["high"] - last["low"])
    if np.isnan(a) or a <= 0:
        return None
    ratio = rng / a
    if ratio >= multiple:
        return {"bar": df.index[-1].isoformat(), "range": rng, "atr": float(a), "ratio": round(ratio, 2),
                "direction": "up" if last["close"] >= last["open"] else "down"}
    return None
