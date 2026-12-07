/** Overview: the single screen that answers "what is the system seeing right now?". */

import { type Safe, html, join } from '../../lib/html.js';
import { HOUR } from '../../lib/time.js';
import * as repo from '../../db/repo.js';
import type { AgentCtx } from '../../agents/base.js';
import { healthSnapshot } from '../../agents/ops.js';
import { marketStatus } from '../../core/sessions.js';
import { NO_SETUP_MESSAGE } from '../../core/signals.js';
import { type PositionSizeResult, positionSizeRows } from '../../core/positionSize.js';
import {
  ago,
  card,
  directionIcon,
  empty,
  grid,
  kv,
  link,
  num,
  pill,
  price,
  stat,
  table,
  ts,
} from '../components.js';

export async function overviewPage(ctx: AgentCtx): Promise<Safe> {
  const market = marketStatus(ctx.now);
  const pairs = await repo.pairs(ctx.db);
  const quotes = await repo.quotes(ctx.db);
  const dq = await repo.latestDq(ctx.db);
  const news = await repo.news(ctx.db, { hours: 24, limit: 8, minRelevance: 0.5 });
  const events = (
    await repo.events(ctx.db, new Date(ctx.now).toISOString(), new Date(ctx.now + 48 * HOUR).toISOString(), 2)
  ).slice(0, 10);
  const scan = (await repo.latestScan(ctx.db)).slice(0, 5);
  const perf = await repo.performanceSummary(ctx.db);
  const notifications = await repo.notifications(ctx.db, 8);
  const paused = await repo.getSetting<boolean>(ctx.db, 'analysis_paused', false);
  const primary = await repo.getSetting<string>(ctx.db, 'primary_timeframe', '1h');
  const signals = await repo.currentSignals(ctx.db);
  const health = await healthSnapshot(ctx);

  const freshness = new Map(
    dq.filter((d) => d.timeframe === primary).map((d) => [String(d.symbol), String(d.freshness)]),
  );
  const counts: Record<string, number> = {};
  for (const p of pairs) {
    const f = freshness.get(p.symbol) ?? 'no_data';
    counts[f] = (counts[f] ?? 0) + 1;
  }
  const actionable = signals.filter((s) => s.classification === 'BUY' || s.classification === 'SELL');
  const topPerf = perf
    .filter((x) => Number((x.m as Record<string, unknown>)?.total_trades ?? 0) >= 30)
    .sort(
      (a, b) =>
        Number((b.m as Record<string, unknown>)?.profit_factor ?? 0) -
        Number((a.m as Record<string, unknown>)?.profit_factor ?? 0),
    )
    .slice(0, 5);

  const stats = grid('g4', [
    stat(
      'Market',
      market.market_open ? 'Open' : 'Closed',
      market.active_sessions.join(' · ') || 'no session',
    ),
    stat(
      `Enabled pairs (${primary} freshness)`,
      String(pairs.length),
      join(
        Object.entries(counts).map(([k, v]) => html`${pill(k)} ${String(v)} `),
      ),
    ),
    stat(
      'Research signals',
      `${actionable.length} BUY/SELL`,
      `${signals.length - actionable.length} WAIT · ${paused ? 'analysis paused' : 'analysis running'}`,
    ),
    stat(
      'System health',
      String(health.status),
      `database ${String(health.database)} · ${((health.stale_agents as string[]) ?? []).length} stale agents · ${
        ((health.overdue_jobs as string[]) ?? []).length
      } overdue jobs`,
    ),
  ]);

  /*
   * The focus panel.
   *
   * Someone who opens this site is asking one question — "what is the system saying about my pair
   * right now?" — and the answer belongs on the first screen, not behind a click. The BUY/SELL
   * table below is empty whenever nothing qualifies, which is most of the time, so on its own it
   * leaves that question unanswered and the page reads as though nothing is running.
   *
   * One panel per monitored pair, strongest first and capped at three, so a gold-only
   * configuration gets exactly one. Entry, stop, targets and size are shown only for a BUY or a
   * SELL that actually carries them: a WAIT has no levels, and inventing them here would be the
   * most harmful thing this page could do.
   */
  const quoteBySymbol = new Map(quotes.map((q) => [String(q.symbol), q]));
  const focusCards = pairs
    .map((pr) => ({
      symbol: pr.symbol,
      sig:
        signals.find((x) => String(x.pair) === pr.symbol && String(x.timeframe) === primary) ??
        signals.find((x) => String(x.pair) === pr.symbol) ??
        null,
      q: quoteBySymbol.get(pr.symbol) ?? null,
    }))
    .sort((a, b) => Number(b.sig?.confidence ?? -1) - Number(a.sig?.confidence ?? -1))
    .slice(0, 3)
    .map(({ symbol, sig, q }) => {
      const pl = ((sig?.payload ?? {}) as Record<string, unknown>) ?? {};
      const lv = (pl.hypothetical_levels as Record<string, unknown>) ?? null;
      const cls = String(sig?.classification ?? 'WAIT');
      const mid =
        q && q.bid !== null && q.bid !== undefined && q.ask !== null && q.ask !== undefined
          ? (Number(q.bid) + Number(q.ask)) / 2
          : (q?.last ?? null);
      const targets = ((lv?.targets as number[]) ?? []).map((v) => price(v, symbol));
      const rows: Array<[string, Safe | string | number | null | undefined]> = [
        [
          'Price now',
          q
            ? html`${price(mid, symbol)} <span class="muted small">${ts(q.quote_ts)} · ${pill(
                freshness.get(symbol) ?? 'no_data',
              )}</span>`
            : 'no quote stored',
        ],
        ['Status', pill(cls)],
        ['Confidence', sig ? `${num(sig.confidence, 0)}/100` : '–'],
        ['Direction', String(pl.trend ?? '–')],
        ['Signal time', sig ? ts(sig.detected_at) : '–'],
        ['Reason', String(sig?.main_reason ?? 'No analysis stored for this pair yet.')],
      ];
      if (lv && (cls === 'BUY' || cls === 'SELL')) {
        rows.push(
          ['Entry zone', ((lv.entry_zone as number[]) ?? []).map((v) => price(v, symbol)).join(' – ') || '–'],
          ['Stop loss', price(lv.invalidation, symbol)],
          ['Take profit 1', targets[0] ?? '–'],
          ['Take profit 2', targets[1] ?? '–'],
          ['Risk / reward', ((lv.risk_reward as number[]) ?? []).map((v) => num(v, 2)).join(', ') || '–'],
          ...positionSizeRows((lv.position_size ?? null) as PositionSizeResult | null),
          ...(lv.position_size
            ? []
            : [['Position size', String(lv.size_note ?? '')] as [string, Safe | string]]),
        );
      }
      /*
       * The two analyses the classification actually rests on, shown here rather than only on the
       * detail page: the indicator readings that produced the label, and whether any news in the
       * window bore on this pair. "No relevant items" is itself a finding and is stated as one —
       * a blank would read as "not checked".
       */
      const readings = (pl.readings as Array<Record<string, unknown>>) ?? [];
      const newsItems = (pl.news as Array<Record<string, unknown>>) ?? [];

      return card(
        html`${symbol} · ${String(sig?.timeframe ?? primary)} ${link(
          sig ? `/signals?id=${sig.id}` : '/signals',
          'full analysis',
          'small',
        )}`,
        html`${kv(rows)}
${
  cls === 'WAIT'
    ? html`<p class="muted small">Entry, stop loss, targets and position size are published only when a scenario qualifies. Nothing is assumed in the meantime.</p>`
    : ''
}
${
  readings.length
    ? html`<h4>Technical analysis</h4>${table(
        [
          { label: 'Reading', key: 'name' },
          { label: 'Value', key: 'value' },
        ],
        readings,
      )}`
    : ''
}
<h4>News analysis</h4>
${
  newsItems.length
    ? html`${table(
        [
          { label: 'Headline', cell: (r) => String(r.headline ?? '') },
          { label: 'Publisher', key: 'publisher' },
          { label: 'Leaning', cell: (r) => pill(r.bias ?? 'unknown') },
          { label: 'Published', cell: (r) => ts(r.published_at) },
        ],
        newsItems.slice(0, 4) as unknown as Array<Record<string, unknown>>,
      )}`
    : html`<p class="muted small">No news in the lookback window bore on ${symbol}${
        sig && pl.news_checked_at ? html` — checked ${ago(pl.news_checked_at)}` : ''
      }. That is a checked result, not a gap.</p>`
}`,
        'hypothetical research only — never an order',
        'focus',
      );
    });

  const signalRows = actionable
    .slice()
    .sort((a, b) => Number(b.confidence) - Number(a.confidence))
    .slice(0, 6);

  const signalCard = card(
    html`BUY / SELL research signals ${link('/signals', 'open page', 'small')}`,
    signalRows.length
      ? table(
          [
            { label: 'Pair', cell: (r) => link(`/pair/${String(r.pair).replace('/', '-')}`, String(r.pair)) },
            { label: 'TF', key: 'timeframe' },
            { label: 'Label', cell: (r) => pill(r.classification) },
            { label: 'Confidence', num: true, cell: (r) => num(r.confidence, 0) },
            { label: 'Detected', cell: (r) => ts(r.detected_at) },
            { label: 'Main reason', cell: (r) => String(r.main_reason ?? '') },
          ],
          signalRows as unknown as Array<Record<string, unknown>>,
        )
      : empty(NO_SETUP_MESSAGE),
    'hypothetical research labels — never orders',
  );

  const quoteCard = card(
    html`Live prices ${link('/market', 'open page', 'small')}`,
    table(
      [
        { label: 'Pair', cell: (r) => link(`/pair/${String(r.symbol).replace('/', '-')}`, String(r.symbol)) },
        {
          label: 'Price',
          num: true,
          cell: (r) =>
            price(r.bid !== null && r.bid !== undefined ? (Number(r.bid) + Number(r.ask)) / 2 : r.last, String(r.symbol)),
        },
        { label: 'Spread (pips)', num: true, cell: (r) => (r.spread_pips === null ? 'not provided' : num(r.spread_pips, 1)) },
        { label: 'Quote time', cell: (r) => ts(r.quote_ts) },
        { label: 'Provider', key: 'provider' },
        { label: 'Freshness', cell: (r) => pill(freshness.get(String(r.symbol)) ?? 'no_data') },
      ],
      quotes,
      'No quotes stored yet — configure a market data provider.',
    ),
  );

  const researchCard = card(
    html`Research ranking ${link('/research', 'open page', 'small')}`,
    table(
      [
        { label: 'Pair', cell: (r) => link(`/pair/${String(r.pair).replace('/', '-')}`, String(r.pair)) },
        { label: 'Direction', cell: (r) => html`${directionIcon(r.direction)} ${String(r.direction)}` },
        { label: 'Score', num: true, cell: (r) => num(r.score, 3) },
        { label: 'Confidence', cell: (r) => pill(r.confidence) },
        { label: 'Qualifies', cell: (r) => pill(r.qualifies ? 'yes' : 'no') },
      ],
      scan,
      'No research scan has run yet.',
    ),
  );

  const newsCard = card(
    html`Recent news ${link('/news', 'open page', 'small')}`,
    news.length
      ? html`<ul class="feed">${join(
          news.map(
            (n) => html`<li>
<a href="${String(n.url)}" rel="noreferrer noopener" target="_blank">${String(n.headline)}</a>
<div class="muted small">${String(n.publisher)} · ${ts(n.published_at)} · ${pill(n.nature)} · relevance ${num(n.relevance, 2)}</div>
</li>`,
          ),
        )}</ul>`
      : empty('No news captured in the last 24 hours.'),
  );

  const eventCard = card(
    html`Next 48 hours ${link('/calendar', 'open page', 'small')}`,
    table(
      [
        { label: 'When', cell: (r) => ts(r.scheduled_at) },
        { label: 'Currency', key: 'currency' },
        { label: 'Event', key: 'event_name' },
        { label: 'Importance', cell: (r) => pill(['', 'low', 'medium', 'high'][Number(r.importance)] ?? '?') },
        { label: 'Forecast', cell: (r) => String(r.forecast ?? '–') },
      ],
      events,
      'No medium or high importance events scheduled.',
    ),
  );

  const perfCard = card(
    html`Strategy performance (out of sample) ${link('/strategies', 'open page', 'small')}`,
    table(
      [
        { label: 'Strategy', key: 'strategy' },
        { label: 'Pair', key: 'pair' },
        { label: 'TF', key: 'timeframe' },
        {
          label: 'Trades',
          num: true,
          cell: (r) => num((r.m as Record<string, unknown>)?.total_trades, 0),
        },
        {
          label: 'Profit factor',
          num: true,
          cell: (r) => num((r.m as Record<string, unknown>)?.profit_factor, 2),
        },
      ],
      topPerf,
      'No validated strategy statistics yet.',
    ),
    'simulated on stored data; not a prediction',
  );

  const notifyCard = card(
    html`Recent notifications ${link('/alerts', 'open page', 'small')}`,
    table(
      [
        { label: 'When', cell: (r) => ts(r.created_at) },
        { label: 'Category', key: 'category' },
        { label: 'Subject', key: 'subject' },
        { label: 'Status', cell: (r) => pill(r.status) },
        { label: 'Reason', cell: (r) => String(r.reason ?? r.error ?? '') },
      ],
      notifications,
      'Nothing has been sent yet.',
    ),
  );

  return html`${stats}
${paused ? html`<p class="notice">Analysis is paused: scheduled research jobs are not running.</p>` : ''}
${join(focusCards)}
${focusCards.length ? html`<p class="muted small">This page updates on its own about once a minute while it is open. Times are shown in your selected timezone.</p>` : ''}
${signalCard}
${grid('g2', [quoteCard, researchCard])}
${grid('g2', [newsCard, eventCard])}
${grid('g2', [perfCard, notifyCard])}`;
}
