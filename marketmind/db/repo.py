"""Repository functions: every read/write the agents and API perform, as explicit parameterised SQL."""
from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from typing import Any

import pandas as pd
from sqlalchemy import text
from sqlalchemy.engine import Connection

from ..config import get_settings
from ..core.security import SecretBox
from ..worker.sql import UPSERT_CANDLES
from . import signal_sql as ssql

J = json.dumps


def _rows(conn: Connection, sql: str, **p) -> list[dict]:
    return [dict(r._mapping) for r in conn.execute(text(sql), p)]


def _one(conn: Connection, sql: str, **p) -> dict | None:
    r = conn.execute(text(sql), p).first()
    return dict(r._mapping) if r else None


def now() -> datetime:
    return datetime.now(timezone.utc)


# ------------------------------------------------------------------ settings & credentials
def get_setting(conn, key: str, default: Any = None) -> Any:
    r = _one(conn, "SELECT value FROM settings WHERE key = :k", k=key)
    return default if r is None else r["value"]


def set_setting(conn, key: str, value: Any, user_id: int | None = None) -> None:
    conn.execute(text("""INSERT INTO settings(key, value, updated_by) VALUES (:k, CAST(:v AS jsonb), :u)
                         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by"""),
                 {"k": key, "v": J(value), "u": user_id})


def credential(conn, provider: str, name: str) -> str | None:
    """Admin-stored (encrypted) credential takes precedence over the environment variable of the same name."""
    import os
    r = _one(conn, "SELECT encrypted_value FROM provider_credentials WHERE provider = :p AND name = :n", p=provider, n=name)
    if r:
        key = get_settings().secrets_key
        if key:
            return SecretBox(key).decrypt(r["encrypted_value"])
    return os.environ.get(name) or None


def set_credential(conn, provider: str, name: str, value: str, user_id: int | None) -> None:
    key = get_settings().secrets_key
    if not key:
        raise ValueError("MARKETMIND_SECRETS_KEY must be set before credentials can be stored in the database")
    conn.execute(text("""INSERT INTO provider_credentials(provider, name, encrypted_value, updated_by) VALUES (:p, :n, :v, :u)
                         ON CONFLICT (provider, name) DO UPDATE SET encrypted_value = EXCLUDED.encrypted_value, updated_at = now(),
                         updated_by = EXCLUDED.updated_by"""), {"p": provider, "n": name, "v": SecretBox(key).encrypt(value), "u": user_id})


def delete_credential(conn, provider: str, name: str) -> None:
    conn.execute(text("DELETE FROM provider_credentials WHERE provider = :p AND name = :n"), {"p": provider, "n": name})


def credential_status(conn) -> dict[str, dict[str, str]]:
    import os
    from ..config import CREDENTIAL_NAMES
    stored = {(r["provider"], r["name"]) for r in _rows(conn, "SELECT provider, name FROM provider_credentials")}
    out = {}
    for prov, names in CREDENTIAL_NAMES.items():
        out[prov] = {n: ("database (encrypted)" if (prov, n) in stored else "environment" if os.environ.get(n) else "missing") for n in names}
    return out


# ------------------------------------------------------------------ provider status
def provider_ok(conn, provider: str, kind: str, capabilities: dict | None = None) -> dict | None:
    prev = _one(conn, "SELECT consecutive_failures FROM provider_status WHERE provider = :p", p=provider)
    conn.execute(text("""INSERT INTO provider_status(provider, kind, last_success_at, consecutive_failures, capabilities)
                         VALUES (:p, :k, now(), 0, CAST(:c AS jsonb))
                         ON CONFLICT (provider) DO UPDATE SET last_success_at = now(), consecutive_failures = 0,
                         circuit_open_until = NULL, capabilities = COALESCE(CAST(:c AS jsonb), provider_status.capabilities)"""),
                 {"p": provider, "k": kind, "c": J(capabilities) if capabilities else None})
    return prev


def provider_failed(conn, provider: str, kind: str, error: str, open_minutes: int = 0) -> int:
    r = _one(conn, """INSERT INTO provider_status(provider, kind, last_error_at, last_error, consecutive_failures, circuit_open_until)
                      VALUES (:p, :k, now(), :e, 1, CASE WHEN :m > 0 THEN now() + make_interval(mins => :m) END)
                      ON CONFLICT (provider) DO UPDATE SET last_error_at = now(), last_error = :e,
                      consecutive_failures = provider_status.consecutive_failures + 1,
                      circuit_open_until = CASE WHEN :m > 0 THEN now() + make_interval(mins => :m) ELSE provider_status.circuit_open_until END
                      RETURNING consecutive_failures""", p=provider, k=kind, e=error[:1000], m=open_minutes)
    return r["consecutive_failures"]


def circuit_open(conn, provider: str) -> bool:
    r = _one(conn, "SELECT circuit_open_until > now() AS open FROM provider_status WHERE provider = :p", p=provider)
    return bool(r and r["open"])


def provider_statuses(conn) -> list[dict]:
    return _rows(conn, "SELECT * FROM provider_status ORDER BY kind, provider")


# ------------------------------------------------------------------ pairs, candles, quotes
def pairs(conn, enabled_only: bool = True) -> list[dict]:
    sql = "SELECT * FROM currency_pairs" + (" WHERE enabled" if enabled_only else "") + " ORDER BY id"
    return _rows(conn, sql)


def pair_by_symbol(conn, symbol: str) -> dict | None:
    return _one(conn, "SELECT * FROM currency_pairs WHERE symbol = :s", s=symbol)


def upsert_candles(conn, pair_id: int, timeframe: str, df: pd.DataFrame, provider: str, price_type: str, volume_type: str) -> int:
    if df.empty:
        return 0
    rows = [{"pair_id": pair_id, "timeframe": timeframe, "ts": ts.to_pydatetime(), "open": float(r.open), "high": float(r.high),
             "low": float(r.low), "close": float(r.close), "volume": None if pd.isna(r.volume) else float(r.volume),
             "volume_type": volume_type, "price_type": price_type, "provider": provider}
            for ts, r in df.iterrows()]
    for i in range(0, len(rows), 2000):
        conn.execute(text(UPSERT_CANDLES), rows[i:i + 2000])
    return len(rows)


def last_candle_ts(conn, pair_id: int, timeframe: str) -> datetime | None:
    r = _one(conn, "SELECT max(ts) AS ts FROM candles WHERE pair_id = :p AND timeframe = :tf", p=pair_id, tf=timeframe)
    return r["ts"] if r else None


def first_candle_ts(conn, pair_id: int, timeframe: str) -> datetime | None:
    r = _one(conn, "SELECT min(ts) AS ts FROM candles WHERE pair_id = :p AND timeframe = :tf", p=pair_id, tf=timeframe)
    return r["ts"] if r else None


def load_candles(conn, pair_id: int, timeframe: str, limit: int | None = None, since: datetime | None = None,
                 until: datetime | None = None) -> pd.DataFrame:
    where, p = ["pair_id = :p", "timeframe = :tf"], {"p": pair_id, "tf": timeframe}
    if since:
        where.append("ts >= :since"); p["since"] = since
    if until:
        where.append("ts <= :until"); p["until"] = until
    sql = f"SELECT ts, open, high, low, close, volume, provider FROM candles WHERE {' AND '.join(where)} ORDER BY ts DESC"
    if limit:
        sql += " LIMIT :lim"; p["lim"] = limit
    df = pd.DataFrame(_rows(conn, sql, **p))
    if df.empty:
        return pd.DataFrame(columns=["open", "high", "low", "close", "volume", "provider"], index=pd.DatetimeIndex([], tz="UTC", name="ts"))
    df["ts"] = pd.to_datetime(df["ts"], utc=True)
    return df.sort_values("ts").set_index("ts")


def upsert_quote(conn, pair_id: int, q, pip: float) -> None:
    spread = round((q.ask - q.bid) / pip, 2) if q.bid is not None and q.ask is not None else None
    conn.execute(text("""INSERT INTO quotes(pair_id, bid, ask, last, spread_pips, quote_ts, provider, price_mode, fetched_at)
                         VALUES (:p, :b, :a, :l, :s, :ts, :prov, :mode, now())
                         ON CONFLICT (pair_id) DO UPDATE SET bid=EXCLUDED.bid, ask=EXCLUDED.ask, last=EXCLUDED.last,
                         spread_pips=EXCLUDED.spread_pips, quote_ts=EXCLUDED.quote_ts, provider=EXCLUDED.provider,
                         price_mode=EXCLUDED.price_mode, fetched_at=now()"""),
                 {"p": pair_id, "b": q.bid, "a": q.ask, "l": q.last if q.last is not None else q.mid, "s": spread, "ts": q.ts,
                  "prov": q.provider, "mode": q.price_mode})


def quotes(conn) -> list[dict]:
    return _rows(conn, """SELECT p.symbol, p.pip_size, p.spread_pips_assumption, q.* FROM currency_pairs p
                          LEFT JOIN quotes q ON q.pair_id = p.id WHERE p.enabled ORDER BY p.id""")


def add_dq_report(conn, pair_id: int, timeframe: str, provider: str, rep: dict, fresh: str, note: str | None = None) -> None:
    conn.execute(text("""INSERT INTO data_quality_reports(pair_id, timeframe, provider, rows_received, rows_stored, duplicates_removed,
                         invalid_rows, missing_candles, gaps, last_candle_ts, freshness, note)
                         VALUES (:p, :tf, :prov, :ri, :ro, :dup, :inv, :miss, CAST(:gaps AS jsonb), :last, :fresh, :note)"""),
                 {"p": pair_id, "tf": timeframe, "prov": provider, "ri": rep["rows_in"], "ro": rep["rows_out"],
                  "dup": rep["exact_duplicates"] + rep["conflicting_duplicates"], "inv": rep["invalid_rows"],
                  "miss": rep["missing_candles"], "gaps": J(rep["gaps"]), "last": rep["last_ts"], "fresh": fresh, "note": note})


def latest_dq(conn) -> list[dict]:
    return _rows(conn, """SELECT DISTINCT ON (d.pair_id, d.timeframe) p.symbol, d.* FROM data_quality_reports d
                          JOIN currency_pairs p ON p.id = d.pair_id ORDER BY d.pair_id, d.timeframe, d.checked_at DESC""")


def candle_coverage(conn) -> list[dict]:
    return _rows(conn, """SELECT p.symbol, c.timeframe, count(*) AS bars, min(c.ts) AS first_ts, max(c.ts) AS last_ts,
                          max(c.provider) AS provider FROM candles c JOIN currency_pairs p ON p.id = c.pair_id
                          GROUP BY p.symbol, c.timeframe ORDER BY p.symbol, c.timeframe""")


# ------------------------------------------------------------------ news & calendar
def news_sources(conn, enabled_only: bool = True) -> list[dict]:
    return _rows(conn, "SELECT * FROM news_sources" + (" WHERE enabled" if enabled_only else "") + " ORDER BY id")


def mark_source(conn, sid: int, ok: bool, error: str | None = None) -> None:
    conn.execute(text("""UPDATE news_sources SET last_fetched_at = now(), last_status = :s, last_error = :e,
                         consecutive_failures = CASE WHEN :ok THEN 0 ELSE consecutive_failures + 1 END WHERE id = :id"""),
                 {"s": "ok" if ok else "error", "e": error, "ok": ok, "id": sid})


def recent_news_keys(conn, hours: int = 72) -> list[dict]:
    return _rows(conn, "SELECT id, fingerprint, title_key, published_at FROM news_items WHERE fetched_at > now() - make_interval(hours => :h)", h=hours)


def insert_news(conn, source_id: int, it) -> int | None:
    r = _one(conn, """INSERT INTO news_items(source_id, fingerprint, title_key, headline, publisher, url, published_at, summary,
                      currencies, category, nature, relevance, interpretation, confidence, uncertainty, historical_context, timestamp_note)
                      VALUES (:sid, :fp, :tk, :h, :pub, :url, :pa, :sum, :ccy, :cat, :nat, :rel, CAST(:interp AS jsonb), :conf, :unc, :hist, :tsn)
                      ON CONFLICT (fingerprint) DO NOTHING RETURNING id""",
             sid=source_id, fp=it.fingerprint, tk=it.title_key, h=it.headline, pub=it.publisher, url=it.url, pa=it.published_at,
             sum=it.summary, ccy=it.currencies, cat=it.category, nat=it.nature, rel=it.relevance, interp=J(it.interpretation),
             conf=it.confidence, unc=it.uncertainty, hist=getattr(it, "historical_context", None), tsn=it.timestamp_note or None)
    return r["id"] if r else None


def bump_duplicate(conn, news_id: int) -> None:
    conn.execute(text("UPDATE news_items SET duplicate_count = duplicate_count + 1 WHERE id = :i"), {"i": news_id})


def news(conn, currency: str | None = None, nature: str | None = None, hours: int | None = None, limit: int = 100,
         min_relevance: float = 0.0) -> list[dict]:
    where, p = ["relevance >= :mr"], {"mr": min_relevance, "lim": limit}
    if currency:
        where.append(":c = ANY(currencies)"); p["c"] = currency
    if nature:
        where.append("nature = :n"); p["n"] = nature
    if hours:
        where.append("COALESCE(published_at, fetched_at) > now() - make_interval(hours => :h)"); p["h"] = hours
    return _rows(conn, f"SELECT * FROM news_items WHERE {' AND '.join(where)} ORDER BY COALESCE(published_at, fetched_at) DESC LIMIT :lim", **p)


def last_event_value(conn, currency: str, keyword: str) -> dict | None:
    return _one(conn, """SELECT event_name, actual, forecast, previous, scheduled_at FROM economic_events
                         WHERE currency = :c AND event_name ILIKE :k AND actual IS NOT NULL ORDER BY scheduled_at DESC LIMIT 1""",
                c=currency, k=f"%{keyword}%")


def upsert_event(conn, e) -> None:
    conn.execute(text("""INSERT INTO economic_events(source, source_event_id, dedup_key, event_name, country, currency, scheduled_at,
                         importance, previous, forecast, actual, unit, source_url)
                         VALUES (:s, :sid, :k, :n, :c, :ccy, :at, :imp, :prev, :fc, :act, :unit, :url)
                         ON CONFLICT (dedup_key) DO UPDATE SET scheduled_at = EXCLUDED.scheduled_at, importance = EXCLUDED.importance,
                         previous = EXCLUDED.previous, forecast = EXCLUDED.forecast, actual = EXCLUDED.actual, updated_at = now()"""),
                 {"s": e.source, "sid": e.source_event_id, "k": e.dedup_key, "n": e.event_name, "c": e.country, "ccy": e.currency,
                  "at": e.scheduled_at, "imp": e.importance, "prev": e.previous, "fc": e.forecast, "act": e.actual, "unit": e.unit,
                  "url": e.source_url})


def events(conn, start: datetime, end: datetime, min_importance: int = 1, currency: str | None = None) -> list[dict]:
    sql = "SELECT * FROM economic_events WHERE scheduled_at BETWEEN :a AND :b AND importance >= :i"
    p = {"a": start, "b": end, "i": min_importance}
    if currency:
        sql += " AND currency = :c"; p["c"] = currency
    return _rows(conn, sql + " ORDER BY scheduled_at", **p)


# ------------------------------------------------------------------ strategies, research, backtests
def strategies(conn) -> list[dict]:
    return _rows(conn, "SELECT * FROM strategies ORDER BY slug")


def update_strategy(conn, slug: str, enabled: bool | None, params: dict | None, timeframes: list[str] | None) -> None:
    conn.execute(text("""UPDATE strategies SET enabled = COALESCE(:e, enabled), params = COALESCE(CAST(:p AS jsonb), params),
                         timeframes = COALESCE(:tf, timeframes), updated_at = now() WHERE slug = :s"""),
                 {"e": enabled, "p": J(params) if params is not None else None, "tf": timeframes, "s": slug})


def best_oos_stats(conn, slug: str, pair: str, timeframe: str) -> dict | None:
    return _one(conn, """SELECT oos_metrics FROM backtest_runs WHERE status='done' AND strategy_slug=:s AND pair=:p AND timeframe=:tf
                         AND oos_metrics IS NOT NULL ORDER BY finished_at DESC LIMIT 1""", s=slug, p=pair, tf=timeframe)


def save_research(conn, scan_id: str, r: dict, explanation: str, source: str) -> int:
    row = _one(conn, """INSERT INTO research_snapshots(scan_id, pair, direction, score, confidence, qualifies, payload, explanation, explanation_source)
                        VALUES (:sid, :pair, :d, :sc, :c, :q, CAST(:pl AS jsonb), :ex, :src) RETURNING id""",
               sid=scan_id, pair=r["pair"], d=r["direction"], sc=r["score"], c=r["confidence"], q=r["qualifies"],
               pl=J(r, default=str), ex=explanation, src=source)
    return row["id"]


def save_scenarios(conn, snapshot_id: int, pair: str, items: list[dict]) -> None:
    for s in items:
        conn.execute(text("INSERT INTO scenarios(snapshot_id, pair, kind, payload) VALUES (:i, :p, :k, CAST(:pl AS jsonb))"),
                     {"i": snapshot_id, "p": pair, "k": s["kind"], "pl": J(s, default=str)})


def latest_scan(conn) -> list[dict]:
    return _rows(conn, """SELECT * FROM research_snapshots WHERE scan_id = (SELECT scan_id FROM research_snapshots ORDER BY created_at DESC LIMIT 1)
                          ORDER BY score DESC""")


def scenarios_for(conn, snapshot_id: int) -> list[dict]:
    return _rows(conn, "SELECT * FROM scenarios WHERE snapshot_id = :i ORDER BY id", i=snapshot_id)


def create_backtest(conn, user_id, mode, slug, pair, tf, params, config) -> int:
    return _one(conn, """INSERT INTO backtest_runs(created_by, mode, strategy_slug, pair, timeframe, params, config)
                         VALUES (:u, :m, :s, :p, :tf, CAST(:pa AS jsonb), CAST(:c AS jsonb)) RETURNING id""",
                u=user_id, m=mode, s=slug, p=pair, tf=tf, pa=J(params), c=J(config))["id"]


def update_backtest(conn, run_id: int, **f) -> None:
    sets, p = [], {"id": run_id}
    for k, v in f.items():
        if k in ("metrics", "oos_metrics", "folds", "equity_curve"):
            sets.append(f"{k} = CAST(:{k} AS jsonb)"); p[k] = J(v, default=str)
        else:
            sets.append(f"{k} = :{k}"); p[k] = v
    conn.execute(text(f"UPDATE backtest_runs SET {', '.join(sets)} WHERE id = :id"), p)


def save_trades(conn, run_id: int, trades: list[dict]) -> None:
    if trades:
        conn.execute(text("""INSERT INTO backtest_trades(run_id, sample, direction, entry_ts, entry_price, stop, target, exit_ts,
                             exit_price, exit_reason, pips, r_multiple, bars_held) VALUES (:run, :sample, :direction, :entry_ts,
                             :entry_price, :stop, :target, :exit_ts, :exit_price, :exit_reason, :pips, :r_multiple, :bars_held)"""),
                     [{**t, "run": run_id} for t in trades])


def backtests(conn, limit: int = 100) -> list[dict]:
    return _rows(conn, """SELECT id, created_at, status, mode, strategy_slug, pair, timeframe, metrics, oos_metrics, error, finished_at,
                          data_from, data_to, data_provider FROM backtest_runs ORDER BY id DESC LIMIT :l""", l=limit)


def backtest(conn, run_id: int) -> dict | None:
    return _one(conn, "SELECT * FROM backtest_runs WHERE id = :i", i=run_id)


def backtest_trades(conn, run_id: int) -> list[dict]:
    return _rows(conn, "SELECT * FROM backtest_trades WHERE run_id = :i ORDER BY entry_ts", i=run_id)


def performance_summary(conn) -> list[dict]:
    """Latest completed run per strategy/pair/timeframe, preferring out-of-sample metrics."""
    return _rows(conn, """SELECT DISTINCT ON (strategy_slug, pair, timeframe) strategy_slug AS strategy, pair, timeframe, mode,
                          COALESCE(oos_metrics, metrics) AS m, finished_at FROM backtest_runs WHERE status = 'done'
                          ORDER BY strategy_slug, pair, timeframe, finished_at DESC""")


# ------------------------------------------------------------------ paper portfolio
def paper_account(conn) -> dict:
    return _one(conn, "SELECT * FROM paper_accounts ORDER BY id LIMIT 1")


def paper_positions(conn, account_id: int) -> list[dict]:
    return _rows(conn, "SELECT * FROM paper_positions WHERE account_id = :a ORDER BY id", a=account_id)


# ------------------------------------------------------------------ alerts / notifications / reports
def alert_rules(conn) -> list[dict]:
    return _rows(conn, "SELECT * FROM alert_rules ORDER BY category")


def was_sent(conn, dedup_key: str, since: datetime | None) -> bool:
    sql = "SELECT 1 FROM notifications WHERE dedup_key = :k AND status = 'sent'"
    p = {"k": dedup_key}
    if since:
        sql += " AND sent_at >= :s"; p["s"] = since
    return _one(conn, sql + " LIMIT 1", **p) is not None


def sent_count(conn, since: datetime) -> int:
    return _one(conn, "SELECT count(*) AS n FROM notifications WHERE status = 'sent' AND sent_at >= :s", s=since)["n"]


def log_notification(conn, c, recipients: list[str], status: str, reason: str | None = None, error: str | None = None) -> int:
    return _one(conn, """INSERT INTO notifications(category, dedup_key, subject, body_html, body_text, recipients, status, reason, error,
                         attempts, sent_at) VALUES (:cat, :k, :s, :h, :t, :r, :st, :re, :err, :att, CASE WHEN :st = 'sent' THEN now() END)
                         RETURNING id""", cat=c.category, k=c.dedup_key, s=c.subject, h=c.html, t=c.text, r=recipients, st=status,
                re=reason, err=error, att=0 if status == "suppressed" else 1)["id"]


def notifications(conn, limit: int = 100) -> list[dict]:
    return _rows(conn, """SELECT id, category, subject, recipients, status, reason, error, created_at, sent_at FROM notifications
                          ORDER BY id DESC LIMIT :l""", l=limit)


def save_report(conn, kind: str, start: datetime, end: datetime, subject: str, payload: dict, html: str) -> int | None:
    r = _one(conn, """INSERT INTO reports(kind, period_start, period_end, subject, payload, html) VALUES (:k, :a, :b, :s, CAST(:p AS jsonb), :h)
                      ON CONFLICT (kind, period_start) DO NOTHING RETURNING id""", k=kind, a=start, b=end, s=subject, p=J(payload, default=str), h=html)
    return r["id"] if r else None


# ------------------------------------------------------------------ operations
def heartbeat(conn, agent: str, status: str = "ok", details: dict | None = None) -> None:
    conn.execute(text("""INSERT INTO agent_heartbeats(agent, last_seen, status, details) VALUES (:a, now(), :s, CAST(:d AS jsonb))
                         ON CONFLICT (agent) DO UPDATE SET last_seen = now(), status = EXCLUDED.status, details = EXCLUDED.details"""),
                 {"a": agent, "s": status, "d": J(details or {}, default=str)})


def heartbeats(conn) -> list[dict]:
    return _rows(conn, "SELECT *, extract(epoch FROM now() - last_seen) AS age_seconds FROM agent_heartbeats ORDER BY agent")


def system_event(conn, level: str, component: str, message: str, details: dict | None = None) -> None:
    conn.execute(text("INSERT INTO system_events(level, component, message, details) VALUES (:l, :c, :m, CAST(:d AS jsonb))"),
                 {"l": level, "c": component, "m": message[:2000], "d": J(details or {}, default=str)})


def system_events(conn, limit: int = 200, level: str | None = None) -> list[dict]:
    if level:
        return _rows(conn, "SELECT * FROM system_events WHERE level = :lv ORDER BY id DESC LIMIT :l", l=limit, lv=level)
    return _rows(conn, "SELECT * FROM system_events ORDER BY id DESC LIMIT :l", l=limit)


def job_schedules(conn) -> list[dict]:
    return _rows(conn, "SELECT * FROM job_schedules ORDER BY name")


def job_runs(conn, limit: int = 100) -> list[dict]:
    return _rows(conn, "SELECT * FROM job_runs ORDER BY id DESC LIMIT :l", l=limit)


def audit(conn, user_id: int | None, action: str, target: str | None = None, details: dict | None = None, ip: str | None = None) -> None:
    conn.execute(text("INSERT INTO audit_logs(user_id, action, target, details, ip) VALUES (:u, :a, :t, CAST(:d AS jsonb), :ip)"),
                 {"u": user_id, "a": action, "t": target, "d": J(details or {}, default=str), "ip": ip})


def audit_logs(conn, limit: int = 200) -> list[dict]:
    return _rows(conn, """SELECT a.*, u.email FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT :l""", l=limit)


def prune(conn, days_events: int = 30, days_runs: int = 30) -> None:
    conn.execute(text("DELETE FROM sessions WHERE expires_at < now() OR revoked"))
    conn.execute(text("DELETE FROM system_events WHERE ts < now() - make_interval(days => :d)"), {"d": days_events})
    conn.execute(text("DELETE FROM job_runs WHERE started_at < now() - make_interval(days => :d)"), {"d": days_runs})
    conn.execute(text("DELETE FROM data_quality_reports WHERE checked_at < now() - interval '14 days'"))


# ------------------------------------------------------------------ research signals (BUY / SELL / WAIT)
def _iso(v):
    return v.isoformat() if isinstance(v, datetime) else v


def current_signal(conn, pair: str, timeframe: str) -> dict | None:
    return _one(conn, ssql.CURRENT_SIGNAL, pair=pair, timeframe=timeframe)


def last_signal_notified_at(conn, pair: str, timeframe: str) -> datetime | None:
    r = _one(conn, ssql.LAST_NOTIFIED, pair=pair, timeframe=timeframe)
    return r["ts"] if r else None


def _json_safe(o):
    """NaN / infinity are not valid JSON for PostgreSQL jsonb — store them as null instead of failing the write."""
    if isinstance(o, float):
        return o if math.isfinite(o) else None
    if isinstance(o, dict):
        return {k: _json_safe(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_json_safe(v) for v in o]
    return o


def _signal_latest(sig: dict) -> dict:
    return {"confidence": sig["confidence"]["score"], "observed_price": sig.get("observed_price"), "observed_at": sig.get("observed_at"),
            "freshness": sig.get("freshness"), "evaluated_at": sig.get("detected_at"), "confirmations": sig.get("confirmations"),
            "contradictions": sig.get("contradictions")}


def insert_signal(conn, sig: dict, change_type: str, previous_classification: str | None, notify_state: str,
                  notify_after: datetime | None, episode_notified: bool) -> int:
    """Retire the current row for this pair/timeframe (if any) and store the new classification as current."""
    conn.execute(text(ssql.SUPERSEDE_SIGNAL), {"pair": sig["pair"], "timeframe": sig["timeframe"]})
    return _one(conn, ssql.INSERT_SIGNAL, pair=sig["pair"], timeframe=sig["timeframe"], classification=sig["classification"],
                previous_classification=previous_classification, change_type=change_type, confidence=sig["confidence"]["score"],
                fingerprint=sig["fingerprint"], observed_price=sig.get("observed_price"), observed_at=sig.get("observed_at"),
                provider=sig.get("provider"), freshness=sig.get("freshness"), main_reason=sig.get("main_reason", "")[:1000],
                explanation=sig.get("explanation", ""), payload=J(_json_safe(sig), default=str), notify_state=notify_state, notify_after=notify_after,
                episode_notified=episode_notified)["id"]


def touch_signal(conn, row_id: int, sig: dict, replace_payload: bool) -> None:
    latest = J(_json_safe(_signal_latest(sig)), default=str)
    if not replace_payload:
        conn.execute(text(ssql.TOUCH_SIGNAL), {"id": row_id, "latest": latest})
        return
    conn.execute(text(ssql.TOUCH_SIGNAL_REPLACE), {
        "id": row_id, "latest": latest, "payload": J(_json_safe(sig), default=str), "confidence": sig["confidence"]["score"],
        "main_reason": sig.get("main_reason", "")[:1000], "explanation": sig.get("explanation", ""), "observed_price": sig.get("observed_price"),
        "observed_at": sig.get("observed_at"), "provider": sig.get("provider"), "freshness": sig.get("freshness")})


def pending_signal_notifications(conn, max_attempts: int) -> list[dict]:
    return _rows(conn, ssql.PENDING_SIGNALS, max_attempts=max_attempts)


def set_signal_notify(conn, row_id: int, state: str, note: str | None, count_attempt: bool) -> None:
    conn.execute(text(ssql.SET_SIGNAL_NOTIFY), {"id": row_id, "state": state, "note": (note or None) and str(note)[:500],
                                                "inc": 1 if count_attempt else 0})


def current_signals(conn) -> list[dict]:
    return _rows(conn, ssql.CURRENT_SIGNALS)


def signal_by_id(conn, signal_id: int) -> dict | None:
    return _one(conn, ssql.SIGNAL_BY_ID, id=signal_id)


def signals(conn, classification: str | None = None, pair: str | None = None, timeframe: str | None = None,
            date_from: datetime | None = None, date_to: datetime | None = None, current_only: bool = False, limit: int = 200) -> list[dict]:
    return _rows(conn, ssql.SIGNALS_FILTERED, cls=classification, pair=pair, tf=timeframe, dfrom=date_from, dto=date_to,
                 current_only=current_only, lim=limit)


def signal_backtests(conn, pair: str) -> list[dict]:
    """Latest completed backtest per strategy/timeframe for a pair, flattened for the signal engine."""
    out = []
    for r in _rows(conn, ssql.SIGNAL_BACKTESTS, pair=pair):
        m = r["m"] or {}
        if not m.get("total_trades"):
            continue
        out.append({"strategy": r["strategy"], "timeframe": r["timeframe"], "mode": r["mode"], "is_oos": bool(r["is_oos"]),
                    "total_trades": m.get("total_trades"), "win_rate": m.get("win_rate"), "profit_factor": m.get("profit_factor"),
                    "expectancy_r": m.get("expectancy_r"), "max_drawdown_pct": m.get("max_drawdown_pct"), "sharpe": m.get("sharpe"),
                    "costs": m.get("costs") or {}, "sample_warning": m.get("sample_warning"), "data_from": _iso(r["data_from"]),
                    "data_to": _iso(r["data_to"]), "data_provider": r["data_provider"], "finished_at": _iso(r["finished_at"])})
    return out


def released_events(conn, hours: int, min_importance: int) -> list[dict]:
    return _rows(conn, ssql.RELEASED_EVENTS, hours=hours, min_importance=min_importance)


def mark_results_sent(conn, ids: list[int]) -> None:
    if ids:
        conn.execute(text(ssql.MARK_RESULTS_SENT), {"ids": ids})


def last_candle_per_pair(conn, timeframe: str) -> list[dict]:
    return _rows(conn, ssql.LAST_CANDLE_PER_PAIR, tf=timeframe)


def calendar_last_success(conn) -> datetime | None:
    r = _one(conn, ssql.CALENDAR_LAST_SUCCESS)
    return r["ts"] if r else None


def news_last_fetch(conn) -> datetime | None:
    r = _one(conn, ssql.NEWS_LAST_FETCH)
    return r["ts"] if r else None
