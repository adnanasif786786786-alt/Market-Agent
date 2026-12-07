/** Read-mostly endpoints for the dashboard (viewer role and above). */

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { agentCtx } from '../agents/base.js';
import { technicalAnalysisAgent } from '../agents/market.js';
import { healthSnapshot } from '../agents/ops.js';
import { multiTimeframeAgent } from '../agents/research.js';
import { CATEGORIES } from '../core/alerts.js';
import { freshness } from '../core/candles.js';
import { marketStatus } from '../core/sessions.js';
import { FACTOR_LABELS, SIGNAL_DISCLAIMER, signalConfig } from '../core/signals.js';
import { buildBoard, signalBrief } from '../core/signalState.js';
import { ALL_STRATEGIES } from '../core/strategies/index.js';
import { type Timeframe, ValueError, parsePair, parseTimeframe } from '../core/timeframes.js';
import * as repo from '../db/repo.js';
import { CREDENTIAL_NAMES, settings } from '../env.js';
import { candleCount, round } from '../lib/series.js';
import { DAY, HOUR } from '../lib/time.js';
import { type AppBindings, require } from './security.js';

/** Translate a parse error into a 400 rather than a 500. */
function bad<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ValueError) throw new HTTPException(400, { message: e.message });
    throw e;
  }
}

const pairOf = (base: string, quote: string): string => bad(() => parsePair(`${base}/${quote}`).symbol);
const tfOf = (tf: string): Timeframe => bad(() => parseTimeframe(tf));

export const dataRoutes = new Hono<AppBindings>();
dataRoutes.use('*', require('viewer'));

dataRoutes.get('/overview', async (c) => {
  const ctx = agentCtx(c.env);
  const now = ctx.now;
  const pairs = await repo.pairs(ctx.db);
  const quotes = await repo.quotes(ctx.db);
  const dq = await repo.latestDq(ctx.db);
  const news = await repo.news(ctx.db, { hours: 24, limit: 8, minRelevance: 0.5 });
  const events = (
    await repo.events(ctx.db, new Date(now).toISOString(), new Date(now + 48 * HOUR).toISOString(), 2)
  ).slice(0, 10);
  const scan = (await repo.latestScan(ctx.db)).slice(0, 5);
  const perf = await repo.performanceSummary(ctx.db);
  const notifications = await repo.notifications(ctx.db, 8);
  const paused = await repo.getSetting<boolean>(ctx.db, 'analysis_paused', false);
  const primary = await repo.getSetting<string>(ctx.db, 'primary_timeframe', '1h');
  const fresh = new Map(
    dq.filter((d) => d.timeframe === primary).map((d) => [String(d.symbol), String(d.freshness)]),
  );
  const topPerf = perf
    .filter((x) => Number((x.m as Record<string, unknown>)?.total_trades ?? 0) >= 30)
    .sort(
      (a, b) =>
        Number((b.m as Record<string, unknown>)?.profit_factor ?? 0) -
        Number((a.m as Record<string, unknown>)?.profit_factor ?? 0),
    )
    .slice(0, 5);
  return c.json({
    market: marketStatus(now),
    analysis_paused: paused,
    primary_timeframe: primary,
    pairs: pairs.map((p) => ({ symbol: p.symbol, freshness: fresh.get(p.symbol) ?? 'no_data' })),
    quotes,
    news,
    events,
    research: scan,
    strategy_performance: topPerf,
    notifications,
    health: (await healthSnapshot(ctx)).status,
  });
});

dataRoutes.get('/market/status', (c) => c.json(marketStatus(Date.now())));

dataRoutes.get('/market/quotes', async (c) =>
  c.json({
    quotes: await repo.quotes(c.env.DB),
    provider_mode: settings(c.env).marketDataProvider,
  }),
);

const candlesQuery = z.object({
  tf: z.string().default('1h'),
  limit: z.coerce.number().int().min(10).max(5000).default(300),
});

dataRoutes.get('/market/candles/:base/:quote', zValidator('query', candlesQuery), async (c) => {
  const sym = pairOf(c.req.param('base'), c.req.param('quote'));
  const q = c.req.valid('query');
  const tf = tfOf(q.tf);
  const p = await repo.pairBySymbol(c.env.DB, sym);
  if (!p) throw new HTTPException(404, { message: 'pair not configured' });
  const candles = await repo.loadCandles(c.env.DB, p.id, tf, q.limit);
  const n = candleCount(candles);
  return c.json({
    pair: sym,
    timeframe: tf,
    timezone: 'UTC (bar start time)',
    provider: n && candles.provider ? candles.provider[n - 1] : null,
    freshness: freshness(n ? candles.ts[n - 1] : null, tf),
    candles: candles.ts.map((t, i) => ({
      ts: new Date(t).toISOString(),
      o: candles.open[i],
      h: candles.high[i],
      l: candles.low[i],
      c: candles.close[i],
      v: Number.isFinite(candles.volume[i]) ? candles.volume[i] : null,
    })),
  });
});

dataRoutes.get('/market/data-quality', async (c) =>
  c.json({ latest: await repo.latestDq(c.env.DB), coverage: await repo.candleCoverage(c.env.DB) }),
);

dataRoutes.get('/market/pair/:base/:quote', async (c) => {
  const ctx = agentCtx(c.env);
  const sym = pairOf(c.req.param('base'), c.req.param('quote'));
  const p = await repo.pairBySymbol(ctx.db, sym);
  if (!p) throw new HTTPException(404, { message: 'pair not configured' });
  const [base, quote] = [sym.slice(0, 3), sym.slice(4)];
  const primary = await repo.getSetting<string>(ctx.db, 'primary_timeframe', '1h');
  const mtfs = await repo.getSetting<string[]>(ctx.db, 'analysis_timeframes', ['1d', '4h', '1h', '15m']);
  const q = (await repo.quotes(ctx.db)).find((x) => x.symbol === sym) ?? null;
  const snap = (await repo.latestScan(ctx.db)).find((s) => s.pair === sym) ?? null;
  const scen = snap ? await repo.scenariosFor(ctx.db, Number(snap.id)) : [];
  const ev = (
    await repo.events(
      ctx.db,
      new Date(ctx.now - 6 * HOUR).toISOString(),
      new Date(ctx.now + 3 * DAY).toISOString(),
      1,
    )
  ).filter((e) => e.currency === base || e.currency === quote);
  const nw = (await repo.news(ctx.db, { hours: 72, limit: 80 }))
    .filter((n) => {
      const cs = (n.currencies as string[]) ?? [];
      return cs.includes(base) || cs.includes(quote);
    })
    .slice(0, 15);
  const ta = await technicalAnalysisAgent(ctx, { pair: sym, timeframe: primary });
  const mtf = await multiTimeframeAgent(ctx, { pair: sym, timeframes: mtfs });
  return c.json({
    pair: sym,
    pip_size: p.pip_size,
    quote: q,
    technical: ta,
    mtf: mtf.result,
    research: snap,
    scenarios: scen,
    events: ev,
    news: nw,
  });
});

const newsQuery = z.object({
  currency: z.string().max(3).optional(),
  nature: z.string().max(40).optional(),
  hours: z.coerce.number().int().min(1).max(24 * 30).default(72),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  min_relevance: z.coerce.number().min(0).max(1).default(0),
});

dataRoutes.get('/news', zValidator('query', newsQuery), async (c) => {
  const q = c.req.valid('query');
  return c.json({
    items: await repo.news(c.env.DB, {
      currency: q.currency ? q.currency.toUpperCase() : null,
      nature: q.nature ?? null,
      hours: q.hours,
      limit: q.limit,
      minRelevance: q.min_relevance,
    }),
    note: 'Interpretations are conventional keyword readings with stated uncertainty — not forecasts.',
  });
});

const calendarQuery = z.object({
  days_back: z.coerce.number().int().min(0).max(60).default(1),
  days_ahead: z.coerce.number().int().min(0).max(60).default(7),
  min_importance: z.coerce.number().int().min(1).max(3).default(1),
  currency: z.string().max(3).optional(),
});

dataRoutes.get('/calendar', zValidator('query', calendarQuery), async (c) => {
  const q = c.req.valid('query');
  const now = Date.now();
  const evs = await repo.events(
    c.env.DB,
    new Date(now - q.days_back * DAY).toISOString(),
    new Date(now + q.days_ahead * DAY).toISOString(),
    q.min_importance,
    q.currency ? q.currency.toUpperCase() : null,
  );
  const tz = await repo.getSetting<string>(c.env.DB, 'display_timezone', 'UTC');
  return c.json({
    events: evs,
    stored_timezone: 'UTC',
    display_timezone_default: tz,
    provider: settings(c.env).calendarProvider,
  });
});

const technicalQuery = z.object({
  tf: z.string().default('1h'),
  series: z.coerce.boolean().default(false),
  bars: z.coerce.number().int().min(60).max(3000).default(400),
});

dataRoutes.get('/technical/:base/:quote', zValidator('query', technicalQuery), async (c) => {
  const q = c.req.valid('query');
  const out = await technicalAnalysisAgent(agentCtx(c.env), {
    pair: pairOf(c.req.param('base'), c.req.param('quote')),
    timeframe: tfOf(q.tf),
    bars: q.bars,
    include_series: q.series,
  });
  if (!out.ok) throw new HTTPException(409, { message: out.errors.join('; ') });
  return c.json(out);
});

dataRoutes.get('/strategies', async (c) => {
  const rows = new Map((await repo.strategies(c.env.DB)).map((r) => [String(r.slug), r]));
  const perf = await repo.performanceSummary(c.env.DB);
  const out = Object.entries(ALL_STRATEGIES).map(([slug, cls]) => {
    const r = rows.get(slug);
    const hist = perf
      .filter((x) => x.strategy === slug)
      .map((x) => {
        const m = (x.m as Record<string, unknown>) ?? {};
        return {
          pair: x.pair,
          timeframe: x.timeframe,
          mode: x.mode,
          total_trades: m.total_trades ?? null,
          win_rate: m.win_rate ?? null,
          profit_factor: m.profit_factor ?? null,
          max_drawdown_pct: m.max_drawdown_pct ?? null,
          expectancy_r: m.expectancy_r ?? null,
          sharpe: m.sharpe ?? null,
        };
      });
    return {
      ...cls.meta,
      enabled: Boolean(r?.enabled),
      params: { ...cls.meta.default_params, ...((r?.params as Record<string, number>) ?? {}) },
      configured_timeframes: (r?.timeframes as string[]) ?? [],
      historical_performance: hist,
    };
  });
  return c.json({
    strategies: out,
    note: 'Historical performance is simulated on stored data and does not predict future results.',
  });
});

dataRoutes.get('/research/latest', async (c) => {
  const scan = await repo.latestScan(c.env.DB);
  const opp = scan.filter((s) => s.qualifies);
  return c.json({
    generated_at: scan.length ? scan[0].created_at : null,
    ranked: scan,
    opportunities: opp,
    summary: scan.length
      ? `${opp.length} of ${scan.length} pairs met the research criteria.`
      : 'No research scan has run yet.',
    disclaimer: 'Research observations only — not predictions or trade instructions.',
  });
});

dataRoutes.get('/research/:snapshotId/scenarios', async (c) => {
  const id = Number.parseInt(c.req.param('snapshotId'), 10);
  if (!Number.isFinite(id)) throw new HTTPException(400, { message: 'bad snapshot id' });
  return c.json({ scenarios: await repo.scenariosFor(c.env.DB, id) });
});

// ------------------------------------------------------------------ BUY / SELL / WAIT research signals

dataRoutes.get('/signals/board', async (c) => {
  const ctx = agentCtx(c.env);
  const rows = await repo.currentSignals(ctx.db);
  const evs = (
    await repo.events(ctx.db, new Date(ctx.now).toISOString(), new Date(ctx.now + 48 * HOUR).toISOString(), 2)
  ).slice(0, 15);
  const rawCfg = (await repo.getSetting<Record<string, unknown>>(ctx.db, 'signal_config', {})) ?? {};
  const tfs = await repo.getSetting<string[]>(ctx.db, 'signal_timeframes', ['1h']);
  const job = (await repo.jobSchedules(ctx.db)).find((j) => j.name === 'signal_scan');
  let cfg: unknown;
  let cfgError: string | null = null;
  try {
    cfg = signalConfig(rawCfg);
  } catch (e) {
    cfg = signalConfig(null);
    cfgError = `stored signal_config is invalid (${(e as Error)?.message}); defaults are in use`;
  }
  const scan = {
    interval_seconds: job?.interval_seconds ?? null,
    enabled: job?.enabled ?? null,
    next_run_at: job?.next_run_at ?? null,
    last_status: job?.last_status ?? null,
    last_finished_at: job?.last_finished_at ?? null,
  };
  return c.json({
    ...buildBoard(rows, evs),
    timeframes: tfs,
    scan,
    config: cfg,
    config_error: cfgError,
    factor_labels: FACTOR_LABELS,
    disclaimer: SIGNAL_DISCLAIMER,
  });
});

const signalsQuery = z.object({
  classification: z.enum(['BUY', 'SELL', 'WAIT']).optional(),
  pair: z.string().max(16).optional(),
  timeframe: z.string().max(4).optional(),
  date_from: z.string().datetime().optional(),
  date_to: z.string().datetime().optional(),
  current_only: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

dataRoutes.get('/signals', zValidator('query', signalsQuery), async (c) => {
  const q = c.req.valid('query');
  const sym = q.pair ? pairOf(q.pair.slice(0, 3), q.pair.slice(-3)) : null;
  const tf = q.timeframe ? tfOf(q.timeframe) : null;
  const rows = await repo.signals(c.env.DB, {
    classification: q.classification ?? null,
    pair: sym,
    timeframe: tf,
    from: q.date_from ?? null,
    to: q.date_to ?? null,
    currentOnly: q.current_only,
    limit: q.limit,
  });
  return c.json({
    signals: rows.map(signalBrief),
    count: rows.length,
    disclaimer: SIGNAL_DISCLAIMER,
  });
});

dataRoutes.get('/signals/:signalId', async (c) => {
  const id = Number.parseInt(c.req.param('signalId'), 10);
  if (!Number.isFinite(id)) throw new HTTPException(400, { message: 'bad signal id' });
  const r = await repo.signalById(c.env.DB, id);
  if (!r) throw new HTTPException(404, { message: 'signal not found' });
  return c.json(r);
});

// ------------------------------------------------------------------ backtests

dataRoutes.get('/backtests', async (c) => c.json({ runs: await repo.backtests(c.env.DB) }));

dataRoutes.get('/backtests/summary', async (c) => {
  const perf = await repo.performanceSummary(c.env.DB);
  interface Bucket {
    runs: number;
    trades: number;
    avg_profit_factor: number;
    avg_win_rate: number;
  }
  const byPair: Record<string, Bucket> = {};
  const byTf: Record<string, Bucket> = {};
  for (const x of perf) {
    const m = (x.m as Record<string, unknown>) ?? {};
    if (!m.total_trades) continue;
    for (const [key, bucket] of [
      [String(x.pair), byPair],
      [String(x.timeframe), byTf],
    ] as Array<[string, Record<string, Bucket>]>) {
      const b = (bucket[key] ??= { runs: 0, trades: 0, avg_profit_factor: 0, avg_win_rate: 0 });
      b.runs += 1;
      b.trades += Number(m.total_trades);
      b.avg_profit_factor += Number(m.profit_factor ?? 0);
      b.avg_win_rate += Number(m.win_rate ?? 0);
    }
  }
  for (const bucket of [byPair, byTf]) {
    for (const b of Object.values(bucket)) {
      b.avg_profit_factor = round(b.avg_profit_factor / b.runs, 3) ?? 0;
      b.avg_win_rate = round(b.avg_win_rate / b.runs, 3) ?? 0;
    }
  }
  return c.json({
    by_pair: byPair,
    by_timeframe: byTf,
    note: 'Averages of the latest out-of-sample result per strategy.',
  });
});

dataRoutes.get('/backtests/:runId', async (c) => {
  const id = Number.parseInt(c.req.param('runId'), 10);
  if (!Number.isFinite(id)) throw new HTTPException(400, { message: 'bad run id' });
  const r = await repo.backtest(c.env.DB, id);
  if (!r) throw new HTTPException(404, { message: 'not found' });
  return c.json(r);
});

dataRoutes.get('/backtests/:runId/trades', async (c) => {
  const id = Number.parseInt(c.req.param('runId'), 10);
  if (!Number.isFinite(id)) throw new HTTPException(400, { message: 'bad run id' });
  return c.json({ trades: await repo.backtestTrades(c.env.DB, id) });
});

// ------------------------------------------------------------------ alerts, reports, providers, system

dataRoutes.get('/alerts/rules', async (c) => {
  const rules = await repo.alertRules(c.env.DB);
  const s = settings(c.env);
  return c.json({
    rules: rules.map((r) => ({
      ...r,
      label: CATEGORIES[r.category],
      effective_recipients: r.recipients.length ? r.recipients : s.alertRecipients,
    })),
    max_emails_per_hour: s.maxEmailsPerHour,
    email_backend: s.emailBackend,
  });
});

dataRoutes.get(
  '/alerts/notifications',
  zValidator('query', z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) })),
  async (c) => c.json({ notifications: await repo.notifications(c.env.DB, c.req.valid('query').limit) }),
);

dataRoutes.get('/reports', async (c) => c.json({ reports: await repo.reports(c.env.DB, 60) }));

dataRoutes.get('/reports/:rid', async (c) => {
  const id = Number.parseInt(c.req.param('rid'), 10);
  if (!Number.isFinite(id)) throw new HTTPException(400, { message: 'bad report id' });
  const r = await repo.report(c.env.DB, id);
  if (!r) throw new HTTPException(404, { message: 'not found' });
  // A report's HTML carries inline styles because mail clients strip <style>; it is shown in an
  // iframe under its own, much stricter policy instead of the application CSP.
  return c.body(String(r.html), 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'",
    'X-Frame-Options': 'SAMEORIGIN',
  });
});

dataRoutes.get('/providers', async (c) => {
  const s = settings(c.env);
  const status = await repo.providerStatuses(c.env.DB);
  const creds = await repo.credentialStatus(c.env);
  const sources = await repo.newsSources(c.env.DB, false);
  const role = c.get('user')?.role;
  const masked =
    role === 'admin'
      ? creds
      : Object.fromEntries(
          Object.entries(creds).map(([k, d]) => [
            k,
            Object.fromEntries(Object.entries(d).map(([n, v]) => [n, v === 'missing' ? 'missing' : 'set'])),
          ]),
        );
  return c.json({
    selected: {
      market_data: s.marketDataProvider,
      calendar: s.calendarProvider,
      email: s.emailBackend,
      ai: s.aiProvider,
    },
    status,
    credentials: masked,
    credential_names: CREDENTIAL_NAMES,
    news_sources: sources,
  });
});

dataRoutes.get('/system/health', async (c) => c.json(await healthSnapshot(agentCtx(c.env))));

dataRoutes.get('/system/jobs', async (c) =>
  c.json({ schedules: await repo.jobSchedules(c.env.DB), runs: await repo.jobRuns(c.env.DB, 100) }),
);
