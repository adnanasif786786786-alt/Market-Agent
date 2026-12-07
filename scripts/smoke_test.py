"""Live acceptance checks — run INSIDE the deployed stack with your real credentials:

    docker compose exec worker python scripts/smoke_test.py [--email]

It performs real provider calls (no simulated data) and reports PASS / FAIL / NOT CONFIGURED per check.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from marketmind.agents import context
from marketmind.agents.intel import CalendarInput, EconomicCalendarAgent, NewsInput, NewsIntelligenceAgent
from marketmind.agents.market import MarketDataAgent, MarketInput, TAInput, TechnicalAnalysisAgent
from marketmind.agents.ops import health_snapshot
from marketmind.agents.research import ResearchScan, ScanInput
from marketmind.agents.signals import SignalScanAgent, SignalScanInput
from marketmind.core.timeframes import Timeframe
from marketmind.db.engine import tx
from marketmind.providers.base import NotConfigured

RESULTS: list[tuple[str, str, str]] = []


def check(name, fn):
    try:
        detail = fn()
        RESULTS.append((name, "PASS", str(detail)[:200]))
    except NotConfigured as e:
        RESULTS.append((name, "NOT CONFIGURED", str(e)))
    except Exception as e:  # noqa: BLE001
        RESULTS.append((name, "FAIL", f"{type(e).__name__}: {e}"[:300]))


def provider_candles():
    with tx() as conn:
        prov = context.market_provider(conn)
    end = datetime.now(timezone.utc)
    b = prov.get_candles("EUR/USD", Timeframe.H1, end - timedelta(days=5), end)
    assert len(b.df) > 10, f"only {len(b.df)} candles returned"
    return f"{prov.name}: {len(b.df)} EUR/USD 1h candles, last {b.df['ts'].iloc[-1]}"


def store_and_monitor():
    out = MarketDataAgent().run(MarketInput(mode="candles", max_requests=6))
    q = MarketDataAgent().run(MarketInput(mode="quotes"))
    assert out.candles_stored > 0 or out.series_checked > 0, out.errors
    return f"stored {out.candles_stored} candles; quotes {q.quotes_updated}; errors {out.errors[:2]}"


def news():
    o = NewsIntelligenceAgent().run(NewsInput())
    assert o.fetched > 0, o.warnings
    return f"fetched {o.fetched}, stored {o.stored}, duplicates {o.duplicates}, failed sources {o.sources_failed}"


def calendar():
    o = EconomicCalendarAgent().run(CalendarInput())
    if not o.ok:
        raise RuntimeError("; ".join(o.errors))
    return f"{o.provider}: {o.upserted} events"


def indicators():
    o = TechnicalAnalysisAgent().run(TAInput(pair="EUR/USD", timeframe="1h"))
    assert o.ok, o.errors
    return {k: o.data["indicators"][k] for k in ("rsi", "atr", "adx")}


def research():
    o = ResearchScan().run(ScanInput(pairs=["EUR/USD", "GBP/USD"]))
    return o.summary


def signals():
    o = SignalScanAgent().run(SignalScanInput(pairs=["EUR/USD", "GBP/USD"]))
    if o.errors:
        raise RuntimeError("; ".join(o.errors))
    return f"{o.summary} emails: {o.emails}"


def email():
    from marketmind.config import get_settings
    with tx() as conn:
        sender = context.email_sender(conn)
    to = get_settings().alert_recipients
    if not to:
        raise NotConfigured("ALERT_RECIPIENTS is empty")
    sender.send(to, "[MARKETMIND AI] smoke test", "<p>MarketMind smoke test email.</p>", "MarketMind smoke test email.")
    return f"sent to {to}"


def schema():
    with tx() as conn:
        return conn.execute(text("SELECT count(*) FROM job_schedules")).scalar()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--email", action="store_true", help="also send a real test email")
    a = ap.parse_args()
    check("database schema", schema)
    check("1. collect real data from configured provider", provider_candles)
    check("2/3. store history + monitor quotes", store_and_monitor)
    check("4. ingest + deduplicate news", news)
    check("5. track economic events", calendar)
    check("6. technical indicators on stored data", indicators)
    check("9. transparent research report", research)
    check("BUY/SELL/WAIT signal scan (EUR/USD, GBP/USD)", signals)
    if a.email:
        check("10. send email", email)
    check("13. system health", lambda: health_snapshot()["status"])
    w = max(len(r[0]) for r in RESULTS)
    for n, s, d in RESULTS:
        print(f"{n:<{w}}  {s:<15} {d}")
    sys.exit(1 if any(s == "FAIL" for _, s, _ in RESULTS) else 0)
