"""Email rendering for BUY / SELL / WAIT research-scenario alerts (HTML + plain text, all 18 required fields)."""
from __future__ import annotations

from .reports import _env
from .signals import HYPOTHETICAL_LABEL, SIGNAL_DISCLAIMER
from .timeframes import pip_size

SUBJECT_PREFIX = "[MARKETMIND AI]"
IMPORTANCE = {1: "low", 2: "medium", 3: "high"}
MODE_LABEL = {"walk_forward": "walk-forward, out-of-sample", "train_test": "train/test split, out-of-sample", "full": "full period (in-sample)"}


def signal_subject(sig: dict, change_type: str = "new_scenario", previous_classification: str | None = None) -> str:
    cls, pair = sig["classification"], sig["pair"]
    if cls == "WAIT":
        tail = f" ({previous_classification} scenario withdrawn)" if previous_classification in ("BUY", "SELL") else ""
        return f"{SUBJECT_PREFIX} WAIT / NO CLEAR SETUP — {pair}{tail}"
    tail = ""
    if change_type == "evidence_update":
        tail = " (evidence update)"
    elif change_type == "reversal" and previous_classification:
        tail = f" (reversal from {previous_classification})"
    return f"{SUBJECT_PREFIX} {cls} RESEARCH SCENARIO — {pair}{tail}"


def _px(v, pair: str) -> str:
    if v is None:
        return "n/a"
    return f"{float(v):.{3 if pip_size(pair) == 0.01 else 5}f}"


def _pct(v) -> str:
    return "n/a" if v is None else f"{100 * float(v):.1f}%"


def _n(v, d: int = 2) -> str:
    return "n/a" if v is None else f"{float(v):.{d}f}"


def signal_view(sig: dict, change_type: str = "new_scenario", previous_classification: str | None = None) -> dict:
    """Pre-format every value so the HTML and text versions stay identical in content."""
    pair = sig["pair"]
    px = lambda v: _px(v, pair)  # noqa: E731
    headline = {"new_scenario": "New research scenario detected", "reversal": f"Research classification reversed (was {previous_classification})",
                "evidence_update": "Material evidence changed for an active scenario",
                "withdrawn": f"Previous {previous_classification} scenario withdrawn"}.get(change_type, "Research classification")
    quote = sig.get("latest_quote") or {}
    price_line = f"{px(sig.get('observed_price'))} (close of the last completed {sig['timeframe']} bar, which started {sig.get('observed_at') or 'n/a'} UTC)"
    if quote.get("price") is not None:
        price_line += f"; latest stored quote {px(quote['price'])} at {quote.get('ts')}"
    news = []
    for n in sig.get("news") or []:
        b = float(n.get("bias") or 0)
        lean = f"conventionally bullish for {pair}" if b > 0.1 else f"conventionally bearish for {pair}" if b < -0.1 else "no clear directional reading"
        news.append({"headline": n.get("headline"), "meta": f"{n.get('publisher')} · published {n.get('published_at') or 'time not provided'} · "
                                                              f"{str(n.get('nature') or '').replace('_', ' ')} · {lean}", "url": n.get("url")})
    events = []
    for e in sig.get("events") or []:
        h = float(e.get("hours_until") or 0)
        when = f"in {h:.1f} h" if h >= 0 else f"released {abs(h) * 60:.0f} min ago"
        events.append(f"{e.get('scheduled_at') or ''} — {e.get('currency')} {e.get('event')} ({IMPORTANCE.get(int(e.get('importance', 1)), 'low')} impact, {when})".strip(" —"))
    backtests = []
    for b in sig.get("backtests") or []:
        c = b.get("costs") or {}
        backtests.append({
            "strategy": b.get("strategy"), "timeframe": b.get("timeframe"), "sample": MODE_LABEL.get(b.get("mode"), b.get("mode")) if b.get("is_oos") or b.get("mode") == "full" else "in-sample",
            "trades": b.get("total_trades"), "win_rate": _pct(b.get("win_rate")), "profit_factor": _n(b.get("profit_factor")),
            "expectancy": _n(b.get("expectancy_r"), 3), "max_dd": _n(b.get("max_drawdown_pct")),
            "costs": f"spread {c.get('spread_pips', 'n/a')} + slippage {c.get('slippage_pips', 'n/a')} + commission {c.get('commission_pips', 'n/a')} pips",
            "period": f"{str(b.get('data_from') or '')[:10]} → {str(b.get('data_to') or '')[:10]}", "warning": b.get("sample_warning") or ""})
    hyp = sig.get("hypothetical_levels")
    levels = None
    if hyp:
        levels = [("Illustrative entry zone", f"{px(hyp['entry_zone'][0])} – {px(hyp['entry_zone'][1])}"),
                  ("Illustrative invalidation (stop) level", px(hyp["invalidation"])),
                  ("Illustrative target levels", ", ".join(px(t) for t in hyp["targets"]) + f" ({hyp['target_basis']})"),
                  ("Hypothetical risk/reward", ", ".join(_n(r) for r in hyp["risk_reward"]))]
    conf = sig["confidence"]
    return {
        "headline": headline, "pair": pair, "classification": sig["classification_label"], "cls": sig["classification"],
        "detected_at": sig.get("detected_at"), "price_line": price_line, "timeframe": sig["timeframe"], "trend": sig.get("trend"),
        "readings": sig.get("readings") or [],
        "strategies": [f"{s['name']} ({'/'.join(s['timeframes'])})" for s in sig.get("supporting_strategies") or []],
        "opposing": [f"{s['name']} ({'/'.join(s['timeframes'])})" for s in sig.get("opposing_strategies") or []],
        "news": news, "news_checked_at": sig.get("news_checked_at"), "events": events, "calendar_available": sig.get("calendar_available", True),
        "why": sig.get("why") or [], "evidence_for": sig.get("evidence_for") or [], "evidence_against": sig.get("evidence_against") or [],
        "neutral": sig.get("neutral_evidence") or [], "invalidation": sig.get("invalidation") or [],
        "alternative": (sig.get("alternative") or {}).get("text") or "n/a", "backtests": backtests, "backtest_note": sig.get("backtest_note"),
        "confidence": f"{conf['score']:.0f}/100 ({conf['band']})", "confidence_explanation": conf["explanation"], "confidence_note": conf["note"],
        "breakdown": [{"label": b["label"], "mode": b["mode"].replace("_", " "), "weight": f"{b['weight']:g}", "status": b["status"], "points": f"{b['points']:+g}"}
                      for b in conf["breakdown"]],
        "data_note": sig.get("data_note"), "provider": sig.get("provider") or "none", "price_mode": sig.get("price_mode"), "freshness": sig.get("freshness"),
        "levels": levels, "levels_label": HYPOTHETICAL_LABEL, "explanation": sig.get("explanation"), "ai_summary": sig.get("ai_summary"),
        "disclaimer": SIGNAL_DISCLAIMER,
    }


SIGNAL_HTML = _env.from_string("""
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:760px;color:#111;font-size:14px">
<p style="font-size:12px;color:#555;margin:0">MarketMind AI · research alert · {{ v.headline }}</p>
<h2 style="margin:4px 0 4px">{{ v.classification }} — {{ v.pair }} <small style="color:#777">({{ v.timeframe }})</small></h2>
<p style="margin:0 0 12px;color:#a15c00;font-size:12px"><b>{{ v.disclaimer }}</b></p>
<pre style="white-space:pre-wrap;font-family:inherit;background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:10px">{{ v.explanation }}</pre>
{% if v.ai_summary %}<p><i>AI wording of the same facts (numbers checked against the readings):</i> {{ v.ai_summary }}</p>{% endif %}

<table cellpadding="5" style="border-collapse:collapse;font-size:13px">
<tr><td><b>1. Currency pair</b></td><td>{{ v.pair }}</td></tr>
<tr><td><b>2. Research classification</b></td><td>{{ v.classification }}</td></tr>
<tr><td><b>3. Detection timestamp</b></td><td>{{ v.detected_at }} (UTC)</td></tr>
<tr><td><b>4. Observed market price</b></td><td>{{ v.price_line }}</td></tr>
<tr><td><b>5. Timeframe</b></td><td>{{ v.timeframe }}</td></tr>
<tr><td><b>6. Market trend</b></td><td>{{ v.trend }}</td></tr>
</table>

<h3>7. Technical indicator readings <small style="color:#777">(live observation from closed candles)</small></h3>
<ul>{% for r in v.readings %}<li><b>{{ r.name }}:</b> {{ r.value }}</li>{% else %}<li>No readings available.</li>{% endfor %}</ul>

<h3>8. Supporting strategies</h3>
<p>{{ v.strategies|join(', ') or 'None of the enabled strategies currently supports this view.' }}{% if v.opposing %}<br><small>Opposite stance: {{ v.opposing|join(', ') }}</small>{% endif %}</p>

<h3>9. Relevant financial news</h3>
{% for n in v.news %}<p style="margin:4px 0"><b>{{ n.headline }}</b><br><small>{{ n.meta }}{% if n.url %} · <a href="{{ n.url }}">source</a>{% endif %}</small></p>{% else %}<p>No relevant news items in the lookback window.</p>{% endfor %}
<p style="font-size:12px;color:#777">News readings are keyword-based conventional interpretations with low confidence. Feeds are polled, so items can arrive later than their publication time{% if v.news_checked_at %} (feeds last checked {{ v.news_checked_at }}){% endif %}.</p>

<h3>10. Upcoming economic events</h3>
{% if not v.calendar_available %}<p>Economic calendar data is unavailable — event risk is unknown.</p>{% endif %}
<ul>{% for e in v.events %}<li>{{ e }}</li>{% else %}<li>No medium- or high-impact events found for these currencies in the window.</li>{% endfor %}</ul>

<h3>11. Why the scenario received this classification</h3>
<ul>{% for w in v.why %}<li>{{ w }}</li>{% endfor %}</ul>

<h3>12. Evidence supporting the scenario</h3>
<ul>{% for e in v.evidence_for %}<li>{{ e }}</li>{% else %}<li>None.</li>{% endfor %}</ul>

<h3>13. Evidence against the scenario</h3>
<ul>{% for e in v.evidence_against %}<li>{{ e }}</li>{% else %}<li>None recorded among the evaluated factors.</li>{% endfor %}</ul>
{% if v.neutral %}<p style="font-size:12px;color:#555">Neutral (neither confirming nor contradicting): {{ v.neutral|join(' ') }}</p>{% endif %}

<h3>14. Conditions that would invalidate the scenario</h3>
<ul>{% for i in v.invalidation %}<li>{{ i }}</li>{% else %}<li>Not applicable — no BUY or SELL scenario is active.</li>{% endfor %}</ul>

<h3>15. Alternative market scenario</h3>
<p>{{ v.alternative }}</p>

{% if v.levels %}<div style="border:1px dashed #b58900;border-radius:6px;padding:8px">
<p style="margin:0 0 6px;color:#a15c00;font-size:12px"><b>{{ v.levels_label }}</b></p>
{% for k, val in v.levels %}<div><b>{{ k }}:</b> {{ val }}</div>{% endfor %}</div>{% endif %}

<h3>16. Historical backtesting statistics <small style="color:#777">(BACKTESTED — not live results)</small></h3>
{% if v.backtests %}<table cellpadding="4" style="border-collapse:collapse;font-size:12px">
<tr style="background:#f1f3f5"><th align="left">Strategy</th><th>TF</th><th align="left">Sample</th><th>Trades</th><th>Win rate</th><th>Profit factor</th><th>Expectancy (R)</th><th>Max DD %</th><th align="left">Cost assumptions</th><th align="left">Data period</th></tr>
{% for b in v.backtests %}<tr><td>{{ b.strategy }}</td><td>{{ b.timeframe }}</td><td>{{ b.sample }}</td><td align="right">{{ b.trades }}</td><td align="right">{{ b.win_rate }}</td><td align="right">{{ b.profit_factor }}</td><td align="right">{{ b.expectancy }}</td><td align="right">{{ b.max_dd }}</td><td>{{ b.costs }}</td><td>{{ b.period }}{% if b.warning %}<br><small>{{ b.warning }}</small>{% endif %}</td></tr>{% endfor %}
</table>{% else %}<p>No completed backtest is stored yet for the supporting strategies on this pair.</p>{% endif %}
<p style="font-size:12px;color:#777">{{ v.backtest_note }}</p>

<h3>17. Confidence score: {{ v.confidence }}</h3>
<p>{{ v.confidence_explanation }}</p>
<table cellpadding="4" style="border-collapse:collapse;font-size:12px">
<tr style="background:#f1f3f5"><th align="left">Evidence factor</th><th align="left">Rule</th><th>Weight</th><th align="left">Result</th><th>Points</th></tr>
{% for b in v.breakdown %}<tr><td>{{ b.label }}</td><td>{{ b.mode }}</td><td align="right">{{ b.weight }}</td><td>{{ b.status }}</td><td align="right">{{ b.points }}</td></tr>{% endfor %}
</table>
<p style="font-size:12px;color:#a15c00"><b>{{ v.confidence_note }}</b></p>

<h3>18. Data provider and data freshness</h3>
<p>{{ v.data_note }}</p>
{% if link %}<p><a href="{{ link }}">Open in MarketMind</a></p>{% endif %}
<p style="font-size:11px;color:#777;border-top:1px solid #ddd;padding-top:8px">{{ v.disclaimer }}</p>
</div>""")


def render_signal_email(sig: dict, change_type: str = "new_scenario", previous_classification: str | None = None,
                        link: str | None = None) -> tuple[str, str, str]:
    """Return (subject, html, text) for one signal."""
    v = signal_view(sig, change_type, previous_classification)
    html = SIGNAL_HTML.render(v=v, link=link)
    bullets = lambda items, none: [f"  - {x}" for x in items] or [f"  - {none}"]  # noqa: E731
    t = [f"MarketMind AI research alert — {v['headline']}", v["disclaimer"], "", v["explanation"] or "", "",
         f"1. Currency pair: {v['pair']}", f"2. Research classification: {v['classification']}", f"3. Detection timestamp: {v['detected_at']} (UTC)",
         f"4. Observed market price: {v['price_line']}", f"5. Timeframe: {v['timeframe']}", f"6. Market trend: {v['trend']}",
         "7. Technical indicator readings:"] + bullets([f"{r['name']}: {r['value']}" for r in v["readings"]], "none available")
    t += [f"8. Supporting strategies: {', '.join(v['strategies']) or 'none'}", "9. Relevant financial news:"]
    t += bullets([f"{n['headline']} ({n['meta']})" for n in v["news"]], "no relevant items")
    t += ["10. Upcoming economic events:"] + bullets(v["events"], "none in the window" if v["calendar_available"] else "calendar unavailable — event risk unknown")
    t += ["11. Why the scenario received this classification:"] + bullets(v["why"], "n/a")
    t += ["12. Evidence supporting the scenario:"] + bullets(v["evidence_for"], "none")
    t += ["13. Evidence against the scenario:"] + bullets(v["evidence_against"], "none recorded")
    t += ["14. Conditions that would invalidate the scenario:"] + bullets(v["invalidation"], "not applicable (no active scenario)")
    t += [f"15. Alternative market scenario: {v['alternative']}"]
    if v["levels"]:
        t += [v["levels_label"]] + [f"  {k}: {val}" for k, val in v["levels"]]
    t += ["16. Historical backtesting statistics (BACKTESTED — not live results):"]
    t += bullets([f"{b['strategy']} {b['timeframe']} [{b['sample']}]: {b['trades']} trades, win rate {b['win_rate']}, profit factor {b['profit_factor']}, "
                  f"max drawdown {b['max_dd']}%, costs: {b['costs']}, period {b['period']}" for b in v["backtests"]], "no completed backtest stored yet")
    t += [f"17. Confidence score: {v['confidence']}", f"  {v['confidence_explanation']}", f"  {v['confidence_note']}",
          f"18. Data provider and freshness: {v['data_note']}", "", v["disclaimer"]]
    return signal_subject(sig, change_type, previous_classification), html, "\n".join(t)
