/* Executes the dashboard's real app.js in Node with a minimal DOM and stubbed API responses, so that the
   BUY / SELL Research Signals page (and the overview card) are actually run, not just syntax-checked.
   Usage: node run_dashboard.js <app.js> <fixtures.json>  → prints {"signals": html, "detail": html, "overview": html, ...} */
"use strict";
const fs = require("fs");
const vm = require("vm");

const [appPath, fixturePath] = process.argv.slice(2);
const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const els = {};
const calls = [];
const mkEl = (id) => ({ id, innerHTML: "", textContent: "", className: "", value: "", dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
  addEventListener() {}, scrollIntoView() { this.scrolled = true; }, querySelector() { return mkEl("child"); } });
const document = { querySelector: (sel) => els[sel] || (els[sel] = mkEl(sel)), querySelectorAll: () => [], addEventListener() {} };
const location = { hash: "#/signals" };
const sandbox = {
  document, location, window: { addEventListener() {} }, console, Intl, URLSearchParams, Promise, JSON, Date, Math, Number, String, Object, Array,
  setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, confirm: () => true, localStorage: { getItem: () => null, setItem() {} },
  FormData: class { },
  fetch: async (path, opt = {}) => {
    calls.push({ path, method: opt.method || "GET", body: opt.body ? JSON.parse(opt.body) : null, csrf: (opt.headers || {})["X-CSRF-Token"] });
    const key = path.split("?")[0].replace(/\/\d+$/, "/ID");
    const body = fixtures[key];
    const headers = { get: () => "application/json" };
    if (body === undefined) return { ok: false, status: 404, headers, json: async () => ({ detail: "no fixture for " + path }) };
    return { ok: true, status: 200, headers, json: async () => body };
  },
};
vm.createContext(sandbox);
const src = fs.readFileSync(appPath, "utf8") +
  "\n;globalThis.__app = { S, PAGES, ACTIONS, FORMS, pSignals, pOverview, signalDetailHtml, setPairs: (p) => { PAIRS = p; } };";
vm.runInContext(src, sandbox, { filename: "app.js" });

(async () => {
  const app = sandbox.__app;
  const out = {};
  const form = (obj) => { const e = Object.entries(obj); return { get: (k) => (k in obj ? obj[k] : null), [Symbol.iterator]: () => e[Symbol.iterator]() }; };
  app.S.tz = "UTC"; app.S.csrf = "csrf-token";
  app.setPairs(["EUR/USD", "GBP/USD", "USD/JPY"]);
  out.page_registered = app.PAGES.some((p) => p[0] === "signals" && p[1] === "BUY / SELL Research Signals");

  app.S.user = { role: "admin", email: "a@b.c" };
  await app.pSignals(["classification=BUY&pair=EUR%2FUSD&timeframe=1h&from=2026-03-01&to=2026-03-31&current=1"]);
  out.signals_admin = els["#main"].innerHTML;
  out.filter_request = calls.filter((c) => c.path.startsWith("/api/signals?")).pop().path;

  app.S.user = { role: "viewer", email: "v@b.c" };
  await app.pSignals([]);
  out.signals_viewer = els["#main"].innerHTML;

  await app.ACTIONS.sigDetail({ dataset: { id: "1" } });
  out.detail = els["#sigDetail"].innerHTML;
  out.detail_scrolled = !!els["#sigDetail"].scrolled;

  await app.ACTIONS.runSignals({ dataset: {} });
  out.run_call = calls.filter((c) => c.path === "/api/signals/run").pop();

  await app.FORMS.sigFilter(form({ classification: "SELL", pair: "GBP/USD", timeframe: "", from: "2026-03-02", to: "", current: "" }));
  out.filter_hash = location.hash;

  app.S.user = { role: "admin", email: "a@b.c" };
  await app.FORMS.signalConfig(form({ value: JSON.stringify({ min_confirmations: 8 }) }));
  out.config_call = calls.filter((c) => c.path === "/api/admin/settings/signal_config").pop();
  await app.FORMS.signalTfs(form({ tfs: "1h, 4h" }));
  out.tfs_call = calls.filter((c) => c.path === "/api/admin/settings/signal_timeframes").pop();
  let bad = null;
  try { await app.FORMS.signalConfig(form({ value: "{not json" })); } catch (e) { bad = e.message; }
  out.bad_json_error = bad;

  await app.pOverview();
  out.overview = els["#main"].innerHTML;

  fixtures["/api/signals/board"] = fixtures["__empty_board"];
  fixtures["/api/signals"] = { signals: [], count: 0, disclaimer: "d" };
  await app.pSignals([]);
  out.signals_empty = els["#main"].innerHTML;
  process.stdout.write(JSON.stringify(out));
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
