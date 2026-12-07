/**
 * Daily / weekly report assembly and email rendering (HTML + plain text).
 *
 * Email HTML keeps its inline styles: mail clients strip <style> blocks and do not honour the
 * application's CSP, which applies to pages served by the Worker rather than to messages.
 */

import { fsx, fx } from '../lib/fmt.js';
import { type Safe, html, join, raw } from '../lib/html.js';
import type { Candles } from '../lib/series.js';

export const DISCLAIMER =
  'MarketMind AI is a research tool. Content distinguishes historical facts, current observations and ' +
  'hypothetical scenarios. Nothing here is a prediction, financial advice or a trade instruction; no orders ' +
  'are ever placed. Historical performance does not indicate future results.';

export interface MovementRow {
  pair: string;
  close: number;
  change_pct: number;
  range_pips: number;
  provider: string;
  freshness: string;
}

export interface ReportNews {
  headline?: string;
  publisher?: string;
  published_at?: string | null;
  nature?: string;
  url?: string;
  summary?: string;
  currencies?: string[];
}

export interface ReportEvent {
  scheduled_at?: string;
  currency?: string | null;
  event_name?: string;
  importance_label?: string;
  previous?: string | null;
  forecast?: string | null;
  actual?: string | null;
}

export interface ReportResearch {
  pair: string;
  direction: string;
  score: number;
  confidence: string;
  supporting?: string[];
  conflicting?: string[];
}

export interface ReportSignal {
  pair: string;
  timeframe: string;
  classification: string;
  confidence: number;
  detected_at: string;
  main_reason: string;
}

export interface ReportPerf {
  strategy?: string;
  pair?: string;
  timeframe?: string;
  total_trades?: number | null;
  win_rate?: number | null;
  profit_factor?: number | null;
  max_drawdown_pct?: number | null;
}

export interface ReportData {
  movements?: MovementRow[];
  gbp_usd_news?: ReportNews[];
  intl_news?: ReportNews[];
  events?: ReportEvent[];
  research?: ReportResearch[];
  strategy_perf?: ReportPerf[];
  uncertainty?: string[];
  data_availability?: string[];
  signals?: ReportSignal[];
  signals_wait?: number;
}

const TH = 'background:#f1f3f5';
const TABLE = 'border-collapse:collapse;font-size:13px';

function reportHtml(ctx: {
  title: string;
  period: string;
  generated_at: string;
  data: Required<Omit<ReportData, 'signals_wait'>> & { signals_wait: number };
}): string {
  const d = ctx.data;
  const movements = d.movements.length
    ? html`<table cellpadding="4" style="${raw(TABLE)}">
<tr style="${raw(TH)}"><th align="left">Pair</th><th align="right">Close</th><th align="right">Change</th><th align="right">Range (pips)</th><th align="left">Data</th></tr>
${join(
  d.movements.map(
    (m) => html`<tr><td>${m.pair}</td><td align="right">${m.close}</td><td align="right" style="color:${m.change_pct >= 0 ? 'green' : 'crimson'}">${fsx(m.change_pct)}%</td><td align="right">${m.range_pips}</td><td>${m.provider} · ${m.freshness}</td></tr>`,
  ),
)}
</table>`
    : html`<p>No market data was available for this period.</p>`;

  const gbpUsd = d.gbp_usd_news.length
    ? join(
        d.gbp_usd_news.map(
          (n) =>
            html`<p><b>${n.headline}</b><br><small>${n.publisher} · ${n.published_at} · ${n.nature} · <a href="${n.url}">source</a></small><br>${n.summary}</p>`,
        ),
      )
    : html`<p>No GBP/USD items captured.</p>`;

  const intl = d.intl_news.length
    ? join(
        d.intl_news.map(
          (n) =>
            html`<p><b>${n.headline}</b> <small>(${n.publisher}, ${(n.currencies ?? []).join(', ')}) <a href="${n.url}">source</a></small></p>`,
        ),
      )
    : html`<p>No other relevant items captured.</p>`;

  const events = d.events.length
    ? html`<table cellpadding="4" style="${raw(TABLE)}">
<tr style="${raw(TH)}"><th align="left">Time (UTC)</th><th align="left">Ccy</th><th align="left">Event</th><th>Imp.</th><th>Prev</th><th>Fcst</th><th>Actual</th></tr>
${join(
  d.events.map(
    (e) =>
      html`<tr><td>${e.scheduled_at}</td><td>${e.currency}</td><td>${e.event_name}</td><td>${e.importance_label}</td><td>${e.previous || '–'}</td><td>${e.forecast || '–'}</td><td>${e.actual || '–'}</td></tr>`,
  ),
)}
</table>`
    : html`<p>No calendar events available (check the calendar provider configuration).</p>`;

  const research = d.research.length
    ? join(
        d.research.map(
          (r) => html`<p><b>${r.pair} — ${r.direction}</b> · score ${r.score} · confidence ${r.confidence}<br>
<small>Supporting: ${(r.supporting ?? []).slice(0, 3).join('; ') || 'none'}<br>Conflicting: ${(r.conflicting ?? []).slice(0, 3).join('; ') || 'none'}</small></p>`,
        ),
      )
    : html`<p>No pair met the configured research criteria. That is a valid outcome — no setups were manufactured.</p>`;

  const signals = d.signals.length
    ? html`<table cellpadding="4" style="${raw(TABLE)}">
<tr style="${raw(TH)}"><th align="left">Pair</th><th>TF</th><th align="left">Classification</th><th>Confidence</th><th align="left">Detected (UTC)</th><th align="left">Main reasoning</th></tr>
${join(
  d.signals.map(
    (s) =>
      html`<tr><td>${s.pair}</td><td>${s.timeframe}</td><td><b>${s.classification}</b></td><td align="right">${s.confidence}/100</td><td>${s.detected_at}</td><td>${s.main_reason}</td></tr>`,
  ),
)}
</table><p style="font-size:12px;color:#777">Confidence measures agreement of evidence; it is not a probability of profit.</p>`
    : html`<p>No sufficiently strong research scenario detected.</p>`;

  const waitLine = d.signals_wait
    ? html`<p style="font-size:12px;color:#555">${d.signals_wait} pair/timeframe evaluation(s) are currently WAIT / no clear setup.</p>`
    : raw('');

  const perf = d.strategy_perf.length
    ? html`<table cellpadding="4" style="${raw(TABLE)}">
<tr style="${raw(TH)}"><th align="left">Strategy</th><th align="left">Pair/TF</th><th>Trades</th><th>Win rate</th><th>PF</th><th>Max DD %</th></tr>
${join(
  d.strategy_perf.map(
    (s) =>
      html`<tr><td>${s.strategy}</td><td>${s.pair} ${s.timeframe}</td><td align="right">${s.total_trades}</td><td align="right">${s.win_rate}</td><td align="right">${s.profit_factor}</td><td align="right">${s.max_drawdown_pct}</td></tr>`,
  ),
)}
</table>`
    : html`<p>No completed backtests yet.</p>`;

  const li = (xs: string[]): Safe => join(xs.map((x) => html`<li>${x}</li>`));

  return html`
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:760px;color:#111">
<h2 style="margin:0">${ctx.title}</h2>
<p style="color:#555;margin:4px 0 16px">${ctx.period} · generated ${ctx.generated_at} UTC</p>

<h3>1. Major FX movements <small style="color:#777">(historical fact)</small></h3>
${movements}

<h3>2. GBP and USD developments</h3>
${gbpUsd}

<h3>3. International news</h3>
${intl}

<h3>4. Economic events</h3>
${events}

<h3>5. Strongest research observations <small style="color:#777">(current observation, not a forecast)</small></h3>
${research}

<h3>6. BUY / SELL / WAIT research signals <small style="color:#777">(hypothetical research labels, not trade instructions)</small></h3>
${signals}
${waitLine}

<h3>7. Strategy performance <small style="color:#777">(historical, out-of-sample where available)</small></h3>
${perf}

<h3>8. Market uncertainty</h3><ul>${li(d.uncertainty)}</ul>
<h3>9. Data availability</h3><ul>${li(d.data_availability)}</ul>
<p style="font-size:11px;color:#777;border-top:1px solid #ddd;padding-top:8px">${DISCLAIMER}</p>
</div>`.value;
}

/** `YYYY-MM-DD HH:MM` in UTC, as the Python report header used. */
function stampUtc(now: number): string {
  return new Date(now).toISOString().slice(0, 16).replace('T', ' ');
}

/** Return [subject, html, text]. */
export function renderReport(
  kind: string,
  period: string,
  data: ReportData,
  now = Date.now(),
): [string, string, string] {
  const title =
    kind === 'daily' ? 'MarketMind AI — Daily Market Report' : 'MarketMind AI — Weekly Research Report';
  const d = {
    movements: data.movements ?? [],
    gbp_usd_news: data.gbp_usd_news ?? [],
    intl_news: data.intl_news ?? [],
    events: data.events ?? [],
    research: data.research ?? [],
    strategy_perf: data.strategy_perf ?? [],
    uncertainty: data.uncertainty ?? [],
    data_availability: data.data_availability ?? [],
    signals: data.signals ?? [],
    signals_wait: data.signals_wait ?? 0,
  };
  const htmlBody = reportHtml({ title, period, generated_at: stampUtc(now), data: d });
  const lines: string[] = [title, period, ''];
  lines.push('MOVEMENTS', ...d.movements.map((m) => `  ${m.pair}: ${m.close} (${fsx(m.change_pct)}%)`));
  lines.push(
    '',
    'RESEARCH',
    ...(d.research.length
      ? d.research.map((r) => `  ${r.pair} ${r.direction} score ${r.score} (${r.confidence})`)
      : ['  No pair met the research criteria.']),
  );
  lines.push('', 'BUY / SELL / WAIT RESEARCH SIGNALS (hypothetical research labels)');
  lines.push(
    ...(d.signals.length
      ? d.signals.map(
          (s) =>
            `  ${s.classification} ${s.pair} ${s.timeframe} — confidence ${s.confidence}/100 — ${s.main_reason}`,
        )
      : ['  No sufficiently strong research scenario detected.']),
  );
  lines.push('', 'EVENTS', ...d.events.map((e) => `  ${e.scheduled_at} ${e.currency} ${e.event_name}`));
  lines.push('', 'UNCERTAINTY', ...d.uncertainty.map((u) => `  - ${u}`));
  lines.push('', DISCLAIMER);
  return [`${title} — ${period}`, htmlBody, lines.join('\n')];
}

export function renderAlert(
  categoryLabel: string,
  title: string,
  facts: Array<[string, string]>,
  body = '',
  link: string | null = null,
): [string, string] {
  const htmlBody = html`
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:680px;color:#111">
<p style="font-size:12px;color:#555;margin:0">${categoryLabel}</p>
<h2 style="margin:4px 0 12px">${title}</h2>
${join(facts.map(([k, v]) => html`<div><b>${k}:</b> ${v}</div>`))}
${body ? html`<p>${body}</p>` : raw('')}
${link ? html`<p><a href="${link}">Open in MarketMind</a></p>` : raw('')}
<p style="font-size:11px;color:#777;border-top:1px solid #ddd;padding-top:8px">${DISCLAIMER}</p>
</div>`.value;
  const text = [categoryLabel, title, '', ...facts.map(([k, v]) => `${k}: ${v}`), '', body, '', DISCLAIMER].join('\n');
  return [htmlBody, text];
}

/** `frames`: pair → candles covering the period (first open → last close). */
export function movementRows(
  frames: Record<string, Candles | null>,
  pipSizes: Record<string, number>,
  meta: Record<string, { provider?: string; freshness?: string }>,
): MovementRow[] {
  const rows: MovementRow[] = [];
  for (const [pair, c] of Object.entries(frames)) {
    if (!c || !c.ts.length) continue;
    const firstOpen = c.open[0];
    const lastClose = c.close[c.close.length - 1];
    const rng = (Math.max(...c.high) - Math.min(...c.low)) / pipSizes[pair];
    rows.push({
      pair,
      close: Math.round(lastClose * 1e5) / 1e5,
      change_pct: Math.round(100 * (lastClose / firstOpen - 1) * 1000) / 1000,
      range_pips: Math.round(rng * 10) / 10,
      provider: meta[pair]?.provider ?? '?',
      freshness: meta[pair]?.freshness ?? '?',
    });
  }
  return rows.sort((a, b) => Math.abs(b.change_pct) - Math.abs(a.change_pct));
}

export { fx };
