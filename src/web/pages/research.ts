/** Strategy library, research ranking and the backtesting pages. */

import { type Safe, html, join, raw } from '../../lib/html.js';
import * as repo from '../../db/repo.js';
import type { AgentCtx } from '../../agents/base.js';
import { ALL_STRATEGIES } from '../../core/strategies/index.js';
import { TIMEFRAMES } from '../../core/timeframes.js';
import type { SessionUser } from '../../api/security.js';
import {
  ago,
  card,
  directionIcon,
  empty,
  grid,
  kv,
  lineChart,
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
const can = (user: SessionUser, role: string): boolean => ROLE_RANK[user.role] >= ROLE_RANK[role];

export async function strategiesPage(ctx: AgentCtx, user: SessionUser): Promise<Safe> {
  const rows = new Map((await repo.strategies(ctx.db)).map((r) => [String(r.slug), r]));
  const perf = await repo.performanceSummary(ctx.db);
  const pairs = await repo.pairs(ctx.db);
  const cards = Object.entries(ALL_STRATEGIES).map(([slug, cls]) => {
    const r = rows.get(slug);
    const params = { ...cls.meta.default_params, ...((r?.params as Record<string, number>) ?? {}) };
    const configured = (r?.timeframes as string[]) ?? [];
    const hist = perf.filter((x) => x.strategy === slug);
    const toggle = can(user, 'admin')
      ? html`<form class="act inline" data-action="/api/admin/strategies/${slug}" data-method="PATCH" data-reload="1">
<input type="hidden" name="enabled" value="${r?.enabled ? 'false' : 'true'}" data-type="boolean">
<button class="btn small ${raw(r?.enabled ? 'ghost' : 'primary')}" type="submit">${r?.enabled ? 'Disable' : 'Enable'}</button>
</form>`
      : raw('');
    const causality = can(user, 'admin')
      ? html`<form class="act inline" data-action="/api/admin/strategies/${slug}/causality-check" data-method="POST" data-query="1">
${selectField('pair', pairs.map((p) => p.symbol), pairs[0]?.symbol ?? 'EUR/USD').value}
${selectField('timeframe', TIMEFRAMES, configured[0] ?? '1h').value}
<button class="btn small" type="submit">Look-ahead check</button>
</form>`
      : raw('');
    return card(
      html`${cls.meta.name} <span class="muted small">${slug}</span>`,
      html`<p>${cls.meta.description}</p>
${kv([
  ['Entry rules', cls.meta.entry_rules],
  ['Exit rules', cls.meta.exit_rules],
  ['Indicators', cls.meta.indicators.join(', ')],
  ['Suited to', cls.meta.market_conditions],
  ['Limitations', cls.meta.limitations],
  ['Timeframes supported', cls.meta.timeframes.join(', ')],
  ['Configured timeframes', configured.join(', ') || 'none'],
  [
    'Parameters',
    Object.entries(params)
      .map(([k, v]) => `${k}=${v}`)
      .join(', '),
  ],
])}
${table(
  [
    { label: 'Pair', key: 'pair' },
    { label: 'TF', key: 'timeframe' },
    { label: 'Mode', key: 'mode' },
    { label: 'Trades', num: true, cell: (x) => num((x.m as Record<string, unknown>)?.total_trades, 0) },
    { label: 'Win rate', num: true, cell: (x) => num((x.m as Record<string, unknown>)?.win_rate, 3) },
    {
      label: 'Profit factor',
      num: true,
      cell: (x) => num((x.m as Record<string, unknown>)?.profit_factor, 2),
    },
    {
      label: 'Expectancy (R)',
      num: true,
      cell: (x) => num((x.m as Record<string, unknown>)?.expectancy_r, 3),
    },
    {
      label: 'Max drawdown %',
      num: true,
      cell: (x) => num((x.m as Record<string, unknown>)?.max_drawdown_pct, 2),
    },
    { label: 'Sharpe', num: true, cell: (x) => num((x.m as Record<string, unknown>)?.sharpe, 2) },
    { label: 'Finished', cell: (x) => ts(x.finished_at) },
  ],
  hist,
  'No validated statistics for this strategy yet.',
)}
<div class="row">${toggle}${causality}</div>`,
      pill(r?.enabled ? 'enabled' : 'disabled'),
      'strategy',
    );
  });
  return html`<p class="notice">Historical performance is simulated on stored data and does not predict future results. Only out-of-sample numbers are meaningful.</p>
${join(cards)}`;
}

export async function researchPage(ctx: AgentCtx, user: SessionUser): Promise<Safe> {
  const scan = await repo.latestScan(ctx.db);
  const opportunities = scan.filter((s) => s.qualifies);
  const runForm = can(user, 'analyst')
    ? html`<form class="act inline" data-action="/api/research/run" data-method="POST">
<button class="btn primary small" type="submit">Run a research scan now</button>
</form>`
    : raw('');
  const detail = (s: Record<string, unknown>): Safe => {
    const payload = (s.payload as Record<string, unknown>) ?? {};
    const supporting = (payload.supporting as string[]) ?? [];
    const conflicting = (payload.conflicting as string[]) ?? [];
    const avoid = (payload.reasons_to_avoid as string[]) ?? [];
    const components = (payload.components as Record<string, number>) ?? {};
    const multipliers = (payload.multipliers as Record<string, number>) ?? {};
    return card(
      html`${link(`/pair/${String(s.pair).replace('/', '-')}`, String(s.pair))} ${directionIcon(s.direction)} ${String(s.direction)}`,
      html`${kv([
        ['Score', num(s.score, 3)],
        ['Confidence', pill(s.confidence)],
        ['Qualifies', pill(s.qualifies ? 'yes' : 'no')],
        ['Observed price', price(payload.observed_price, String(s.pair))],
        ['Observed at', ts(payload.observed_at)],
        ['Provider', String(payload.provider ?? '–')],
        [
          'Agreeing strategies',
          `${num(payload.agreeing_strategies, 0)} of ${num(payload.strategies_evaluated, 0)} evaluated`,
        ],
      ])}
<p>${String(s.explanation ?? '')}</p>
<div class="muted small">explanation source: ${String(s.explanation_source ?? 'template')}</div>
${grid('g3', [
  card(
    'Score components',
    table(
      [
        { label: 'Component', key: 'name' },
        { label: 'Value', num: true, cell: (r) => num(r.value, 3) },
      ],
      Object.entries(components).map(([name, value]) => ({ name, value })),
    ),
  ),
  card(
    'Multipliers',
    table(
      [
        { label: 'Multiplier', key: 'name' },
        { label: 'Value', num: true, cell: (r) => num(r.value, 3) },
      ],
      Object.entries(multipliers).map(([name, value]) => ({ name, value })),
    ),
  ),
  card(
    'Caution',
    avoid.length ? html`<ul class="bullets warn">${join(avoid.map((x) => html`<li>${x}</li>`))}</ul>` : empty('None recorded.'),
  ),
])}
${grid('g2', [
  card(
    'Supporting evidence',
    supporting.length ? html`<ul class="bullets">${join(supporting.map((x) => html`<li>${x}</li>`))}</ul>` : empty('None recorded.'),
  ),
  card(
    'Conflicting evidence',
    conflicting.length ? html`<ul class="bullets">${join(conflicting.map((x) => html`<li>${x}</li>`))}</ul>` : empty('None recorded.'),
  ),
])}`,
      ts(s.created_at),
      'research',
    );
  };
  return html`<div class="row">${runForm}</div>
${grid('g3', [
  stat('Pairs ranked', String(scan.length), scan.length ? ago(scan[0].created_at) : 'no scan yet'),
  stat('Met the criteria', String(opportunities.length), 'transparent, configurable thresholds'),
  stat('Disclaimer', 'Observations', 'not predictions or trade instructions'),
])}
${card(
  'All pairs — transparent ranking',
  table(
    [
      { label: 'Pair', cell: (r) => link(`/pair/${String(r.pair).replace('/', '-')}`, String(r.pair)) },
      { label: 'Direction', cell: (r) => html`${directionIcon(r.direction)} ${String(r.direction)}` },
      { label: 'Score', num: true, cell: (r) => num(r.score, 3) },
      { label: 'Confidence', cell: (r) => pill(r.confidence) },
      { label: 'Qualifies', cell: (r) => pill(r.qualifies ? 'yes' : 'no') },
      { label: 'Scanned', cell: (r) => ts(r.created_at) },
    ],
    scan,
    'No research scan has run yet.',
  ),
)}
${opportunities.length ? join(opportunities.map(detail)) : empty('No pair met the configured research criteria in this scan.')}`;
}

export async function backtestsPage(
  ctx: AgentCtx,
  user: SessionUser,
  params: { run?: string },
): Promise<Safe> {
  const pairs = await repo.pairs(ctx.db);
  const strategies = (await repo.strategies(ctx.db)).filter((r) => String(r.slug) in ALL_STRATEGIES);
  const runs = await repo.backtests(ctx.db, 100);
  const runId = params.run ? Number.parseInt(params.run, 10) : null;
  const detail = runId !== null && Number.isFinite(runId) ? await repo.backtest(ctx.db, runId) : null;
  const trades = detail ? await repo.backtestTrades(ctx.db, Number(detail.id)) : [];

  const createForm = can(user, 'analyst')
    ? card(
        'Run a backtest',
        html`<form class="act form-grid" data-action="/api/backtests" data-method="POST" data-reload="1">
${selectField('strategy', strategies.map((s) => String(s.slug)), null, 'Strategy').value}
${selectField('pair', pairs.map((p) => p.symbol), null, 'Pair').value}
${selectField('timeframe', TIMEFRAMES, '1h', 'Timeframe').value}
${selectField('mode', ['train_test', 'walk_forward', 'full'], 'train_test', 'Mode').value}
<label>Risk per trade <input name="risk_per_trade" type="number" step="0.001" min="0.001" max="0.1" value="0.01" data-type="number"></label>
<label>Spread (pips) <input name="spread_pips" type="number" step="0.1" min="0" max="50" data-type="number"></label>
<label>Slippage (pips) <input name="slippage_pips" type="number" step="0.1" min="0" max="50" value="0.2" data-type="number"></label>
<label>Train fraction <input name="train_frac" type="number" step="0.05" min="0.3" max="0.9" value="0.7" data-type="number"></label>
<button class="btn primary" type="submit">Queue the run</button>
</form>`,
        'next-bar fills, costs on both sides, out-of-sample only',
      )
    : raw('');

  const runTable = card(
    'Runs',
    table(
      [
        { label: '#', cell: (r) => link(`/backtests?run=${String(r.id)}`, String(r.id)) },
        { label: 'Created', cell: (r) => ts(r.created_at) },
        { label: 'Strategy', key: 'strategy_slug' },
        { label: 'Pair', key: 'pair' },
        { label: 'TF', key: 'timeframe' },
        { label: 'Mode', key: 'mode' },
        { label: 'Status', cell: (r) => pill(r.status) },
        {
          label: 'Trades',
          num: true,
          cell: (r) =>
            num(
              ((r.oos_metrics ?? r.metrics) as Record<string, unknown>)?.total_trades,
              0,
            ),
        },
        {
          label: 'Profit factor',
          num: true,
          cell: (r) =>
            num(((r.oos_metrics ?? r.metrics) as Record<string, unknown>)?.profit_factor, 2),
        },
        { label: 'Error', cell: (r) => String(r.error ?? '') },
      ],
      runs,
      'No backtests have been queued yet.',
    ),
  );

  if (!detail) return html`${createForm}${runTable}`;

  const metrics = (detail.oos_metrics ?? detail.metrics) as Record<string, unknown> | null;
  const equity = (detail.equity_curve as Array<[string, number]>) ?? [];
  const folds = (detail.folds as Array<Record<string, unknown>>) ?? [];
  const detailCard = card(
    html`Run #${String(detail.id)}: ${String(detail.strategy_slug)} · ${String(detail.pair)} ${String(detail.timeframe)} · ${String(detail.mode)}`,
    html`${kv([
      ['Status', html`${pill(detail.status)} ${String(detail.error ?? '')}`],
      ['Data window', html`${ts(detail.data_from)} → ${ts(detail.data_to)}`],
      ['Provider', String(detail.data_provider ?? '–')],
      ['Started', ts(detail.started_at)],
      ['Finished', ts(detail.finished_at)],
      [
        'Parameters',
        Object.entries((detail.params as Record<string, unknown>) ?? {})
          .map(([k, v]) => `${k}=${v}`)
          .join(', ') || 'defaults',
      ],
      [
        'Costs & config',
        Object.entries((detail.config as Record<string, unknown>) ?? {})
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(', ') || 'defaults',
      ],
    ])}
${
  metrics
    ? table(
        [
          { label: 'Metric', key: 'name' },
          { label: 'Value', num: true, cell: (r) => (typeof r.value === 'object' ? JSON.stringify(r.value) : String(r.value)) },
        ],
        Object.entries(metrics).map(([name, value]) => ({ name, value })),
      )
    : empty('No metrics recorded (the run may still be in progress).')
}
${equity.length > 1 ? lineChart(equity, { label: 'Equity curve', cls: 'equity' }) : ''}
${
  folds.length
    ? card(
        'Walk-forward folds',
        table(
          [
            { label: 'Fold', key: 'fold' },
            { label: 'Train from', cell: (r) => ts(r.train_from) },
            { label: 'Train to', cell: (r) => ts(r.train_to) },
            { label: 'Test to', cell: (r) => ts(r.test_to) },
            {
              label: 'Chosen parameters',
              cell: (r) =>
                Object.entries((r.params as Record<string, unknown>) ?? {})
                  .map(([k, v]) => `${k}=${v}`)
                  .join(', '),
            },
            {
              label: 'OOS trades',
              num: true,
              cell: (r) => num((r.metrics as Record<string, unknown>)?.total_trades, 0),
            },
            {
              label: 'OOS expectancy (R)',
              num: true,
              cell: (r) => num((r.metrics as Record<string, unknown>)?.expectancy_r, 3),
            },
          ],
          folds,
        ),
      )
    : ''
}
${card(
  'Simulated trades',
  table(
    [
      { label: 'Sample', cell: (r) => pill(r.sample) },
      { label: 'Direction', cell: (r) => pill(r.direction) },
      { label: 'Entry', cell: (r) => ts(r.entry_ts) },
      { label: 'Entry price', num: true, cell: (r) => price(r.entry_price, String(detail.pair)) },
      { label: 'Stop', num: true, cell: (r) => price(r.stop, String(detail.pair)) },
      { label: 'Target', num: true, cell: (r) => price(r.target, String(detail.pair)) },
      { label: 'Exit', cell: (r) => ts(r.exit_ts) },
      { label: 'Exit price', num: true, cell: (r) => price(r.exit_price, String(detail.pair)) },
      { label: 'Reason', cell: (r) => pill(r.exit_reason) },
      { label: 'Pips', num: true, cell: (r) => num(r.pips, 1) },
      { label: 'R', num: true, cell: (r) => num(r.r_multiple, 2) },
      { label: 'Bars held', num: true, cell: (r) => num(r.bars_held, 0) },
    ],
    trades,
    'No trades were taken in this run.',
  ),
  `${trades.length} trades`,
)}`,
    link('/backtests', '← all runs'),
  );

  return html`${createForm}${detailCard}${runTable}`;
}
