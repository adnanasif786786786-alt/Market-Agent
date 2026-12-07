/**
 * BUY / SELL / WAIT research signals: the board, the searchable history and the full evidence of one
 * classification.
 *
 * Every label is a research observation. Nothing here places an order, and the page says so.
 */

import { type Safe, html, join, raw } from '../../lib/html.js';
import { HOUR } from '../../lib/time.js';
import * as repo from '../../db/repo.js';
import type { AgentCtx } from '../../agents/base.js';
import type { SessionUser } from '../../api/security.js';
import { FACTOR_LABELS, NO_SETUP_MESSAGE, SIGNAL_DISCLAIMER, signalConfig } from '../../core/signals.js';
import { buildBoard } from '../../core/signalState.js';
import { type PositionSizeResult, positionSizeRows } from '../../core/positionSize.js';
import { TIMEFRAMES } from '../../core/timeframes.js';
import {
  ago,
  card,
  empty,
  grid,
  kv,
  link,
  num,
  pill,
  price,
  selectField,
  stat,
  table,
  ts,
} from '../components.js';

const ROLE_RANK: Record<string, number> = { viewer: 1, analyst: 2, admin: 3 };

export interface SignalParams {
  id?: string;
  classification?: string;
  pair?: string;
  timeframe?: string;
  current_only?: string;
}

export async function signalsPage(
  ctx: AgentCtx,
  user: SessionUser,
  params: SignalParams,
): Promise<Safe> {
  if (params.id) return signalDetail(ctx, Number.parseInt(params.id, 10));
  const current = await repo.currentSignals(ctx.db);
  const events = (
    await repo.events(ctx.db, new Date(ctx.now).toISOString(), new Date(ctx.now + 48 * HOUR).toISOString(), 2)
  ).slice(0, 15);
  const board = buildBoard(current, events);
  const tfs = await repo.getSetting<string[]>(ctx.db, 'signal_timeframes', ['1h']);
  const rawCfg = (await repo.getSetting<Record<string, unknown>>(ctx.db, 'signal_config', {})) ?? {};
  const job = (await repo.jobSchedules(ctx.db)).find((j) => j.name === 'signal_scan');
  const pairs = await repo.pairs(ctx.db);
  let cfgError: string | null = null;
  let cfg = signalConfig(null);
  try {
    cfg = signalConfig(rawCfg);
  } catch (e) {
    cfgError = `stored signal_config is invalid (${(e as Error)?.message}); defaults are in use`;
  }
  const history = await repo.signals(ctx.db, {
    classification: params.classification || null,
    pair: params.pair || null,
    timeframe: params.timeframe || null,
    currentOnly: params.current_only === '1',
    limit: 100,
  });

  const runForm =
    ROLE_RANK[user.role] >= ROLE_RANK.analyst
      ? html`<form class="act inline" data-action="/api/signals/run" data-method="POST">
<button class="btn primary small" type="submit">Run a classification scan now</button>
</form>`
      : raw('');

  const boardCols = [
    {
      label: 'Pair',
      cell: (r: Record<string, unknown>) =>
        link(`/signals?id=${String(r.id)}`, String(r.pair)),
    },
    { label: 'TF', key: 'timeframe' as const },
    { label: 'Label', cell: (r: Record<string, unknown>) => pill(r.classification) },
    { label: 'Confidence', num: true, cell: (r: Record<string, unknown>) => num(r.confidence, 0) },
    { label: 'Detected', cell: (r: Record<string, unknown>) => ts(r.detected_at) },
    { label: 'Last confirmed', cell: (r: Record<string, unknown>) => ago(r.last_confirmed_at) },
    { label: 'Freshness', cell: (r: Record<string, unknown>) => pill(r.freshness ?? 'no_data') },
    { label: 'Main reason', cell: (r: Record<string, unknown>) => String(r.main_reason ?? '') },
  ];

  const buy = (board.buy as Array<Record<string, unknown>>) ?? [];
  const sell = (board.sell as Array<Record<string, unknown>>) ?? [];
  const wait = (board.wait as Array<Record<string, unknown>>) ?? [];
  const conflicting = (board.conflicting as Array<Record<string, unknown>>) ?? [];

  return html`<p class="notice">${SIGNAL_DISCLAIMER}</p>
${cfgError ? html`<p class="notice warn">${cfgError}</p>` : ''}
<div class="row">${runForm}</div>
${grid('g4', [
  stat('BUY', String(buy.length), 'hypothetical research label'),
  stat('SELL', String(sell.length), 'hypothetical research label'),
  stat('WAIT', String(wait.length), 'no sufficiently strong scenario'),
  stat(
    'Scan',
    job ? String(job.last_status ?? 'never') : 'not scheduled',
    job ? html`every ${String(job.interval_seconds)} s · next ${ts(job.next_run_at)}` : '',
  ),
])}
${card(
  'BUY research scenarios',
  table(boardCols, buy, NO_SETUP_MESSAGE),
  `timeframes: ${tfs.join(', ')}`,
)}
${card('SELL research scenarios', table(boardCols, sell, NO_SETUP_MESSAGE))}
${card('WAIT', table(boardCols, wait, 'Nothing evaluated yet.'))}
${grid('g2', [
  card(
    'Conflicting evidence',
    conflicting.length
      ? html`<ul class="bullets warn">${join(
          conflicting.map(
            (c) =>
              html`<li><strong>${String(c.pair)} ${String(c.timeframe)}</strong> — ${((c.conflicts as string[]) ?? []).join('; ')}</li>`,
          ),
        )}</ul>`
      : empty('No timeframe or factor conflicts recorded.'),
  ),
  card(
    'Events within 48 hours',
    table(
      [
        { label: 'When', cell: (r) => ts(r.scheduled_at) },
        { label: 'Currency', key: 'currency' },
        { label: 'Event', key: 'event_name' },
        { label: 'Importance', cell: (r) => pill(['', 'low', 'medium', 'high'][Number(r.importance)] ?? '?') },
      ],
      events,
      'Nothing scheduled.',
    ),
  ),
])}
${card(
  'Classification rules in force',
  kv([
    ['Minimum confidence', String(cfg.min_confidence)],
    ['Minimum confirmations', String(cfg.min_confirmations)],
    ['Maximum contradictions', String(cfg.max_contradictions)],
    ['Hold margin (an active label is kept)', String(cfg.hold_margin)],
    ['Hold confirmation slack', String(cfg.hold_confirmation_slack)],
    ['Minimum agreeing strategies', String(cfg.min_agreeing_strategies)],
    ['Event block / warn (hours)', `${cfg.event_block_hours} / ${cfg.event_warn_hours}`],
    ['News lookback (hours)', String(cfg.news_lookback_hours)],
    ['Minimum bars of history', String(cfg.min_bars)],
    ['Maximum missing-candle ratio', String(cfg.max_missing_ratio)],
    ['Factors enabled', Object.entries(cfg.factors).filter(([, f]) => f.mode !== 'off').length + ' of 12'],
  ]),
  'edit under Settings',
)}
${card(
  'History',
  html`<form class="act filter" data-navigate="/signals" data-query="1">
${selectField('classification', ['', 'BUY', 'SELL', 'WAIT'], params.classification ?? '', 'Label').value}
${selectField('pair', ['', ...pairs.map((p) => p.symbol)], params.pair ?? '', 'Pair').value}
${selectField('timeframe', ['', ...TIMEFRAMES], params.timeframe ?? '', 'Timeframe').value}
${selectField('current_only', ['', '1'], params.current_only ?? '', 'Current only').value}
<button class="btn small" type="submit">Filter</button>
</form>
${table(
  [
    { label: '#', cell: (r) => link(`/signals?id=${String(r.id)}`, String(r.id)) },
    { label: 'Pair', key: 'pair' },
    { label: 'TF', key: 'timeframe' },
    { label: 'Label', cell: (r) => pill(r.classification) },
    { label: 'Change', cell: (r) => pill(r.change_type ?? 'initial') },
    { label: 'Previous', cell: (r) => String(r.previous_classification ?? '–') },
    { label: 'Confidence', num: true, cell: (r) => num(r.confidence, 0) },
    { label: 'Detected', cell: (r) => ts(r.detected_at) },
    { label: 'Current', cell: (r) => pill(r.is_current ? 'yes' : 'no') },
    { label: 'Email', cell: (r) => pill(r.notify_state ?? 'none') },
  ],
  history as unknown as Array<Record<string, unknown>>,
  'No classifications stored yet.',
)}`,
  `${history.length} rows`,
)}`;
}

async function signalDetail(ctx: AgentCtx, id: number): Promise<Safe> {
  if (!Number.isFinite(id)) return empty('Bad signal id.');
  const row = await repo.signalById(ctx.db, id);
  if (!row) return empty('No signal with that id.');
  const p = (row.payload ?? {}) as Record<string, unknown>;
  const confidence = (p.confidence as Record<string, unknown>) ?? {};
  const factors = (p.factors as Array<Record<string, unknown>>) ?? [];
  const readings = (p.readings as Array<Record<string, unknown>>) ?? [];
  const hypothetical = (p.hypothetical_levels as Record<string, unknown>) ?? null;
  const alternative = (p.alternative as Record<string, unknown>) ?? {};
  const backtests = (p.backtests as Array<Record<string, unknown>>) ?? [];
  const news = (p.news as Array<Record<string, unknown>>) ?? [];
  const events = (p.events as Array<Record<string, unknown>>) ?? [];
  const supporting = (p.supporting_strategies as Array<Record<string, unknown>>) ?? [];
  const opposing = (p.opposing_strategies as Array<Record<string, unknown>>) ?? [];
  const pair = String(row.pair);

  return html`${link('/signals', '← all signals')}
<p class="notice">${SIGNAL_DISCLAIMER}</p>
${grid('g4', [
  stat(`${pair} ${row.timeframe}`, String(row.classification), String(p.classification_label ?? '')),
  stat('Confidence', `${num(row.confidence, 0)}/100`, String(confidence.band ?? '')),
  stat('Observed price', price(row.observed_price, pair), html`${ts(p.observed_at)} · ${String(row.provider ?? '')}`),
  stat('Data', String(row.freshness ?? 'no_data'), String(p.data_note ?? '')),
])}
${card(
  'Plain-English explanation',
  html`<p class="explain">${String(p.explanation ?? '')}</p>
${p.ai_summary ? html`<p class="muted">${String(p.ai_summary)}</p>` : ''}
<p><strong>${String(p.conclusion ?? '')}</strong></p>`,
  String(p.rule_set ?? ''),
)}
${grid('g2', [
  card(
    'Why',
    html`${kv([
      ['Main reason', String(row.main_reason ?? '')],
      ['Lean', pill(p.lean ?? 'none')],
      ['Confirmations', `${num(p.confirmations, 0)} of ${num(p.enabled_factors, 0)} factors`],
      ['Contradictions', num(p.contradictions, 0)],
      ['Trend', String(p.trend ?? '')],
      ['Change type', pill(row.change_type ?? 'initial')],
      ['Previous label', String(row.previous_classification ?? '–')],
      ['Email', pill(row.notify_state ?? 'none')],
    ])}
${
  ((p.wait_reasons as string[]) ?? []).length
    ? html`<p class="muted small">Why not BUY or SELL:</p><ul class="bullets">${join(
        ((p.wait_reasons as string[]) ?? []).map((x) => html`<li>${x}</li>`),
      )}</ul>`
    : ''
}`,
  ),
  card(
    'Confidence arithmetic',
    html`${kv([
      ['Score', num(confidence.score, 0)],
      ['Points earned', num(confidence.points_earned, 2)],
      ['Points available', num(confidence.points_available, 2)],
      ['Data-quality multiplier', num(confidence.data_quality_multiplier, 3)],
      ['Formula', String(confidence.formula ?? '')],
    ])}
<p class="muted small">${String(confidence.explanation ?? '')}</p>
<p class="muted small">${String(confidence.note ?? '')}</p>`,
  ),
])}
${card(
  'Factor breakdown',
  table(
    [
      { label: 'Factor', cell: (r) => String(FACTOR_LABELS[r.factor as never] ?? r.label ?? r.factor) },
      { label: 'Mode', cell: (r) => pill(r.mode) },
      { label: 'Weight', num: true, cell: (r) => num(r.weight, 0) },
      { label: 'Status', cell: (r) => pill(r.status) },
      { label: 'Points', num: true, cell: (r) => num(r.points, 2) },
      { label: 'Reading', key: 'reading' },
      { label: 'Explanation', key: 'text' },
      { label: 'Caution', cell: (r) => String(r.caution ?? '') },
    ],
    factors,
    'No factors were evaluated.',
  ),
)}
${grid('g2', [
  card(
    'Evidence for',
    ((p.evidence_for as string[]) ?? []).length
      ? html`<ul class="bullets">${join(((p.evidence_for as string[]) ?? []).map((x) => html`<li>${x}</li>`))}</ul>`
      : empty('None recorded.'),
  ),
  card(
    'Evidence against',
    ((p.evidence_against as string[]) ?? []).length
      ? html`<ul class="bullets warn">${join(((p.evidence_against as string[]) ?? []).map((x) => html`<li>${x}</li>`))}</ul>`
      : empty('None recorded.'),
  ),
])}
${
  hypothetical
    ? card(
        'Hypothetical levels',
        html`${kv([
          [
            'Entry zone',
            ((hypothetical.entry_zone as number[]) ?? []).map((v) => price(v, pair)).join(' – ') || '–',
          ],
          ['Invalidation', price(hypothetical.invalidation, pair)],
          ['Targets', ((hypothetical.targets as number[]) ?? []).map((v) => price(v, pair)).join(', ') || '–'],
          [
            'Risk / reward',
            ((hypothetical.risk_reward as number[]) ?? []).map((v) => num(v, 2)).join(', ') || '–',
          ],
          ['Target basis', String(hypothetical.target_basis ?? '')],
          ...positionSizeRows((hypothetical.position_size ?? null) as PositionSizeResult | null),
          ...(hypothetical.position_size
            ? []
            : [['Position size', String(hypothetical.size_note ?? '')] as [string, Safe | string]]),
        ])}
<p class="muted small">${String(hypothetical.label ?? '')}</p>`,
        'simulated research only — never an order',
      )
    : ''
}
${grid('g2', [
  card(
    'What would invalidate this',
    ((p.invalidation as string[]) ?? []).length
      ? html`<ul class="bullets">${join(((p.invalidation as string[]) ?? []).map((x) => html`<li>${x}</li>`))}</ul>`
      : empty('None recorded.'),
  ),
  card('Alternative scenario', html`<p>${String(alternative.text ?? 'None recorded.')}</p>`),
])}
${card(
  'Indicator readings used',
  table(
    [
      { label: 'Reading', key: 'name' },
      { label: 'Value', key: 'value' },
    ],
    readings,
    'No readings available.',
  ),
)}
${grid('g2', [
  card(
    'Strategies in agreement',
    table(
      [
        { label: 'Strategy', key: 'name' },
        { label: 'Timeframes', cell: (r) => ((r.timeframes as string[]) ?? []).join(', ') },
      ],
      supporting,
      'None.',
    ),
  ),
  card(
    'Strategies against',
    table(
      [
        { label: 'Strategy', key: 'name' },
        { label: 'Timeframes', cell: (r) => ((r.timeframes as string[]) ?? []).join(', ') },
      ],
      opposing,
      'None.',
    ),
  ),
])}
${card(
  'Backtested statistics for these strategies',
  table(
    [
      { label: 'Strategy', key: 'strategy' },
      { label: 'TF', key: 'timeframe' },
      { label: 'Out of sample', cell: (r) => pill(r.is_oos ? 'yes' : 'in-sample') },
      { label: 'Trades', num: true, cell: (r) => num(r.total_trades, 0) },
      { label: 'Win rate', num: true, cell: (r) => num(r.win_rate, 3) },
      { label: 'Profit factor', num: true, cell: (r) => num(r.profit_factor, 2) },
      { label: 'Expectancy (R)', num: true, cell: (r) => num(r.expectancy_r, 3) },
      { label: 'Max drawdown %', num: true, cell: (r) => num(r.max_drawdown_pct, 2) },
      { label: 'Warning', cell: (r) => String(r.sample_warning ?? '') },
    ],
    backtests,
    'No validated statistics for these strategies yet.',
  ),
  String(p.backtest_note ?? ''),
)}
${grid('g2', [
  card(
    'News considered',
    news.length
      ? html`<ul class="feed">${join(
          news.map(
            (n) => html`<li><a href="${String(n.url)}" rel="noreferrer noopener" target="_blank">${String(n.headline)}</a>
<div class="muted small">${String(n.publisher)} · ${ts(n.published_at)} · ${pill(n.nature)} · bias ${num(n.bias, 2)} · relevance ${num(n.relevance, 2)}</div></li>`,
          ),
        )}</ul>`
      : empty('No matching news was captured.'),
    p.news_checked_at ? html`checked ${ago(p.news_checked_at)}` : 'never checked',
  ),
  card(
    'Events considered',
    table(
      [
        { label: 'Event', key: 'event' },
        { label: 'Currency', key: 'currency' },
        { label: 'Importance', cell: (r) => pill(['', 'low', 'medium', 'high'][Number(r.importance)] ?? '?') },
        { label: 'Hours until', num: true, cell: (r) => num(r.hours_until, 1) },
      ],
      events,
      'None within the warning window.',
    ),
    p.calendar_available ? 'calendar available' : 'calendar unavailable',
  ),
])}`;
}
