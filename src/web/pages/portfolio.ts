/**
 * Virtual paper portfolio: simulated balances only.
 *
 * There is no broker connection anywhere in this project. Opening or closing a position here records
 * a row and nothing else.
 */

import { type Safe, html, join, raw } from '../../lib/html.js';
import * as repo from '../../db/repo.js';
import type { AgentCtx } from '../../agents/base.js';
import { bidAsk } from '../../agents/ops.js';
import type { SessionUser } from '../../api/security.js';
import { ConversionUnavailable, convert } from '../../core/portfolio.js';
import { parsePair } from '../../core/timeframes.js';
import type { Row } from '../../lib/d1.js';
import { round } from '../../lib/series.js';
import {
  card,
  empty,
  grid,
  kv,
  lineChart,
  num,
  pct,
  pill,
  price,
  selectField,
  stat,
  table,
  ts,
} from '../components.js';

const ROLE_RANK: Record<string, number> = { viewer: 1, analyst: 2, admin: 3 };

const midOf = (q: Row): number =>
  q.bid === null || q.bid === undefined ? Number(q.last) : (Number(q.bid) + Number(q.ask)) / 2;

export async function portfolioPage(ctx: AgentCtx, user: SessionUser): Promise<Safe> {
  const acct = await repo.paperAccount(ctx.db);
  if (!acct) return empty('No virtual account exists. Re-run the seed migration.');
  const accountId = Number(acct.id);
  const positions = await repo.paperPositions(ctx.db, accountId);
  const quoteRows = (await repo.quotes(ctx.db)).filter((q) => q.quote_ts);
  const qs = new Map(quoteRows.map((q) => [String(q.symbol), q]));
  const mids: Record<string, number> = {};
  for (const [sym, q] of qs) {
    const m = midOf(q);
    if (Number.isFinite(m)) mids[sym] = m;
  }
  const equityHistory = await repo.paperEquity(ctx.db, accountId, 500);
  const transactions = await repo.paperTransactions(ctx.db, accountId, 100);
  const pairs = await repo.pairs(ctx.db);
  const strategies = await repo.strategies(ctx.db);

  const closed = positions.filter((p) => p.status === 'closed');
  const open = positions.filter((p) => p.status === 'open');
  const realised = closed.reduce((s, p) => s + Number(p.pnl ?? 0), 0);
  let unrealised = 0;
  const missing: string[] = [];
  for (const p of open) {
    const q = qs.get(String(p.pair));
    if (!q) {
      missing.push(String(p.pair));
      continue;
    }
    const [bid, ask] = bidAsk(q);
    const px = p.direction === 'long' ? bid : ask;
    try {
      const value =
        round(
          convert(
            (p.direction === 'long' ? 1 : -1) * (px - Number(p.entry_price)) * Number(p.units),
            parsePair(String(p.pair)).quote,
            String(acct.base_currency),
            mids,
          ),
          2,
        ) ?? 0;
      p.unrealized = value;
      p.mark_price = px;
      unrealised += value;
    } catch (e) {
      if (!(e instanceof ConversionUnavailable)) throw e;
      missing.push(String(p.pair));
    }
  }
  const starting = Number(acct.starting_balance);
  const equity = starting + realised + unrealised;
  const peak = Math.max(starting, equity, ...equityHistory.map((e) => Number(e.equity)));
  const byStrategy: Record<string, { trades: number; wins: number; pnl: number }> = {};
  for (const p of closed) {
    const key = String(p.strategy_slug ?? 'manual');
    const s = (byStrategy[key] ??= { trades: 0, wins: 0, pnl: 0 });
    s.trades += 1;
    if (Number(p.pnl ?? 0) > 0) s.wins += 1;
    s.pnl = round(s.pnl + Number(p.pnl ?? 0), 2) ?? 0;
  }

  const canTrade = ROLE_RANK[user.role] >= ROLE_RANK.analyst;
  const openForm = canTrade
    ? card(
        'Open a virtual position',
        html`<form class="act form-grid" data-action="/api/portfolio/positions" data-method="POST" data-reload="1">
${selectField('pair', pairs.map((p) => p.symbol), null, 'Pair').value}
${selectField('direction', ['long', 'short'], 'long', 'Direction').value}
<label>Units <input name="units" type="number" step="1000" min="1" value="10000" data-type="number"></label>
<label>Stop <input name="stop" type="number" step="0.00001" min="0" data-type="number"></label>
<label>Target <input name="target" type="number" step="0.00001" min="0" data-type="number"></label>
${selectField('strategy', ['', ...strategies.map((s) => String(s.slug))], '', 'Strategy (optional)').value}
<button class="btn primary" type="submit">Open (simulated)</button>
</form>`,
        'filled at the stored quote; simulated funds only',
      )
    : raw('');

  const resetForm =
    user.role === 'admin'
      ? html`<form class="act inline" data-action="/api/portfolio/reset" data-method="POST" data-reload="1" data-confirm="Clear every simulated position and start again?">
<label>Starting balance <input name="starting_balance" type="number" step="1000" min="100" value="100000" data-type="number"></label>
<button class="btn ghost small" type="submit">Reset the virtual account</button>
</form>`
      : raw('');

  const closeCell = (r: Record<string, unknown>): Safe =>
    canTrade && r.status === 'open'
      ? html`<form class="act inline" data-action="/api/portfolio/positions/${String(r.id)}/close" data-method="POST" data-reload="1">
<button class="btn small" type="submit">Close</button>
</form>`
      : raw('');

  return html`<p class="notice">VIRTUAL PAPER PORTFOLIO — simulated funds only; no broker connection exists.</p>
${grid('g4', [
  stat('Balance', num(starting + realised, 2), `${acct.base_currency} · started at ${num(starting, 2)}`),
  stat('Unrealised', num(unrealised, 2), `${open.length} open`),
  stat('Equity', num(equity, 2), `peak ${num(peak, 2)}`),
  stat('Drawdown', pct(100 * (equity / peak - 1), 3), `${closed.length} closed`),
])}
${missing.length ? html`<p class="notice warn">No valuation for: ${missing.join(', ')} — a current quote or a USD cross is missing.</p>` : ''}
<div class="row">${resetForm}<a class="btn ghost small" href="/api/portfolio/export.csv">Export CSV</a></div>
${openForm}
${card(
  'Open positions',
  table(
    [
      { label: '#', key: 'id' },
      { label: 'Pair', key: 'pair' },
      { label: 'Direction', cell: (r) => pill(r.direction) },
      { label: 'Units', num: true, cell: (r) => num(r.units, 0) },
      { label: 'Entry', num: true, cell: (r) => price(r.entry_price, String(r.pair)) },
      { label: 'Mark', num: true, cell: (r) => price(r.mark_price, String(r.pair)) },
      { label: 'Stop', num: true, cell: (r) => price(r.stop, String(r.pair)) },
      { label: 'Target', num: true, cell: (r) => price(r.target, String(r.pair)) },
      { label: 'Unrealised', num: true, cell: (r) => num(r.unrealized, 2) },
      { label: 'Opened', cell: (r) => ts(r.opened_at) },
      { label: 'Strategy', cell: (r) => String(r.strategy_slug ?? 'manual') },
      { label: '', cell: closeCell },
    ],
    open,
    'No open virtual positions.',
  ),
)}
${card(
  'Closed positions',
  table(
    [
      { label: '#', key: 'id' },
      { label: 'Pair', key: 'pair' },
      { label: 'Direction', cell: (r) => pill(r.direction) },
      { label: 'Units', num: true, cell: (r) => num(r.units, 0) },
      { label: 'Entry', num: true, cell: (r) => price(r.entry_price, String(r.pair)) },
      { label: 'Exit', num: true, cell: (r) => price(r.exit_price, String(r.pair)) },
      { label: 'P&L', num: true, cell: (r) => num(r.pnl, 2) },
      { label: 'Reason', cell: (r) => pill(r.exit_reason) },
      { label: 'Opened', cell: (r) => ts(r.opened_at) },
      { label: 'Closed', cell: (r) => ts(r.closed_at) },
      { label: 'Strategy', cell: (r) => String(r.strategy_slug ?? 'manual') },
    ],
    closed,
    'Nothing has been closed yet.',
  ),
)}
${grid('g2', [
  card(
    'Equity curve',
    equityHistory.length > 1
      ? lineChart(
          equityHistory.map((e) => [String(e.ts), Number(e.equity)] as [string, number]),
          { label: 'Virtual equity', cls: 'equity' },
        )
      : empty('Not enough equity points recorded yet.'),
    'marked every portfolio job run',
  ),
  card(
    'By strategy',
    table(
      [
        { label: 'Strategy', key: 'name' },
        { label: 'Trades', num: true, cell: (r) => num(r.trades, 0) },
        { label: 'Wins', num: true, cell: (r) => num(r.wins, 0) },
        {
          label: 'Win rate',
          num: true,
          cell: (r) => (Number(r.trades) ? num(Number(r.wins) / Number(r.trades), 3) : '–'),
        },
        { label: 'P&L', num: true, cell: (r) => num(r.pnl, 2) },
      ],
      Object.entries(byStrategy).map(([name, v]) => ({ name, ...v })),
      'No closed positions yet.',
    ),
  ),
])}
${card(
  'Transactions',
  table(
    [
      { label: '#', key: 'id' },
      { label: 'When', cell: (r) => ts(r.ts) },
      { label: 'Type', cell: (r) => pill(r.type) },
      { label: 'Position', cell: (r) => String(r.position_id ?? '–') },
      {
        label: 'Details',
        cell: (r) =>
          Object.entries((r.details as Record<string, unknown>) ?? {})
            .map(([k, v]) => `${k}=${v}`)
            .join(', '),
      },
    ],
    transactions,
    'No transactions recorded.',
  ),
)}
${card(
  'How a virtual position is valued',
  kv([
    ['Fill price', 'The stored quote: ask for a long, bid for a short.'],
    [
      'Spread',
      'The provider bid/ask when it supplies one, otherwise the last price ± half the pair’s configured spread assumption (flagged as an assumption in the transaction).',
    ],
    ['Conversion', 'Profit is converted to the account currency through a direct, inverse or single USD hop — never a guessed rate.'],
    ['Stops', 'Checked against stored quotes by the paper-portfolio job; filled at the quote, with no slippage model.'],
  ]),
)}`;
}
