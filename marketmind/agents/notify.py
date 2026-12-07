"""Email Notification Agent (#10) — gated sending with dedup, cooldowns and an hourly cap."""
from __future__ import annotations

from datetime import datetime, timezone

from pydantic import BaseModel

from ..config import get_settings
from ..core.alerts import CATEGORIES, AlertCandidate, AlertGate, AlertRule
from ..core.reports import render_alert
from ..core.security import redact
from ..db import repo
from ..db.engine import tx
from ..providers.base import NotConfigured
from . import context
from .base import Agent, AgentOutput


class NotifyInput(BaseModel):
    candidates: list[dict]  # AlertCandidate as dict


class NotifyOutput(AgentOutput):
    sent: int = 0
    suppressed: dict[str, int] = {}
    failed: int = 0
    results: list[dict] = []   # one entry per candidate, in order: {"dedup_key", "status": sent|suppressed|failed, "reason"}


SUBJECT_PREFIX = "[MARKETMIND AI]"


def candidate(category: str, dedup_key: str, title: str, facts: list[tuple[str, str]], body: str = "", link_path: str = "") -> dict:
    s = get_settings()
    html, text = render_alert(CATEGORIES[category], title, facts, body, f"{s.app_base_url}{link_path}" if link_path else None)
    return AlertCandidate(category, dedup_key, f"{SUBJECT_PREFIX} {title}", html, text).to_dict()


class EmailNotificationAgent(Agent[NotifyInput, NotifyOutput]):
    name = "email_notification"

    def _run(self, inp: NotifyInput) -> NotifyOutput:
        out = NotifyOutput(agent=self.name)
        s = get_settings()
        with tx() as conn:
            rules = {}
            for r in repo.alert_rules(conn):
                recips = list(r["recipients"]) or s.alert_recipients
                rules[r["category"]] = AlertRule(r["category"], r["enabled"], r["cooldown_minutes"], r["threshold"], recips)
            gate = AlertGate(rules, lambda k, since: repo.was_sent(conn, k, since), lambda since: repo.sent_count(conn, since),
                             s.max_emails_per_hour)
            try:
                sender = context.email_sender(conn, s)
            except NotConfigured as e:
                sender, out.warnings = None, [str(e)]
            now = datetime.now(timezone.utc)
            for cd in inp.candidates:
                c = AlertCandidate(**cd)
                ok, reason = gate.decide(c, now)
                rule = rules.get(c.category)
                recips = rule.recipients if rule else []
                if not ok:
                    out.suppressed[reason] = out.suppressed.get(reason, 0) + 1
                    out.results.append({"dedup_key": c.dedup_key, "status": "suppressed", "reason": reason})
                    if reason not in ("duplicate",):
                        repo.log_notification(conn, c, recips, "suppressed", reason)
                    continue
                if sender is None:
                    repo.log_notification(conn, c, recips, "failed", error=out.warnings[0])
                    out.failed += 1
                    out.results.append({"dedup_key": c.dedup_key, "status": "failed", "reason": out.warnings[0]})
                    continue
                try:
                    sender.send(recips, c.subject, c.html, c.text)
                    repo.log_notification(conn, c, recips, "sent")
                    out.sent += 1
                    out.results.append({"dedup_key": c.dedup_key, "status": "sent", "reason": None})
                except Exception as e:  # noqa: BLE001
                    err = redact(f"{type(e).__name__}: {e}")
                    repo.log_notification(conn, c, recips, "failed", error=err)
                    repo.system_event(conn, "ERROR", self.name, f"email send failed: {err}")
                    out.failed += 1
                    out.errors.append(err)
                    out.results.append({"dedup_key": c.dedup_key, "status": "failed", "reason": err})
        out.ok = out.failed == 0
        return out


def notify(*candidates: dict) -> NotifyOutput:
    return EmailNotificationAgent().run(NotifyInput(candidates=list(candidates)))
