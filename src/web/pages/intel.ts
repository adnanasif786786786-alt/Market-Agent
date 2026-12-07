/** News intelligence and the economic calendar. */

import { type Safe, html, join } from '../../lib/html.js';
import { DAY } from '../../lib/time.js';
import * as repo from '../../db/repo.js';
import type { AgentCtx } from '../../agents/base.js';
import { CURRENCIES } from '../../core/news.js';
import { IMPORTANCE_LABEL, surprise } from '../../core/econCalendar.js';
import { fg } from '../../lib/fmt.js';
import {
  ago,
  card,
  empty,
  grid,
  kv,
  num,
  pill,
  selectField,
  stat,
  table,
  ts,
} from '../components.js';

const NATURES = ['', 'confirmed_announcement', 'speech_or_opinion', 'report', 'rumor', 'unknown'];
const HOUR_CHOICES = ['6', '12', '24', '48', '72', '168', '720'];

export interface NewsParams {
  currency?: string;
  nature?: string;
  hours?: string;
  min_relevance?: string;
}

export async function newsPage(ctx: AgentCtx, params: NewsParams): Promise<Safe> {
  const hours = Number(params.hours ?? 72) || 72;
  const minRelevance = Number(params.min_relevance ?? 0) || 0;
  const items = await repo.news(ctx.db, {
    currency: params.currency ? params.currency.toUpperCase() : null,
    nature: params.nature || null,
    hours,
    limit: 150,
    minRelevance,
  });
  const sources = await repo.newsSources(ctx.db, false);
  const lastFetch = await repo.newsLastFetch(ctx.db);

  const filter = html`<form class="act filter" data-navigate="/news" data-query="1">
${selectField('currency', ['', ...CURRENCIES], params.currency ?? '', 'Currency').value}
${selectField('nature', NATURES, params.nature ?? '', 'Nature').value}
${selectField('hours', HOUR_CHOICES, String(hours), 'Hours back').value}
${selectField('min_relevance', ['0', '0.25', '0.5', '0.75'], String(minRelevance), 'Min relevance').value}
<button class="btn small" type="submit">Filter</button>
</form>`;

  const feed = items.length
    ? html`<ul class="feed wide">${join(
        items.map((n) => {
          const interp = (n.interpretation as Record<string, { reading?: string }>) ?? {};
          const readings = Object.entries(interp)
            .map(([ccy, v]) => `${ccy}: ${v.reading ?? ''}`)
            .join('; ');
          return html`<li>
<a class="headline" href="${String(n.url)}" rel="noreferrer noopener" target="_blank">${String(n.headline)}</a>
<div class="muted small">${String(n.publisher)} · ${ts(n.published_at)} · ${pill(n.nature)} · ${pill(n.category)} · relevance ${num(n.relevance, 2)}${
            Number(n.duplicate_count) ? html` · ${String(n.duplicate_count)} duplicate reports` : ''
          }</div>
${n.summary ? html`<p class="summary">${String(n.summary)}</p>` : ''}
${readings ? html`<p class="reading"><strong>Conventional reading:</strong> ${readings}</p>` : ''}
${n.historical_context ? html`<p class="muted small">${String(n.historical_context)}</p>` : ''}
<div class="muted small">Confidence: ${String(n.confidence)} · Uncertainty: ${String(n.uncertainty)}${
            n.timestamp_note ? html` · ${String(n.timestamp_note)}` : ''
          }</div>
</li>`;
        }),
      )}</ul>`
    : empty('No items match this filter.');

  const sourceCard = card(
    'Configured sources',
    table(
      [
        { label: 'Source', key: 'name' },
        { label: 'Publisher', key: 'publisher' },
        { label: 'Type', cell: (r) => pill(r.source_type) },
        { label: 'Enabled', cell: (r) => pill(r.enabled ? 'yes' : 'no') },
        { label: 'Last fetch', cell: (r) => ago(r.last_fetched_at) },
        { label: 'Status', cell: (r) => pill(r.last_status ?? 'never') },
        { label: 'Failures', num: true, cell: (r) => num(r.consecutive_failures, 0) },
        { label: 'Last error', cell: (r) => String(r.last_error ?? '') },
      ],
      sources,
      'No sources configured.',
    ),
    'edit under Data Providers',
  );

  return html`${filter}
${grid('g3', [
  stat('Items shown', String(items.length), `last ${hours} h`),
  stat('Last fetch', lastFetch ? ago(lastFetch) : 'never', 'news job'),
  stat('Sources enabled', String(sources.filter((s) => s.enabled).length), `${sources.length} configured`),
])}
${card(
  'News with conventional interpretations',
  feed,
  'keyword readings with stated uncertainty — never forecasts',
)}
${sourceCard}`;
}

export interface CalendarParams {
  days_back?: string;
  days_ahead?: string;
  min_importance?: string;
  currency?: string;
}

export async function calendarPage(ctx: AgentCtx, params: CalendarParams): Promise<Safe> {
  const daysBack = Number(params.days_back ?? 1) || 0;
  const daysAhead = Number(params.days_ahead ?? 7) || 7;
  const minImportance = Number(params.min_importance ?? 1) || 1;
  const events = await repo.events(
    ctx.db,
    new Date(ctx.now - daysBack * DAY).toISOString(),
    new Date(ctx.now + daysAhead * DAY).toISOString(),
    minImportance,
    params.currency ? params.currency.toUpperCase() : null,
  );
  const lastSuccess = await repo.calendarLastSuccess(ctx.db);
  const upcoming = events.filter((e) => Date.parse(String(e.scheduled_at)) >= ctx.now);
  const released = events.filter(
    (e) => Date.parse(String(e.scheduled_at)) < ctx.now && e.actual !== null && e.actual !== undefined,
  );

  const filter = html`<form class="act filter" data-navigate="/calendar" data-query="1">
${selectField('days_back', ['0', '1', '3', '7', '30'], String(daysBack), 'Days back').value}
${selectField('days_ahead', ['1', '3', '7', '14', '30'], String(daysAhead), 'Days ahead').value}
${selectField('min_importance', ['1', '2', '3'], String(minImportance), 'Min importance').value}
${selectField('currency', ['', ...CURRENCIES], params.currency ?? '', 'Currency').value}
<button class="btn small" type="submit">Filter</button>
</form>`;

  const cols = [
    { label: 'Scheduled', cell: (r: Record<string, unknown>) => ts(r.scheduled_at) },
    { label: 'Currency', key: 'currency' as const },
    { label: 'Country', key: 'country' as const },
    { label: 'Event', key: 'event_name' as const },
    {
      label: 'Importance',
      cell: (r: Record<string, unknown>) => pill(IMPORTANCE_LABEL[Number(r.importance)] ?? '?'),
    },
    { label: 'Previous', cell: (r: Record<string, unknown>) => String(r.previous ?? '–') },
    { label: 'Forecast', cell: (r: Record<string, unknown>) => String(r.forecast ?? '–') },
    { label: 'Actual', cell: (r: Record<string, unknown>) => String(r.actual ?? '–') },
    {
      label: 'Actual − forecast',
      num: true,
      cell: (r: Record<string, unknown>) => {
        const d = surprise(r.actual, r.forecast);
        return d === null ? 'n/a' : `${d >= 0 ? '+' : ''}${fg(d)}`;
      },
    },
    { label: 'Source', key: 'source' as const },
  ];

  return html`${filter}
${grid('g3', [
  stat('Upcoming', String(upcoming.length), `next ${daysAhead} days`),
  stat('Released with an actual', String(released.length), `last ${daysBack} days`),
  stat('Calendar sync', lastSuccess ? ago(lastSuccess) : 'never', 'provider last success'),
])}
${card('Upcoming releases', table(cols, upcoming, 'Nothing scheduled in this window.'), 'all times stored in UTC')}
${card('Published results', table(cols, released, 'No published results in this window.'))}
${card(
  'How these are read',
  kv([
    ['Timezone', 'Events are stored in UTC and shown in the display timezone you pick in the header.'],
    [
      'Surprise',
      'Actual minus forecast is arithmetic only. Market reaction depends on expectations and other news; this is not a forecast.',
    ],
    ['Delay', 'A provider may publish the actual value some minutes after the official release.'],
  ]),
)}`;
}
