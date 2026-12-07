/**
 * Email rendering for BUY / SELL / WAIT research-scenario alerts (HTML + plain text, all 18
 * required fields).
 */

import { fg, fx } from '../lib/fmt.js';
import { type Safe, html, join, raw } from '../lib/html.js';
import { HYPOTHETICAL_LABEL, SIGNAL_DISCLAIMER, type SignalResult } from './signals.js';
import { type PositionSizeResult, positionSizeRows } from './positionSize.js';
import { priceDigits } from './timeframes.js';

export const SUBJECT_PREFIX = '[MARKETMIND AI]';
export const IMPORTANCE: Record<number, string> = { 1: 'low', 2: 'medium', 3: 'high' };
export const MODE_LABEL: Record<string, string> = {
  walk_forward: 'walk-forward, out-of-sample',
  train_test: 'train/test split, out-of-sample',
  full: 'full period (in-sample)',
};

type Dict = Record<string, unknown>;

export function signalSubject(
  sig: SignalResult,
  changeType = 'new_scenario',
  previousClassification: string | null = null,
): string {
  const cls = sig.classification;
  const pair = sig.pair;
  if (cls === 'WAIT') {
    const tail =
      previousClassification === 'BUY' || previousClassification === 'SELL'
        ? ` (${previousClassification} scenario withdrawn)`
        : '';
    return `${SUBJECT_PREFIX} WAIT / NO CLEAR SETUP — ${pair}${tail}`;
  }
  let tail = '';
  if (changeType === 'evidence_update') tail = ' (evidence update)';
  else if (changeType === 'reversal' && previousClassification) tail = ` (reversal from ${previousClassification})`;
  return `${SUBJECT_PREFIX} ${cls} RESEARCH SCENARIO — ${pair}${tail}`;
}

const pxOf = (v: unknown, pair: string): string =>
  v === null || v === undefined ? 'n/a' : Number(v).toFixed(priceDigits(pair));

const pct = (v: unknown): string =>
  v === null || v === undefined ? 'n/a' : `${fx(100 * Number(v), 1)}%`;

const n2 = (v: unknown, d = 2): string => (v === null || v === undefined ? 'n/a' : fx(Number(v), d));

export interface SignalView {
  headline: string;
  pair: string;
  classification: string;
  cls: string;
  detected_at: unknown;
  price_line: string;
  timeframe: string;
  trend: unknown;
  readings: Array<{ name: string; value: string }>;
  strategies: string[];
  opposing: string[];
  news: Array<{ headline: unknown; meta: string; url: unknown }>;
  news_checked_at: unknown;
  events: string[];
  calendar_available: boolean;
  why: string[];
  evidence_for: string[];
  evidence_against: string[];
  neutral: string[];
  invalidation: string[];
  alternative: string;
  backtests: Array<Record<string, unknown>>;
  backtest_note: unknown;
  confidence: string;
  confidence_explanation: string;
  confidence_note: string;
  breakdown: Array<{ label: unknown; mode: string; weight: string; status: unknown; points: string }>;
  data_note: unknown;
  provider: string;
  price_mode: unknown;
  freshness: unknown;
  levels: Array<[string, string]> | null;
  levels_label: string;
  explanation: unknown;
  ai_summary: unknown;
  disclaimer: string;
}

/** Pre-format every value so the HTML and text versions stay identical in content. */
export function signalView(
  sig: SignalResult,
  changeType = 'new_scenario',
  previousClassification: string | null = null,
): SignalView {
  const pair = sig.pair;
  const q = (v: unknown): string => pxOf(v, pair);
  const headline =
    (
      {
        new_scenario: 'New research scenario detected',
        reversal: `Research classification reversed (was ${previousClassification})`,
        evidence_update: 'Material evidence changed for an active scenario',
        withdrawn: `Previous ${previousClassification} scenario withdrawn`,
      } as Record<string, string>
    )[changeType] ?? 'Research classification';
  const quote = (sig.latest_quote as Dict) ?? {};
  let priceLine =
    `${q(sig.observed_price)} (close of the last completed ${sig.timeframe} bar, which started ` +
    `${sig.observed_at || 'n/a'} UTC)`;
  if (quote.price !== null && quote.price !== undefined) {
    priceLine += `; latest stored quote ${q(quote.price)} at ${quote.ts}`;
  }
  const news = ((sig.news as Dict[]) ?? []).map((nw) => {
    const b = Number(nw.bias ?? 0);
    const lean =
      b > 0.1
        ? `conventionally bullish for ${pair}`
        : b < -0.1
          ? `conventionally bearish for ${pair}`
          : 'no clear directional reading';
    return {
      headline: nw.headline,
      meta:
        `${nw.publisher} · published ${nw.published_at || 'time not provided'} · ` +
        `${String(nw.nature ?? '').replace(/_/g, ' ')} · ${lean}`,
      url: nw.url,
    };
  });
  const events = ((sig.events as Dict[]) ?? []).map((e) => {
    const h = Number(e.hours_until ?? 0);
    const when = h >= 0 ? `in ${fx(h, 1)} h` : `released ${fx(Math.abs(h) * 60, 0)} min ago`;
    const imp = IMPORTANCE[Math.trunc(Number(e.importance ?? 1))] ?? 'low';
    return `${e.scheduled_at || ''} — ${e.currency} ${e.event} (${imp} impact, ${when})`.replace(/^[\s—]+|[\s—]+$/g, '');
  });
  const backtests = ((sig.backtests as Dict[]) ?? []).map((b) => {
    const c = (b.costs as Dict) ?? {};
    const sample =
      b.is_oos || b.mode === 'full' ? (MODE_LABEL[String(b.mode)] ?? String(b.mode)) : 'in-sample';
    return {
      strategy: b.strategy,
      timeframe: b.timeframe,
      sample,
      trades: b.total_trades,
      win_rate: pct(b.win_rate),
      profit_factor: n2(b.profit_factor),
      expectancy: n2(b.expectancy_r, 3),
      max_dd: n2(b.max_drawdown_pct),
      costs:
        `spread ${c.spread_pips ?? 'n/a'} + slippage ${c.slippage_pips ?? 'n/a'} + ` +
        `commission ${c.commission_pips ?? 'n/a'} pips`,
      period: `${String(b.data_from ?? '').slice(0, 10)} → ${String(b.data_to ?? '').slice(0, 10)}`,
      warning: b.sample_warning ?? '',
    };
  });
  const hyp = sig.hypothetical_levels as Dict | null;
  let levels: Array<[string, string]> | null = null;
  if (hyp) {
    const zone = hyp.entry_zone as [number, number];
    levels = [
      ['Illustrative entry zone', `${q(zone[0])} – ${q(zone[1])}`],
      ['Illustrative invalidation (stop) level', q(hyp.invalidation)],
      [
        'Illustrative target levels',
        `${(hyp.targets as number[]).map((t) => q(t)).join(', ')} (${hyp.target_basis})`,
      ],
      ['Hypothetical risk/reward', (hyp.risk_reward as Array<number | null>).map((r) => n2(r)).join(', ')],
      ...positionSizeRows((hyp.position_size ?? null) as PositionSizeResult | null),
      ...(hyp.position_size ? [] : [['Position size', String(hyp.size_note ?? '')] as [string, string]]),
    ];
  }
  const conf = sig.confidence;
  return {
    headline,
    pair,
    classification: String(sig.classification_label),
    cls: sig.classification,
    detected_at: sig.detected_at,
    price_line: priceLine,
    timeframe: sig.timeframe,
    trend: sig.trend,
    readings: (sig.readings as Array<{ name: string; value: string }>) ?? [],
    strategies: ((sig.supporting_strategies as Array<{ name: string; timeframes: string[] }>) ?? []).map(
      (s) => `${s.name} (${(s.timeframes ?? []).join('/')})`,
    ),
    opposing: ((sig.opposing_strategies as Array<{ name: string; timeframes: string[] }>) ?? []).map(
      (s) => `${s.name} (${(s.timeframes ?? []).join('/')})`,
    ),
    news,
    news_checked_at: sig.news_checked_at,
    events,
    calendar_available: (sig.calendar_available as boolean) ?? true,
    why: (sig.why as string[]) ?? [],
    evidence_for: (sig.evidence_for as string[]) ?? [],
    evidence_against: (sig.evidence_against as string[]) ?? [],
    neutral: (sig.neutral_evidence as string[]) ?? [],
    invalidation: (sig.invalidation as string[]) ?? [],
    alternative: String(((sig.alternative as Dict) ?? {}).text ?? 'n/a'),
    backtests,
    backtest_note: sig.backtest_note,
    confidence: `${fx(conf.score, 0)}/100 (${conf.band})`,
    confidence_explanation: conf.explanation,
    confidence_note: conf.note,
    breakdown: conf.breakdown.map((b) => ({
      label: b.label,
      mode: String(b.mode).replace(/_/g, ' '),
      weight: fg(Number(b.weight)),
      status: b.status,
      points: `${Number(b.points) >= 0 ? '+' : ''}${fg(Number(b.points))}`,
    })),
    data_note: sig.data_note,
    provider: (sig.provider as string) || 'none',
    price_mode: sig.price_mode,
    freshness: sig.freshness,
    levels,
    levels_label: HYPOTHETICAL_LABEL,
    explanation: sig.explanation,
    ai_summary: sig.ai_summary,
    disclaimer: SIGNAL_DISCLAIMER,
  };
}

const TABLE = 'border-collapse:collapse;font-size:13px';
const SMALL_TABLE = 'border-collapse:collapse;font-size:12px';
const TH = 'background:#f1f3f5';

function listOr(items: unknown[], fallback: string): Safe {
  return items.length ? join(items.map((x) => html`<li>${x}</li>`)) : html`<li>${fallback}</li>`;
}

export function signalHtml(v: SignalView, link: string | null = null): string {
  return html`
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:760px;color:#111;font-size:14px">
<p style="font-size:12px;color:#555;margin:0">MarketMind AI · research alert · ${v.headline}</p>
<h2 style="margin:4px 0 4px">${v.classification} — ${v.pair} <small style="color:#777">(${v.timeframe})</small></h2>
<p style="margin:0 0 12px;color:#a15c00;font-size:12px"><b>${v.disclaimer}</b></p>
<pre style="white-space:pre-wrap;font-family:inherit;background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:10px">${v.explanation}</pre>
${v.ai_summary ? html`<p><i>AI wording of the same facts (numbers checked against the readings):</i> ${v.ai_summary}</p>` : raw('')}

<table cellpadding="5" style="${raw(TABLE)}">
<tr><td><b>1. Currency pair</b></td><td>${v.pair}</td></tr>
<tr><td><b>2. Research classification</b></td><td>${v.classification}</td></tr>
<tr><td><b>3. Detection timestamp</b></td><td>${v.detected_at} (UTC)</td></tr>
<tr><td><b>4. Observed market price</b></td><td>${v.price_line}</td></tr>
<tr><td><b>5. Timeframe</b></td><td>${v.timeframe}</td></tr>
<tr><td><b>6. Market trend</b></td><td>${v.trend}</td></tr>
</table>

<h3>7. Technical indicator readings <small style="color:#777">(live observation from closed candles)</small></h3>
<ul>${
    v.readings.length
      ? join(v.readings.map((r) => html`<li><b>${r.name}:</b> ${r.value}</li>`))
      : html`<li>No readings available.</li>`
  }</ul>

<h3>8. Supporting strategies</h3>
<p>${v.strategies.join(', ') || 'None of the enabled strategies currently supports this view.'}${
    v.opposing.length ? html`<br><small>Opposite stance: ${v.opposing.join(', ')}</small>` : raw('')
  }</p>

<h3>9. Relevant financial news</h3>
${
  v.news.length
    ? join(
        v.news.map(
          (nw) => html`<p style="margin:4px 0"><b>${nw.headline}</b><br><small>${nw.meta}${
            nw.url ? html` · <a href="${nw.url}">source</a>` : raw('')
          }</small></p>`,
        ),
      )
    : html`<p>No relevant news items in the lookback window.</p>`
}
<p style="font-size:12px;color:#777">News readings are keyword-based conventional interpretations with low confidence. Feeds are polled, so items can arrive later than their publication time${
    v.news_checked_at ? html` (feeds last checked ${v.news_checked_at})` : raw('')
  }.</p>

<h3>10. Upcoming economic events</h3>
${v.calendar_available ? raw('') : html`<p>Economic calendar data is unavailable — event risk is unknown.</p>`}
<ul>${listOr(v.events, 'No medium- or high-impact events found for these currencies in the window.')}</ul>

<h3>11. Why the scenario received this classification</h3>
<ul>${join(v.why.map((w) => html`<li>${w}</li>`))}</ul>

<h3>12. Evidence supporting the scenario</h3>
<ul>${listOr(v.evidence_for, 'None.')}</ul>

<h3>13. Evidence against the scenario</h3>
<ul>${listOr(v.evidence_against, 'None recorded among the evaluated factors.')}</ul>
${
  v.neutral.length
    ? html`<p style="font-size:12px;color:#555">Neutral (neither confirming nor contradicting): ${v.neutral.join(' ')}</p>`
    : raw('')
}

<h3>14. Conditions that would invalidate the scenario</h3>
<ul>${listOr(v.invalidation, 'Not applicable — no BUY or SELL scenario is active.')}</ul>

<h3>15. Alternative market scenario</h3>
<p>${v.alternative}</p>

${
  v.levels
    ? html`<div style="border:1px dashed #b58900;border-radius:6px;padding:8px">
<p style="margin:0 0 6px;color:#a15c00;font-size:12px"><b>${v.levels_label}</b></p>
${join(v.levels.map(([k, val]) => html`<div><b>${k}:</b> ${val}</div>`))}</div>`
    : raw('')
}

<h3>16. Historical backtesting statistics <small style="color:#777">(BACKTESTED — not live results)</small></h3>
${
  v.backtests.length
    ? html`<table cellpadding="4" style="${raw(SMALL_TABLE)}">
<tr style="${raw(TH)}"><th align="left">Strategy</th><th>TF</th><th align="left">Sample</th><th>Trades</th><th>Win rate</th><th>Profit factor</th><th>Expectancy (R)</th><th>Max DD %</th><th align="left">Cost assumptions</th><th align="left">Data period</th></tr>
${join(
  v.backtests.map(
    (b) => html`<tr><td>${b.strategy}</td><td>${b.timeframe}</td><td>${b.sample}</td><td align="right">${b.trades}</td><td align="right">${b.win_rate}</td><td align="right">${b.profit_factor}</td><td align="right">${b.expectancy}</td><td align="right">${b.max_dd}</td><td>${b.costs}</td><td>${b.period}${
      b.warning ? html`<br><small>${b.warning}</small>` : raw('')
    }</td></tr>`,
  ),
)}
</table>`
    : html`<p>No completed backtest is stored yet for the supporting strategies on this pair.</p>`
}
<p style="font-size:12px;color:#777">${v.backtest_note}</p>

<h3>17. Confidence score: ${v.confidence}</h3>
<p>${v.confidence_explanation}</p>
<table cellpadding="4" style="${raw(SMALL_TABLE)}">
<tr style="${raw(TH)}"><th align="left">Evidence factor</th><th align="left">Rule</th><th>Weight</th><th align="left">Result</th><th>Points</th></tr>
${join(
  v.breakdown.map(
    (b) =>
      html`<tr><td>${b.label}</td><td>${b.mode}</td><td align="right">${b.weight}</td><td>${b.status}</td><td align="right">${b.points}</td></tr>`,
  ),
)}
</table>
<p style="font-size:12px;color:#a15c00"><b>${v.confidence_note}</b></p>

<h3>18. Data provider and data freshness</h3>
<p>${v.data_note}</p>
${link ? html`<p><a href="${link}">Open in MarketMind</a></p>` : raw('')}
<p style="font-size:11px;color:#777;border-top:1px solid #ddd;padding-top:8px">${v.disclaimer}</p>
</div>`.value;
}

/** Return [subject, html, text] for one signal. */
export function renderSignalEmail(
  sig: SignalResult,
  changeType = 'new_scenario',
  previousClassification: string | null = null,
  link: string | null = null,
): [string, string, string] {
  const v = signalView(sig, changeType, previousClassification);
  const htmlBody = signalHtml(v, link);
  const bullets = (items: unknown[], none: string): string[] =>
    items.length ? items.map((x) => `  - ${x}`) : [`  - ${none}`];
  const t: string[] = [
    `MarketMind AI research alert — ${v.headline}`,
    v.disclaimer,
    '',
    String(v.explanation ?? ''),
    '',
    `1. Currency pair: ${v.pair}`,
    `2. Research classification: ${v.classification}`,
    `3. Detection timestamp: ${v.detected_at} (UTC)`,
    `4. Observed market price: ${v.price_line}`,
    `5. Timeframe: ${v.timeframe}`,
    `6. Market trend: ${v.trend}`,
    '7. Technical indicator readings:',
    ...bullets(
      v.readings.map((r) => `${r.name}: ${r.value}`),
      'none available',
    ),
  ];
  t.push(`8. Supporting strategies: ${v.strategies.join(', ') || 'none'}`, '9. Relevant financial news:');
  t.push(...bullets(v.news.map((nw) => `${nw.headline} (${nw.meta})`), 'no relevant items'));
  t.push(
    '10. Upcoming economic events:',
    ...bullets(
      v.events,
      v.calendar_available ? 'none in the window' : 'calendar unavailable — event risk unknown',
    ),
  );
  t.push('11. Why the scenario received this classification:', ...bullets(v.why, 'n/a'));
  t.push('12. Evidence supporting the scenario:', ...bullets(v.evidence_for, 'none'));
  t.push('13. Evidence against the scenario:', ...bullets(v.evidence_against, 'none recorded'));
  t.push(
    '14. Conditions that would invalidate the scenario:',
    ...bullets(v.invalidation, 'not applicable (no active scenario)'),
  );
  t.push(`15. Alternative market scenario: ${v.alternative}`);
  if (v.levels) {
    t.push(v.levels_label, ...v.levels.map(([k, val]) => `  ${k}: ${val}`));
  }
  t.push('16. Historical backtesting statistics (BACKTESTED — not live results):');
  t.push(
    ...bullets(
      v.backtests.map(
        (b) =>
          `${b.strategy} ${b.timeframe} [${b.sample}]: ${b.trades} trades, win rate ${b.win_rate}, ` +
          `profit factor ${b.profit_factor}, max drawdown ${b.max_dd}%, costs: ${b.costs}, period ${b.period}`,
      ),
      'no completed backtest stored yet',
    ),
  );
  t.push(
    `17. Confidence score: ${v.confidence}`,
    `  ${v.confidence_explanation}`,
    `  ${v.confidence_note}`,
    `18. Data provider and freshness: ${v.data_note}`,
    '',
    v.disclaimer,
  );
  return [signalSubject(sig, changeType, previousClassification), htmlBody, t.join('\n')];
}
