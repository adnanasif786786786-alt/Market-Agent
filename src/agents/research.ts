/**
 * Strategy Research (#5), Multi-Timeframe (#6), Backtesting (#7) and Risk Analysis (#8) agents, plus
 * the research-scan orchestration that combines them into transparent rankings and hypothetical
 * scenarios.
 */

import { type AlertCandidate, makeKey } from '../core/alerts.js';
import {
  type BacktestConfig,
  backtestConfig,
  costModel,
  runBacktest,
  trainTest,
  walkForward,
} from '../core/backtest.js';
import { freshness } from '../core/candles.js';
import { atr } from '../core/indicators.js';
import { type MtfResult, multiTimeframe } from '../core/mtf.js';
import * as newsmod from '../core/news.js';
import { type Level, supportResistance } from '../core/priceAction.js';
import {
  type EventForPair,
  type NewsForPair,
  type PairEvidence,
  type RankedPair,
  type StrategySignal,
  rankAll,
  rankingWeights,
  researchCriteria,
} from '../core/ranking.js';
import { buildScenarios } from '../core/scenarios.js';
import { ALL_STRATEGIES, type Params, getStrategy } from '../core/strategies/index.js';
import { type Timeframe, parseTimeframe } from '../core/timeframes.js';
import * as repo from '../db/repo.js';
import { candleCount, dropNull, last, percentileOfLast, round } from '../lib/series.js';
import { HOUR } from '../lib/time.js';
import { explain } from '../providers/emailAi.js';
import { type AgentCtx, type AgentOutput, agentOutput, runAgent } from './base.js';
import { aiProvider } from './context.js';
import { candidate, notify } from './notify.js';

/** A strategy "agrees" if it signalled on one of the last N closed bars. */
const RECENT_BARS = 3;

export interface StrategyInput {
  pair: string;
}

export interface StrategySignalRow {
  slug: string;
  direction: number;
  timeframe: string;
  bar: string;
  oos_profit_factor: number | null;
  oos_trades: number;
}

export interface StrategyOutput extends AgentOutput {
  pair: string;
  signals: StrategySignalRow[];
  evaluated: number;
}

export async function strategyResearchAgent(ctx: AgentCtx, inp: StrategyInput): Promise<StrategyOutput> {
  return runAgent(ctx, 'strategy_research', async () => {
    const out = agentOutput('strategy_research', {
      pair: inp.pair,
      signals: [] as StrategySignalRow[],
      evaluated: 0,
    });
    const p = await repo.pairBySymbol(ctx.db, inp.pair);
    if (!p) {
      out.ok = false;
      out.errors = [`unknown pair ${inp.pair}`];
      return out;
    }
    const rows = (await repo.strategies(ctx.db)).filter(
      (r) => r.enabled && String(r.slug) in ALL_STRATEGIES,
    );
    const frames = new Map<string, Awaited<ReturnType<typeof repo.loadCandles>>>();
    for (const r of rows) {
      for (const tf of r.timeframes as string[]) {
        if (!frames.has(tf)) frames.set(tf, await repo.loadCandles(ctx.db, p.id, tf, 1500));
      }
    }
    const stats = new Map<string, Record<string, unknown> | null>();
    for (const r of rows) {
      for (const tf of r.timeframes as string[]) {
        stats.set(
          `${r.slug}|${tf}`,
          await repo.bestOosStats(ctx.db, String(r.slug), inp.pair, tf),
        );
      }
    }
    for (const r of rows) {
      const strat = getStrategy(String(r.slug), r.params as Params);
      for (const tfs of r.timeframes as string[]) {
        const c = frames.get(tfs);
        const tf = parseTimeframe(tfs);
        if (!c || candleCount(c) < 250 || !strat.supports(tf)) continue;
        out.evaluated += 1;
        const sig = strat.signals(c, tf);
        const n = candleCount(c);
        const from = Math.max(0, n - RECENT_BARS);
        const longHit = sig.long_entry.slice(from).some(Boolean);
        const shortHit = sig.short_entry.slice(from).some(Boolean);
        const d = longHit ? 1 : shortHit ? -1 : 0;
        if (d === 0) continue;
        const st = stats.get(`${r.slug}|${tfs}`) ?? {};
        out.signals.push({
          slug: String(r.slug),
          direction: d,
          timeframe: tfs,
          bar: new Date(c.ts[n - 1]).toISOString(),
          oos_profit_factor: (st.profit_factor as number | null) ?? null,
          oos_trades: Number(st.total_trades ?? 0),
        });
      }
    }
    if (out.evaluated === 0) {
      out.warnings.push('no strategy could be evaluated (insufficient stored history)');
    }
    return out;
  });
}

// ------------------------------------------------------------------ Multi-Timeframe Agent

export interface MTFInput {
  pair: string;
  timeframes?: string[];
}

export interface MTFOutput extends AgentOutput {
  pair: string;
  result: MtfResult | Record<string, never>;
}

export const DEFAULT_MTF_TF = ['1d', '4h', '1h', '15m'];

export async function multiTimeframeAgent(ctx: AgentCtx, inp: MTFInput): Promise<MTFOutput> {
  return runAgent(ctx, 'multi_timeframe', async () => {
    const out = agentOutput('multi_timeframe', {
      pair: inp.pair,
      result: {} as MtfResult | Record<string, never>,
    });
    const p = await repo.pairBySymbol(ctx.db, inp.pair);
    if (!p) {
      out.ok = false;
      out.errors = [`unknown pair ${inp.pair}`];
      return out;
    }
    const frames: Array<{ tf: Timeframe; candles: Awaited<ReturnType<typeof repo.loadCandles>> }> = [];
    for (const tfs of inp.timeframes ?? DEFAULT_MTF_TF) {
      const candles = await repo.loadCandles(ctx.db, p.id, tfs, 400);
      if (candleCount(candles)) frames.push({ tf: parseTimeframe(tfs), candles });
    }
    out.result = multiTimeframe(frames);
    return out;
  });
}

// ------------------------------------------------------------------ Risk Analysis Agent

export interface RiskInput {
  pair: string;
  timeframe?: string;
}

export interface RiskOutput extends AgentOutput {
  pair: string;
  events: EventForPair[];
  atr: number | null;
  atr_percentile: number | null;
  price: number | null;
  price_ts: string | null;
  provider: string | null;
  levels: Level[];
  freshness: string;
  missing_ratio: number;
}

export async function riskAnalysisAgent(ctx: AgentCtx, inp: RiskInput): Promise<RiskOutput> {
  return runAgent(ctx, 'risk_analysis', async () => {
    const out = agentOutput('risk_analysis', {
      pair: inp.pair,
      events: [] as EventForPair[],
      atr: null as number | null,
      atr_percentile: null as number | null,
      price: null as number | null,
      price_ts: null as string | null,
      provider: null as string | null,
      levels: [] as Level[],
      freshness: 'no_data',
      missing_ratio: 0,
    });
    const [base, quote] = inp.pair.split('/');
    const tf = parseTimeframe(inp.timeframe ?? '1h');
    const p = await repo.pairBySymbol(ctx.db, inp.pair);
    if (!p) {
      out.ok = false;
      out.errors = [`unknown pair ${inp.pair}`];
      return out;
    }
    const evs = (
      await repo.events(
        ctx.db,
        new Date(ctx.now - HOUR).toISOString(),
        new Date(ctx.now + 24 * HOUR).toISOString(),
        2,
      )
    ).filter((e) => e.currency === base || e.currency === quote);
    const c = await repo.loadCandles(ctx.db, p.id, tf, 600);
    const dqRows = await repo.latestDq(ctx.db);
    const dq = dqRows.find((d) => d.symbol === inp.pair && d.timeframe === tf) ?? null;
    out.events = evs.map((e) => ({
      event: String(e.event_name),
      currency: String(e.currency),
      importance: Number(e.importance),
      hours_until: round((Date.parse(String(e.scheduled_at)) - ctx.now) / HOUR, 2),
    }));
    const n = candleCount(c);
    if (n === 0) {
      out.warnings.push('no candles stored');
      return out;
    }
    const a = atr(c);
    if (dropNull(a).length) {
      out.atr = last(dropNull(a)) ?? null;
      out.atr_percentile = percentileOfLast(a, 200);
    }
    out.price = c.close[n - 1];
    out.price_ts = new Date(c.ts[n - 1]).toISOString();
    out.provider = c.provider ? c.provider[n - 1] : null;
    out.levels = supportResistance(c);
    out.freshness = freshness(c.ts[n - 1], tf, ctx.now).status;
    if (dq && Number(dq.rows_received)) {
      out.missing_ratio = Math.min(1, Number(dq.missing_candles) / Math.max(n, 1));
    }
    return out;
  });
}

// ------------------------------------------------------------------ Research scan orchestration

export interface ScanInput {
  pairs?: string[] | null;
}

export interface ScanOutput extends AgentOutput {
  scan_id: string;
  ranked: number;
  opportunities: number;
  summary: string;
}

function templateExplanation(r: RankedPair): string {
  if (!r.qualifies) {
    return `${r.pair}: no research conclusion. ${r.reasons_to_avoid.slice(0, 3).join(' ')}`.trim();
  }
  return (
    `${r.pair}: ${r.direction} research observation (score ${r.score}, confidence ${r.confidence}). ` +
    `${r.agreeing_strategies} strategies agree. Conflicting evidence: ${r.conflicting.length} item(s). ` +
    'This is an observation from current and historical data, not a prediction.'
  );
}

export async function researchScan(ctx: AgentCtx, inp: ScanInput = {}): Promise<ScanOutput> {
  return runAgent(ctx, 'research_scan', async () => {
    const out = agentOutput('research_scan', {
      scan_id: crypto.randomUUID(),
      ranked: 0,
      opportunities: 0,
      summary: '',
    });
    const allPairs = await repo.pairs(ctx.db);
    const pairs = allPairs.filter((p) => !inp.pairs?.length || inp.pairs.includes(p.symbol));
    const primary = await repo.getSetting<string>(ctx.db, 'primary_timeframe', '1h');
    const mtfTfs = await repo.getSetting<string[]>(ctx.db, 'analysis_timeframes', DEFAULT_MTF_TF);
    const weights = rankingWeights(await repo.getSetting<Record<string, unknown>>(ctx.db, 'ranking_weights', {}));
    const crit = researchCriteria(
      await repo.getSetting<Record<string, unknown>>(ctx.db, 'research_criteria', {}),
    );
    const ai = await aiProvider(ctx);
    const rules = await repo.alertRules(ctx.db);
    const rule = rules.find((r) => r.category === 'research_opportunity');
    const items = await repo.news(ctx.db, { hours: 24, limit: 50, minRelevance: 0.3 });

    const evidence: PairEvidence[] = [];
    const extras = new Map<string, { risk: RiskOutput; news: NewsForPair[]; pip: number; mtf: Partial<MtfResult> }>();
    for (const p of pairs) {
      const sym = p.symbol;
      const risk = await riskAnalysisAgent(ctx, { pair: sym, timeframe: primary });
      const mtf = (await multiTimeframeAgent(ctx, { pair: sym, timeframes: mtfTfs })).result as Partial<MtfResult>;
      const strat = await strategyResearchAgent(ctx, { pair: sym });
      const prim =
        (mtf.timeframes ?? []).find((t) => t.timeframe === primary && t.status === 'ok') ?? null;
      const [base, quote] = sym.split('/');
      const pairNews: NewsForPair[] = [];
      for (const n of items) {
        const currencies = (n.currencies as string[]) ?? [];
        if (currencies.includes(base) || currencies.includes(quote)) {
          const fake = newsmod.newsItem({
            headline: String(n.headline),
            publisher: String(n.publisher),
            url: String(n.url),
            published_at: n.published_at ? String(n.published_at) : null,
          });
          fake.interpretation = n.interpretation as newsmod.NewsItem['interpretation'];
          pairNews.push({
            headline: String(n.headline),
            bias: newsmod.pairBias(fake, sym),
            relevance: Number(n.relevance),
            nature: String(n.nature),
            url: String(n.url),
          });
        }
      }
      evidence.push({
        pair: sym,
        observed_price: risk.price,
        observed_at: risk.price_ts,
        provider: risk.provider,
        trend_score: prim?.trend_score ?? 0,
        momentum_score: prim?.momentum_score ?? 0,
        mtf,
        atr_percentile: risk.atr_percentile,
        news: pairNews,
        events: risk.events,
        signals: strat.signals.map(
          (s): StrategySignal => ({
            slug: s.slug,
            direction: s.direction,
            timeframe: s.timeframe,
            oos_profit_factor: s.oos_profit_factor,
            oos_trades: s.oos_trades,
          }),
        ),
        strategies_evaluated: strat.evaluated,
        freshness: risk.freshness,
        missing_ratio: risk.missing_ratio,
      });
      extras.set(sym, { risk, news: pairNews, pip: p.pip_size, mtf });
    }

    const result = rankAll(evidence, weights, crit, ctx.now);
    out.ranked = result.ranked.length;
    out.opportunities = result.opportunities.length;
    out.summary = result.summary;
    const alerts: AlertCandidate[] = [];
    const minAlert = Number(rule?.threshold.min_score ?? 0.55);
    for (const r of result.ranked) {
      const x = extras.get(r.pair);
      if (!x) continue;
      r.mtf = x.mtf;
      r.events = x.risk.events;
      r.levels = x.risk.levels;
      const facts =
        `Pair ${r.pair}; direction ${r.direction}; score ${r.score}; confidence ${r.confidence}; ` +
        `qualifies ${r.qualifies}; supporting: ${r.supporting.slice(0, 5).join('; ')}; ` +
        `conflicting: ${r.conflicting.slice(0, 5).join('; ')}; ` +
        `reasons to avoid: ${r.reasons_to_avoid.slice(0, 5).join('; ')}`;
      const [text, src] = await explain(ai, facts, templateExplanation(r));
      const sid = await repo.saveResearch(ctx.db, out.scan_id, r, text, src);
      if (r.qualifies && x.risk.price !== null && x.risk.atr !== null) {
        const scenarios = buildScenarios(r, x.risk.price, x.risk.atr, x.risk.levels, x.news);
        await repo.saveScenarios(ctx.db, sid, r.pair, scenarios as unknown as Array<Record<string, unknown>>);
      }
      if (r.qualifies && r.score >= minAlert) {
        alerts.push(
          candidate(
            ctx,
            'research_opportunity',
            await makeKey('research', r.pair, r.direction),
            `Research observation: ${r.pair} ${r.direction} (confidence ${r.confidence})`,
            [
              ['Score', String(r.score)],
              ['Observed price', `${r.observed_price} at ${r.observed_at} (${r.provider})`],
              ['Agreeing strategies', String(r.agreeing_strategies)],
              ['Supporting', r.supporting.slice(0, 4).join('; ') || '—'],
              ['Conflicting', r.conflicting.slice(0, 4).join('; ') || 'none recorded'],
              ['Reasons for caution', r.reasons_to_avoid.join('; ') || '—'],
            ],
            `${text} Scenarios on the dashboard are simulated research only.`,
            '/#/research',
          ),
        );
      }
    }
    if (alerts.length) await notify(ctx, alerts);
    return out;
  });
}

// ------------------------------------------------------------------ Backtesting Agent

export interface BacktestRunInput {
  run_id: number;
}

export interface BacktestRunOutput extends AgentOutput {
  run_id: number;
  status: string;
}

export async function backtestingAgent(
  ctx: AgentCtx,
  inp: BacktestRunInput,
): Promise<BacktestRunOutput> {
  return runAgent(ctx, 'backtesting', async () => {
    const out = agentOutput('backtesting', { run_id: inp.run_id, status: 'failed' });
    const run = await repo.backtest(ctx.db, inp.run_id);
    if (!run) {
      out.ok = false;
      out.errors = ['run not found'];
      return out;
    }
    await repo.updateBacktest(ctx.db, inp.run_id, {
      status: 'running',
      started_at: new Date(ctx.now).toISOString(),
    });
    const p = await repo.pairBySymbol(ctx.db, String(run.pair));
    if (!p) {
      await repo.updateBacktest(ctx.db, inp.run_id, {
        status: 'failed',
        error: `unknown pair ${run.pair}`,
        finished_at: new Date(ctx.now).toISOString(),
      });
      out.ok = false;
      out.errors = [`unknown pair ${run.pair}`];
      return out;
    }
    const cfgRaw = (run.config as Record<string, unknown>) ?? {};
    const c = await repo.loadCandles(
      ctx.db,
      p.id,
      String(run.timeframe),
      null,
      (cfgRaw.from as string) ?? null,
      (cfgRaw.to as string) ?? null,
    );
    const costsDefault =
      (await repo.getSetting<Record<string, unknown>>(ctx.db, 'backtest_costs', {})) ?? {};
    try {
      const n = candleCount(c);
      if (n < 300) {
        throw new Error(
          `only ${n} stored candles for ${run.pair} ${run.timeframe} — backfill history first`,
        );
      }
      const tf = parseTimeframe(String(run.timeframe));
      const costs = costModel({
        spread_pips: Number(cfgRaw.spread_pips ?? p.spread_pips_assumption),
        slippage_pips: Number(cfgRaw.slippage_pips ?? costsDefault.slippage_pips ?? 0.2),
        commission_pips: Number(cfgRaw.commission_pips ?? costsDefault.commission_pips ?? 0),
      });
      const cfg: BacktestConfig = backtestConfig({
        risk_per_trade: Number(cfgRaw.risk_per_trade ?? 0.01),
        costs,
      });
      const strategyClass = ALL_STRATEGIES[String(run.strategy_slug)];
      if (!strategyClass) throw new Error(`unknown strategy ${run.strategy_slug}`);
      const params = (run.params as Params) ?? {};
      const fields: Record<string, unknown> = {
        data_from: new Date(c.ts[0]).toISOString(),
        data_to: new Date(c.ts[n - 1]).toISOString(),
        data_provider: c.provider ? c.provider[n - 1] : null,
      };
      let trades: Array<Record<string, unknown>>;
      if (run.mode === 'walk_forward') {
        const wf = walkForward(c, strategyClass, tf, String(run.pair), {
          config: cfg,
          baseParams: params,
          paramGrid: (cfgRaw.param_grid as Record<string, number[]> | null) ?? null,
          trainBars: Number(cfgRaw.train_bars ?? Math.max(300, Math.trunc(n * 0.4))),
          testBars: Number(cfgRaw.test_bars ?? Math.max(100, Math.trunc(n * 0.15))),
        });
        fields.oos_metrics = wf.out_of_sample_metrics;
        fields.folds = wf.folds;
        fields.equity_curve = wf.equity_curve;
        trades = wf.out_of_sample_trades as unknown as Array<Record<string, unknown>>;
      } else if (run.mode === 'train_test') {
        const tt = trainTest(
          c,
          new strategyClass(params),
          tf,
          String(run.pair),
          cfg,
          Number(cfgRaw.train_frac ?? 0.7),
        );
        fields.metrics = tt.in_sample.metrics;
        fields.oos_metrics = tt.out_of_sample.metrics;
        fields.equity_curve = tt.out_of_sample.equity_curve;
        fields.folds = [{ split_at: tt.split_at }];
        trades = [...tt.in_sample.trades, ...tt.out_of_sample.trades] as unknown as Array<
          Record<string, unknown>
        >;
      } else {
        const res = runBacktest(c, new strategyClass(params), tf, String(run.pair), { config: cfg });
        fields.metrics = res.metrics;
        fields.equity_curve = res.equity_curve;
        trades = res.trades as unknown as Array<Record<string, unknown>>;
      }
      await repo.saveTrades(ctx.db, inp.run_id, trades);
      await repo.updateBacktest(ctx.db, inp.run_id, {
        ...fields,
        status: 'done',
        finished_at: new Date(ctx.now).toISOString(),
      });
      out.status = 'done';
    } catch (e) {
      const err = `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`;
      await repo.updateBacktest(ctx.db, inp.run_id, {
        status: 'failed',
        error: err.slice(0, 1000),
        finished_at: new Date(ctx.now).toISOString(),
      });
      out.ok = false;
      out.errors = [err];
    }
    return out;
  });
}

/** Refresh out-of-sample statistics: walk-forward per enabled strategy × pair × configured timeframe. */
export async function strategyValidation(
  ctx: AgentCtx,
  maxRuns = 12,
): Promise<{ created: number; queued: number[] }> {
  const rows = (await repo.strategies(ctx.db)).filter(
    (r) => r.enabled && String(r.slug) in ALL_STRATEGIES,
  );
  const pairs = await repo.pairs(ctx.db);
  const lastRun = new Map<string, number>();
  for (const x of await repo.performanceSummary(ctx.db)) {
    const t = x.finished_at ? Date.parse(String(x.finished_at)) : 0;
    lastRun.set(`${x.strategy}|${x.pair}|${x.timeframe}`, Number.isNaN(t) ? 0 : t);
  }
  const combos: Array<{ slug: string; params: Params; pair: string; tf: string }> = [];
  for (const r of rows) {
    for (const p of pairs) {
      for (const tf of (r.timeframes as string[]).slice(0, 1)) {
        combos.push({ slug: String(r.slug), params: (r.params as Params) ?? {}, pair: p.symbol, tf });
      }
    }
  }
  // never-validated first, then stalest
  combos.sort(
    (a, b) =>
      (lastRun.get(`${a.slug}|${a.pair}|${a.tf}`) ?? 0) - (lastRun.get(`${b.slug}|${b.pair}|${b.tf}`) ?? 0),
  );
  const queued: number[] = [];
  for (const cb of combos.slice(0, maxRuns)) {
    queued.push(
      await repo.createBacktest(ctx.db, null, 'walk_forward', cb.slug, cb.pair, cb.tf, cb.params, {}),
    );
  }
  return { created: queued.length, queued };
}

