"""News Intelligence Agent (#2) and Economic Calendar Agent (#3)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from pydantic import BaseModel

from ..core import news as newsmod
from ..core.alerts import make_key
from ..core.econ_calendar import surprise
from ..core.security import redact
from ..db import repo
from ..db.engine import tx
from ..providers.base import NotConfigured
from ..providers.email_ai import explain
from ..providers.news_calendar import NewsSource
from . import context
from .base import Agent, AgentOutput
from .notify import candidate, notify

CONTEXT_KEYWORDS = {"inflation": "CPI", "employment": "Employment", "monetary_policy": "Interest Rate", "growth": "GDP"}


class NewsInput(BaseModel):
    source_ids: list[int] | None = None


class NewsOutput(AgentOutput):
    fetched: int = 0
    stored: int = 0
    duplicates: int = 0
    sources_failed: int = 0


class NewsIntelligenceAgent(Agent[NewsInput, NewsOutput]):
    name = "news_intelligence"

    def _run(self, inp: NewsInput) -> NewsOutput:
        out = NewsOutput(agent=self.name)
        prov = context.news_provider()
        with tx() as conn:
            sources = [s for s in repo.news_sources(conn) if not inp.source_ids or s["id"] in inp.source_ids]
            recent = repo.recent_news_keys(conn)
            rule = next((r for r in repo.alert_rules(conn) if r["category"] == "breaking_news"), None)
            ai = context.ai_provider(conn)
        thr = (rule or {}).get("threshold") or {}
        alerts = []
        now = datetime.now(timezone.utc)
        for s in sources:
            src = NewsSource(s["id"], s["name"], s["url"], s["publisher"], s["source_type"], list(s["currencies"]))
            try:
                items = prov.fetch(src)
            except Exception as e:  # noqa: BLE001
                err = redact(f"{type(e).__name__}: {e}")
                with tx() as conn:
                    repo.mark_source(conn, s["id"], False, err)
                    repo.system_event(conn, "WARNING", self.name, f"{s['name']}: {err}")
                out.sources_failed += 1
                out.warnings.append(f"{s['name']}: {err}")
                continue
            out.fetched += len(items)
            with tx() as conn:
                repo.mark_source(conn, s["id"], True)
                for it in items:
                    newsmod.process(it, now)
                    dup = newsmod.find_duplicate(it, recent)
                    if dup:
                        out.duplicates += 1
                        if dup.get("id") and dup.get("fingerprint") != it.fingerprint:
                            repo.bump_duplicate(conn, dup["id"])
                        continue
                    it.historical_context = self._context(conn, it)
                    nid = repo.insert_news(conn, s["id"], it)
                    if nid is None:
                        out.duplicates += 1
                        continue
                    recent.append({"id": nid, "fingerprint": it.fingerprint, "title_key": it.title_key, "published_at": it.published_at})
                    out.stored += 1
                    fresh = it.published_at is not None and now - it.published_at < timedelta(hours=2)
                    min_rel = thr.get("min_relevance", 0.75)
                    if newsmod.alert_topic(it) != newsmod.GENERAL_TOPIC:     # Fed / Bank of England / UK items
                        min_rel = thr.get("priority_min_relevance", min_rel)
                    if (fresh and it.relevance >= min_rel
                            and (it.source_type == "official" or not thr.get("official_only", True)) and it.nature != "rumor"):
                        alerts.append(self._alert(it, ai))
        if alerts:
            notify(*alerts)
        out.ok = out.sources_failed < max(1, len(sources))
        return out

    @staticmethod
    def _context(conn, it) -> str | None:
        kw = CONTEXT_KEYWORDS.get(it.category)
        for c in it.currencies[:2]:
            if kw:
                ev = repo.last_event_value(conn, c, kw)
                if ev:
                    return (f"Most recent {c} '{ev['event_name']}' release ({ev['scheduled_at']:%Y-%m-%d}): actual {ev['actual']}, "
                            f"forecast {ev['forecast'] or 'n/a'}, previous {ev['previous'] or 'n/a'}.")
        return None

    @staticmethod
    def _alert(it, ai) -> dict:
        readings = "; ".join(f"{c}: {v['reading']}" for c, v in it.interpretation.items()) or "no currency-specific reading"
        facts = f"Headline: {it.headline}\nPublisher: {it.publisher}\nCurrencies: {', '.join(it.currencies)}\nReading: {readings}"
        body, _src = explain(ai, facts, it.summary or "")
        return candidate("breaking_news", make_key("news", it.fingerprint), f"{newsmod.alert_topic(it)} — {it.headline[:130]}", [
            ("Publisher", it.publisher), ("Published", it.published_at.strftime("%Y-%m-%d %H:%M UTC") if it.published_at else "not provided"),
            ("Type", it.nature.replace("_", " ")), ("Currencies", ", ".join(it.currencies) or "—"),
            ("Conventional reading", readings), ("Confidence", it.confidence), ("Uncertainty", it.uncertainty), ("Source", it.url)],
            body, "/#/news")


# ------------------------------------------------------------------ Economic Calendar Agent
class CalendarInput(BaseModel):
    days_back: int = 2
    days_ahead: int = 10


class CalendarOutput(AgentOutput):
    provider: str | None = None
    upserted: int = 0
    pre_alerts: int = 0
    release_alerts: int = 0


class EconomicCalendarAgent(Agent[CalendarInput, CalendarOutput]):
    name = "economic_calendar"

    def _run(self, inp: CalendarInput) -> CalendarOutput:
        out = CalendarOutput(agent=self.name)
        today = datetime.now(timezone.utc).date()
        with tx() as conn:
            try:
                prov = context.calendar_provider(conn)
            except NotConfigured as e:
                out.ok, out.errors = False, [str(e)]
                repo.system_event(conn, "WARNING", self.name, str(e))
                return out
        out.provider = prov.name
        try:
            evs = prov.fetch(today - timedelta(days=inp.days_back), today + timedelta(days=inp.days_ahead))
        except Exception as e:  # noqa: BLE001
            err = redact(str(e))
            with tx() as conn:
                repo.provider_failed(conn, prov.name, "calendar", err)
            out.ok, out.errors = False, [err]
            return out
        with tx() as conn:
            for ev in evs:
                repo.upsert_event(conn, ev)
            repo.provider_ok(conn, prov.name, "calendar")
            out.upserted = len(evs)
            rules = {r["category"]: r for r in repo.alert_rules(conn)}
        out.pre_alerts = self.pre_event_alerts((rules.get("high_impact_event") or {}).get("threshold") or {})
        out.release_alerts = self.release_alerts((rules.get("economic_release") or {}).get("threshold") or {})
        return out

    @staticmethod
    def release_alerts(thr: dict) -> int:
        """Email the published actual value of important events once (GBP and USD at a lower importance by default)."""
        min_imp = int(thr.get("min_importance", 3))
        prio = set(thr.get("priority_currencies") or [])
        prio_imp = int(thr.get("priority_min_importance", min_imp))
        with tx() as conn:
            rows = repo.released_events(conn, int(thr.get("max_age_hours", 6)), min(min_imp, prio_imp))
            pairs = [p["symbol"] for p in repo.pairs(conn)]
        due = [e for e in rows if e["importance"] >= (prio_imp if e["currency"] in prio else min_imp)]
        cands = []
        for e in due:
            diff = surprise(e["actual"], e["forecast"])
            label = "UK ECONOMIC UPDATE" if e["currency"] == "GBP" else "ECONOMIC RELEASE"
            affected = [p for p in pairs if e["currency"] in p]
            cands.append(candidate("economic_release", make_key("release", e["dedup_key"]),
                                   f"{label} — {e['currency']} {e['event_name']}: actual {e['actual']}", [
                ("Event", e["event_name"]), ("Country / currency", f"{e['country']} / {e['currency']}"),
                ("Scheduled release time", e["scheduled_at"].strftime("%Y-%m-%d %H:%M UTC")), ("Actual", e["actual"]),
                ("Forecast", e["forecast"] or "–"), ("Previous", e["previous"] or "–"),
                ("Actual minus forecast", "n/a" if diff is None else f"{diff:+g}"),
                ("Importance", {1: "low", 2: "medium", 3: "high"}[e["importance"]]),
                ("Affected monitored pairs", ", ".join(affected) or "none"), ("Source", e["source"])],
                "Reported fact from the economic calendar provider (it may arrive some minutes after the official release). "
                "Market reaction depends on expectations and other news; this is not a forecast.", "/#/calendar"))
        failed: set[str] = set()
        if cands:
            res = notify(*cands)
            failed = {r["dedup_key"] for r in res.results if r["status"] == "failed"}
        with tx() as conn:   # anything that could not be sent stays queued and is retried on the next calendar sync
            repo.mark_results_sent(conn, [e["id"] for e in rows if make_key("release", e["dedup_key"]) not in failed])
        return len(cands) - len(failed)

    @staticmethod
    def pre_event_alerts(thr: dict) -> int:
        lead = int(thr.get("lead_minutes", 60))
        min_imp = int(thr.get("min_importance", 3))
        now = datetime.now(timezone.utc)
        with tx() as conn:
            due = [e for e in repo.events(conn, now, now + timedelta(minutes=lead), min_imp) if not e["pre_alert_sent"]]
            pairs = [p["symbol"] for p in repo.pairs(conn)]
        cands = []
        for e in due:
            affected = [p for p in pairs if e["currency"] in p]
            mins = int((e["scheduled_at"] - now).total_seconds() // 60)
            cands.append(candidate("high_impact_event", make_key("event", e["dedup_key"]), f"High-impact event in {mins} min: {e['currency']} {e['event_name']}", [
                ("Event", e["event_name"]), ("Country / currency", f"{e['country']} / {e['currency']}"),
                ("Scheduled", e["scheduled_at"].strftime("%Y-%m-%d %H:%M UTC")), ("Previous", e["previous"] or "–"),
                ("Forecast", e["forecast"] or "–"), ("Affected monitored pairs", ", ".join(affected) or "none"), ("Source", e["source"])],
                "Spreads often widen and prices can gap around scheduled releases. This is a calendar notice, not a forecast.", "/#/calendar"))
        if cands:
            notify(*cands)
            with tx() as conn:
                from sqlalchemy import text
                conn.execute(text("UPDATE economic_events SET pre_alert_sent = TRUE WHERE id = ANY(:ids)"), {"ids": [e["id"] for e in due]})
        return len(cands)
