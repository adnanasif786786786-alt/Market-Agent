/** Market Data Agent (#1) and Technical Analysis Agent (#4). */

import { makeKey } from '../core/alerts.js';
import { type RawCandle, freshness, validate } from '../core/candles.js';
import { computeAll, indicatorConfig, lastOf, volumeIsMeaningful } from '../core/indicators.js';
import { marketStructure, patternsOnLastBar, supportResistance, trendState } from '../core/priceAction.js';
import { CircuitOpen } from '../core/retry.js';
import { type Timeframe, parseTimeframe, tfMillis } from '../core/timeframes.js';
import * as repo from '../db/repo.js';
import { redact } from '../lib/crypto.js';
import { candleCount, slice } from '../lib/series.js';
import { DAY } from '../lib/time.js';
import { NotConfigured, type MarketDataProvider, supportsTimeframe } from '../providers/base.js';
import { type AgentCtx, type AgentOutput, agentOutput, runAgent, uniqueStrings } from './base.js';
import { marketProvider } from './context.js';
import { candidate, notify } from './notify.js';

export const DEFAULT_STORED_TF = ['1w', '1d', '4h', '1h', '15m'];

export interface MarketInput {
  /** quotes | candles | backfill */
  mode?: string;
  max_requests?: number;
}

export interface MarketOutput extends AgentOutput {
  provider: string | null;
  quotes_updated: number;
  candles_stored: number;
  series_checked: number;
  skipped_timeframes: string[];
}

async function feedFailure(ctx: AgentCtx, provider: string, err: string): Promise<void> {
  const n = await repo.providerFailed(ctx.db, provider, 'market_data', err, 0);
  const rules = await repo.alertRules(ctx.db);
  const thr = rules.find((r) => r.category === 'data_feed_failure')?.threshold ?? {};
  const threshold = Number(thr.consecutive_failures ?? 3);
  await repo.systemEvent(ctx.db, 'ERROR', 'market_data', `${provider} failure #${n}: ${err}`);
  if (n === threshold) {
    await notify(ctx, [
      candidate(
        ctx,
        'data_feed_failure',
        await makeKey('feed', provider, new Date(ctx.now).toISOString().slice(0, 10)),
        `Data feed failure: ${provider}`,
        [
          ['Provider', provider],
          ['Consecutive failures', String(n)],
          ['Last error', err],
        ],
        'Market monitoring for this provider is degraded. Analysis will not use stale data as if it were current.',
        '/#/providers',
      ),
    ]);
  }
}

async function feedOk(ctx: AgentCtx, provider: string, caps: Record<string, unknown>): Promise<void> {
  const prev = await repo.providerOk(ctx.db, provider, 'market_data', caps);
  if (prev && prev.consecutive_failures >= 3) {
    await notify(ctx, [
      candidate(
        ctx,
        'system_recovery',
        await makeKey('recover', provider, new Date(ctx.now).toISOString().slice(0, 13)),
        `Recovered: ${provider} data feed`,
        [
          ['Provider', provider],
          ['Failures before recovery', String(prev.consecutive_failures)],
        ],
      ),
    ]);
  }
}

export async function marketDataAgent(ctx: AgentCtx, inp: MarketInput = {}): Promise<MarketOutput> {
  const mode = inp.mode ?? 'candles';
  const maxRequests = inp.max_requests ?? 40;
  return runAgent(ctx, 'market_data', async () => {
    const out = agentOutput('market_data', {
      provider: null as string | null,
      quotes_updated: 0,
      candles_stored: 0,
      series_checked: 0,
      skipped_timeframes: [] as string[],
    });
    let prov: MarketDataProvider;
    try {
      prov = await marketProvider(ctx);
    } catch (e) {
      if (!(e instanceof NotConfigured)) throw e;
      out.ok = false;
      out.errors = [e.message];
      await repo.systemEvent(ctx.db, 'WARNING', 'market_data', e.message);
      return out;
    }
    out.provider = prov.name;
    const pairs = await repo.pairs(ctx.db);
    const storedTf = await repo.getSetting<string[]>(ctx.db, 'stored_timeframes', DEFAULT_STORED_TF);
    try {
      if (mode === 'quotes') await syncQuotes(ctx, prov, pairs, out);
      else await syncCandles(ctx, prov, pairs, storedTf, mode, maxRequests, out);
    } catch (e) {
      if (!(e instanceof CircuitOpen)) throw e;
      out.warnings.push(e.message);
    }
    return out;
  });
}

async function syncQuotes(
  ctx: AgentCtx,
  prov: MarketDataProvider,
  pairs: repo.PairRow[],
  out: MarketOutput,
): Promise<void> {
  let qs: Awaited<ReturnType<MarketDataProvider['getQuotes']>>;
  try {
    qs = await prov.getQuotes(pairs.map((p) => p.symbol));
  } catch (e) {
    const err = redact((e as Error)?.message ?? String(e));
    await feedFailure(ctx, prov.name, err);
    out.ok = false;
    out.errors = [err];
    return;
  }
  const by = new Map(pairs.map((p) => [p.symbol, p]));
  for (const q of qs) {
    const p = by.get(q.pair);
    if (!p) continue;
    await repo.upsertQuote(ctx.db, p.id, q, p.pip_size);
    out.quotes_updated += 1;
  }
  await feedOk(ctx, prov.name, prov.capabilities as unknown as Record<string, unknown>);
  const returned = new Set(qs.map((q) => q.pair));
  const missing = [...by.keys()].filter((s) => !returned.has(s)).sort();
  if (missing.length) out.warnings.push(`no quote returned for: ${missing.join(', ')}`);
}

async function syncCandles(
  ctx: AgentCtx,
  prov: MarketDataProvider,
  pairs: repo.PairRow[],
  storedTf: string[],
  mode: string,
  maxRequests: number,
  out: MarketOutput,
): Promise<void> {
  const now = ctx.now;
  let budget = maxRequests;
  let anyOk = false;
  for (const tfs of storedTf) {
    const tf = parseTimeframe(tfs);
    if (!supportsTimeframe(prov.capabilities, tf)) {
      out.skipped_timeframes.push(`${tf} (not supported by ${prov.name})`);
      continue;
    }
    for (const p of pairs) {
      if (budget <= 0) {
        out.warnings.push('request budget for this run exhausted; remaining series continue next run');
        break;
      }
      const lastIso = await repo.lastCandleTs(ctx.db, p.id, tf);
      const firstIso = await repo.firstCandleTs(ctx.db, p.id, tf);
      const last = lastIso ? Date.parse(lastIso) : null;
      const first = firstIso ? Date.parse(firstIso) : null;
      const step = tfMillis(tf);
      let start: number;
      let end: number;
      if (mode === 'backfill') {
        const target = now - ctx.settings.historyDays * DAY;
        if (first !== null && first <= target + step * 2) continue;
        end = first !== null ? first - step : now;
        start = Math.max(target, end - step * 4800);
      } else {
        if (last !== null && last + 2 * step > now) continue; // no new closed bar can exist yet
        start = last !== null ? last - 2 * step : now - Math.min(30 * DAY, step * 3000);
        end = now;
      }
      budget -= 1;
      let batch: Awaited<ReturnType<MarketDataProvider['getCandles']>>;
      try {
        batch = await prov.getCandles(p.symbol, tf, new Date(start), new Date(end));
      } catch (e) {
        const err = redact((e as Error)?.message ?? String(e));
        await feedFailure(ctx, prov.name, `${p.symbol} ${tf}: ${err}`);
        out.errors.push(`${p.symbol} ${tf}: ${err}`);
        continue;
      }
      anyOk = true;
      const { candles, report } = validate(batch.rows as RawCandle[], tf, batch.source_tz);
      // never store an in-progress bar
      let keep = candles.ts.length;
      while (keep > 0 && candles.ts[keep - 1] + step > now) keep -= 1;
      const clean = slice(candles, 0, keep);
      const n = await repo.upsertCandles(
        ctx.db,
        p.id,
        tf,
        clean,
        batch.provider,
        batch.price_type,
        batch.volume_type,
      );
      const storedLast = await repo.lastCandleTs(ctx.db, p.id, tf);
      const fr = freshness(storedLast, tf, now).status;
      await repo.addDqReport(
        ctx.db,
        p.id,
        tf,
        batch.provider,
        report,
        fr,
        mode === 'backfill' ? 'backfill' : null,
      );
      out.candles_stored += n;
      out.series_checked += 1;
    }
  }
  if (anyOk) await feedOk(ctx, prov.name, prov.capabilities as unknown as Record<string, unknown>);
  out.warnings = uniqueStrings(out.warnings);
  out.ok = !out.errors.length || anyOk;
}

// ------------------------------------------------------------------ Technical Analysis Agent

export interface TAInput {
  pair: string;
  timeframe?: string;
  bars?: number;
  include_series?: boolean;
}

export interface TAOutput extends AgentOutput {
  pair: string;
  timeframe: string;
  data: Record<string, unknown>;
}

const SERIES_KEYS = [
  'ema_fast',
  'ema_mid',
  'ema_slow',
  'bb_upper',
  'bb_lower',
  'rsi',
  'macd',
  'macd_signal',
  'macd_hist',
  'atr',
  'adx',
] as const;

export async function technicalAnalysisAgent(ctx: AgentCtx, inp: TAInput): Promise<TAOutput> {
  return runAgent(ctx, 'technical_analysis', async () => {
    const tfs = inp.timeframe ?? '1h';
    const out = agentOutput('technical_analysis', {
      pair: inp.pair,
      timeframe: tfs,
      data: {} as Record<string, unknown>,
    });
    const tf: Timeframe = parseTimeframe(tfs);
    const p = await repo.pairBySymbol(ctx.db, inp.pair);
    if (!p) {
      out.ok = false;
      out.errors = [`unknown pair ${inp.pair}`];
      return out;
    }
    const c = await repo.loadCandles(ctx.db, p.id, tf, inp.bars ?? 600);
    const cfg = indicatorConfig(await repo.getSetting<Record<string, unknown>>(ctx.db, 'indicators', {}));
    const n = candleCount(c);
    if (n < 50) {
      out.ok = false;
      out.errors = [
        `only ${n} stored ${tf} candles for ${inp.pair} — run the market data sync/backfill first`,
      ];
      return out;
    }
    const bundle = computeAll(c, cfg);
    const last = lastOf(bundle);
    out.data = {
      last_bar: new Date(c.ts[n - 1]).toISOString(),
      close: c.close[n - 1],
      provider: c.provider ? c.provider[n - 1] : null,
      bars: n,
      indicators: last,
      volume_meaningful: volumeIsMeaningful(c),
      trend: trendState(c),
      structure: marketStructure(c),
      levels: supportResistance(c),
      patterns_last_bar: patternsOnLastBar(c),
      config: cfg,
      note: 'Indicators are computed deterministically from stored closed candles; no single indicator is used alone.',
    };
    if (inp.include_series) {
      const series: Record<string, unknown> = {
        ts: c.ts.map((t) => new Date(t).toISOString()),
      };
      for (const k of SERIES_KEYS) series[k] = bundle[k];
      series.ohlc = c.ts.map((_, i) => [
        Math.round(c.open[i] * 1e6) / 1e6,
        Math.round(c.high[i] * 1e6) / 1e6,
        Math.round(c.low[i] * 1e6) / 1e6,
        Math.round(c.close[i] * 1e6) / 1e6,
      ]);
      out.data.series = series;
    }
    return out;
  });
}

