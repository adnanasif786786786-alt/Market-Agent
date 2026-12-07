/** Live market, one-pair detail and the technical-analysis workbench. */

import { type Safe, html, join } from '../../lib/html.js';
import { DAY, HOUR } from '../../lib/time.js';
import { candleCount } from '../../lib/series.js';
import * as repo from '../../db/repo.js';
import type { AgentCtx } from '../../agents/base.js';
import { technicalAnalysisAgent } from '../../agents/market.js';
import { multiTimeframeAgent } from '../../agents/research.js';
import { freshness } from '../../core/candles.js';
import { SESSIONS, marketStatus } from '../../core/sessions.js';
import { TIMEFRAMES, type Timeframe, parsePair, parseTimeframe } from '../../core/timeframes.js';
import {
  type Candle,
  type Overlay,
  ago,
  button,
  candleChart,
  card,
  directionIcon,
  empty,
  grid,
  kv,
  link,
  num,
  pct,
  pill,
  price,
  referenceLinks,
  selectField,
  stat,
  table,
  ts,
} from '../components.js';

const pairHref = (sym: string): string => `/pair/${sym.replace('/', '-')}`;

/** Minutes from midnight as `HH:MM`, for the session table. */
const hhmm = (m: number): string =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export async function marketPage(ctx: AgentCtx): Promise<Safe> {
  const market = marketStatus(ctx.now);
  const quotes = await repo.quotes(ctx.db);
  const dq = await repo.latestDq(ctx.db);
  const coverage = await repo.candleCoverage(ctx.db);
  const primary = await repo.getSetting<string>(ctx.db, 'primary_timeframe', '1h');
  const fresh = new Map(
    dq.filter((d) => d.timeframe === primary).map((d) => [String(d.symbol), String(d.freshness)]),
  );
  const sessions = card(
    'Trading sessions',
    table(
      [
        { label: 'Session', key: 'name' },
        { label: 'Local hours', cell: (r) => r.hours },
        { label: 'Active', cell: (r) => pill(r.active ? 'yes' : 'no') },
      ],
      SESSIONS.map((s) => ({
        name: s.name,
        hours: `${hhmm(s.openMinutes)}–${hhmm(s.closeMinutes)} ${s.tz}`,
        active: market.active_sessions.includes(s.name),
      })),
    ),
    market.market_open ? 'market open' : 'market closed',
  );
  const quoteTable = card(
    'Live prices',
    table(
      [
        { label: 'Pair', cell: (r) => link(pairHref(String(r.symbol)), String(r.symbol)) },
        { label: 'Bid', num: true, cell: (r) => price(r.bid, String(r.symbol)) },
        { label: 'Ask', num: true, cell: (r) => price(r.ask, String(r.symbol)) },
        {
          label: 'Mid',
          num: true,
          cell: (r) =>
            price(r.bid === null || r.bid === undefined ? r.last : (Number(r.bid) + Number(r.ask)) / 2, String(r.symbol)),
        },
        {
          label: 'Spread (pips)',
          num: true,
          cell: (r) => (r.spread_pips === null || r.spread_pips === undefined ? 'not provided' : num(r.spread_pips, 1)),
        },
        { label: 'Quote time', cell: (r) => ts(r.quote_ts) },
        { label: 'Age', cell: (r) => ago(r.quote_ts) },
        { label: 'Mode', key: 'price_mode' },
        { label: 'Provider', key: 'provider' },
        { label: `Freshness (${primary})`, cell: (r) => pill(fresh.get(String(r.symbol)) ?? 'no_data') },
      ],
      quotes,
      'No quotes stored yet — configure a market data provider under Data Providers.',
    ),
    'bid/ask only where the provider supplies it',
  );
  const quality = card(
    'Stored data coverage',
    table(
      [
        { label: 'Pair', key: 'symbol' },
        { label: 'TF', key: 'timeframe' },
        { label: 'Bars', num: true, cell: (r) => num(r.bars, 0) },
        { label: 'From', cell: (r) => ts(r.first_ts) },
        { label: 'To', cell: (r) => ts(r.last_ts) },
        { label: 'Provider', key: 'provider' },
      ],
      coverage,
      'No candles stored yet.',
    ),
  );
  const dqCard = card(
    'Latest data-quality reports',
    table(
      [
        { label: 'Pair', key: 'symbol' },
        { label: 'TF', key: 'timeframe' },
        { label: 'Checked', cell: (r) => ts(r.checked_at) },
        { label: 'Rows in', num: true, cell: (r) => num(r.rows_received, 0) },
        { label: 'Stored', num: true, cell: (r) => num(r.rows_stored, 0) },
        { label: 'Duplicates', num: true, cell: (r) => num(r.duplicates_removed, 0) },
        { label: 'Invalid', num: true, cell: (r) => num(r.invalid_rows, 0) },
        { label: 'Missing', num: true, cell: (r) => num(r.missing_candles, 0) },
        { label: 'Freshness', cell: (r) => pill(r.freshness) },
      ],
      dq,
      'No validation has run yet.',
    ),
    'gaps are reported, never filled in',
  );
  return html`${grid('g2', [sessions, quoteTable])}
${quality}
${dqCard}`;
}

function overlaysFrom(series: Record<string, unknown> | undefined): Overlay[] {
  if (!series) return [];
  const pick = (k: string, cls: string, name: string): Overlay | null => {
    const v = series[k] as Array<number | null> | undefined;
    return v && v.some((x) => x !== null) ? { name, values: v, cls } : null;
  };
  return [
    pick('ema_fast', 'o1', 'EMA fast'),
    pick('ema_mid', 'o2', 'EMA mid'),
    pick('ema_slow', 'o3', 'EMA slow'),
    pick('bb_upper', 'o4', 'Bollinger upper'),
    pick('bb_lower', 'o4', 'Bollinger lower'),
  ].filter((o): o is Overlay => o !== null);
}

export async function pairPage(
  ctx: AgentCtx,
  params: { pair?: string; tf?: string },
): Promise<Safe> {
  const pairs = await repo.pairs(ctx.db);
  const fallback = pairs[0]?.symbol ?? 'EUR/USD';
  const sym = params.pair ? parsePair(params.pair).symbol : fallback;
  const primary = await repo.getSetting<string>(ctx.db, 'primary_timeframe', '1h');
  const tf: Timeframe = parseTimeframe(params.tf ?? primary);
  const p = await repo.pairBySymbol(ctx.db, sym);
  if (!p) return empty(`${sym} is not configured. Add it under Settings.`);
  const mtfs = await repo.getSetting<string[]>(ctx.db, 'analysis_timeframes', ['1d', '4h', '1h', '15m']);
  const quote = (await repo.quotes(ctx.db)).find((q) => q.symbol === sym) ?? null;
  const snap = (await repo.latestScan(ctx.db)).find((s) => s.pair === sym) ?? null;
  const scenarios = snap ? await repo.scenariosFor(ctx.db, Number(snap.id)) : [];
  const [base, quoteCcy] = [sym.slice(0, 3), sym.slice(4)];
  const events = (
    await repo.events(
      ctx.db,
      new Date(ctx.now - 6 * HOUR).toISOString(),
      new Date(ctx.now + 3 * DAY).toISOString(),
      1,
    )
  ).filter((e) => e.currency === base || e.currency === quoteCcy);
  const news = (await repo.news(ctx.db, { hours: 72, limit: 80 }))
    .filter((n) => {
      const cs = (n.currencies as string[]) ?? [];
      return cs.includes(base) || cs.includes(quoteCcy);
    })
    .slice(0, 15);
  const ta = await technicalAnalysisAgent(ctx, { pair: sym, timeframe: tf, bars: 400, include_series: true });
  const mtf = await multiTimeframeAgent(ctx, { pair: sym, timeframes: mtfs });
  const candles = await repo.loadCandles(ctx.db, p.id, tf, 300);
  const n = candleCount(candles);
  const chartData: Candle[] = candles.ts.map((t, i) => ({
    ts: new Date(t).toISOString(),
    o: candles.open[i],
    h: candles.high[i],
    l: candles.low[i],
    c: candles.close[i],
  }));
  const series = (ta.data.series as Record<string, unknown> | undefined) ?? undefined;
  const overlays = overlaysFrom(series).map((o) => ({ ...o, values: o.values.slice(-chartData.length) }));
  const indicators = (ta.data.indicators as Record<string, number | null>) ?? {};
  const trend = (ta.data.trend as Record<string, unknown>) ?? {};
  const structure = (ta.data.structure as Record<string, unknown>) ?? {};
  const levels = (ta.data.levels as Array<Record<string, unknown>>) ?? [];

  // `data-navigate` is read by app.js: it fills the path template from the fields and follows it.
  const pickerForm = html`<form class="act nav-form" data-navigate="/pair/:pair/:tf">
${selectField('pair', pairs.map((x) => x.symbol), sym, 'Pair')}
${selectField('tf', TIMEFRAMES, tf, 'Timeframe')}
${button('Show', 'btn small')}
</form>`;

  const header = grid('g4', [
    stat(
      'Mid price',
      price(
        quote && quote.bid !== null && quote.bid !== undefined
          ? (Number(quote.bid) + Number(quote.ask)) / 2
          : (quote?.last ?? (n ? candles.close[n - 1] : null)),
        sym,
      ),
      quote ? html`quote ${ago(quote.quote_ts)} · ${String(quote.provider ?? '')}` : 'from stored candles',
    ),
    stat('Trend', String(trend.trend ?? 'n/a'), `score ${num(trend.score, 2)}`),
    stat('Structure', String(structure.structure ?? 'n/a'), String(structure.explanation ?? '')),
    stat(
      'Data freshness',
      String(freshness(n ? candles.ts[n - 1] : null, tf, ctx.now).status),
      `${n} stored ${tf} bars`,
    ),
  ]);

  const chartCard = card(
    html`${sym} · ${tf}`,
    html`${candleChart(chartData, overlays)}
${referenceLinks(sym)}`,
    `${chartData.length} bars · bar start times`,
  );

  const indicatorCard = card(
    'Indicator readings (last closed bar)',
    table(
      [
        { label: 'Indicator', key: 'name' },
        { label: 'Value', num: true, cell: (r) => num(r.value, 5) },
      ],
      Object.entries(indicators).map(([name, value]) => ({ name, value })),
      'Not enough stored candles.',
    ),
    String(ta.data.last_bar ?? ''),
  );

  const mtfResult = mtf.result as Record<string, unknown>;
  const mtfRows = (mtfResult.timeframes as Array<Record<string, unknown>>) ?? [];
  const mtfCard = card(
    'Multi-timeframe alignment',
    html`${kv([
      ['Label', pill(mtfResult.label)],
      ['Agreement', num(mtfResult.agreement, 2)],
      ['Explanation', String(mtfResult.explanation ?? '')],
    ])}
${table(
  [
    { label: 'TF', key: 'timeframe' },
    { label: 'Role', key: 'role' },
    { label: 'Status', cell: (r) => pill(r.status) },
    { label: 'Bias', num: true, cell: (r) => num(r.bias, 2) },
    { label: 'Label', cell: (r) => html`${directionIcon(r.label)} ${String(r.label ?? '')}` },
    { label: 'RSI', num: true, cell: (r) => num(r.rsi, 1) },
    { label: 'ATR', num: true, cell: (r) => num(r.atr, 5) },
  ],
  mtfRows,
  'Not enough history across timeframes.',
)}
${
  ((mtfResult.conflicts as Array<Record<string, unknown>>) ?? []).length
    ? html`<ul class="bullets warn">${join(
        ((mtfResult.conflicts as Array<Record<string, unknown>>) ?? []).map(
          (c) => html`<li>${String(c.explanation ?? '')}</li>`,
        ),
      )}</ul>`
    : ''
}`,
  );

  const levelCard = card(
    'Support and resistance',
    table(
      [
        { label: 'Price', num: true, cell: (r) => price(r.price, sym) },
        { label: 'Kind', cell: (r) => pill(r.kind) },
        { label: 'Touches', num: true, cell: (r) => num(r.touches, 0) },
        { label: 'Last touch', cell: (r) => ts(r.last_touch) },
      ],
      levels,
      'No repeated levels detected.',
    ),
  );

  const researchCard = card(
    'Latest research observation',
    snap
      ? html`${kv([
          ['Direction', html`${directionIcon(snap.direction)} ${String(snap.direction)}`],
          ['Score', num(snap.score, 3)],
          ['Confidence', pill(snap.confidence)],
          ['Qualifies', pill(snap.qualifies ? 'yes' : 'no')],
          ['Explanation', String(snap.explanation ?? '')],
          ['Source', String(snap.explanation_source ?? '')],
        ])}
${
  scenarios.length
    ? table(
        [
          { label: 'Kind', key: 'kind' },
          {
            label: 'Entry zone',
            cell: (r) => {
              const z = ((r.payload as Record<string, unknown>)?.entry_zone as number[]) ?? null;
              return z ? `${price(z[0], sym)} – ${price(z[1], sym)}` : '–';
            },
          },
          {
            label: 'Invalidation',
            cell: (r) => price((r.payload as Record<string, unknown>)?.invalidation, sym),
          },
          {
            label: 'Targets',
            cell: (r) =>
              (((r.payload as Record<string, unknown>)?.targets as number[]) ?? [])
                .map((t) => price(t, sym))
                .join(', ') || '–',
          },
          {
            label: 'Role',
            cell: (r) => pill((r.payload as Record<string, unknown>)?.role ?? '—'),
          },
        ],
        scenarios,
        'No scenarios stored for this snapshot.',
      )
    : empty('No scenarios stored for this snapshot.')
}`
      : empty('No research scan has covered this pair yet.'),
    'simulated research only',
  );

  const eventCard = card(
    'Events touching this pair',
    table(
      [
        { label: 'When', cell: (r) => ts(r.scheduled_at) },
        { label: 'Currency', key: 'currency' },
        { label: 'Event', key: 'event_name' },
        { label: 'Importance', cell: (r) => pill(['', 'low', 'medium', 'high'][Number(r.importance)] ?? '?') },
        { label: 'Previous', cell: (r) => String(r.previous ?? '–') },
        { label: 'Forecast', cell: (r) => String(r.forecast ?? '–') },
        { label: 'Actual', cell: (r) => String(r.actual ?? '–') },
      ],
      events,
      'No scheduled events for these currencies.',
    ),
  );

  const newsCard = card(
    'News touching this pair',
    news.length
      ? html`<ul class="feed">${join(
          news.map(
            (x) => html`<li>
<a href="${String(x.url)}" rel="noreferrer noopener" target="_blank">${String(x.headline)}</a>
<div class="muted small">${String(x.publisher)} · ${ts(x.published_at)} · ${pill(x.nature)} · relevance ${num(x.relevance, 2)}</div>
</li>`,
          ),
        )}</ul>`
      : empty('No matching news in the last 72 hours.'),
  );

  return html`${pickerForm}
${header}
${chartCard}
${grid('g2', [indicatorCard, mtfCard])}
${grid('g2', [levelCard, researchCard])}
${grid('g2', [eventCard, newsCard])}`;
}

export async function technicalPage(
  ctx: AgentCtx,
  params: { pair?: string; tf?: string },
): Promise<Safe> {
  const pairs = await repo.pairs(ctx.db);
  const sym = params.pair ? parsePair(params.pair).symbol : (pairs[0]?.symbol ?? 'EUR/USD');
  const tf = parseTimeframe(params.tf ?? '1h');
  const out = await technicalAnalysisAgent(ctx, { pair: sym, timeframe: tf, bars: 600 });
  const form = html`<form class="act nav-form" data-navigate="/technical/:pair/:tf">
${selectField('pair', pairs.map((x) => x.symbol), sym, 'Pair').value}
${selectField('tf', TIMEFRAMES, tf, 'Timeframe').value}
<button class="btn small" type="submit">Analyse</button>
</form>`;
  if (!out.ok) {
    return html`${form}${card('Technical analysis', empty(out.errors.join('; ')))}`;
  }
  const indicators = (out.data.indicators as Record<string, number | null>) ?? {};
  const trend = (out.data.trend as Record<string, unknown>) ?? {};
  const structure = (out.data.structure as Record<string, unknown>) ?? {};
  const patterns = (out.data.patterns_last_bar as string[]) ?? [];
  const levels = (out.data.levels as Array<Record<string, unknown>>) ?? [];
  const cfg = (out.data.config as Record<string, unknown>) ?? {};
  return html`${form}
${grid('g4', [
  stat('Close', price(out.data.close, sym), String(out.data.last_bar ?? '')),
  stat('Trend', String(trend.trend ?? 'n/a'), `score ${num(trend.score, 2)}`),
  stat('Structure', String(structure.structure ?? 'n/a'), String(structure.explanation ?? '')),
  stat('Bars used', num(out.data.bars, 0), `volume meaningful: ${out.data.volume_meaningful ? 'yes' : 'no'}`),
])}
${card(
  'Indicator readings',
  table(
    [
      { label: 'Indicator', key: 'name' },
      { label: 'Value', num: true, cell: (r) => num(r.value, 5) },
    ],
    Object.entries(indicators).map(([name, value]) => ({ name, value })),
  ),
  String(out.data.note ?? ''),
)}
${grid('g2', [
  card(
    'Candlestick patterns on the last closed bar',
    patterns.length
      ? html`<div class="chips">${join(patterns.map((p) => pill(p.replace(/_/g, ' '))))}</div>`
      : empty('No pattern on the last bar.'),
  ),
  card(
    'Support and resistance',
    table(
      [
        { label: 'Price', num: true, cell: (r) => price(r.price, sym) },
        { label: 'Kind', cell: (r) => pill(r.kind) },
        { label: 'Touches', num: true, cell: (r) => num(r.touches, 0) },
        { label: 'Last touch', cell: (r) => ts(r.last_touch) },
      ],
      levels,
      'No repeated levels detected.',
    ),
  ),
])}
${card(
  'Indicator configuration in force',
  table(
    [
      { label: 'Setting', key: 'name' },
      { label: 'Value', num: true, cell: (r) => String(r.value) },
    ],
    Object.entries(cfg).map(([name, value]) => ({ name, value })),
  ),
)}`;
}

export { pct };
