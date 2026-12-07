/** Report Generation Agent (#9), System Health Agent (#11) and the virtual-portfolio marker. */

import { type AlertCandidate, makeKey } from '../core/alerts.js';
import { freshness } from '../core/candles.js';
import { ConversionUnavailable, convert } from '../core/portfolio.js';
import {
  type MovementRow,
  type ReportData,
  type ReportEvent,
  type ReportNews,
  type ReportPerf,
  type ReportResearch,
  type ReportSignal,
  movementRows,
  renderReport,
} from '../core/reports.js';
import { isMarketOpen } from '../core/sessions.js';
import { parsePair } from '../core/timeframes.js';
import { IMPORTANCE_LABEL } from '../core/econCalendar.js';
import * as repo from '../db/repo.js';
import type { Row } from '../lib/d1.js';
import { one } from '../lib/d1.js';
import { type Candles, candleCount, round } from '../lib/series.js';
import { DAY, HOUR, MINUTE } from '../lib/time.js';
import { type AgentCtx, type AgentOutput, agentOutput, runAgent } from './base.js';
import { candidate, notify } from './notify.js';

/** Maximum minutes between heartbeats before an agent counts as stale. */
export const HEARTBEAT_AGENTS: Record<string, number> = {
  market_data: 15,
  research_scan: 45,
  news_intelligence: 20,
  system_health: 10,
  signal_scan: 30,
};

// ------------------------------------------------------------------ Report Generation Agent

export interface ReportInput {
  /** daily | weekly */
  kind?: string;
  /** generate even if not yet due / already generated */
  force?: boolean;
  send?: boolean;
}

export interface ReportOutput extends AgentOutput {
  report_id: number | null;
  generated: boolean;
  reason: string;
}

const stamp = (t: number): string => new Date(t).toISOString().slice(0, 16).replace('T', ' ');

/** UTC midnight-based replacement for Python's `replace(hour=..., minute=0, second=0)`. */
function atUtcHour(t: number, hour: number): number {
  const d = new Date(t);
  d.setUTCHours(hour, 0, 0, 0);
  return d.getTime();
}

export async function reportGenerationAgent(ctx: AgentCtx, inp: ReportInput = {}): Promise<ReportOutput> {
  const kind = inp.kind ?? 'daily';
  const force = inp.force ?? false;
  const send = inp.send ?? true;
  return runAgent(ctx, 'report_generation', async () => {
    const out = agentOutput('report_generation', {
      report_id: null as number | null,
      generated: false,
      reason: '',
    });
    const rules = await repo.alertRules(ctx.db);
    const thr = rules.find((r) => r.category === `${kind}_report`)?.threshold ?? {};
    const hour = Number(thr.hour_utc ?? 21);
    const now = ctx.now;
    const d = new Date(now);
    // Python's weekday(): Monday = 0 … Sunday = 6
    const weekday = (d.getUTCDay() + 6) % 7;
    let start: number;
    if (kind === 'weekly') {
      const wd = Number(thr.weekday ?? 4);
      if (!force && (weekday !== wd || d.getUTCHours() < hour)) {
        out.reason = 'not due';
        return out;
      }
      start = atUtcHour(now - 7 * DAY, hour);
    } else {
      if (!force && (d.getUTCHours() < hour || weekday >= 5)) {
        out.reason = 'not due';
        return out;
      }
      start = atUtcHour(now - DAY, hour);
    }
    const payload = await buildReport(ctx, start, now, kind);
    const [subject, html, text] = renderReport(
      kind,
      `${stamp(start)} → ${stamp(now)} UTC`,
      payload,
      now,
    );
    const rid = await repo.saveReport(
      ctx.db,
      kind,
      new Date(start).toISOString(),
      new Date(now).toISOString(),
      subject,
      payload as unknown as Record<string, unknown>,
      html,
    );
    if (rid === null && !force) {
      out.reason = 'already generated for this period';
      return out;
    }
    out.report_id = rid;
    out.generated = true;
    if (send) {
      const cand: AlertCandidate = {
        category: `${kind}_report`,
        dedup_key: await makeKey(kind, new Date(start).toISOString().slice(0, 10), force ? 'forced' : ''),
        subject,
        html,
        text,
        details: {},
      };
      await notify(ctx, [cand]);
    }
    return out;
  });
}

export async function buildReport(
  ctx: AgentCtx,
  start: number,
  end: number,
  kind: string,
): Promise<ReportData> {
  const pairs = await repo.pairs(ctx.db);
  const frames: Record<string, Candles | null> = {};
  const meta: Record<string, { provider: string; freshness: string }> = {};
  const pips: Record<string, number> = {};
  for (const p of pairs) {
    const c = await repo.loadCandles(
      ctx.db,
      p.id,
      '1h',
      null,
      new Date(start).toISOString(),
      new Date(end).toISOString(),
    );
    const n = candleCount(c);
    frames[p.symbol] = n ? c : null;
    pips[p.symbol] = p.pip_size;
    meta[p.symbol] = {
      provider: n && c.provider ? c.provider[n - 1] : 'none',
      freshness: freshness(n ? c.ts[n - 1] : null, '1h', end).status,
    };
  }
  const hours = Math.trunc((end - start) / HOUR) + 1;
  const recent = await repo.news(ctx.db, { hours, limit: 60, minRelevance: 0.4 });
  const isGbpUsd = (n: Row): boolean => {
    const cs = (n.currencies as string[]) ?? [];
    return cs.includes('GBP') || cs.includes('USD');
  };
  const toNews = (n: Row): ReportNews => ({
    headline: String(n.headline),
    publisher: String(n.publisher),
    published_at: n.published_at ? String(n.published_at) : null,
    nature: String(n.nature),
    url: String(n.url),
    summary: String(n.summary ?? ''),
    currencies: (n.currencies as string[]) ?? [],
  });
  const gbpUsd = recent.filter(isGbpUsd).slice(0, 10).map(toNews);
  const intl = recent.filter((n) => !isGbpUsd(n)).slice(0, 8).map(toNews);
  const evs = await repo.events(
    ctx.db,
    new Date(start).toISOString(),
    new Date(end + (kind === 'daily' ? DAY : 7 * DAY)).toISOString(),
    2,
  );
  const scan = await repo.latestScan(ctx.db);
  const perf = await repo.performanceSummary(ctx.db);
  const cov = await repo.candleCoverage(ctx.db);
  const providers = await repo.providerStatuses(ctx.db);
  const sigRows = await repo.currentSignals(ctx.db);

  const signals: ReportSignal[] = sigRows
    .filter((r) => r.classification === 'BUY' || r.classification === 'SELL')
    .map((r) => ({
      pair: r.pair,
      timeframe: r.timeframe,
      classification: r.classification,
      confidence: Math.round(Number(r.confidence)),
      detected_at: String(r.detected_at ?? '').slice(0, 16).replace('T', ' '),
      main_reason: String(r.main_reason ?? ''),
    }))
    .sort((a, b) => b.confidence - a.confidence);

  const research: ReportResearch[] = scan
    .filter((s) => s.qualifies)
    .slice(0, 5)
    .map((s) => {
      const payload = (s.payload as Record<string, unknown>) ?? {};
      return {
        ...payload,
        pair: String(payload.pair ?? s.pair),
        direction: String(payload.direction ?? s.direction),
        confidence: String(payload.confidence ?? s.confidence),
        score: round(Number(s.score), 3) ?? 0,
      } as ReportResearch;
    });

  const perfRows: ReportPerf[] = perf
    .filter((x) => Number((x.m as Record<string, unknown>)?.total_trades ?? 0))
    .map((x) => {
      const m = (x.m as Record<string, unknown>) ?? {};
      return {
        strategy: String(x.strategy),
        pair: String(x.pair),
        timeframe: String(x.timeframe),
        total_trades: (m.total_trades as number) ?? null,
        win_rate: (m.win_rate as number) ?? null,
        profit_factor: (m.profit_factor as number) ?? null,
        max_drawdown_pct: (m.max_drawdown_pct as number) ?? null,
      };
    })
    .sort((a, b) => (b.profit_factor ?? 0) - (a.profit_factor ?? 0))
    .slice(0, 10);

  const uncertainty = ['Rankings and readings describe current conditions; they are not forecasts.'];
  const conflicts = scan
    .filter((s) => {
      const mtf = ((s.payload as Record<string, unknown>)?.mtf as Record<string, unknown>) ?? {};
      return Array.isArray(mtf.conflicts) && mtf.conflicts.length > 0;
    })
    .map((s) => String(s.pair));
  if (conflicts.length) {
    uncertainty.push(`Timeframe conflicts present for: ${conflicts.slice(0, 8).join(', ')}.`);
  }
  const hi = evs.filter((e) => Number(e.importance) === 3 && Date.parse(String(e.scheduled_at)) > end);
  if (hi.length) {
    uncertainty.push(
      `${hi.length} high-impact events scheduled ahead — expect wider spreads and gap risk.`,
    );
  }
  const stale = Object.entries(meta)
    .filter(([, v]) => v.freshness === 'stale' || v.freshness === 'no_data')
    .map(([k]) => k);
  const availability = cov
    .filter((c) => c.timeframe === '1h' || c.timeframe === '1d')
    .slice(0, 28)
    .map(
      (c) =>
        `${c.symbol} ${c.timeframe}: ${c.bars} bars, ${String(c.first_ts).slice(0, 10)} → ` +
        `${String(c.last_ts).slice(0, 16).replace('T', ' ')} (${c.provider})`,
    );
  if (stale.length) availability.unshift(`Stale or missing 1h data: ${stale.join(', ')}`);
  for (const pr of providers) {
    if (Number(pr.consecutive_failures)) {
      availability.unshift(
        `Provider ${pr.provider} has ${pr.consecutive_failures} consecutive failures: ${pr.last_error}`,
      );
    }
  }

  const movements: MovementRow[] = movementRows(frames, pips, meta);
  const events: ReportEvent[] = evs.map((e) => ({
    scheduled_at: String(e.scheduled_at),
    currency: String(e.currency),
    event_name: String(e.event_name),
    importance_label: IMPORTANCE_LABEL[Number(e.importance)],
    previous: e.previous ? String(e.previous) : null,
    forecast: e.forecast ? String(e.forecast) : null,
    actual: e.actual ? String(e.actual) : null,
  }));

  return {
    movements,
    gbp_usd_news: gbpUsd,
    intl_news: intl,
    events,
    research,
    strategy_perf: perfRows,
    uncertainty,
    data_availability: availability.length ? availability : ['No stored market data yet.'],
    signals,
    signals_wait: sigRows.filter((r) => r.classification === 'WAIT').length,
  };
}

// ------------------------------------------------------------------ System Health Agent

export interface HealthInput {
  send_alerts?: boolean;
}

export interface HealthOutput extends AgentOutput {
  status: string;
  components: Record<string, unknown>;
}

export interface DataReliability {
  state: 'ok' | 'unreliable' | 'no_data_yet';
  timeframe: string;
  pairs: number;
  stale_pairs: string[];
  market_open: boolean;
  threshold_fraction: number;
}

/** Is market data arriving for the enabled pairs? 'unreliable' = market open and too many pairs stale. */
export async function dataReliability(ctx: AgentCtx): Promise<DataReliability> {
  const tf = await repo.getSetting<string>(ctx.db, 'primary_timeframe', '1h');
  const rows = await repo.lastCandlePerPair(ctx.db, tf);
  const rules = await repo.alertRules(ctx.db);
  const thr = rules.find((r) => r.category === 'data_feed_failure')?.threshold ?? {};
  const frac = Number(thr.stale_pairs_fraction ?? 0.5);
  const stale = rows
    .filter((r) => {
      const st = freshness(r.last_ts as string | null, tf as never, ctx.now).status;
      return st === 'stale' || st === 'no_data';
    })
    .map((r) => String(r.symbol))
    .sort();
  const hadData = rows.some((r) => r.last_ts !== null);
  const marketOpen = isMarketOpen(ctx.now);
  let state: DataReliability['state'];
  if (rows.length && hadData && marketOpen && stale.length / rows.length >= frac) state = 'unreliable';
  else state = rows.length && !hadData ? 'no_data_yet' : 'ok';
  return {
    state,
    timeframe: tf,
    pairs: rows.length,
    stale_pairs: stale,
    market_open: marketOpen,
    threshold_fraction: frac,
  };
}

export async function healthSnapshot(ctx: AgentCtx): Promise<Record<string, unknown>> {
  const reliability = await dataReliability(ctx);
  const hb = await repo.heartbeats(ctx.db);
  const prov = await repo.providerStatuses(ctx.db);
  const jobs = await repo.jobSchedules(ctx.db);
  const failed = await repo.systemEvents(ctx.db, 20, 'ERROR');
  const paused = Boolean(await repo.getSetting<boolean>(ctx.db, 'analysis_paused', false));
  const probe = await one<{ ok: number }>(ctx.db, 'SELECT 1 AS ok');
  const dbOk = probe?.ok === 1;

  const staleAgents: string[] = [];
  for (const h of hb) {
    const limit = HEARTBEAT_AGENTS[String(h.agent)];
    const age = Number(h.age_seconds ?? 0);
    if (limit && age > limit * 60 && !(paused && h.agent !== 'system_health')) {
      staleAgents.push(`${h.agent} (last seen ${Math.trunc(age / 60)} min ago)`);
    }
  }
  const overdue = jobs
    .filter(
      (j) =>
        j.enabled &&
        Date.parse(String(j.next_run_at)) < ctx.now - 10 * MINUTE &&
        !(paused && j.is_analysis),
    )
    .map((j) => String(j.name));
  const degraded =
    staleAgents.length > 0 || overdue.length > 0 || prov.some((p) => Number(p.consecutive_failures) >= 3);
  return {
    database: dbOk ? 'ok' : 'error',
    analysis_paused: paused,
    /*
     * Publish each agent's staleness budget, null meaning its age is not monitored at all. Only the
     * agents with a budget are dispatched on their own schedule and counted in stale_agents; the
     * others run inside one of those, or only when a page or API call asks for them, so their age is
     * not a health signal. technical_analysis sat at 'error' for twenty-two hours over a candle
     * shortage that had been fixed within the hour, and nothing in this payload said that its row
     * was that old by design. A reader can now tell which ages mean something.
     */
    agents: hb.map((h) => ({
      ...h,
      stale_after_minutes: HEARTBEAT_AGENTS[String(h.agent)] ?? null,
    })),
    stale_agents: staleAgents,
    overdue_jobs: overdue,
    providers: prov,
    recent_errors: failed.map((e) => ({
      ts: String(e.ts),
      component: String(e.component),
      message: String(e.message),
    })),
    data_reliability: reliability,
    monitoring_status: degraded ? 'degraded' : 'ok', // agents / jobs / providers
    status: degraded || reliability.state === 'unreliable' ? 'degraded' : 'ok',
  };
}

export async function systemHealthAgent(ctx: AgentCtx, inp: HealthInput = {}): Promise<HealthOutput> {
  const sendAlerts = inp.send_alerts ?? true;
  return runAgent(ctx, 'system_health', async () => {
    const snap = await healthSnapshot(ctx);
    const out = agentOutput('system_health', {
      status: String(snap.status),
      components: snap,
    });
    const rel = snap.data_reliability as DataReliability;
    const relState = rel.state === 'unreliable' ? 'unreliable' : 'ok';
    const was = await repo.getSetting<string>(ctx.db, 'health_state', 'ok');
    await repo.setSetting(ctx.db, 'health_state', snap.monitoring_status);
    const wasRel = await repo.getSetting<string>(ctx.db, 'data_reliability_state', 'ok');
    await repo.setSetting(ctx.db, 'data_reliability_state', relState);
    if (sendAlerts) {
      const hourKey = new Date(ctx.now).toISOString().slice(0, 13);
      const minuteKey = new Date(ctx.now).toISOString().slice(0, 16);
      if (relState === 'unreliable' && wasRel !== 'unreliable') {
        await notify(ctx, [
          candidate(
            ctx,
            'data_feed_failure',
            await makeKey('unreliable', hourKey),
            'Market data unreliable — research signals on hold',
            [
              [
                'Stale or missing pairs',
                `${rel.stale_pairs.length} of ${rel.pairs} (${rel.timeframe}): ${rel.stale_pairs.join(', ')}`,
              ],
              ['Alert threshold', `${Math.round(rel.threshold_fraction * 100)}% of enabled pairs`],
              ['Market', 'open'],
            ],
            'The latest closed candles are older than expected while the market is open. No BUY or SELL research label is ' +
              'assigned on stale data; affected pairs are shown as WAIT until fresh data arrives. Check the Data Providers page.',
            '/#/providers',
          ),
        ]);
      } else if (relState === 'ok' && wasRel === 'unreliable') {
        await notify(ctx, [
          candidate(
            ctx,
            'system_recovery',
            await makeKey('data_ok', minuteKey),
            'Market data reliable again',
            [
              ['Stale pairs now', String(rel.stale_pairs.length)],
              ['Timeframe', rel.timeframe],
            ],
          ),
        ]);
      }
      if (snap.monitoring_status === 'degraded' && was !== 'degraded') {
        const provFailing = (snap.providers as Row[])
          .filter((p) => Number(p.consecutive_failures) >= 3)
          .map((p) => String(p.provider));
        await notify(ctx, [
          candidate(
            ctx,
            'server_failure',
            await makeKey('degraded', hourKey),
            'Monitoring degraded',
            [
              ['Stale agents', (snap.stale_agents as string[]).join(', ') || 'none'],
              ['Overdue jobs', (snap.overdue_jobs as string[]).join(', ') || 'none'],
              ['Providers failing', provFailing.join(', ') || 'none'],
            ],
            'Some monitoring is not running as scheduled. Check the System Monitoring page and worker logs.',
            '/#/system',
          ),
        ]);
      } else if (snap.monitoring_status === 'ok' && was === 'degraded') {
        await notify(ctx, [
          candidate(ctx, 'system_recovery', await makeKey('recovered', minuteKey), 'Monitoring recovered', [
            ['Status', 'All agents and jobs reporting on schedule'],
          ]),
        ]);
      }
    }
    // external dead-man's switch: it alerts you if this ping STOPS arriving
    const ping = ctx.settings.healthcheckPingUrl;
    if (ping) {
      try {
        await fetch(ping + (snap.status === 'ok' ? '' : '/fail'), {
          method: 'GET',
          signal: AbortSignal.timeout(10_000),
        });
      } catch (e) {
        out.warnings.push(`healthcheck ping failed: ${(e as Error)?.name ?? 'Error'}`);
      }
    }
    return out;
  });
}

// ------------------------------------------------------------------ Virtual portfolio marker

export interface PaperMarkResult {
  closed: number;
  equity: number;
  valuation_missing_for: string[];
}

/** Provider bid/ask when available; otherwise last price ± half the configured spread assumption. */
export function bidAsk(q: Row): [number, number] {
  if (q.bid !== null && q.bid !== undefined && q.ask !== null && q.ask !== undefined) {
    return [Number(q.bid), Number(q.ask)];
  }
  const half = (Number(q.spread_pips_assumption) * Number(q.pip_size)) / 2;
  const lastPrice = Number(q.last);
  return [lastPrice - half, lastPrice + half];
}

/** Check virtual stops/targets against current quotes and record virtual equity. Simulated funds only. */
export async function markPaperPortfolio(ctx: AgentCtx): Promise<PaperMarkResult> {
  const acct = await repo.paperAccount(ctx.db);
  if (!acct) return { closed: 0, equity: 0, valuation_missing_for: [] };
  const accountId = Number(acct.id);
  const quoteRows = (await repo.quotes(ctx.db)).filter((q) => q.quote_ts);
  const qs = new Map(quoteRows.map((q) => [String(q.symbol), q]));
  const mids: Record<string, number> = {};
  for (const [sym, q] of qs) {
    const bid = q.bid === null || q.bid === undefined ? null : Number(q.bid);
    const ask = q.ask === null || q.ask === undefined ? null : Number(q.ask);
    const mid = bid === null || ask === null ? Number(q.last) : (bid + ask) / 2;
    if (Number.isFinite(mid)) mids[sym] = mid;
  }
  let closed = 0;
  let unrealised = 0;
  const missing: string[] = [];
  const positions = await repo.paperPositions(ctx.db, accountId, 'open');
  for (const pos of positions) {
    const pair = String(pos.pair);
    const q = qs.get(pair);
    if (!q) {
      missing.push(pair);
      continue;
    }
    const [bid, ask] = bidAsk(q);
    const long = pos.direction === 'long';
    const px = long ? bid : ask;
    const sign = long ? 1 : -1;
    const pnlQuote = sign * (px - Number(pos.entry_price)) * Number(pos.units);
    let pnl: number;
    try {
      pnl = convert(pnlQuote, parsePair(pair).quote, String(acct.base_currency), mids);
    } catch (e) {
      if (!(e instanceof ConversionUnavailable)) throw e;
      missing.push(pair);
      continue;
    }
    const stop = pos.stop === null || pos.stop === undefined ? null : Number(pos.stop);
    const target = pos.target === null || pos.target === undefined ? null : Number(pos.target);
    const hitStop = stop !== null && (long ? px <= stop : px >= stop);
    const hitTarget = target !== null && (long ? px >= target : px <= target);
    if (hitStop || hitTarget) {
      const reason = hitStop ? 'virtual_stop' : 'virtual_target';
      const rounded = round(pnl, 2) ?? 0;
      const changedRows = await repo.closePaperPosition(
        ctx.db,
        Number(pos.id),
        px,
        new Date(ctx.now).toISOString(),
        reason,
        rounded,
      );
      if (changedRows) {
        await repo.addPaperTransaction(ctx.db, accountId, 'close', Number(pos.id), {
          price: px,
          reason,
          pnl: rounded,
        });
        closed += 1;
      }
    } else {
      unrealised += pnl;
    }
  }
  const realisedRow = await one<{ total: number }>(
    ctx.db,
    "SELECT COALESCE(sum(pnl), 0) AS total FROM paper_positions WHERE account_id = ? AND status = 'closed'",
    accountId,
  );
  const equity = Number(acct.starting_balance) + Number(realisedRow?.total ?? 0) + unrealised;
  const minuteTs = new Date(Math.trunc(ctx.now / MINUTE) * MINUTE).toISOString();
  await repo.recordPaperEquity(ctx.db, accountId, minuteTs, round(equity, 2) ?? 0);
  return { closed, equity: round(equity, 2) ?? 0, valuation_missing_for: missing };
}
