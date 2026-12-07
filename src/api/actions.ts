/** Analyst actions (research runs, backtests, virtual portfolio) and administrator controls. */

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { agentCtx } from '../agents/base.js';
import { bidAsk } from '../agents/ops.js';
import { notify } from '../agents/notify.js';
import { type AlertCandidate, CATEGORIES, makeKey } from '../core/alerts.js';
import { freshness, validate } from '../core/candles.js';
import { indicatorConfig } from '../core/indicators.js';
import { ConversionUnavailable, convert } from '../core/portfolio.js';
import { rankingWeights, researchCriteria } from '../core/ranking.js';
import { renderAlert } from '../core/reports.js';
import { signalConfig } from '../core/signals.js';
import { riskSettings } from '../core/positionSize.js';
import { ALL_STRATEGIES, checkCausality, getStrategy } from '../core/strategies/index.js';
import { TIMEFRAMES, ValueError, parsePair, parseTimeframe, pipSize } from '../core/timeframes.js';
import * as repo from '../db/repo.js';
import { CREDENTIAL_NAMES } from '../env.js';
import { PasswordPolicyError, hashPassword } from '../lib/crypto.js';
import type { Row } from '../lib/d1.js';
import { candleCount, round } from '../lib/series.js';
import { runNow } from '../jobs/index.js';
import { parseHistoryCsv } from '../providers/marketData.js';
import { type AppBindings, type AppContext, clientIp, require, user } from './security.js';

export const actionRoutes = new Hono<AppBindings>();

const analyst = require('analyst');
const admin = require('admin');
const viewer = require('viewer');

const TF = z.enum(TIMEFRAMES);
const EMAIL = z.string().email().max(254);

async function audit(
  c: AppContext,
  action: string,
  target: string | null = null,
  details: Record<string, unknown> | null = null,
): Promise<void> {
  await repo.audit(c.env.DB, user(c).id, action, target, details, clientIp(c));
}

function symbolOf(value: string): string {
  try {
    return parsePair(value).symbol;
  } catch (e) {
    if (e instanceof ValueError) throw new HTTPException(400, { message: e.message });
    throw e;
  }
}

// ------------------------------------------------------------------ research & backtests (analyst)

actionRoutes.post('/research/run', analyst, async (c) => {
  const res = await runNow(c.env, 'research_scan');
  await audit(c as AppContext, 'research_run');
  return c.json({ queued: res.status === 'queued', ...res });
});

/** Queue a BUY / SELL / WAIT classification scan now (same job lock as the scheduled scan). */
actionRoutes.post('/signals/run', analyst, async (c) => {
  const res = await runNow(c.env, 'signal_scan');
  await audit(c as AppContext, 'signal_scan_run');
  return c.json({ queued: res.status === 'queued', ...res });
});

const backtestSchema = z.object({
  strategy: z.string().refine((v) => v in ALL_STRATEGIES, 'unknown strategy'),
  pair: z.string(),
  timeframe: TF,
  mode: z.enum(['full', 'train_test', 'walk_forward']).default('train_test'),
  params: z.record(z.string(), z.number()).default({}),
  spread_pips: z.number().min(0).max(50).optional(),
  slippage_pips: z.number().min(0).max(50).optional(),
  commission_pips: z.number().min(0).max(50).optional(),
  risk_per_trade: z.number().gt(0).max(0.1).default(0.01),
  train_frac: z.number().min(0.3).max(0.9).default(0.7),
  train_bars: z.number().int().min(200).optional(),
  test_bars: z.number().int().min(50).optional(),
  param_grid: z.record(z.string(), z.array(z.number())).nullable().optional(),
  date_from: z.string().datetime().optional(),
  date_to: z.string().datetime().optional(),
});

actionRoutes.post('/backtests', analyst, zValidator('json', backtestSchema), async (c) => {
  const body = c.req.valid('json');
  const pair = symbolOf(body.pair);
  try {
    getStrategy(body.strategy, body.params);
  } catch (e) {
    throw new HTTPException(400, { message: `invalid params: ${(e as Error)?.message}` });
  }
  if (body.param_grid && Object.keys(body.param_grid).length > 3) {
    throw new HTTPException(400, { message: 'at most 3 parameters in a grid' });
  }
  const cfg: Record<string, unknown> = {};
  for (const k of [
    'spread_pips',
    'slippage_pips',
    'commission_pips',
    'risk_per_trade',
    'train_frac',
    'train_bars',
    'test_bars',
    'param_grid',
  ] as const) {
    const v = (body as Record<string, unknown>)[k];
    if (v !== undefined && v !== null) cfg[k] = v;
  }
  if (body.date_from) cfg.from = body.date_from;
  if (body.date_to) cfg.to = body.date_to;
  if (!(await repo.pairBySymbol(c.env.DB, pair))) {
    throw new HTTPException(404, { message: 'pair not configured' });
  }
  const rid = await repo.createBacktest(
    c.env.DB,
    user(c as AppContext).id,
    body.mode,
    body.strategy,
    pair,
    body.timeframe,
    body.params,
    cfg,
  );
  await c.env.JOBS.send({ kind: 'backtest', runId: rid });
  await audit(c as AppContext, 'backtest_created', String(rid), { ...body, pair });
  return c.json({ id: rid, status: 'queued' });
});

// ------------------------------------------------------------------ virtual portfolio

const positionSchema = z.object({
  pair: z.string(),
  direction: z.enum(['long', 'short']),
  units: z.number().gt(0).max(1e8),
  stop: z.number().gt(0).nullable().optional(),
  target: z.number().gt(0).nullable().optional(),
  strategy: z.string().max(60).nullable().optional(),
});

async function quoteFor(db: D1Database, pair: string): Promise<Row> {
  const q = (await repo.quotes(db)).find((x) => x.symbol === pair);
  if (!q || !q.quote_ts) {
    throw new HTTPException(409, {
      message: `no current quote stored for ${pair} — the market data feed must be running`,
    });
  }
  return q;
}

const midOf = (q: Row): number =>
  q.bid === null || q.bid === undefined ? Number(q.last) : (Number(q.bid) + Number(q.ask)) / 2;

actionRoutes.get('/portfolio', viewer, async (c) => {
  const acct = await repo.paperAccount(c.env.DB);
  if (!acct) throw new HTTPException(409, { message: 'no virtual account exists' });
  const accountId = Number(acct.id);
  const positions = await repo.paperPositions(c.env.DB, accountId);
  const quoteRows = (await repo.quotes(c.env.DB)).filter((q) => q.quote_ts);
  const qs = new Map(quoteRows.map((q) => [String(q.symbol), q]));
  const mids: Record<string, number> = {};
  for (const [sym, q] of qs) {
    const m = midOf(q);
    if (Number.isFinite(m)) mids[sym] = m;
  }
  const equityHistory = await repo.paperEquity(c.env.DB, accountId, 500);
  const transactions = await repo.paperTransactions(c.env.DB, accountId, 200);
  const realised = positions
    .filter((p) => p.status === 'closed')
    .reduce((s, p) => s + Number(p.pnl ?? 0), 0);
  let unrealised = 0;
  const missing: string[] = [];
  for (const p of positions) {
    if (p.status !== 'open') continue;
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
      unrealised += value;
    } catch (e) {
      if (!(e instanceof ConversionUnavailable)) throw e;
      missing.push(String(p.pair));
    }
  }
  const byStrategy: Record<string, { trades: number; wins: number; pnl: number }> = {};
  for (const p of positions) {
    if (p.status !== 'closed') continue;
    const key = String(p.strategy_slug ?? 'manual');
    const s = (byStrategy[key] ??= { trades: 0, wins: 0, pnl: 0 });
    s.trades += 1;
    if (Number(p.pnl ?? 0) > 0) s.wins += 1;
    s.pnl = round(s.pnl + Number(p.pnl ?? 0), 2) ?? 0;
  }
  const starting = Number(acct.starting_balance);
  const equity = starting + realised + unrealised;
  const peak = Math.max(starting, equity, ...equityHistory.map((e) => Number(e.equity)));
  return c.json({
    label: 'VIRTUAL PAPER PORTFOLIO — simulated funds only; no broker connection exists.',
    account: acct,
    balance: round(starting + realised, 2),
    unrealized: round(unrealised, 2),
    equity: round(equity, 2),
    drawdown_pct: round(100 * (equity / peak - 1), 3),
    positions,
    transactions,
    equity_history: equityHistory,
    strategy_performance: byStrategy,
    valuation_missing_for: missing,
  });
});

actionRoutes.post('/portfolio/positions', analyst, zValidator('json', positionSchema), async (c) => {
  const body = c.req.valid('json');
  const pair = symbolOf(body.pair);
  const ctx = agentCtx(c.env);
  const acct = await repo.paperAccount(ctx.db);
  if (!acct) throw new HTTPException(409, { message: 'no virtual account exists' });
  const q = await quoteFor(ctx.db, pair);
  const [bid, ask] = bidAsk(q);
  const price = body.direction === 'long' ? ask : bid;
  const stop = body.stop ?? null;
  const target = body.target ?? null;
  if (stop !== null && (body.direction === 'long' ? stop >= price : stop <= price)) {
    throw new HTTPException(400, { message: 'stop must be on the losing side of the entry price' });
  }
  if (target !== null && (body.direction === 'long' ? target <= price : target >= price)) {
    throw new HTTPException(400, { message: 'target must be on the winning side of the entry price' });
  }
  const pid = await repo.insertPaperPosition(
    ctx.db,
    Number(acct.id),
    {
      pair,
      direction: body.direction,
      units: body.units,
      entry_price: price,
      opened_at: new Date(ctx.now).toISOString(),
      stop,
      target,
      strategy: body.strategy ?? null,
    },
    user(c as AppContext).id,
  );
  await repo.addPaperTransaction(ctx.db, Number(acct.id), 'open', pid, {
    price,
    quote_ts: q.quote_ts,
    provider: q.provider,
    spread_source: q.bid === null || q.bid === undefined ? 'assumption' : 'provider',
  });
  await audit(c as AppContext, 'paper_open', String(pid), { ...body, pair });
  return c.json({ id: pid, entry_price: price, virtual: true });
});

actionRoutes.post('/portfolio/positions/:pid/close', analyst, async (c) => {
  const pid = Number.parseInt(c.req.param('pid'), 10);
  if (!Number.isFinite(pid)) throw new HTTPException(400, { message: 'bad position id' });
  const ctx = agentCtx(c.env);
  const acct = await repo.paperAccount(ctx.db);
  if (!acct) throw new HTTPException(409, { message: 'no virtual account exists' });
  const pos = (await repo.paperPositions(ctx.db, Number(acct.id), 'open')).find((p) => Number(p.id) === pid);
  if (!pos) throw new HTTPException(404, { message: 'no open virtual position with that id' });
  const q = await quoteFor(ctx.db, String(pos.pair));
  const [bid, ask] = bidAsk(q);
  const px = pos.direction === 'long' ? bid : ask;
  const mids: Record<string, number> = {};
  for (const x of (await repo.quotes(ctx.db)).filter((r) => r.quote_ts)) {
    const m = midOf(x);
    if (Number.isFinite(m)) mids[String(x.symbol)] = m;
  }
  let pnl: number;
  try {
    pnl = convert(
      (pos.direction === 'long' ? 1 : -1) * (px - Number(pos.entry_price)) * Number(pos.units),
      parsePair(String(pos.pair)).quote,
      String(acct.base_currency),
      mids,
    );
  } catch (e) {
    if (e instanceof ConversionUnavailable) throw new HTTPException(409, { message: e.message });
    throw e;
  }
  const rounded = round(pnl, 2) ?? 0;
  const changed = await repo.closePaperPosition(
    ctx.db,
    pid,
    px,
    new Date(ctx.now).toISOString(),
    'manual',
    rounded,
  );
  if (!changed) throw new HTTPException(409, { message: 'position is no longer open' });
  await repo.addPaperTransaction(ctx.db, Number(acct.id), 'close', pid, {
    price: px,
    pnl: rounded,
    reason: 'manual',
  });
  await audit(c as AppContext, 'paper_close', String(pid));
  return c.json({ id: pid, exit_price: px, pnl: rounded, virtual: true });
});

actionRoutes.get('/portfolio/export.csv', viewer, async (c) => {
  const acct = await repo.paperAccount(c.env.DB);
  if (!acct) throw new HTTPException(409, { message: 'no virtual account exists' });
  const rows = await repo.paperPositions(c.env.DB, Number(acct.id));
  const lines = ['# MarketMind AI virtual paper portfolio export - simulated funds only'];
  if (rows.length) {
    const fields = Object.keys(rows[0]);
    const cell = (v: unknown): string => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    lines.push(fields.join(','));
    for (const r of rows) lines.push(fields.map((f) => cell(r[f])).join(','));
  }
  return c.body(`${lines.join('\n')}\n`, 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename=virtual_portfolio.csv',
  });
});

actionRoutes.post(
  '/portfolio/reset',
  admin,
  zValidator('json', z.object({ starting_balance: z.number().min(100).max(1e9).default(100_000) })),
  async (c) => {
    const { starting_balance } = c.req.valid('json');
    const acct = await repo.paperAccount(c.env.DB);
    if (!acct) throw new HTTPException(409, { message: 'no virtual account exists' });
    await repo.resetPaperAccount(c.env.DB, Number(acct.id), starting_balance);
    await audit(c as AppContext, 'paper_reset', null, { starting_balance });
    return c.json({ ok: true });
  },
);

// ------------------------------------------------------------------ admin: reports

actionRoutes.post(
  '/admin/reports/generate',
  admin,
  zValidator(
    'json',
    z.object({ kind: z.enum(['daily', 'weekly']).default('daily'), send: z.boolean().default(true) }),
  ),
  async (c) => {
    const { kind, send } = c.req.valid('json');
    await c.env.JOBS.send({ kind: 'report', reportKind: kind, send });
    await audit(c as AppContext, 'report_generate', kind);
    return c.json({ queued: true });
  },
);

// ------------------------------------------------------------------ admin: pairs

actionRoutes.get('/admin/pairs', admin, async (c) =>
  c.json({ pairs: await repo.pairs(c.env.DB, false) }),
);

actionRoutes.post(
  '/admin/pairs',
  admin,
  zValidator(
    'json',
    z.object({
      symbol: z.string().min(6).max(16),
      spread_pips_assumption: z.number().min(0).max(100).default(1.5),
    }),
  ),
  async (c) => {
    const body = c.req.valid('json');
    let p: ReturnType<typeof parsePair>;
    try {
      p = parsePair(body.symbol);
    } catch (e) {
      throw new HTTPException(400, { message: (e as Error)?.message ?? 'bad symbol' });
    }
    await repo.upsertPair(c.env.DB, p.symbol, p.base, p.quote, pipSize(p.symbol), body.spread_pips_assumption);
    await audit(c as AppContext, 'pair_added', p.symbol);
    return c.json({ ok: true, symbol: p.symbol });
  },
);

actionRoutes.patch(
  '/admin/pairs/:pid',
  admin,
  zValidator(
    'json',
    z.object({
      enabled: z.boolean().nullable().optional(),
      spread_pips_assumption: z.number().min(0).max(100).nullable().optional(),
    }),
  ),
  async (c) => {
    const pid = Number.parseInt(c.req.param('pid'), 10);
    if (!Number.isFinite(pid)) throw new HTTPException(400, { message: 'bad pair id' });
    const body = c.req.valid('json');
    await repo.patchPair(c.env.DB, pid, body.enabled ?? null, body.spread_pips_assumption ?? null);
    await audit(c as AppContext, 'pair_updated', String(pid), body);
    return c.json({ ok: true });
  },
);

actionRoutes.delete(
  '/admin/pairs/:pid',
  admin,
  zValidator('query', z.object({ purge: z.coerce.boolean().default(false) })),
  async (c) => {
    const pid = Number.parseInt(c.req.param('pid'), 10);
    if (!Number.isFinite(pid)) throw new HTTPException(400, { message: 'bad pair id' });
    const { purge } = c.req.valid('query');
    await repo.removePair(c.env.DB, pid, purge);
    await audit(c as AppContext, 'pair_removed', String(pid), { purge });
    return c.json({ ok: true });
  },
);

// ------------------------------------------------------------------ admin: strategies & settings

actionRoutes.patch(
  '/admin/strategies/:slug',
  admin,
  zValidator(
    'json',
    z.object({
      enabled: z.boolean().nullable().optional(),
      params: z.record(z.string(), z.number()).nullable().optional(),
      timeframes: z.array(TF).nullable().optional(),
    }),
  ),
  async (c) => {
    const slug = c.req.param('slug');
    if (!(slug in ALL_STRATEGIES)) throw new HTTPException(404, { message: 'unknown strategy' });
    const body = c.req.valid('json');
    if (body.params) {
      try {
        getStrategy(slug, body.params);
      } catch (e) {
        throw new HTTPException(400, { message: (e as Error)?.message ?? 'invalid params' });
      }
    }
    await repo.updateStrategy(
      c.env.DB,
      slug,
      body.enabled ?? null,
      body.params ?? null,
      body.timeframes ?? null,
    );
    await audit(c as AppContext, 'strategy_updated', slug, body);
    return c.json({ ok: true });
  },
);

function signalTimeframes(v: unknown): string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 4) {
    throw new Error('signal_timeframes must be a list of 1 to 4 timeframes');
  }
  return [...new Set(v.map((x) => parseTimeframe(String(x)) as string))];
}

/** Every editable setting, each with the validator that must accept the value. */
export const SETTING_VALIDATORS: Record<string, (v: unknown) => unknown> = {
  signal_config: (v) => {
    signalConfig(v as Record<string, unknown>);
    return v;
  },
  signal_timeframes: signalTimeframes,
  risk_settings: riskSettings,
  indicators: (v) => {
    indicatorConfig(v as Record<string, unknown>);
    return v;
  },
  ranking_weights: (v) => {
    rankingWeights(v as Record<string, unknown>);
    return v;
  },
  research_criteria: (v) => {
    researchCriteria(v as Record<string, unknown>);
    return v;
  },
  primary_timeframe: (v) => parseTimeframe(String(v)),
  analysis_timeframes: (v) => (v as unknown[]).map((x) => parseTimeframe(String(x))).slice(0, 6),
  stored_timeframes: (v) => (v as unknown[]).map((x) => parseTimeframe(String(x))).slice(0, 8),
  backtest_costs: (v) => {
    const src = (v ?? {}) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const k of ['slippage_pips', 'commission_pips']) {
      if (!(k in src)) continue;
      const n = Number(src[k]);
      if (!Number.isFinite(n) || n < 0 || n > 50) throw new Error(`${k} must be between 0 and 50`);
      out[k] = n;
    }
    return out;
  },
  display_timezone: (v) => {
    // Intl throws RangeError on an unknown IANA zone, which is exactly the check we want.
    new Intl.DateTimeFormat('en-GB', { timeZone: String(v) });
    return String(v);
  },
};

actionRoutes.get('/admin/settings', admin, async (c) => {
  const out: Record<string, unknown> = {};
  for (const k of [...Object.keys(SETTING_VALIDATORS), 'analysis_paused']) {
    out[k] = await repo.getSetting<unknown>(c.env.DB, k, null);
  }
  return c.json(out);
});

actionRoutes.put(
  '/admin/settings/:key',
  admin,
  zValidator('json', z.object({ value: z.unknown() })),
  async (c) => {
    const key = c.req.param('key');
    const validator = SETTING_VALIDATORS[key];
    if (!validator) throw new HTTPException(400, { message: `setting '${key}' is not editable` });
    let value: unknown;
    try {
      value = validator(c.req.valid('json').value);
    } catch (e) {
      throw new HTTPException(400, { message: `invalid value: ${(e as Error)?.message}` });
    }
    await repo.setSetting(c.env.DB, key, value, user(c as AppContext).id);
    await audit(c as AppContext, 'setting_updated', key, { value });
    return c.json({ ok: true, value });
  },
);

/**
 * Position sizing: the account balance and the risk percentage, as three plain fields.
 *
 * It writes the same `risk_settings` setting the generic route would, but takes the fields the form
 * shows instead of one JSON blob, so the numbers can be typed and validated individually.
 */
actionRoutes.put(
  '/admin/risk-settings',
  admin,
  zValidator(
    'json',
    z.object({
      account_balance: z.number().positive().max(1e12),
      risk_percent: z.number().gt(0).max(10),
      account_currency: z.string().length(3).optional(),
    }),
  ),
  async (c) => {
    let value: unknown;
    try {
      value = riskSettings(c.req.valid('json'));
    } catch (e) {
      throw new HTTPException(400, { message: `invalid value: ${(e as Error)?.message}` });
    }
    await repo.setSetting(c.env.DB, 'risk_settings', value, user(c as AppContext).id);
    await audit(c as AppContext, 'setting_updated', 'risk_settings', { value });
    return c.json({ ok: true, value });
  },
);

actionRoutes.post('/admin/analysis/:action', admin, async (c) => {
  const action = c.req.param('action');
  if (action !== 'pause' && action !== 'resume') {
    throw new HTTPException(400, { message: 'action must be pause or resume' });
  }
  await repo.setSetting(c.env.DB, 'analysis_paused', action === 'pause', user(c as AppContext).id);
  await audit(c as AppContext, `analysis_${action}`);
  return c.json({ analysis_paused: action === 'pause' });
});

// ------------------------------------------------------------------ admin: jobs

actionRoutes.patch(
  '/admin/jobs/:name',
  admin,
  zValidator(
    'json',
    z.object({
      interval_seconds: z.number().int().min(30).max(7 * 86400).nullable().optional(),
      enabled: z.boolean().nullable().optional(),
    }),
  ),
  async (c) => {
    const name = c.req.param('name');
    const body = c.req.valid('json');
    const n = await repo.patchJobSchedule(
      c.env.DB,
      name,
      body.interval_seconds ?? null,
      body.enabled ?? null,
    );
    if (!n) throw new HTTPException(404, { message: 'unknown job' });
    await audit(c as AppContext, 'job_updated', name, body);
    return c.json({ ok: true });
  },
);

actionRoutes.post('/admin/jobs/:name/run', admin, async (c) => {
  const name = c.req.param('name');
  const res = await runNow(c.env, name);
  if (res.status === 'unknown job') throw new HTTPException(404, { message: 'unknown job' });
  await audit(c as AppContext, 'job_run_now', name);
  return c.json({ queued: true, ...res });
});

// ------------------------------------------------------------------ admin: news sources

actionRoutes.post(
  '/admin/news-sources',
  admin,
  zValidator(
    'json',
    z.object({
      name: z.string().min(2).max(120),
      url: z.string().regex(/^https?:\/\//).max(500),
      publisher: z.string().min(1).max(120),
      region: z.string().max(10).nullable().optional(),
      source_type: z.enum(['official', 'licensed', 'other']).default('official'),
      currencies: z.array(z.string()).default([]),
      enabled: z.boolean().default(true),
    }),
  ),
  async (c) => {
    const body = c.req.valid('json');
    const sid = await repo.addNewsSource(c.env.DB, {
      ...body,
      region: body.region ?? null,
      currencies: body.currencies.map((x) => x.toUpperCase().slice(0, 3)),
    });
    await audit(c as AppContext, 'news_source_added', body.url);
    return c.json({ id: sid });
  },
);

actionRoutes.patch(
  '/admin/news-sources/:sid',
  admin,
  zValidator('json', z.object({ enabled: z.boolean() })),
  async (c) => {
    const sid = Number.parseInt(c.req.param('sid'), 10);
    if (!Number.isFinite(sid)) throw new HTTPException(400, { message: 'bad source id' });
    const { enabled } = c.req.valid('json');
    await repo.setNewsSourceEnabled(c.env.DB, sid, enabled);
    await audit(c as AppContext, 'news_source_updated', String(sid), { enabled });
    return c.json({ ok: true });
  },
);

actionRoutes.delete('/admin/news-sources/:sid', admin, async (c) => {
  const sid = Number.parseInt(c.req.param('sid'), 10);
  if (!Number.isFinite(sid)) throw new HTTPException(400, { message: 'bad source id' });
  await repo.deleteNewsSource(c.env.DB, sid);
  await audit(c as AppContext, 'news_source_deleted', String(sid));
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ admin: alerts

actionRoutes.put(
  '/admin/alerts/:category',
  admin,
  zValidator(
    'json',
    z.object({
      enabled: z.boolean(),
      cooldown_minutes: z.number().int().min(0).max(10080),
      threshold: z.record(z.string(), z.unknown()).default({}),
      recipients: z.array(EMAIL).default([]),
    }),
  ),
  async (c) => {
    const category = c.req.param('category');
    if (!(category in CATEGORIES)) throw new HTTPException(404, { message: 'unknown category' });
    const body = c.req.valid('json');
    await repo.updateAlertRule(
      c.env.DB,
      category,
      body.enabled,
      body.cooldown_minutes,
      body.threshold,
      body.recipients,
    );
    await audit(c as AppContext, 'alert_rule_updated', category, body);
    return c.json({ ok: true });
  },
);

actionRoutes.post('/admin/alerts/test', admin, async (c) => {
  const ctx = agentCtx(c.env);
  const u = user(c as AppContext);
  const nowIso = new Date(ctx.now).toISOString();
  const [html, text] = renderAlert(
    'Test',
    'MarketMind test email',
    [
      ['Sent at', nowIso],
      ['Requested by', u.email],
    ],
    'If you can read this, email delivery is configured correctly.',
  );
  const cand: AlertCandidate = {
    category: 'system_recovery',
    dedup_key: await makeKey('test', nowIso),
    subject: '[MARKETMIND AI] Test email',
    html,
    text,
    details: {},
  };
  const res = await notify(ctx, [cand]);
  await audit(c as AppContext, 'test_email', null, res as unknown as Record<string, unknown>);
  return c.json(res);
});

// ------------------------------------------------------------------ admin: credentials (write-only)

actionRoutes.put(
  '/admin/credentials/:provider',
  admin,
  zValidator('json', z.object({ name: z.string().max(80), value: z.string().min(1).max(4096) })),
  async (c) => {
    const provider = c.req.param('provider');
    const body = c.req.valid('json');
    if (!(CREDENTIAL_NAMES[provider] ?? []).includes(body.name)) {
      throw new HTTPException(400, { message: `${body.name} is not a credential of ${provider}` });
    }
    try {
      await repo.setCredential(c.env, provider, body.name, body.value.trim(), user(c as AppContext).id);
    } catch (e) {
      throw new HTTPException(409, { message: (e as Error)?.message ?? 'could not store credential' });
    }
    // the value itself is never logged
    await audit(c as AppContext, 'credential_set', `${provider}:${body.name}`);
    return c.json({ ok: true });
  },
);

/**
 * Re-encrypt every stored provider credential under the current key.
 *
 * The rotation this supports: set the new key, keep the old one as MARKETMIND_SECRETS_KEY_PREVIOUS,
 * deploy, call this once, then delete the previous key. No credential value is read back, returned
 * or logged — the response is counts and, for anything that could not be opened, its provider and
 * field name only.
 */
actionRoutes.post('/admin/credentials/rekey', admin, async (c) => {
  let result: { total: number; rekeyed: number; failed: string[] };
  try {
    result = await repo.rekeyCredentials(c.env);
  } catch (e) {
    throw new HTTPException(409, { message: (e as Error)?.message ?? 'could not re-encrypt credentials' });
  }
  await audit(c as AppContext, 'credentials_rekeyed', 'provider_credentials', {
    total: result.total,
    rekeyed: result.rekeyed,
    failed: result.failed,
  });
  return c.json({ ok: result.failed.length === 0, ...result });
});

actionRoutes.delete('/admin/credentials/:provider/:name', admin, async (c) => {
  const provider = c.req.param('provider');
  const name = c.req.param('name');
  await repo.deleteCredential(c.env.DB, provider, name);
  await audit(c as AppContext, 'credential_deleted', `${provider}:${name}`);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ admin: historical CSV import

/** 25 MB: a Worker request body is capped well below the Python service's 200 MB. */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

actionRoutes.post('/admin/import-candles', admin, async (c) => {
  const form = await c.req.formData();
  const file = form.get('file');
  const pairRaw = String(form.get('pair') ?? '');
  const tfRaw = String(form.get('timeframe') ?? '');
  const fmt = String(form.get('fmt') ?? 'generic');
  if (!(file instanceof File)) throw new HTTPException(400, { message: 'file is required' });
  if (file.size > MAX_IMPORT_BYTES) {
    throw new HTTPException(413, { message: 'file too large (25 MB max in a Worker request)' });
  }
  const content = await file.text();
  let tf: ReturnType<typeof parseTimeframe>;
  let batch: ReturnType<typeof parseHistoryCsv>;
  try {
    tf = parseTimeframe(tfRaw);
    batch = parseHistoryCsv(content, fmt, symbolOf(pairRaw), tf);
  } catch (e) {
    throw new HTTPException(400, { message: (e as Error)?.message ?? 'could not read the CSV' });
  }
  const { candles, report } = validate(batch.rows, tf, batch.source_tz);
  const p = await repo.pairBySymbol(c.env.DB, batch.pair);
  if (!p) throw new HTTPException(404, { message: 'pair not configured' });
  const n = await repo.upsertCandles(
    c.env.DB,
    p.id,
    tf,
    candles,
    batch.provider,
    batch.price_type,
    batch.volume_type,
  );
  const last = await repo.lastCandleTs(c.env.DB, p.id, tf);
  await repo.addDqReport(
    c.env.DB,
    p.id,
    tf,
    batch.provider,
    report,
    freshness(last, tf).status,
    `import ${file.name}`,
  );
  await audit(c as AppContext, 'candles_imported', `${batch.pair} ${tf}`, {
    rows: n,
    file: file.name,
    format: fmt,
  });
  return c.json({ stored: n, report });
});

// ------------------------------------------------------------------ admin: users, logs, audit

actionRoutes.get('/admin/users', admin, async (c) => c.json({ users: await repo.users(c.env.DB) }));

actionRoutes.post(
  '/admin/users',
  admin,
  zValidator(
    'json',
    z.object({
      email: EMAIL,
      password: z.string().min(12).max(256),
      role: z.enum(['viewer', 'analyst', 'admin']).default('viewer'),
    }),
  ),
  async (c) => {
    const body = c.req.valid('json');
    let hash: string;
    try {
      hash = await hashPassword(body.password);
    } catch (e) {
      if (e instanceof PasswordPolicyError) throw new HTTPException(400, { message: e.message });
      throw e;
    }
    if (await repo.userByEmail(c.env.DB, body.email)) {
      throw new HTTPException(409, { message: 'user exists' });
    }
    const uid = await repo.createUser(c.env.DB, body.email, hash, body.role);
    await audit(c as AppContext, 'user_created', body.email, { role: body.role });
    return c.json({ id: uid });
  },
);

actionRoutes.patch(
  '/admin/users/:uid',
  admin,
  zValidator(
    'json',
    z.object({
      role: z.enum(['viewer', 'analyst', 'admin']).nullable().optional(),
      is_active: z.boolean().nullable().optional(),
    }),
  ),
  async (c) => {
    const uid = Number.parseInt(c.req.param('uid'), 10);
    if (!Number.isFinite(uid)) throw new HTTPException(400, { message: 'bad user id' });
    const body = c.req.valid('json');
    const me = user(c as AppContext);
    if (uid === me.id && (body.is_active === false || (body.role && body.role !== 'admin'))) {
      throw new HTTPException(400, { message: 'you cannot demote or disable yourself' });
    }
    if (body.role) await repo.setUserRole(c.env.DB, uid, body.role);
    if (body.is_active !== null && body.is_active !== undefined) {
      await repo.setUserActive(c.env.DB, uid, body.is_active);
      if (!body.is_active) await repo.revokeUserSessions(c.env.DB, uid);
    }
    await audit(c as AppContext, 'user_updated', String(uid), body);
    return c.json({ ok: true });
  },
);

actionRoutes.get(
  '/admin/logs',
  admin,
  zValidator(
    'query',
    z.object({
      level: z.string().max(10).optional(),
      limit: z.coerce.number().int().min(1).max(1000).default(200),
    }),
  ),
  async (c) => {
    const q = c.req.valid('query');
    return c.json({ events: await repo.systemEvents(c.env.DB, q.limit, q.level ?? null) });
  },
);

actionRoutes.get(
  '/admin/audit',
  admin,
  zValidator('query', z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200) })),
  async (c) => c.json({ audit: await repo.auditLogs(c.env.DB, c.req.valid('query').limit) }),
);

/** Re-verify on stored data that a strategy has no look-ahead (signals unchanged as bars are added). */
actionRoutes.post(
  '/admin/strategies/:slug/causality-check',
  admin,
  zValidator('query', z.object({ pair: z.string(), timeframe: TF.default('1h') })),
  async (c) => {
    const slug = c.req.param('slug');
    if (!(slug in ALL_STRATEGIES)) throw new HTTPException(404, { message: 'unknown strategy' });
    const q = c.req.valid('query');
    const tf = parseTimeframe(q.timeframe);
    const p = await repo.pairBySymbol(c.env.DB, symbolOf(q.pair));
    const candles = p ? await repo.loadCandles(c.env.DB, p.id, tf, 2000) : null;
    if (!candles || candleCount(candles) < 300) {
      throw new HTTPException(409, { message: 'not enough stored candles' });
    }
    const problems = checkCausality(getStrategy(slug), candles, tf);
    return c.json({ ok: problems.length === 0, problems });
  },
);
