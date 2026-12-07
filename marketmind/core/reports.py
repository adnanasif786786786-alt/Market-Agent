"""Daily / weekly report assembly and email rendering (HTML + plain text)."""
from __future__ import annotations

from datetime import datetime, timezone

from jinja2 import Environment, select_autoescape

DISCLAIMER = ("MarketMind AI is a research tool. Content distinguishes historical facts, current observations and "
              "hypothetical scenarios. Nothing here is a prediction, financial advice or a trade instruction; no orders "
              "are ever placed. Historical performance does not indicate future results.")

_env = Environment(autoescape=select_autoescape(default=True, default_for_string=True), trim_blocks=True, lstrip_blocks=True)

REPORT_HTML = _env.from_string("""
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:760px;color:#111">
<h2 style="margin:0">{{ title }}</h2>
<p style="color:#555;margin:4px 0 16px">{{ period }} · generated {{ generated_at }} UTC</p>

<h3>1. Major FX movements <small style="color:#777">(historical fact)</small></h3>
{% if movements %}<table cellpadding="4" style="border-collapse:collapse;font-size:13px">
<tr style="background:#f1f3f5"><th align="left">Pair</th><th align="right">Close</th><th align="right">Change</th><th align="right">Range (pips)</th><th align="left">Data</th></tr>
{% for m in movements %}<tr><td>{{ m.pair }}</td><td align="right">{{ m.close }}</td><td align="right" style="color:{{ 'green' if m.change_pct >= 0 else 'crimson' }}">{{ '%+.2f'|format(m.change_pct) }}%</td><td align="right">{{ m.range_pips }}</td><td>{{ m.provider }} · {{ m.freshness }}</td></tr>{% endfor %}
</table>{% else %}<p>No market data was available for this period.</p>{% endif %}

<h3>2. GBP and USD developments</h3>
{% for n in gbp_usd_news %}<p><b>{{ n.headline }}</b><br><small>{{ n.publisher }} · {{ n.published_at }} · {{ n.nature }} · <a href="{{ n.url }}">source</a></small><br>{{ n.summary }}</p>{% else %}<p>No GBP/USD items captured.</p>{% endfor %}

<h3>3. International news</h3>
{% for n in intl_news %}<p><b>{{ n.headline }}</b> <small>({{ n.publisher }}, {{ n.currencies|join(', ') }}) <a href="{{ n.url }}">source</a></small></p>{% else %}<p>No other relevant items captured.</p>{% endfor %}

<h3>4. Economic events</h3>
{% if events %}<table cellpadding="4" style="border-collapse:collapse;font-size:13px">
<tr style="background:#f1f3f5"><th align="left">Time (UTC)</th><th align="left">Ccy</th><th align="left">Event</th><th>Imp.</th><th>Prev</th><th>Fcst</th><th>Actual</th></tr>
{% for e in events %}<tr><td>{{ e.scheduled_at }}</td><td>{{ e.currency }}</td><td>{{ e.event_name }}</td><td>{{ e.importance_label }}</td><td>{{ e.previous or '–' }}</td><td>{{ e.forecast or '–' }}</td><td>{{ e.actual or '–' }}</td></tr>{% endfor %}
</table>{% else %}<p>No calendar events available (check the calendar provider configuration).</p>{% endif %}

<h3>5. Strongest research observations <small style="color:#777">(current observation, not a forecast)</small></h3>
{% for r in research %}<p><b>{{ r.pair }} — {{ r.direction }}</b> · score {{ r.score }} · confidence {{ r.confidence }}<br>
<small>Supporting: {{ r.supporting[:3]|join('; ') or 'none' }}<br>Conflicting: {{ r.conflicting[:3]|join('; ') or 'none' }}</small></p>
{% else %}<p>No pair met the configured research criteria. That is a valid outcome — no setups were manufactured.</p>{% endfor %}

<h3>6. BUY / SELL / WAIT research signals <small style="color:#777">(hypothetical research labels, not trade instructions)</small></h3>
{% if signals %}<table cellpadding="4" style="border-collapse:collapse;font-size:13px">
<tr style="background:#f1f3f5"><th align="left">Pair</th><th>TF</th><th align="left">Classification</th><th>Confidence</th><th align="left">Detected (UTC)</th><th align="left">Main reasoning</th></tr>
{% for s in signals %}<tr><td>{{ s.pair }}</td><td>{{ s.timeframe }}</td><td><b>{{ s.classification }}</b></td><td align="right">{{ s.confidence }}/100</td><td>{{ s.detected_at }}</td><td>{{ s.main_reason }}</td></tr>{% endfor %}
</table><p style="font-size:12px;color:#777">Confidence measures agreement of evidence; it is not a probability of profit.</p>
{% else %}<p>No sufficiently strong research scenario detected.</p>{% endif %}
{% if signals_wait %}<p style="font-size:12px;color:#555">{{ signals_wait }} pair/timeframe evaluation(s) are currently WAIT / no clear setup.</p>{% endif %}

<h3>7. Strategy performance <small style="color:#777">(historical, out-of-sample where available)</small></h3>
{% if strategy_perf %}<table cellpadding="4" style="border-collapse:collapse;font-size:13px">
<tr style="background:#f1f3f5"><th align="left">Strategy</th><th align="left">Pair/TF</th><th>Trades</th><th>Win rate</th><th>PF</th><th>Max DD %</th></tr>
{% for s in strategy_perf %}<tr><td>{{ s.strategy }}</td><td>{{ s.pair }} {{ s.timeframe }}</td><td align="right">{{ s.total_trades }}</td><td align="right">{{ s.win_rate }}</td><td align="right">{{ s.profit_factor }}</td><td align="right">{{ s.max_drawdown_pct }}</td></tr>{% endfor %}
</table>{% else %}<p>No completed backtests yet.</p>{% endif %}

<h3>8. Market uncertainty</h3><ul>{% for u in uncertainty %}<li>{{ u }}</li>{% endfor %}</ul>
<h3>9. Data availability</h3><ul>{% for d in data_availability %}<li>{{ d }}</li>{% endfor %}</ul>
<p style="font-size:11px;color:#777;border-top:1px solid #ddd;padding-top:8px">{{ disclaimer }}</p>
</div>""")

ALERT_HTML = _env.from_string("""
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:680px;color:#111">
<p style="font-size:12px;color:#555;margin:0">{{ category_label }}</p>
<h2 style="margin:4px 0 12px">{{ title }}</h2>
{% for k, v in facts %}<div><b>{{ k }}:</b> {{ v }}</div>{% endfor %}
{% if body %}<p>{{ body }}</p>{% endif %}
{% if link %}<p><a href="{{ link }}">Open in MarketMind</a></p>{% endif %}
<p style="font-size:11px;color:#777;border-top:1px solid #ddd;padding-top:8px">{{ disclaimer }}</p>
</div>""")


def render_report(kind: str, period: str, data: dict) -> tuple[str, str, str]:
    """Return (subject, html, text)."""
    title = "MarketMind AI — Daily Market Report" if kind == "daily" else "MarketMind AI — Weekly Research Report"
    ctx = {"title": title, "period": period, "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M"),
           "disclaimer": DISCLAIMER, **{k: data.get(k, []) for k in
           ("movements", "gbp_usd_news", "intl_news", "events", "research", "strategy_perf", "uncertainty", "data_availability", "signals")},
           "signals_wait": data.get("signals_wait", 0)}
    html = REPORT_HTML.render(**ctx)
    lines = [title, period, ""]
    lines += ["MOVEMENTS"] + [f"  {m['pair']}: {m['close']} ({m['change_pct']:+.2f}%)" for m in ctx["movements"]]
    lines += ["", "RESEARCH"] + ([f"  {r['pair']} {r['direction']} score {r['score']} ({r['confidence']})" for r in ctx["research"]]
                                 or ["  No pair met the research criteria."])
    lines += ["", "BUY / SELL / WAIT RESEARCH SIGNALS (hypothetical research labels)"]
    lines += ([f"  {s['classification']} {s['pair']} {s['timeframe']} — confidence {s['confidence']}/100 — {s['main_reason']}" for s in ctx["signals"]]
              or ["  No sufficiently strong research scenario detected."])
    lines += ["", "EVENTS"] + [f"  {e['scheduled_at']} {e['currency']} {e['event_name']}" for e in ctx["events"]]
    lines += ["", "UNCERTAINTY"] + [f"  - {u}" for u in ctx["uncertainty"]]
    lines += ["", DISCLAIMER]
    return f"{title} — {period}", html, "\n".join(lines)


def render_alert(category_label: str, title: str, facts: list[tuple[str, str]], body: str = "", link: str | None = None) -> tuple[str, str]:
    html = ALERT_HTML.render(category_label=category_label, title=title, facts=facts, body=body, link=link, disclaimer=DISCLAIMER)
    text = "\n".join([category_label, title, ""] + [f"{k}: {v}" for k, v in facts] + ["", body, "", DISCLAIMER])
    return html, text


def movement_rows(frames: dict[str, "object"], pip_sizes: dict[str, float], meta: dict[str, dict]) -> list[dict]:
    """frames: pair -> daily or hourly candle DataFrame covering the period (first open → last close)."""
    rows = []
    for pair, df in frames.items():
        if df is None or len(df) == 0:
            continue
        first_open, last_close = float(df["open"].iloc[0]), float(df["close"].iloc[-1])
        rng = (float(df["high"].max()) - float(df["low"].min())) / pip_sizes[pair]
        rows.append({"pair": pair, "close": round(last_close, 5), "change_pct": round(100 * (last_close / first_open - 1), 3),
                     "range_pips": round(rng, 1), "provider": meta.get(pair, {}).get("provider", "?"),
                     "freshness": meta.get(pair, {}).get("freshness", "?")})
    return sorted(rows, key=lambda r: -abs(r["change_pct"]))
