/* MarketMind AI dashboard — vanilla JS SPA (no build step). Every control calls a real API endpoint. */
"use strict";

const S = { user: null, csrf: null, tz: null, timer: null };
const $ = (s, el = document) => el.querySelector(s);
const main = () => $("#main");
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const TZS = [LOCAL_TZ, "UTC", "Europe/London", "America/New_York", "Europe/Berlin", "Asia/Tokyo", "Asia/Karachi", "Asia/Dubai", "Australia/Sydney"]
  .filter((v, i, a) => a.indexOf(v) === i);
const TFS = ["1m", "5m", "15m", "30m", "1h", "4h", "1d", "1w"];

function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (_) { return null; } }
function esc(v) { return String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function num(v, d = 2) { return v === null || v === undefined || Number.isNaN(+v) ? "–" : (+v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d }); }
function px(v, pair) { return v == null ? "–" : (+v).toFixed(pair && pair.includes("JPY") ? 3 : 5); }
function ts(iso, withDate = true) {
  if (!iso) return "–";
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return esc(iso);
  return new Intl.DateTimeFormat(undefined, { timeZone: S.tz, year: withDate ? "numeric" : undefined, month: withDate ? "short" : undefined,
    day: withDate ? "2-digit" : undefined, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}
function ago(iso) { if (!iso) return "never"; const s = (Date.now() - new Date(iso)) / 1000; return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 172800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; }
function pill(t, cls) { return `<span class="pill ${esc(cls ?? t)}">${esc(t)}</span>`; }
function card(title, body, extra = "", cls = "") { return `<section class="card ${cls}"><h3><span>${title}</span><span class="muted small">${extra}</span></h3>${body}</section>`; }
function empty(msg) { return `<div class="empty">${esc(msg)}</div>`; }
function isRole(r) { const rank = { viewer: 1, analyst: 2, admin: 3 }; return S.user && rank[S.user.role] >= rank[r]; }
function pairPath(p) { return p.replace("/", "/"); }
function toast(msg, err = false) { const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), 5000); }

function table(cols, rows, emptyMsg = "No data.") {
  if (!rows || !rows.length) return empty(emptyMsg);
  const head = cols.map(c => `<th class="${c.num ? "num" : ""}">${esc(c.label)}</th>`).join("");
  const body = rows.map(r => `<tr>${cols.map(c => `<td class="${c.num ? "num" : ""}">${c.f ? c.f(r) : esc(r[c.k])}</td>`).join("")}</tr>`).join("");
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

async function api(path, { method = "GET", body, form } = {}) {
  const opt = { method, headers: {}, credentials: "same-origin" };
  if (method !== "GET") opt.headers["X-CSRF-Token"] = S.csrf || "";
  if (form) opt.body = form;
  else if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  const r = await fetch(path, opt);
  if (r.status === 401 && !path.endsWith("/login")) { showLogin(); throw new Error("Please sign in."); }
  const ct = r.headers.get("content-type") || "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error((data && data.detail) ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail)) : `HTTP ${r.status}`);
  return data;
}

/* ---------------------------------------------------------------- charts (SVG, no external libs) */
function candleChart(candles, overlays = []) {
  if (!candles.length) return empty("No stored candles for this selection yet.");
  const W = 1000, H = 340, L = 8, R = 70, T = 10, B = 24, n = candles.length;
  const lo = Math.min(...candles.map(c => c.l), ...overlays.flatMap(o => o.values.filter(v => v != null)));
  const hi = Math.max(...candles.map(c => c.h), ...overlays.flatMap(o => o.values.filter(v => v != null)));
  const y = v => T + (hi - v) / ((hi - lo) || 1) * (H - T - B);
  const cw = (W - L - R) / n, x = i => L + i * cw + cw / 2;
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Candlestick chart">`;
  for (let k = 0; k <= 4; k++) { const v = lo + (hi - lo) * k / 4; s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#283241" stroke-width="1"/><text x="${W - R + 6}" y="${y(v) + 3}">${v.toFixed(hi > 20 ? 3 : 5)}</text>`; }
  candles.forEach((c, i) => {
    const col = c.c >= c.o ? "#2fbf71" : "#f0565b", bw = Math.max(1, cw * 0.65);
    s += `<line x1="${x(i)}" x2="${x(i)}" y1="${y(c.h)}" y2="${y(c.l)}" stroke="${col}" stroke-width="1"/>`;
    s += `<rect x="${x(i) - bw / 2}" y="${Math.min(y(c.o), y(c.c))}" width="${bw}" height="${Math.max(1, Math.abs(y(c.o) - y(c.c)))}" fill="${col}"/>`;
  });
  overlays.forEach(o => {
    const pts = o.values.map((v, i) => v == null ? null : `${x(i)},${y(v)}`).filter(Boolean).join(" ");
    s += `<polyline points="${pts}" fill="none" stroke="${o.color}" stroke-width="1.4"/>`;
  });
  [0, Math.floor(n / 3), Math.floor(2 * n / 3), n - 1].forEach(i => { s += `<text x="${Math.min(x(i), W - R - 60)}" y="${H - 6}">${esc(ts(candles[i].ts))}</text>`; });
  return s + "</svg>";
}

function lineChart(points, color = "#4da3ff", h = 200) {
  const vals = points.map(p => p[1]).filter(v => v != null);
  if (vals.length < 2) return empty("Not enough points to draw a curve.");
  const W = 1000, H = h, P = 8, R = 70, lo = Math.min(...vals), hi = Math.max(...vals);
  const y = v => P + (hi - v) / ((hi - lo) || 1) * (H - 2 * P - 14), x = i => P + i * (W - P - R) / (points.length - 1);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`;
  [lo, (lo + hi) / 2, hi].forEach(v => { s += `<text x="${W - R + 6}" y="${y(v) + 3}">${num(v, 2)}</text><line x1="${P}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#283241"/>`; });
  s += `<polyline fill="none" stroke="${color}" stroke-width="1.6" points="${points.map((p, i) => `${x(i)},${y(p[1])}`).join(" ")}"/>`;
  return s + "</svg>";
}

/* ---------------------------------------------------------------- pages */
const PAGES = [
  ["overview", "Overview", pOverview], ["market", "Live Forex Market", pMarket], ["pair", "Currency Pair Details", pPair],
  ["news", "News Intelligence", pNews], ["calendar", "Economic Calendar", pCalendar], ["technical", "Technical Analysis", pTechnical],
  ["strategies", "Strategy Library", pStrategies], ["research", "Research Opportunities", pResearch], ["signals", "BUY / SELL Research Signals", pSignals],
  ["backtests", "Backtesting", pBacktests],
  ["portfolio", "Virtual Portfolio", pPortfolio], ["alerts", "Email Alerts", pAlerts], ["reports", "Reports", pReports],
  ["providers", "Data Providers", pProviders], ["system", "System Monitoring", pSystem], ["settings", "Settings", pSettings],
];
let PAIRS = [];

async function loadPairs() { try { const q = await api("/api/market/quotes"); PAIRS = q.quotes.map(x => x.symbol); } catch (_) { PAIRS = []; } }
function pairSelect(name, sel) { return `<select name="${name}">${PAIRS.map(p => `<option ${p === sel ? "selected" : ""}>${esc(p)}</option>`).join("")}</select>`; }
function tfSelect(name, sel, list = TFS) { return `<select name="${name}">${list.map(t => `<option ${t === sel ? "selected" : ""}>${t}</option>`).join("")}</select>`; }
function freshPill(f) { return pill(f || "no_data"); }

async function pOverview() {
  const [d, sb] = await Promise.all([api("/api/overview"), api("/api/signals/board").catch(() => null)]);
  const fresh = d.pairs.reduce((a, p) => (a[p.freshness] = (a[p.freshness] || 0) + 1, a), {});
  const stats = `<div class="grid g4">
    <div class="card stat"><div class="l">Market</div><div class="v">${d.market.market_open ? "Open" : "Closed"}</div><div class="muted small">${esc(d.market.active_sessions.join(" · ") || "no session")}</div></div>
    <div class="card stat"><div class="l">Enabled pairs (${esc(d.primary_timeframe)} freshness)</div><div class="v">${d.pairs.length}</div><div class="small">${Object.entries(fresh).map(([k, v]) => `${pill(k)} ${v}`).join(" ")}</div></div>
    <div class="card stat"><div class="l">System health</div><div class="v">${pill(d.health)}</div><div class="muted small">${d.analysis_paused ? "Analysis PAUSED" : "Analysis running"}</div></div>
    <div class="card stat"><div class="l">Qualifying research setups</div><div class="v">${d.research.filter(r => r.qualifies).length}</div><div class="muted small">latest scan ${d.research[0] ? ago(d.research[0].created_at) : "—"}</div></div></div>`;
  const q = table([{ label: "Pair", f: r => `<a href="#/pair/${pairPath(r.symbol)}">${esc(r.symbol)}</a>` }, { label: "Price", num: 1, f: r => px(r.bid != null ? (r.bid + r.ask) / 2 : r.last, r.symbol) },
    { label: "Spread (pips)", num: 1, f: r => r.spread_pips == null ? '<span class="muted">not provided</span>' : num(r.spread_pips, 1) }, { label: "As of", f: r => r.quote_ts ? `${ts(r.quote_ts)} <span class="muted small">${esc(r.provider)} · ${esc(r.price_mode)}</span>` : '<span class="muted">no data</span>' }], d.quotes, "No quotes yet — configure a market data provider.");
  const res = table([{ label: "Pair", k: "pair" }, { label: "Observation", f: r => pill(r.direction, r.direction) }, { label: "Score", num: 1, f: r => num(r.score, 3) },
    { label: "Confidence", f: r => pill(r.confidence, r.confidence === "high" ? "high-c" : r.confidence) }, { label: "Meets criteria", f: r => r.qualifies ? "yes" : '<span class="muted">no</span>' }], d.research, "No research scan yet.");
  const news = d.news.length ? `<div class="list">${d.news.map(n => `<div class="item"><div class="t"><a href="${esc(n.url)}" target="_blank" rel="noopener">${esc(n.headline)}</a></div><div class="m">${esc(n.publisher)} · ${ts(n.published_at)} · ${pill(n.nature.replace(/_/g, " "), "")} ${esc(n.currencies.join(", "))}</div></div>`).join("")}</div>` : empty("No relevant news in the last 24h.");
  const ev = table([{ label: "Time", f: r => ts(r.scheduled_at) }, { label: "Ccy", k: "currency" }, { label: "Event", k: "event_name" }, { label: "Impact", f: r => pill(["", "low", "medium", "high"][r.importance]) }], d.events, "No medium/high-impact events in the next 48h (or calendar provider not configured).");
  const perf = table([{ label: "Strategy", k: "strategy" }, { label: "Pair/TF", f: r => `${esc(r.pair)} ${esc(r.timeframe)}` }, { label: "OOS trades", num: 1, f: r => r.m.total_trades }, { label: "PF", num: 1, f: r => num(r.m.profit_factor, 2) }, { label: "Win %", num: 1, f: r => num(100 * r.m.win_rate, 1) }], d.strategy_performance, "No strategy has ≥30 out-of-sample trades yet.");
  const notes = table([{ label: "When", f: r => ts(r.created_at) }, { label: "Category", k: "category" }, { label: "Subject", k: "subject" }, { label: "Status", f: r => pill(r.status) }], d.notifications, "No notifications yet.");
  const sigRows = sb ? [...sb.buy, ...sb.sell].slice(0, 6) : [];
  const sigCard = card('BUY / SELL research signals <a class="small" href="#/signals">open page</a>', !sb ? empty("Signals unavailable.") : sigRows.length
    ? table([{ label: "Pair", k: "pair" }, { label: "TF", k: "timeframe" }, { label: "Classification", f: r => pill(r.classification, r.classification) }, { label: "Confidence", num: 1, f: r => `${num(r.confidence, 0)}/100` }, { label: "Detected", f: r => ts(r.detected_at) }], sigRows)
    : empty(sb.evaluated ? "No sufficiently strong research scenario detected." : "No signal scan has run yet."), "hypothetical research labels — not trade instructions");
  main().innerHTML = stats + sigCard + `<div class="grid g2">${card("Market snapshot", q)}${card("Highest-ranked research observations", res, "not predictions")}</div>
    <div class="grid g2">${card("Important news (24h)", news)}${card("Upcoming economic events", ev)}</div>
    <div class="grid g2">${card("Strategy performance (out-of-sample)", perf)}${card("Recent email notifications", notes)}</div>`;
}

async function pMarket() {
  const [q, dq] = await Promise.all([api("/api/market/quotes"), api("/api/market/data-quality")]);
  main().innerHTML = card("Live prices", table([{ label: "Pair", f: r => `<a href="#/pair/${pairPath(r.symbol)}">${esc(r.symbol)}</a>` },
    { label: "Bid", num: 1, f: r => px(r.bid, r.symbol) }, { label: "Ask", num: 1, f: r => px(r.ask, r.symbol) }, { label: "Last / mid", num: 1, f: r => px(r.last, r.symbol) },
    { label: "Spread (pips)", num: 1, f: r => r.spread_pips == null ? '<span class="muted">not provided</span>' : num(r.spread_pips, 1) },
    { label: "Quote time", f: r => ts(r.quote_ts) }, { label: "Fetched", f: r => ago(r.fetched_at) }, { label: "Provider", f: r => esc(r.provider || "–") }, { label: "Mode", f: r => pill(r.price_mode || "unknown", "") }], q.quotes),
    `auto-refresh 30s · times shown in ${esc(S.tz)}`) +
    card("Data quality (latest check per series)", table([{ label: "Pair", k: "symbol" }, { label: "TF", k: "timeframe" }, { label: "Freshness", f: r => freshPill(r.freshness) },
      { label: "Last candle", f: r => ts(r.last_candle_ts) }, { label: "Received", num: 1, f: r => r.rows_received }, { label: "Stored", num: 1, f: r => r.rows_stored },
      { label: "Dupes removed", num: 1, f: r => r.duplicates_removed }, { label: "Invalid", num: 1, f: r => r.invalid_rows }, { label: "Missing candles", num: 1, f: r => r.missing_candles }, { label: "Provider", k: "provider" }, { label: "Checked", f: r => ago(r.checked_at) }], dq.latest, "No data-quality reports yet."));
  S.timer = setTimeout(() => location.hash.startsWith("#/market") && render(), 30000);
}

async function pPair(args) {
  const pair = args.length >= 2 ? `${args[0]}/${args[1]}` : (PAIRS[0] || "EUR/USD");
  const tf = args[2] || "1h";
  const [d, c] = await Promise.all([api(`/api/market/pair/${pair}`), api(`/api/market/candles/${pair}?tf=${tf}&limit=200`)]);
  const ta = d.technical.data || {}, I = ta.indicators || {};
  const head = `<div class="form-row"><label>Pair <select id="pairSel">${PAIRS.map(p => `<option ${p === pair ? "selected" : ""}>${esc(p)}</option>`).join("")}</select></label>
    <label>Timeframe <select id="tfSel">${TFS.map(t => `<option ${t === tf ? "selected" : ""}>${t}</option>`).join("")}</select></label>
    <span class="muted small">Provider: ${esc(c.provider || "none")} · ${freshPill(c.freshness.status)} · bar times = bar start</span></div>`;
  const quote = d.quote ? `<div class="kv"><div>Bid / Ask</div><div>${px(d.quote.bid, pair)} / ${px(d.quote.ask, pair)}</div><div>Last</div><div>${px(d.quote.last, pair)}</div>
    <div>Spread</div><div>${d.quote.spread_pips == null ? "not provided by provider" : num(d.quote.spread_pips, 1) + " pips"}</div><div>As of</div><div>${ts(d.quote.quote_ts)} (${esc(d.quote.price_mode)})</div></div>` : empty("No quote.");
  const mtf = d.mtf && d.mtf.timeframes ? table([{ label: "TF", k: "timeframe" }, { label: "Role", k: "role" }, { label: "Bias", f: r => r.status === "ok" ? `${pill(r.label, r.label)} ${num(r.bias, 2)}` : pill(r.status, "no_data") },
    { label: "Trend", num: 1, f: r => num(r.trend_score, 2) }, { label: "Momentum", num: 1, f: r => num(r.momentum_score, 2) }, { label: "RSI", num: 1, f: r => num(r.rsi, 1) }, { label: "ATR pct", num: 1, f: r => num(r.atr_percentile, 2) }], d.mtf.timeframes)
    + `<p class="small">${esc(d.mtf.explanation || "")}</p>` : empty("MTF unavailable.");
  const r = d.research;
  const research = r ? `<div class="kv"><div>Observation</div><div>${pill(r.direction, r.direction)} score ${num(r.score, 3)} · confidence ${esc(r.confidence)} · ${r.qualifies ? "meets criteria" : "does not meet criteria"}</div>
    <div>Explanation</div><div>${esc(r.explanation)} <span class="muted small">(${esc(r.explanation_source)})</span></div></div>` : empty("Not yet scanned.");
  const scen = d.scenarios.length ? d.scenarios.map(s => scenarioHtml(s.payload, pair)).join("") : empty("Scenarios are generated only for pairs that meet the research criteria.");
  const chart = candleChart(c.candles);
  main().innerHTML = head + `<div class="grid g3">${card("Quote", quote)}${card("Technical snapshot (" + esc(d.technical.timeframe) + ")", ta.indicators ? `<div class="kv">
    <div>Trend</div><div>${esc(ta.trend.trend)} (${esc(ta.trend.structure || "")})</div><div>RSI</div><div>${num(I.rsi, 1)}</div><div>ADX</div><div>${num(I.adx, 1)}</div>
    <div>MACD hist</div><div>${num(I.macd_hist, 6)}</div><div>ATR</div><div>${px(I.atr, pair)}</div><div>Patterns</div><div>${esc(ta.patterns_last_bar.join(", ") || "none")}</div></div>` : empty((d.technical.errors || []).join("; ")))}
    ${card("Latest research", research)}</div>` + card(`${esc(pair)} · ${esc(tf)}`, chart, `${c.candles.length} bars`) +
    `<div class="grid g2">${card("Multi-timeframe analysis", mtf)}${card("Hypothetical scenarios", scen, "simulated research")}</div>
    <div class="grid g2">${card("Economic events", table([{ label: "Time", f: e => ts(e.scheduled_at) }, { label: "Ccy", k: "currency" }, { label: "Event", k: "event_name" }, { label: "Impact", f: e => pill(["", "low", "medium", "high"][e.importance]) }, { label: "Prev", k: "previous" }, { label: "Fcst", k: "forecast" }, { label: "Actual", k: "actual" }], d.events))}
    ${card("Related news (72h)", newsList(d.news))}</div>`;
  $("#pairSel").addEventListener("change", e => location.hash = `#/pair/${e.target.value}/${tf}`);
  $("#tfSel").addEventListener("change", e => location.hash = `#/pair/${pair}/${e.target.value}`);
}

function scenarioHtml(s, pair) {
  const lvl = s.kind === "neutral" ? `<div>Range</div><div>${px(s.range[0], pair)} – ${px(s.range[1], pair)}</div>` :
    `<div>Illustrative entry zone</div><div>${px(s.entry_zone[0], pair)} – ${px(s.entry_zone[1], pair)}</div><div>Invalidation</div><div>${px(s.invalidation, pair)}</div>
     <div>Illustrative targets</div><div>${s.targets.map(t => px(t, pair)).join(", ")} <span class="muted small">(${esc(s.target_basis)})</span></div><div>Hypothetical R:R</div><div>${s.risk_reward.map(v => num(v, 2)).join(", ")}</div>`;
  return `<div class="scenario"><div class="tag-label">${esc(s.label)}</div><b>${esc(s.role)} · ${esc(s.kind)}</b>
    <div class="kv"><div>Observed</div><div>${px(s.observed_price, pair)} at ${ts(s.observed_at)} (${esc(s.provider)})</div>${lvl}<div>Conditions</div><div>${esc(s.conditions)}</div>
    <div>Risks</div><div>${esc((s.risks || []).join("; "))}</div><div>Limitations</div><div>${esc((s.limitations || []).join(" "))}</div></div></div>`;
}

function newsList(items) {
  if (!items || !items.length) return empty("No items.");
  return `<div class="list">${items.map(n => `<div class="item"><div class="t"><a href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">${esc(n.headline)}</a></div>
    <div class="m">${esc(n.publisher)} · published ${ts(n.published_at)}${n.timestamp_note ? " (" + esc(n.timestamp_note) + ")" : ""} · ${pill(n.nature.replace(/_/g, " "), n.nature === "rumor" ? "stale" : "")}
    · ${esc(n.category)} · relevance ${num(n.relevance, 2)} · ${esc(n.currencies.join(", ") || "no currency tag")}${n.duplicate_count ? ` · ${n.duplicate_count} duplicate(s) merged` : ""}</div>
    ${n.summary ? `<div class="small">${esc(n.summary)}</div>` : ""}
    <div class="small">${Object.entries(n.interpretation || {}).map(([c, v]) => `${esc(c)}: ${esc(v.reading)}`).join(" · ")} · confidence ${esc(n.confidence)}</div>
    <div class="muted small">${esc(n.uncertainty)}</div>${n.historical_context ? `<div class="muted small">Context: ${esc(n.historical_context)}</div>` : ""}</div>`).join("")}</div>`;
}

async function pNews(args) {
  const p = new URLSearchParams(args[0] || "");
  const qs = new URLSearchParams({ hours: p.get("hours") || "72", limit: "150" });
  ["currency", "nature"].forEach(k => p.get(k) && qs.set(k, p.get(k)));
  const d = await api("/api/news?" + qs);
  main().innerHTML = `<form class="form-row" id="newsFilter"><label>Currency <select name="currency"><option value="">All</option>${["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD"].map(c => `<option ${p.get("currency") === c ? "selected" : ""}>${c}</option>`).join("")}</select></label>
    <label>Type <select name="nature"><option value="">All</option>${["confirmed_announcement", "speech_or_opinion", "report", "rumor"].map(c => `<option ${p.get("nature") === c ? "selected" : ""} value="${c}">${c.replace(/_/g, " ")}</option>`).join("")}</select></label>
    <label>Window <select name="hours">${[24, 72, 168, 720].map(h => `<option ${String(h) === (p.get("hours") || "72") ? "selected" : ""} value="${h}">${h}h</option>`).join("")}</select></label><button class="btn">Apply</button></form>`
    + card("News items", newsList(d.items), esc(d.note));
  $("#newsFilter").addEventListener("submit", e => { e.preventDefault(); const f = new FormData(e.target); const s = new URLSearchParams(); for (const [k, v] of f) if (v) s.set(k, v); location.hash = "#/news/" + s; });
}

async function pCalendar(args) {
  const p = new URLSearchParams(args[0] || "");
  const qs = new URLSearchParams({ days_back: p.get("days_back") || "1", days_ahead: p.get("days_ahead") || "7", min_importance: p.get("min_importance") || "1" });
  if (p.get("currency")) qs.set("currency", p.get("currency"));
  const d = await api("/api/calendar?" + qs);
  main().innerHTML = `<form class="form-row" id="calFilter"><label>Days back <input name="days_back" type="number" min="0" max="60" value="${esc(qs.get("days_back"))}"></label>
    <label>Days ahead <input name="days_ahead" type="number" min="0" max="60" value="${esc(qs.get("days_ahead"))}"></label>
    <label>Min impact <select name="min_importance">${[1, 2, 3].map(i => `<option value="${i}" ${String(i) === qs.get("min_importance") ? "selected" : ""}>${["", "low", "medium", "high"][i]}</option>`).join("")}</select></label>
    <label>Currency <select name="currency"><option value="">All</option>${["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD"].map(c => `<option ${p.get("currency") === c ? "selected" : ""}>${c}</option>`).join("")}</select></label><button class="btn">Apply</button></form>`
    + card("Economic calendar", table([{ label: `Time (${S.tz})`, f: r => ts(r.scheduled_at) }, { label: "Country", k: "country" }, { label: "Ccy", k: "currency" }, { label: "Event", k: "event_name" },
      { label: "Impact", f: r => pill(["", "low", "medium", "high"][r.importance]) }, { label: "Previous", k: "previous" }, { label: "Forecast", k: "forecast" }, { label: "Actual", f: r => r.actual ? `<b>${esc(r.actual)}</b>` : "–" }, { label: "Source", k: "source" }], d.events,
      "No events stored for this window — check that a calendar provider is configured (Data Providers page)."), `stored in UTC · provider ${esc(d.provider)}`);
  $("#calFilter").addEventListener("submit", e => { e.preventDefault(); const s = new URLSearchParams(); for (const [k, v] of new FormData(e.target)) if (v) s.set(k, v); location.hash = "#/calendar/" + s; });
}

async function pTechnical(args) {
  const pair = args.length >= 2 ? `${args[0]}/${args[1]}` : (PAIRS[0] || "EUR/USD"), tf = args[2] || "1h";
  let d;
  const head = `<form class="form-row" id="taForm"><label>Pair ${pairSelect("pair", pair)}</label><label>Timeframe ${tfSelect("tf", tf)}</label><button class="btn">Analyse</button></form>`;
  try { d = await api(`/api/technical/${pair}?tf=${tf}&series=true&bars=300`); } catch (e) { main().innerHTML = head + card("Technical analysis", empty(e.message)); bindTa(); return; }
  const D = d.data, I = D.indicators, S2 = D.series;
  const candles = S2.ohlc.map((o, i) => ({ ts: S2.ts[i], o: o[0], h: o[1], l: o[2], c: o[3] }));
  const groups = { Trend: ["sma_fast", "sma_slow", "ema_fast", "ema_mid", "ema_slow", "macd", "macd_signal", "macd_hist", "adx", "plus_di", "minus_di", "supertrend", "supertrend_dir"],
    Momentum: ["rsi", "stoch_k", "stoch_d", "cci", "roc"], Volatility: ["atr", "bb_upper", "bb_mid", "bb_lower", "bb_width", "kc_upper", "kc_mid", "kc_lower"], Volume: ["obv", "rel_volume"] };
  const gtab = Object.entries(groups).map(([g, ks]) => card(g, `<div class="kv">${ks.map(k => `<div>${esc(k)}</div><div class="mono">${I[k] == null ? '<span class="muted">n/a</span>' : num(I[k], Math.abs(I[k]) < 10 ? 5 : 2)}</div>`).join("")}</div>`)).join("");
  main().innerHTML = head + card(`${esc(pair)} ${esc(tf)} — last closed bar ${ts(D.last_bar)}`, candleChart(candles, [{ values: S2.ema_fast, color: "#4da3ff" }, { values: S2.ema_mid, color: "#e3a33b" }, { values: S2.ema_slow, color: "#b07cff" }]),
    "EMA20 blue · EMA50 amber · EMA200 purple") + card("RSI(14)", lineChart(S2.ts.map((t, i) => [t, S2.rsi[i]]), "#e3a33b", 140)) +
    `<div class="grid g4">${gtab}</div><div class="grid g3">${card("Trend & structure", `<div class="kv"><div>Trend</div><div>${esc(D.trend.trend)} (score ${num(D.trend.score, 2)})</div><div>Structure</div><div>${esc(D.structure.structure)}</div>
    <div>Last-bar patterns</div><div>${esc(D.patterns_last_bar.join(", ") || "none")}</div><div>Volume data</div><div>${D.volume_meaningful ? "meaningful" : "not provided / not meaningful for this provider"}</div></div><p class="muted small">${esc(D.note)}</p>`)}
    ${card("Support & resistance", table([{ label: "Kind", f: r => pill(r.kind, r.kind === "support" ? "ok" : "error") }, { label: "Price", num: 1, f: r => px(r.price, pair) }, { label: "Touches", num: 1, k: "touches" }, { label: "Last touch", f: r => ts(r.last_touch) }], D.levels))}
    ${card("Indicator parameters", `<div class="kv">${Object.entries(D.config).filter(([k]) => k !== "extra").map(([k, v]) => `<div>${esc(k)}</div><div>${esc(v)}</div>`).join("")}</div><p class="muted small">Admins can change these in Settings.</p>`)}</div>`;
  bindTa();
}
function bindTa() { $("#taForm").addEventListener("submit", e => { e.preventDefault(); const f = new FormData(e.target); location.hash = `#/technical/${f.get("pair")}/${f.get("tf")}`; }); }

async function pStrategies() {
  const d = await api("/api/strategies");
  main().innerHTML = `<p class="muted">${esc(d.note)}</p>` + d.strategies.map(s => card(`${esc(s.name)} ${s.enabled ? pill("enabled", "ok") : pill("disabled", "no_data")}`, `
    <p>${esc(s.description)}</p><div class="kv"><div>Entry (historical testing)</div><div>${esc(s.entry_rules)}</div><div>Exit (historical testing)</div><div>${esc(s.exit_rules)}</div>
    <div>Indicators</div><div>${esc(s.indicators.join(", "))}</div><div>Timeframes</div><div>${esc(s.configured_timeframes.join(", "))} <span class="muted small">(suggested ${esc(s.timeframes.join(", "))})</span></div>
    <div>Market conditions</div><div>${esc(s.market_conditions)}</div><div>Limitations</div><div class="warn">${esc(s.limitations)}</div><div>Parameters</div><div class="mono small">${esc(JSON.stringify(s.params))}</div></div>
    <h4>Historical performance</h4>${table([{ label: "Pair", k: "pair" }, { label: "TF", k: "timeframe" }, { label: "Mode", k: "mode" }, { label: "Trades", num: 1, k: "total_trades" }, { label: "Win %", num: 1, f: r => num(100 * r.win_rate, 1) }, { label: "PF", num: 1, f: r => num(r.profit_factor, 2) }, { label: "Exp. R", num: 1, f: r => num(r.expectancy_r, 3) }, { label: "Max DD %", num: 1, f: r => num(r.max_drawdown_pct, 2) }, { label: "Sharpe", num: 1, f: r => num(r.sharpe, 2) }], s.historical_performance, "Not backtested yet.")}
    ${isRole("admin") ? `<form class="form-row" data-form="strategy" data-slug="${esc(s.slug)}"><label>Enabled <select name="enabled"><option value="true" ${s.enabled ? "selected" : ""}>yes</option><option value="false" ${!s.enabled ? "selected" : ""}>no</option></select></label>
      <label>Timeframes (comma) <input name="timeframes" value="${esc(s.configured_timeframes.join(","))}"></label><label class="grow">Params (JSON) <input name="params" size="50" value="${esc(JSON.stringify(s.params))}"></label><button class="btn">Save</button></form>` : ""}`, esc(s.slug))).join("");
}

async function pResearch() {
  const d = await api("/api/research/latest");
  const ctl = isRole("analyst") ? `<button class="btn primary" data-act="runScan">Run research scan now</button>` : "";
  const opp = d.opportunities.length ? d.opportunities.map(o => researchCard(o)).join("") : card("Qualifying research setups", empty("No pair met the configured research criteria in the latest scan. Nothing has been manufactured."));
  main().innerHTML = `<div class="form-row"><div><b>${esc(d.summary)}</b> <span class="muted small">${d.generated_at ? "generated " + ts(d.generated_at) : ""}</span></div>${ctl}</div>
    <p class="muted small">${esc(d.disclaimer)}</p>` + opp +
    card("All pairs — transparent ranking", table([{ label: "Pair", f: r => `<a href="#/pair/${pairPath(r.pair)}">${esc(r.pair)}</a>` }, { label: "Direction", f: r => pill(r.direction, r.direction) }, { label: "Score", num: 1, f: r => num(r.score, 3) },
      ...["trend", "momentum", "mtf", "strategy", "news"].map(k => ({ label: k, num: 1, f: r => num(r.payload.components[k], 2) })),
      { label: "Data q.", num: 1, f: r => num(r.payload.multipliers.data_quality, 2) }, { label: "Event risk", num: 1, f: r => num(r.payload.multipliers.event_risk, 2) },
      { label: "Agreeing", num: 1, f: r => `${r.payload.agreeing_strategies}/${r.payload.strategies_evaluated}` }, { label: "Qualifies", f: r => r.qualifies ? pill("yes", "ok") : pill("no", "no_data") },
      { label: "Main reason", f: r => esc((r.payload.reasons_to_avoid[0] || "—").slice(0, 110)) }], d.ranked, "No scan has run yet."));
}

function researchCard(o) {
  const p = o.payload;
  return card(`${esc(o.pair)} — ${pill(o.direction, o.direction)} score ${num(o.score, 3)} · confidence ${esc(o.confidence)}`, `
    <p>${esc(o.explanation)} <span class="muted small">(${esc(o.explanation_source)})</span></p>
    <div class="grid g3"><div><b>Supporting evidence</b><ul class="tight">${p.supporting.map(x => `<li>${esc(x)}</li>`).join("") || "<li>none</li>"}</ul></div>
    <div><b>Conflicting evidence</b><ul class="tight">${p.conflicting.map(x => `<li>${esc(x)}</li>`).join("") || "<li>none recorded</li>"}</ul></div>
    <div><b>Reasons for caution</b><ul class="tight">${p.reasons_to_avoid.map(x => `<li>${esc(x)}</li>`).join("") || "<li>none</li>"}</ul></div></div>
    <div class="kv small"><div>Observed</div><div>${px(p.observed_price, o.pair)} at ${ts(p.observed_at)} (${esc(p.provider)})</div><div>Weights</div><div class="mono">${esc(JSON.stringify(p.weights))}</div>
    <div>Multipliers</div><div class="mono">${esc(JSON.stringify(p.multipliers))}</div></div>
    <button class="btn small" data-act="scenarios" data-id="${o.id}" data-pair="${esc(o.pair)}">Show hypothetical scenarios</button><div id="scen-${o.id}" class="grid g3"></div>`, p.disclaimer);
}


/* ---------------------------------------------------------------- BUY / SELL / WAIT research signals */
function sigPill(c) { return pill(c, c); }
function safeUrl(u) { return /^https?:\/\//i.test(String(u || "")) ? u : null; }
function ulist(items, none) { return items && items.length ? `<ul class="tight">${items.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : `<div class="muted small">${esc(none)}</div>`; }
function sigBoardTable(rows, emptyMsg) {
  return table([{ label: "Pair", f: r => `<a href="#/pair/${pairPath(r.pair)}">${esc(r.pair)}</a>` }, { label: "TF", k: "timeframe" },
    { label: "Confidence", num: 1, f: r => `${num(r.confidence, 0)}/100` }, { label: "Detected", f: r => ts(r.detected_at) },
    { label: "Main reasoning", f: r => esc(r.main_reason || "") },
    { label: "", f: r => `<button class="btn small" data-act="sigDetail" data-id="${r.id}">Details</button>` }], rows, emptyMsg);
}

async function pSignals(args) {
  const p = new URLSearchParams(args[0] || "");
  const qs = new URLSearchParams({ limit: "200" });
  ["classification", "pair", "timeframe"].forEach(k => p.get(k) && qs.set(k, p.get(k)));
  if (p.get("from")) qs.set("date_from", p.get("from") + "T00:00:00Z");
  if (p.get("to")) qs.set("date_to", p.get("to") + "T23:59:59Z");
  if (p.get("current") === "1") qs.set("current_only", "true");
  const [b, d] = await Promise.all([api("/api/signals/board"), api("/api/signals?" + qs)]);
  const sc = b.scan || {};
  const head = `<div class="form-row"><div><b>${esc(b.message || `${b.buy.length} BUY and ${b.sell.length} SELL research scenario(s) active`)}</b>
    <span class="muted small"> · ${b.evaluated} pair/timeframe evaluation(s) · timeframe(s) ${esc((b.timeframes || []).join(", "))} · scan every ${esc(sc.interval_seconds ?? "?")} s · last scan ${ago(sc.last_finished_at)}
    ${sc.last_status ? pill(sc.last_status, sc.last_status === "ok" ? "ok" : "failed") : ""}</span></div>
    ${isRole("analyst") ? '<button class="btn primary" data-act="runSignals">Run signal scan now</button>' : ""}</div>
    <p class="warn small"><b>${esc(b.disclaimer)}</b></p>${b.config_error ? `<p class="err">${esc(b.config_error)}</p>` : ""}`;
  const none = "No sufficiently strong research scenario detected.";
  const board = `<div class="grid g2">${card(`Highest-ranked ${sigPill("BUY")} scenarios`, sigBoardTable(b.buy, none), "ranked by confidence")}
    ${card(`Highest-ranked ${sigPill("SELL")} scenarios`, sigBoardTable(b.sell, none), "ranked by confidence")}</div>
    <div class="grid g3">${card(`${sigPill("WAIT")} / no setup`, table([{ label: "Pair", k: "pair" }, { label: "TF", k: "timeframe" }, { label: "Lean", f: r => esc(r.lean || "none") },
      { label: "Why", f: r => esc((r.main_reason || "").slice(0, 150)) }, { label: "", f: r => `<button class="btn small" data-act="sigDetail" data-id="${r.id}">Details</button>` }], b.wait, "No pair is in WAIT (or no scan has run yet)."))}
    ${card("Conflicting market conditions", b.conflicting.length ? `<div class="list">${b.conflicting.map(c => `<div class="item"><div class="t">${esc(c.pair)} ${esc(c.timeframe)} ${sigPill(c.classification)}</div>${ulist(c.conflicts, "")}</div>`).join("")}</div>` : empty("No contradicting factors or timeframe conflicts recorded."))}
    ${card("Upcoming important economic events (48h)", table([{ label: "Time", f: e => ts(e.scheduled_at) }, { label: "Ccy", k: "currency" }, { label: "Event", k: "event_name" }, { label: "Impact", f: e => pill(["", "low", "medium", "high"][e.importance]) }], b.upcoming_events, "No medium/high-impact events stored (or calendar provider not configured)."))}</div>`;
  const filter = `<form class="form-row" data-form="sigFilter">
    <label>Classification <select name="classification"><option value="">All</option>${["BUY", "SELL", "WAIT"].map(c => `<option ${p.get("classification") === c ? "selected" : ""}>${c}</option>`).join("")}</select></label>
    <label>Currency pair <select name="pair"><option value="">All</option>${PAIRS.map(x => `<option ${p.get("pair") === x ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label>
    <label>Timeframe <select name="timeframe"><option value="">All</option>${TFS.map(t => `<option ${p.get("timeframe") === t ? "selected" : ""}>${t}</option>`).join("")}</select></label>
    <label>From <input name="from" type="date" value="${esc(p.get("from") || "")}"></label><label>To <input name="to" type="date" value="${esc(p.get("to") || "")}"></label>
    <label>Show <select name="current"><option value="">History (every change)</option><option value="1" ${p.get("current") === "1" ? "selected" : ""}>Current state only</option></select></label>
    <button class="btn">Apply filters</button></form>`;
  const hist = table([
    { label: "Currency pair", f: r => `<a href="#/pair/${pairPath(r.pair)}">${esc(r.pair)}</a>` },
    { label: "Classification", f: r => `${sigPill(r.classification)}${r.is_current ? "" : ' <span class="muted small">superseded</span>'}${r.change_type && r.change_type !== "initial" ? `<div class="muted small">${esc(r.change_type.replace(/_/g, " "))}</div>` : ""}` },
    { label: "Detection time", f: r => ts(r.detected_at) }, { label: "Confidence", num: 1, f: r => `${num(r.confidence, 0)}/100` }, { label: "TF", k: "timeframe" },
    { label: "Main reasoning", f: r => esc(r.main_reason || "") },
    { label: "Supporting indicators", f: r => esc(r.supporting_indicators.join(", ") || "none") },
    { label: "Contradictory evidence", f: r => r.contradictory_evidence.length ? ulist(r.contradictory_evidence.map(x => x.slice(0, 160)), "") : '<span class="muted">none recorded</span>' },
    { label: "News context", f: r => r.news_context.length ? ulist(r.news_context.map(x => String(x).slice(0, 110)), "") : '<span class="muted">no relevant news</span>' },
    { label: "Historical performance (backtested)", f: r => r.historical_performance.length ? ulist(r.historical_performance.map(x => `${x.strategy} ${x.timeframe}: ${x.total_trades} trades, win ${num(100 * x.win_rate, 0)}%, PF ${num(x.profit_factor, 2)}${x.is_oos ? " (out-of-sample)" : ""}`), "") : '<span class="muted">no backtest yet</span>' },
    { label: "", f: r => `<button class="btn small" data-act="sigDetail" data-id="${r.id}">Details</button>` }], d.signals, "No signals match these filters yet.");
  const adminCfg = isRole("admin") ? card("Classification rules (admin)", `<form data-form="signalConfig"><label>Rules (JSON). Factor modes: required · no_contradiction · optional · off. A BUY/SELL label always needs at least 3 confirming factors.
      <textarea name="value" class="tall">${esc(JSON.stringify(b.config, null, 1))}</textarea></label><div class="form-row"><button class="btn">Save rules</button></div></form>
    <form class="form-row" data-form="signalTfs"><label>Signal timeframes (comma-separated, max 4) <input name="tfs" value="${esc((b.timeframes || []).join(","))}"></label><button class="btn">Save timeframes</button></form>
    <p class="muted small">Scan frequency: System Monitoring → signal_scan. Email behaviour (withdrawal emails, spacing of evidence updates): Email Alerts → “BUY / SELL Research Scenario Alert”.</p>`) : "";
  main().innerHTML = head + board + `<div id="sigDetail"></div>` + filter + card("Signal history", hist, `${d.count} row(s) · times in ${esc(S.tz)}`) + adminCfg;
}

function signalDetailHtml(r) {
  const P = r.payload || {}, c = P.confidence || {}, pair = r.pair, h = P.hypothetical_levels;
  const kv = rows => `<div class="kv">${rows.map(([k, v]) => `<div>${esc(k)}</div><div>${v}</div>`).join("")}</div>`;
  const news = (P.news || []).length ? `<div class="list">${P.news.map(n => `<div class="item"><div class="t">${safeUrl(n.url) ? `<a href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">${esc(n.headline)}</a>` : esc(n.headline)}</div>
    <div class="m">${esc(n.publisher)} · published ${ts(n.published_at)} · ${esc(String(n.nature || "").replace(/_/g, " "))} · ${n.bias > 0.1 ? "conventionally bullish" : n.bias < -0.1 ? "conventionally bearish" : "no clear reading"} for ${esc(pair)}</div></div>`).join("")}</div>` : empty("No relevant news in the lookback window.");
  const events = ulist((P.events || []).map(e => `${ts(e.scheduled_at)} — ${e.currency} ${e.event} (${["", "low", "medium", "high"][e.importance]} impact, ${e.hours_until >= 0 ? "in " + num(e.hours_until, 1) + " h" : "just released"})`),
    P.calendar_available === false ? "Economic calendar unavailable — event risk unknown." : "No medium/high-impact events in the window.");
  const levels = h ? `<div class="scenario"><div class="tag-label">${esc(h.label)}</div>${kv([["Illustrative entry zone", `${px(h.entry_zone[0], pair)} – ${px(h.entry_zone[1], pair)}`],
    ["Illustrative invalidation (stop) level", px(h.invalidation, pair)], ["Illustrative targets", `${h.targets.map(t => px(t, pair)).join(", ")} <span class="muted small">(${esc(h.target_basis)})</span>`],
    ["Hypothetical risk/reward", h.risk_reward.map(v => num(v, 2)).join(", ")]])}</div>` : "";
  const bt = table([{ label: "Strategy", k: "strategy" }, { label: "TF", k: "timeframe" }, { label: "Sample", f: x => x.is_oos ? "out-of-sample" : "in-sample" }, { label: "Trades", num: 1, k: "total_trades" },
    { label: "Win %", num: 1, f: x => num(100 * x.win_rate, 1) }, { label: "PF", num: 1, f: x => num(x.profit_factor, 2) }, { label: "Exp. R", num: 1, f: x => num(x.expectancy_r, 3) }, { label: "Max DD %", num: 1, f: x => num(x.max_drawdown_pct, 2) },
    { label: "Cost assumptions (pips)", f: x => esc(`spread ${(x.costs || {}).spread_pips ?? "n/a"} + slippage ${(x.costs || {}).slippage_pips ?? "n/a"} + commission ${(x.costs || {}).commission_pips ?? "n/a"}`) },
    { label: "Period", f: x => esc(`${String(x.data_from || "").slice(0, 10)} → ${String(x.data_to || "").slice(0, 10)}`) }], P.backtests || [], "No completed backtest stored yet for the supporting strategies on this pair.");
  const breakdown = table([{ label: "Evidence factor", k: "label" }, { label: "Rule", f: x => esc(String(x.mode).replace(/_/g, " ")) }, { label: "Weight", num: 1, k: "weight" },
    { label: "Result", f: x => pill(x.status, x.status === "confirms" ? "ok" : x.status === "contradicts" ? "error" : x.status === "unavailable" ? "no_data" : "") }, { label: "Points", num: 1, f: x => (x.points > 0 ? "+" : "") + x.points }], c.breakdown || []);
  return card(`${sigPill(r.classification)} ${esc(pair)} · ${esc(r.timeframe)} · confidence ${num(r.confidence, 0)}/100 (${esc(c.band || "")})`, `
    <p class="warn small"><b>${esc(P.disclaimer || "")}</b></p><pre class="explain">${esc(P.explanation || r.explanation || "")}</pre>
    ${P.ai_summary ? `<p class="small"><i>AI wording of the same facts:</i> ${esc(P.ai_summary)}</p>` : ""}
    ${kv([["Detection time", ts(r.detected_at)], ["Last confirmed", `${ts(r.last_confirmed_at)}${r.is_current ? " (current)" : " — superseded " + ts(r.superseded_at)}`],
      ["Observed market price", `${px(r.observed_price, pair)} <span class="muted small">close of the last completed ${esc(r.timeframe)} bar (started ${ts(r.observed_at)})</span>`],
      ["Market trend", esc(P.trend || "")], ["Data provider and freshness", esc(P.data_note || "")],
      ["Email", `${esc(r.notify_state)}${r.notified_at ? " at " + ts(r.notified_at) : ""} ${esc(r.notify_note || "")}`]])}
    <div class="grid g2"><div><h4>Technical indicator readings <span class="muted small">(live observation)</span></h4>${ulist((P.readings || []).map(x => `${x.name}: ${x.value}`), "No readings.")}
      <h4>Supporting strategies</h4>${ulist((P.supporting_strategies || []).map(x => `${x.name} (${x.timeframes.join("/")})`), "None of the enabled strategies supports this view.")}
      <h4>Why this classification</h4>${ulist(P.why, "—")}</div>
    <div><h4>Evidence supporting the scenario</h4>${ulist(P.evidence_for, "None.")}<h4>Evidence against the scenario</h4>${ulist(P.evidence_against, "None recorded among the evaluated factors.")}
      <h4>Conditions that would invalidate it</h4>${ulist(P.invalidation, "Not applicable — no BUY or SELL scenario is active.")}</div></div>
    <h4>Alternative market scenario</h4><p>${esc((P.alternative || {}).text || "n/a")}</p>${levels}
    <div class="grid g2"><div><h4>Relevant financial news</h4>${news}</div><div><h4>Upcoming economic events</h4>${events}</div></div>
    <h4>Historical backtesting statistics <span class="tag-label">BACKTESTED — not live results</span></h4>${bt}<p class="muted small">${esc(P.backtest_note || "")}</p>
    <h4>Confidence score</h4><p>${esc(c.explanation || "")}</p>${breakdown}<p class="warn small"><b>${esc(c.note || "")}</b></p>`, `signal #${r.id}`);
}

async function pBacktests(args) {
  if (args[0]) return backtestDetail(args[0]);
  const [d, st, sm] = await Promise.all([api("/api/backtests"), api("/api/strategies"), api("/api/backtests/summary")]);
  const form = isRole("analyst") ? card("New historical backtest", `<form class="form-row" data-form="backtest">
    <label>Strategy <select name="strategy">${st.strategies.map(s => `<option value="${esc(s.slug)}">${esc(s.name)}</option>`).join("")}</select></label>
    <label>Pair ${pairSelect("pair")}</label><label>Timeframe ${tfSelect("timeframe", "1h")}</label>
    <label>Mode <select name="mode"><option value="train_test">train / out-of-sample split</option><option value="walk_forward">walk-forward</option><option value="full">full period</option></select></label>
    <label>Spread (pips, blank = pair default) <input name="spread_pips" type="number" step="0.1" min="0"></label><label>Slippage (pips) <input name="slippage_pips" type="number" step="0.1" min="0" value="0.2"></label>
    <label>Commission (pips RT) <input name="commission_pips" type="number" step="0.1" min="0" value="0"></label><label>Risk / trade <input name="risk_per_trade" type="number" step="0.001" min="0.001" max="0.1" value="0.01"></label>
    <label>Train fraction <input name="train_frac" type="number" step="0.05" min="0.3" max="0.9" value="0.7"></label><label>From <input name="date_from" type="date"></label><label>To <input name="date_to" type="date"></label>
    <button class="btn primary">Queue backtest</button></form><p class="muted small">Signals are evaluated on bar close and filled at the next bar's open; spread, slippage and commission are charged; stop assumed before target when both are touched.</p>`) : "";
  const runs = table([{ label: "#", f: r => `<a href="#/backtests/${r.id}">${r.id}</a>` }, { label: "Created", f: r => ts(r.created_at) }, { label: "Strategy", k: "strategy_slug" }, { label: "Pair", k: "pair" }, { label: "TF", k: "timeframe" }, { label: "Mode", k: "mode" },
    { label: "Status", f: r => pill(r.status) }, { label: "OOS trades", num: 1, f: r => (r.oos_metrics || r.metrics || {}).total_trades ?? "–" }, { label: "OOS PF", num: 1, f: r => num((r.oos_metrics || r.metrics || {}).profit_factor, 2) },
    { label: "OOS win %", num: 1, f: r => num(100 * ((r.oos_metrics || r.metrics || {}).win_rate), 1) }, { label: "Max DD %", num: 1, f: r => num((r.oos_metrics || r.metrics || {}).max_drawdown_pct, 2) }, { label: "Note", f: r => esc(r.error || "") }], d.runs, "No backtests yet.");
  const bucket = (o) => table([{ label: "Key", k: "k" }, { label: "Runs", num: 1, k: "runs" }, { label: "Trades", num: 1, k: "trades" }, { label: "Avg PF", num: 1, f: r => num(r.avg_profit_factor, 2) }, { label: "Avg win %", num: 1, f: r => num(100 * r.avg_win_rate, 1) }], Object.entries(o).map(([k, v]) => ({ k, ...v })));
  main().innerHTML = form + card("Runs", runs) + `<div class="grid g2">${card("Performance by currency pair", bucket(sm.by_pair))}${card("Performance by timeframe", bucket(sm.by_timeframe))}</div><p class="muted small">${esc(sm.note)} Historical performance is not evidence of future profitability.</p>`;
  if (d.runs.some(r => ["queued", "running"].includes(r.status))) S.timer = setTimeout(() => location.hash === "#/backtests" && render(), 8000);
}

async function backtestDetail(id) {
  const [r, t] = await Promise.all([api(`/api/backtests/${id}`), api(`/api/backtests/${id}/trades`)]);
  const mk = (m) => m ? `<div class="kv">${Object.entries(m).filter(([k, v]) => typeof v !== "object" || v === null).map(([k, v]) => `<div>${esc(k)}</div><div class="mono">${esc(v)}</div>`).join("")}</div>` : empty("—");
  main().innerHTML = `<a href="#/backtests">← all runs</a>` + card(`Run #${r.id}: ${esc(r.strategy_slug)} · ${esc(r.pair)} ${esc(r.timeframe)} · ${esc(r.mode)}`, `<div class="kv"><div>Status</div><div>${pill(r.status)} ${esc(r.error || "")}</div>
    <div>Data</div><div>${ts(r.data_from)} → ${ts(r.data_to)} (${esc(r.data_provider || "–")})</div><div>Config</div><div class="mono small">${esc(JSON.stringify(r.config))} params ${esc(JSON.stringify(r.params))}</div></div>`) +
    `<div class="grid g2">${card("In-sample / full-period metrics", mk(r.metrics))}${card("Out-of-sample metrics", mk(r.oos_metrics), "the numbers to judge")}</div>` +
    card("Equity (closed-trade, simulated)", lineChart((r.equity_curve || []).map(p => [p[0], p[1]]))) +
    (Array.isArray(r.folds) && r.folds.length && r.folds[0].train ? card("Walk-forward folds", table([{ label: "Train", f: f => `${ts(f.train[0])} → ${ts(f.train[1])}` }, { label: "Test", f: f => `${ts(f.test[0])} → ${ts(f.test[1])}` }, { label: "Params", f: f => `<span class="mono small">${esc(JSON.stringify(f.params))}</span>` }, { label: "IS PF", num: 1, f: f => num(f.in_sample.profit_factor, 2) }, { label: "OOS trades", num: 1, f: f => f.out_of_sample.total_trades }, { label: "OOS PF", num: 1, f: f => num(f.out_of_sample.profit_factor, 2) }], r.folds)) : "") +
    card("Simulated trades", table([{ label: "Sample", k: "sample" }, { label: "Dir", k: "direction" }, { label: "Entry", f: x => `${ts(x.entry_ts)} @ ${px(x.entry_price, r.pair)}` }, { label: "Exit", f: x => `${ts(x.exit_ts)} @ ${px(x.exit_price, r.pair)}` }, { label: "Reason", k: "exit_reason" }, { label: "Pips", num: 1, f: x => num(x.pips, 1) }, { label: "R", num: 1, f: x => num(x.r_multiple, 2) }], t.trades.slice(-500)), `${t.trades.length} trades`);
}

async function pPortfolio() {
  const d = await api("/api/portfolio");
  const form = isRole("analyst") ? card("Open a virtual position", `<form class="form-row" data-form="position"><label>Pair ${pairSelect("pair")}</label>
    <label>Direction <select name="direction"><option>long</option><option>short</option></select></label><label>Units <input name="units" type="number" min="1" step="1" value="10000"></label>
    <label>Virtual stop <input name="stop" type="number" step="any"></label><label>Virtual target <input name="target" type="number" step="any"></label><label>Strategy tag <input name="strategy" placeholder="optional"></label><button class="btn primary">Open (virtual)</button></form>
    <p class="muted small">Fills use the stored bid/ask (or last price ± configured spread assumption when the provider has no bid/ask). No broker is involved.</p>`) : "";
  const pos = table([{ label: "#", k: "id" }, { label: "Pair", k: "pair" }, { label: "Dir", k: "direction" }, { label: "Units", num: 1, f: r => num(r.units, 0) }, { label: "Entry", num: 1, f: r => px(r.entry_price, r.pair) }, { label: "Opened", f: r => ts(r.opened_at) },
    { label: "Stop / target", f: r => `${px(r.stop, r.pair)} / ${px(r.target, r.pair)}` }, { label: "Status", f: r => pill(r.status, r.status === "open" ? "queued" : "") },
    { label: `P&L (${esc(d.account.base_currency)})`, num: 1, f: r => { const v = r.status === "open" ? r.unrealized : r.pnl; return v == null ? "–" : `<span class="${v >= 0 ? "up" : "down"}">${num(v, 2)}</span>`; } },
    { label: "", f: r => r.status === "open" && isRole("analyst") ? `<button class="btn small" data-act="closePos" data-id="${r.id}">Close</button>` : esc(r.exit_reason || "") }], d.positions.slice().reverse(), "No virtual positions.");
  main().innerHTML = `<p class="warn"><b>${esc(d.label)}</b></p><div class="grid g4"><div class="card stat"><div class="l">Equity</div><div class="v">${num(d.equity, 2)}</div><div class="muted small">${esc(d.account.base_currency)} (virtual)</div></div>
    <div class="card stat"><div class="l">Balance</div><div class="v">${num(d.balance, 2)}</div><div class="muted small">start ${num(d.account.starting_balance, 0)}</div></div>
    <div class="card stat"><div class="l">Unrealised</div><div class="v ${d.unrealized >= 0 ? "up" : "down"}">${num(d.unrealized, 2)}</div><div class="muted small">${d.valuation_missing_for.length ? "no price for: " + esc(d.valuation_missing_for.join(", ")) : ""}</div></div>
    <div class="card stat"><div class="l">Drawdown from peak</div><div class="v">${num(d.drawdown_pct, 2)}%</div></div></div>` + form + card("Positions", pos, `<a href="/api/portfolio/export.csv">Export CSV</a>`) +
    `<div class="grid g2">${card("Virtual equity", lineChart(d.equity_history.map(e => [e.ts, e.equity])))}${card("Strategy-wise performance", table([{ label: "Strategy", k: "k" }, { label: "Trades", num: 1, k: "trades" }, { label: "Wins", num: 1, k: "wins" }, { label: "P&L", num: 1, f: r => num(r.pnl, 2) }], Object.entries(d.strategy_performance).map(([k, v]) => ({ k, ...v }))))}</div>` +
    card("Virtual transaction history", table([{ label: "When", f: r => ts(r.ts) }, { label: "Type", k: "type" }, { label: "Position", k: "position_id" }, { label: "Details", f: r => `<span class="mono small">${esc(JSON.stringify(r.details))}</span>` }], d.transactions)) +
    (isRole("admin") ? card("Reset virtual account", `<form class="form-row" data-form="resetPf"><label>Starting balance <input name="starting_balance" type="number" min="100" value="${d.account.starting_balance}"></label><button class="btn danger">Reset (deletes virtual history)</button></form>`) : "");
}

async function pAlerts() {
  const [r, n] = await Promise.all([api("/api/alerts/rules"), api("/api/alerts/notifications")]);
  const rows = r.rules.map(x => isRole("admin") ? `<form class="form-row card" data-form="rule" data-cat="${esc(x.category)}"><div class="grow"><b>${esc(x.label)}</b></div>
    <label>Enabled <select name="enabled"><option value="true" ${x.enabled ? "selected" : ""}>yes</option><option value="false" ${!x.enabled ? "selected" : ""}>no</option></select></label>
    <label>Cooldown (min) <input name="cooldown_minutes" type="number" min="0" value="${x.cooldown_minutes}"></label><label>Threshold (JSON) <input name="threshold" size="40" value="${esc(JSON.stringify(x.threshold))}"></label>
    <label>Recipients (comma; blank = ALERT_RECIPIENTS) <input name="recipients" size="34" value="${esc(x.recipients.join(","))}"></label><button class="btn">Save</button></form>`
    : `<div class="item"><b>${esc(x.label)}</b> ${x.enabled ? pill("on", "ok") : pill("off", "no_data")} <span class="muted small">cooldown ${x.cooldown_minutes}m · ${esc(JSON.stringify(x.threshold))} · to ${esc(x.effective_recipients.join(", ") || "nobody")}</span></div>`).join("");
  main().innerHTML = card("Alert rules", rows, `backend ${esc(r.email_backend)} · max ${r.max_emails_per_hour} non-system emails/hour`) +
    (isRole("admin") ? `<div><button class="btn" data-act="testEmail">Send test email</button></div>` : "") +
    card("Notification log", table([{ label: "Created", f: x => ts(x.created_at) }, { label: "Category", k: "category" }, { label: "Subject", k: "subject" }, { label: "To", f: x => esc(x.recipients.join(", ")) }, { label: "Status", f: x => pill(x.status) }, { label: "Reason / error", f: x => esc(x.reason || x.error || "") }], n.notifications));
}

async function pReports(args) {
  const d = await api("/api/reports");
  main().innerHTML = (isRole("admin") ? `<div class="form-row"><button class="btn" data-act="genReport" data-kind="daily">Generate daily report now</button><button class="btn" data-act="genReport" data-kind="weekly">Generate weekly report now</button><span class="muted small">Generated reports are also emailed per the alert rules.</span></div>` : "") +
    card("Reports", table([{ label: "#", k: "id" }, { label: "Kind", k: "kind" }, { label: "Period", f: r => `${ts(r.period_start)} → ${ts(r.period_end)}` }, { label: "Created", f: r => ts(r.created_at) }, { label: "", f: r => `<a href="#/reports/${r.id}">view</a>` }], d.reports, "No reports yet.")) +
    (args[0] ? card(`Report #${esc(args[0])}`, `<iframe class="report" src="/api/reports/${encodeURIComponent(args[0])}" sandbox=""></iframe>`) : "");
}

async function pProviders() {
  const [d, cov] = await Promise.all([api("/api/providers"), api("/api/market/data-quality")]);
  const creds = Object.entries(d.credentials).map(([prov, names]) => Object.entries(names).map(([n, st]) => ({ prov, n, st }))).flat();
  main().innerHTML = card("Selected providers", `<div class="kv">${Object.entries(d.selected).map(([k, v]) => `<div>${esc(k)}</div><div>${esc(v)}</div>`).join("")}</div><p class="muted small">Provider selection is set by environment variables (see docs/PROVIDERS.md). Credentials can be set here (stored encrypted) or via environment.</p>`) +
    card("Provider status", table([{ label: "Provider", k: "provider" }, { label: "Kind", k: "kind" }, { label: "Last success", f: r => ago(r.last_success_at) }, { label: "Failures", num: 1, k: "consecutive_failures" }, { label: "Last error", f: r => esc(r.last_error || "") }, { label: "Capabilities", f: r => `<span class="small mono">${esc(JSON.stringify(r.capabilities))}</span>` }], d.status, "No provider has been called yet.")) +
    card("Credentials", table([{ label: "Provider", k: "prov" }, { label: "Name", k: "n" }, { label: "Status", f: r => pill(r.st, r.st === "missing" ? "no_data" : "ok") },
      ...(isRole("admin") ? [{ label: "Set (write-only)", f: r => `<form class="form-row" data-form="cred" data-prov="${esc(r.prov)}" data-name="${esc(r.n)}"><input name="value" type="password" autocomplete="off" placeholder="new value"><button class="btn small">Save</button>${r.st.startsWith("database") ? `<button type="button" class="btn small danger" data-act="delCred" data-prov="${esc(r.prov)}" data-name="${esc(r.n)}">Remove</button>` : ""}</form>` }] : [])], creds), "values are never displayed") +
    card("News sources", table([{ label: "Name", k: "name" }, { label: "Type", k: "source_type" }, { label: "Currencies", f: r => esc(r.currencies.join(",")) }, { label: "Last fetch", f: r => ago(r.last_fetched_at) }, { label: "Status", f: r => r.last_status ? pill(r.last_status) : "–" }, { label: "Error", f: r => esc(r.last_error || "") },
      ...(isRole("admin") ? [{ label: "", f: r => `<button class="btn small" data-act="toggleSrc" data-id="${r.id}" data-en="${!r.enabled}">${r.enabled ? "Disable" : "Enable"}</button> <button class="btn small danger" data-act="delSrc" data-id="${r.id}">Delete</button>` }] : [])], d.news_sources) +
      (isRole("admin") ? `<form class="form-row" data-form="source"><label>Name <input name="name" required></label><label>Feed URL <input name="url" type="url" required size="40"></label><label>Publisher <input name="publisher" required></label><label>Type <select name="source_type"><option>official</option><option>licensed</option><option>other</option></select></label><label>Currencies (comma) <input name="currencies"></label><button class="btn">Add source</button></form>` : "")) +
    card("Stored history coverage", table([{ label: "Pair", k: "symbol" }, { label: "TF", k: "timeframe" }, { label: "Bars", num: 1, k: "bars" }, { label: "First", f: r => ts(r.first_ts) }, { label: "Last", f: r => ts(r.last_ts) }, { label: "Provider", k: "provider" }], cov.coverage, "No candles stored yet.")) +
    (isRole("admin") ? card("Import historical candles (CSV)", `<form class="form-row" data-form="import"><label>File <input name="file" type="file" accept=".csv,.txt" required></label><label>Pair ${pairSelect("pair")}</label><label>Timeframe ${tfSelect("timeframe", "1m")}</label>
      <label>Format <select name="fmt"><option value="generic">generic (ts,open,high,low,close[,volume], UTC)</option><option value="histdata">HistData ASCII (EST, no DST)</option><option value="dukascopy">Dukascopy (Gmt time)</option></select></label><button class="btn">Import</button></form>
      <p class="muted small">Real exported history only. Rows failing OHLC validation are rejected and reported; gaps are reported, never filled.</p>`) : "");
}

async function pSystem() {
  const [h, j] = await Promise.all([api("/api/system/health"), api("/api/system/jobs")]);
  const admin = isRole("admin");
  let extra = "";
  if (admin) {
    const [lg, au] = await Promise.all([api("/api/admin/logs?limit=100"), api("/api/admin/audit?limit=100")]);
    extra = card("System log (structured events)", table([{ label: "Time", f: r => ts(r.ts) }, { label: "Level", f: r => pill(r.level, r.level === "ERROR" ? "error" : r.level === "WARNING" ? "stale" : "") }, { label: "Component", k: "component" }, { label: "Message", k: "message" }], lg.events)) +
      card("Audit log", table([{ label: "Time", f: r => ts(r.ts) }, { label: "User", k: "email" }, { label: "Action", k: "action" }, { label: "Target", k: "target" }, { label: "IP", k: "ip" }], au.audit));
  }
  main().innerHTML = `<div class="form-row"><b>Status:</b> ${pill(h.status)} ${h.analysis_paused ? pill("analysis paused", "stale") : ""} ${admin ? `<button class="btn" data-act="${h.analysis_paused ? "resume" : "pause"}">${h.analysis_paused ? "Resume analysis" : "Pause analysis"}</button>` : ""}</div>
    <div class="grid g3">${card("Stale agents", h.stale_agents.length ? `<ul class="tight">${h.stale_agents.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : empty("none"))}${card("Overdue jobs", h.overdue_jobs.length ? esc(h.overdue_jobs.join(", ")) : empty("none"))}${card("Database", pill(h.database))}</div>` +
    card("Agent heartbeats", table([{ label: "Agent", k: "agent" }, { label: "Last seen", f: r => ago(r.last_seen) }, { label: "Status", f: r => pill(r.status) }, { label: "Details", f: r => `<span class="small mono">${esc(JSON.stringify(r.details).slice(0, 220))}</span>` }], h.agents)) +
    card("Scheduled jobs (persisted in PostgreSQL)", table([{ label: "Job", k: "name" }, { label: "Description", k: "description" }, { label: "Every", f: r => admin ? `<form class="form-row" data-form="job" data-name="${esc(r.name)}"><input name="interval_seconds" type="number" min="30" value="${r.interval_seconds}"> s <select name="enabled"><option value="true" ${r.enabled ? "selected" : ""}>on</option><option value="false" ${!r.enabled ? "selected" : ""}>off</option></select><button class="btn small">Save</button></form>` : `${r.interval_seconds}s` },
      { label: "Next run", f: r => ts(r.next_run_at) }, { label: "Last status", f: r => r.last_status ? pill(r.last_status, r.last_status === "ok" ? "ok" : "failed") : "–" }, { label: "Finished", f: r => ago(r.last_finished_at) },
      ...(admin ? [{ label: "", f: r => `<button class="btn small" data-act="runJob" data-name="${esc(r.name)}">Run now</button>` }] : [])], j.schedules)) +
    card("Recent job runs", table([{ label: "Job", k: "job_name" }, { label: "Started", f: r => ts(r.started_at) }, { label: "Duration", num: 1, f: r => r.finished_at ? num((new Date(r.finished_at) - new Date(r.started_at)) / 1000, 1) + "s" : "…" }, { label: "Status", f: r => pill(r.status, r.status === "ok" ? "ok" : r.status.startsWith("skipped") ? "stale" : r.status === "running" ? "queued" : "failed") }, { label: "Error", f: r => esc((r.error || "").split("\n")[0]) }], j.runs)) +
    card("Recent errors", table([{ label: "Time", f: r => ts(r.ts) }, { label: "Component", k: "component" }, { label: "Message", k: "message" }], h.recent_errors, "No recent errors.")) + extra;
}

async function pSettings() {
  let admin = "";
  if (isRole("admin")) {
    const [st, pr, us] = await Promise.all([api("/api/admin/settings"), api("/api/admin/pairs"), api("/api/admin/users")]);
    admin = card("Currency pairs", table([{ label: "Pair", k: "symbol" }, { label: "Enabled", f: r => r.enabled ? pill("yes", "ok") : pill("no", "no_data") }, { label: "Spread assumption (pips)", f: r => `<form class="form-row" data-form="pairSpread" data-id="${r.id}"><input name="spread" type="number" step="0.1" min="0" value="${r.spread_pips_assumption}"><button class="btn small">Save</button></form>` },
      { label: "", f: r => `<button class="btn small" data-act="togglePair" data-id="${r.id}" data-en="${!r.enabled}">${r.enabled ? "Disable" : "Enable"}</button> <button class="btn small danger" data-act="purgePair" data-id="${r.id}" data-sym="${esc(r.symbol)}">Remove + delete data</button>` }], pr.pairs) +
      `<form class="form-row" data-form="addPair"><label>New pair <input name="symbol" placeholder="e.g. USD/SGD" required></label><label>Spread assumption <input name="spread" type="number" step="0.1" value="2"></label><button class="btn">Add pair</button></form>`) +
      card("Analysis settings (JSON)", Object.entries(st).filter(([k]) => k !== "analysis_paused").map(([k, v]) => `<form class="form-row" data-form="setting" data-key="${esc(k)}"><label class="grow">${esc(k)}<textarea name="value">${esc(JSON.stringify(v, null, 1))}</textarea></label><button class="btn">Save</button></form>`).join(""),
        "indicator parameters, ranking weights, research criteria, timeframes, costs, timezone") +
      card("Users", table([{ label: "Email", k: "email" }, { label: "Role", f: r => `<select data-act-change="role" data-id="${r.id}">${["viewer", "analyst", "admin"].map(x => `<option ${x === r.role ? "selected" : ""}>${x}</option>`).join("")}</select>` }, { label: "Active", f: r => r.is_active ? "yes" : "no" }, { label: "Last login", f: r => ago(r.last_login_at) },
        { label: "", f: r => `<button class="btn small" data-act="toggleUser" data-id="${r.id}" data-en="${!r.is_active}">${r.is_active ? "Disable" : "Enable"}</button>` }], us.users) +
        `<form class="form-row" data-form="addUser"><label>Email <input name="email" type="email" required></label><label>Temporary password (12+ chars) <input name="password" type="password" required minlength="12"></label><label>Role <select name="role"><option>viewer</option><option>analyst</option><option>admin</option></select></label><button class="btn">Add user</button></form>`);
  }
  main().innerHTML = card("Change password", `<form class="form-row" data-form="pw"><label>Current <input name="current" type="password" required></label><label>New (12+ chars, 3 character classes) <input name="new" type="password" required minlength="12"></label><button class="btn">Change</button></form>`) + admin;
}

/* ---------------------------------------------------------------- actions & forms (event delegation) */
const ACTIONS = {
  runSignals: async () => { await api("/api/signals/run", { method: "POST" }); toast("Signal scan queued. Refresh in a minute."); },
  sigDetail: async (b) => { const r = await api(`/api/signals/${b.dataset.id}`); const el = $("#sigDetail"); el.innerHTML = signalDetailHtml(r); el.scrollIntoView({ behavior: "smooth", block: "start" }); },
  runScan: async () => { await api("/api/research/run", { method: "POST" }); toast("Research scan queued. Refresh in a minute."); },
  scenarios: async (b) => { const d = await api(`/api/research/${b.dataset.id}/scenarios`); $(`#scen-${b.dataset.id}`).innerHTML = d.scenarios.map(s => scenarioHtml(s.payload, b.dataset.pair)).join("") || empty("No scenarios stored."); },
  closePos: async (b) => { const r = await api(`/api/portfolio/positions/${b.dataset.id}/close`, { method: "POST" }); toast(`Virtual position closed at ${r.exit_price}; P&L ${r.pnl}`); render(); },
  testEmail: async () => { const r = await api("/api/admin/alerts/test", { method: "POST" }); toast(r.sent ? "Test email sent." : `Not sent: ${JSON.stringify(r.suppressed)} ${r.warnings.join(" ")} ${r.errors.join(" ")}`, !r.sent); render(); },
  genReport: async (b) => { await api(`/api/admin/reports/generate?kind=${b.dataset.kind}`, { method: "POST" }); toast("Report generation queued."); },
  delCred: async (b) => { if (!confirm(`Remove stored ${b.dataset.name}?`)) return; await api(`/api/admin/credentials/${b.dataset.prov}/${b.dataset.name}`, { method: "DELETE" }); render(); },
  toggleSrc: async (b) => { await api(`/api/admin/news-sources/${b.dataset.id}?enabled=${b.dataset.en}`, { method: "PATCH" }); render(); },
  delSrc: async (b) => { if (!confirm("Delete this news source?")) return; await api(`/api/admin/news-sources/${b.dataset.id}`, { method: "DELETE" }); render(); },
  pause: async () => { await api("/api/admin/analysis/pause", { method: "POST" }); toast("Analysis paused."); render(); },
  resume: async () => { await api("/api/admin/analysis/resume", { method: "POST" }); toast("Analysis resumed."); render(); },
  runJob: async (b) => { await api(`/api/admin/jobs/${b.dataset.name}/run`, { method: "POST" }); toast(`${b.dataset.name} queued.`); },
  togglePair: async (b) => { await api(`/api/admin/pairs/${b.dataset.id}`, { method: "PATCH", body: { enabled: b.dataset.en === "true" } }); await loadPairs(); render(); },
  purgePair: async (b) => { if (!confirm(`Remove ${b.dataset.sym} and delete ALL its stored candles?`)) return; await api(`/api/admin/pairs/${b.dataset.id}?purge=true`, { method: "DELETE" }); await loadPairs(); render(); },
  toggleUser: async (b) => { await api(`/api/admin/users/${b.dataset.id}?is_active=${b.dataset.en}`, { method: "PATCH" }); render(); },
};

const csv = (v) => String(v || "").split(",").map(x => x.trim()).filter(Boolean);
const FORMS = {
  sigFilter: async (f) => { const q = new URLSearchParams(); for (const [k, v] of f) if (v) q.set(k, v); location.hash = "#/signals/" + q; },
  signalConfig: async (f) => { let v; try { v = JSON.parse(f.get("value")); } catch (_) { throw new Error("rules must be valid JSON"); }
    await api("/api/admin/settings/signal_config", { method: "PUT", body: v }); toast("Signal rules saved. They apply from the next scan."); render(); },
  signalTfs: async (f) => { await api("/api/admin/settings/signal_timeframes", { method: "PUT", body: csv(f.get("tfs")) }); toast("Signal timeframes saved."); render(); },
  strategy: async (f, el) => { let params; try { params = JSON.parse(f.get("params")); } catch (_) { throw new Error("params must be valid JSON"); }
    await api(`/api/admin/strategies/${el.dataset.slug}`, { method: "PATCH", body: { enabled: f.get("enabled") === "true", params, timeframes: csv(f.get("timeframes")) } }); toast("Strategy saved."); render(); },
  backtest: async (f) => { const b = { strategy: f.get("strategy"), pair: f.get("pair"), timeframe: f.get("timeframe"), mode: f.get("mode"), risk_per_trade: +f.get("risk_per_trade"), train_frac: +f.get("train_frac") };
    ["spread_pips", "slippage_pips", "commission_pips"].forEach(k => { if (f.get(k) !== "") b[k] = +f.get(k); });
    if (f.get("date_from")) b.date_from = f.get("date_from") + "T00:00:00Z"; if (f.get("date_to")) b.date_to = f.get("date_to") + "T23:59:59Z";
    const r = await api("/api/backtests", { method: "POST", body: b }); toast(`Backtest #${r.id} queued.`); render(); },
  position: async (f) => { const b = { pair: f.get("pair"), direction: f.get("direction"), units: +f.get("units") }; if (f.get("stop")) b.stop = +f.get("stop"); if (f.get("target")) b.target = +f.get("target"); if (f.get("strategy")) b.strategy = f.get("strategy");
    const r = await api("/api/portfolio/positions", { method: "POST", body: b }); toast(`Virtual position #${r.id} opened at ${r.entry_price}.`); render(); },
  resetPf: async (f) => { if (!confirm("Delete all virtual positions and history?")) return; await api(`/api/portfolio/reset?starting_balance=${+f.get("starting_balance")}`, { method: "POST" }); render(); },
  rule: async (f, el) => { let threshold; try { threshold = JSON.parse(f.get("threshold") || "{}"); } catch (_) { throw new Error("threshold must be JSON"); }
    await api(`/api/admin/alerts/${el.dataset.cat}`, { method: "PUT", body: { enabled: f.get("enabled") === "true", cooldown_minutes: +f.get("cooldown_minutes"), threshold, recipients: csv(f.get("recipients")) } }); toast("Rule saved."); },
  cred: async (f, el) => { if (!f.get("value")) throw new Error("enter a value"); await api(`/api/admin/credentials/${el.dataset.prov}`, { method: "PUT", body: { name: el.dataset.name, value: f.get("value") } }); toast("Credential stored (encrypted)."); render(); },
  source: async (f) => { await api("/api/admin/news-sources", { method: "POST", body: { name: f.get("name"), url: f.get("url"), publisher: f.get("publisher"), source_type: f.get("source_type"), currencies: csv(f.get("currencies")) } }); render(); },
  import: async (f) => { const r = await api("/api/admin/import-candles", { method: "POST", form: f }); toast(`Stored ${r.stored} candles; ${r.report.invalid_rows} invalid, ${r.report.missing_candles} missing.`); render(); },
  job: async (f, el) => { await api(`/api/admin/jobs/${el.dataset.name}`, { method: "PATCH", body: { interval_seconds: +f.get("interval_seconds"), enabled: f.get("enabled") === "true" } }); toast("Schedule saved."); render(); },
  pairSpread: async (f, el) => { await api(`/api/admin/pairs/${el.dataset.id}`, { method: "PATCH", body: { spread_pips_assumption: +f.get("spread") } }); toast("Saved."); },
  addPair: async (f) => { await api("/api/admin/pairs", { method: "POST", body: { symbol: f.get("symbol"), spread_pips_assumption: +f.get("spread") } }); await loadPairs(); render(); },
  setting: async (f, el) => { let v; try { v = JSON.parse(f.get("value")); } catch (_) { throw new Error("value must be valid JSON"); } await api(`/api/admin/settings/${el.dataset.key}`, { method: "PUT", body: v }); toast("Setting saved."); },
  addUser: async (f) => { await api("/api/admin/users", { method: "POST", body: { email: f.get("email"), password: f.get("password"), role: f.get("role") } }); toast("User added."); render(); },
  pw: async (f) => { await api("/api/auth/change-password", { method: "POST", body: { current: f.get("current"), new: f.get("new") } }); toast("Password changed — please sign in again."); showLogin(); },
};

/* ---------------------------------------------------------------- shell */
async function render() {
  clearTimeout(S.timer);
  const parts = (location.hash.replace(/^#\/?/, "") || "overview").split("/");
  const page = PAGES.find(p => p[0] === parts[0]) || PAGES[0];
  document.querySelectorAll("#navLinks a").forEach(a => a.classList.toggle("active", a.dataset.page === page[0]));
  $("#pageTitle").textContent = page[1];
  $("#nav").classList.remove("open");
  main().innerHTML = '<div class="muted">Loading…</div>';
  try { await page[2](parts.slice(1)); } catch (e) { main().innerHTML = card("Could not load this page", `<p class="err">${esc(e.message)}</p>`); }
}

async function refreshStatus() {
  try { const m = await api("/api/market/status"); $("#mktStatus").textContent = m.market_open ? `Market open · ${m.active_sessions.join(", ") || "—"}` : "Market closed"; } catch (_) { /* ignore */ }
}

function showLogin() { S.user = null; $("#app").classList.add("hidden"); $("#login").classList.remove("hidden"); }
async function start(me) {
  S.user = me; S.csrf = me.csrf;
  $("#login").classList.add("hidden"); $("#app").classList.remove("hidden");
  $("#whoami").textContent = `${me.email} (${me.role})`;
  await loadPairs(); refreshStatus(); setInterval(refreshStatus, 60000);
  render();
}

function init() {
  S.tz = store("mm_tz") || LOCAL_TZ;
  $("#tzSelect").innerHTML = TZS.map(z => `<option ${z === S.tz ? "selected" : ""} value="${esc(z)}">${esc(z === LOCAL_TZ ? z + " (local)" : z)}</option>`).join("");
  $("#tzSelect").addEventListener("change", e => { S.tz = e.target.value; store("mm_tz", S.tz); render(); });
  $("#navLinks").innerHTML = PAGES.map(p => `<a href="#/${p[0]}" data-page="${p[0]}">${esc(p[1])}</a>`).join("");
  $("#menuBtn").addEventListener("click", () => $("#nav").classList.toggle("open"));
  window.addEventListener("hashchange", render);
  $("#loginForm").addEventListener("submit", async e => {
    e.preventDefault(); $("#loginErr").textContent = "";
    const f = new FormData(e.target);
    try { start(await api("/api/auth/login", { method: "POST", body: { email: f.get("email"), password: f.get("password") } })); }
    catch (err) { $("#loginErr").textContent = err.message; }
  });
  $("#logoutBtn").addEventListener("click", async () => { try { await api("/api/auth/logout", { method: "POST" }); } finally { showLogin(); } });
  main().addEventListener("click", async e => {
    const b = e.target.closest("[data-act]"); if (!b || !ACTIONS[b.dataset.act]) return;
    e.preventDefault(); b.disabled = true;
    try { await ACTIONS[b.dataset.act](b); } catch (err) { toast(err.message, true); } finally { b.disabled = false; }
  });
  main().addEventListener("change", async e => {
    const s = e.target.closest("[data-act-change=role]"); if (!s) return;
    try { await api(`/api/admin/users/${s.dataset.id}?role=${s.value}`, { method: "PATCH" }); toast("Role updated."); } catch (err) { toast(err.message, true); }
  });
  main().addEventListener("submit", async e => {
    const el = e.target.closest("[data-form]"); if (!el || !FORMS[el.dataset.form]) return;
    e.preventDefault(); const btn = el.querySelector("button"); if (btn) btn.disabled = true;
    try { await FORMS[el.dataset.form](new FormData(el), el); } catch (err) { toast(err.message, true); } finally { if (btn) btn.disabled = false; }
  });
  api("/api/auth/me").then(start).catch(showLogin);
}
document.addEventListener("DOMContentLoaded", init);
