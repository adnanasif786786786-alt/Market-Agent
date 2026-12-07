/**
 * Signal Classification Agent (#12): BUY / SELL / WAIT research labels with change-based email alerts.
 *
 * Thin orchestration only — every rule lives in `core/signals.ts` (pure and unit-tested). This agent
 * gathers the readings from stored provider data, classifies each enabled pair, stores a row only when
 * the classification or its material evidence changes, and delivers any emails that are owed
 * (including retries after failures).
 *
 * RESEARCH-ONLY: a label is never turned into an order. There is no execution code path in this project.
 */

import { type AlertCandidate, makeKey } from '../core/alerts.js';
import { detectGaps, freshness } from '../core/candles.js';
import { indicatorConfig } from '../core/indicators.js';
import { type MtfResult, multiTimeframe } from '../core/mtf.js';
import * as newsmod from '../core/news.js';
import { type RiskSettings, riskSettings } from '../core/positionSize.js';
import { renderSignalEmail } from '../core/signalEmail.js';
import {
  type DeliveryCounts,
  type ChangeType,
  type SignalRow,
  type SignalRule,
  type SignalStore,
  deliverPending,
  processSignal,
  signalRule,
} from '../core/signalState.js';
import {
  type EventInput,
  MAX_NOTIFY_ATTEMPTS,
  NO_SETUP_MESSAGE,
  type NewsInput,
  type SignalConfig,
  type SignalInputs,
  type SignalResult,
  type StrategySignalInput,
  classify,
  signalConfig,
  signalInputs,
  strategyStance,
  technicalSnapshot,
} from '../core/signals.js';
import { ALL_STRATEGIES, type Params, getStrategy } from '../core/strategies/index.js';
import { type Timeframe, parseTimeframe } from '../core/timeframes.js';
import * as repo from '../db/repo.js';
import { redact } from '../lib/crypto.js';
import { type Candles, candleCount, round, slice } from '../lib/series.js';
import { HOUR } from '../lib/time.js';
import type { AIProvider } from '../providers/emailAi.js';
import { explain } from '../providers/emailAi.js';
import { type AgentCtx, type AgentOutput, agentOutput, runAgent } from './base.js';
import { aiProvider } from './context.js';
import { notify } from './notify.js';

/** Recent bars checked for missing candles. */
const GAP_WINDOW = 300;

export interface SignalScanInput {
  pairs?: string[] | null;
}

export interface SignalScanOutput extends AgentOutput {
  evaluated: number;
  buy: number;
  sell: number;
  wait: number;
  changes: number;
  skipped_market_closed: number;
  emails: DeliveryCounts | Record<string, never>;
  summary: string;
}

/** D1-backed SignalStore. */
export class DbSignalStore implements SignalStore {
  constructor(private db: D1Database) {}

  current(pair: string, timeframe: string): Promise<SignalRow | null> {
    return repo.currentSignal(this.db, pair, timeframe);
  }

  lastNotifiedAt(pair: string, timeframe: string): Promise<number | null> {
    return repo.lastSignalNotifiedAt(this.db, pair, timeframe);
  }

  insert(
    sig: SignalResult,
    changeType: ChangeType,
    previousClassification: string | null,
    notifyState: string,
    notifyAfter: number | null,
    episodeNotified: boolean,
  ): Promise<number> {
    return repo.insertSignal(
      this.db,
      sig,
      changeType,
      previousClassification,
      notifyState,
      notifyAfter,
      episodeNotified,
    );
  }

  touch(rowId: number, sig: SignalResult, replacePayload: boolean): Promise<void> {
    return repo.touchSignal(this.db, rowId, sig, replacePayload);
  }

  pending(): Promise<SignalRow[]> {
    return repo.pendingSignalNotifications(this.db, MAX_NOTIFY_ATTEMPTS);
  }

  setNotify(rowId: number, state: string, note: string | null, countAttempt: boolean): Promise<void> {
    return repo.setSignalNotify(this.db, rowId, state, note, countAttempt);
  }
}

/** Render one stored signal and pass it through the existing alert gate + sender. */
export async function sendSignalEmail(ctx: AgentCtx, row: SignalRow): Promise<[string, string | null]> {
  const link = `${ctx.settings.appBaseUrl}/#/signals`;
  const [subject, html, text] = renderSignalEmail(
    row.payload as unknown as SignalResult,
    row.change_type ?? 'new_scenario',
    row.previous_classification ?? null,
    link,
  );
  const cand: AlertCandidate = {
    category: 'research_signal',
    dedup_key: await makeKey('signal', row.id),
    subject,
    html,
    text,
    details: {},
  };
  const res = await notify(ctx, [cand]);
  if (!res.results.length) return ['failed', 'notification agent returned no result'];
  return [res.results[0].status, res.results[0].reason];
}

interface ScanContext {
  cfg: SignalConfig;
  tfs: string[];
  mtfTfs: string[];
  /** Null while no account balance is configured; no position size is then published. */
  risk: RiskSettings | null;
  indCfg: ReturnType<typeof indicatorConfig>;
  strategies: Array<{ slug: string; params: Params; timeframes: string[] }>;
  news: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  quotes: Map<string, Record<string, unknown>>;
  ai: AIProvider | null;
  rule: SignalRule;
  calendarAvailable: boolean;
  newsCheckedAt: string | null;
}

export async function signalScanAgent(
  ctx: AgentCtx,
  inp: SignalScanInput = {},
): Promise<SignalScanOutput> {
  return runAgent(ctx, 'signal_scan', async () => {
    const out = agentOutput('signal_scan', {
      evaluated: 0,
      buy: 0,
      sell: 0,
      wait: 0,
      changes: 0,
      skipped_market_closed: 0,
      emails: {} as DeliveryCounts | Record<string, never>,
      summary: '',
    });
    const allPairs = await repo.pairs(ctx.db);
    const pairs = allPairs.filter((p) => !inp.pairs?.length || inp.pairs.includes(p.symbol));
    let cfg: SignalConfig;
    try {
      cfg = signalConfig(await repo.getSetting<Record<string, unknown>>(ctx.db, 'signal_config', {}));
    } catch (e) {
      cfg = signalConfig(null);
      out.warnings.push(`stored signal_config is invalid (${(e as Error)?.message}); defaults were used`);
    }
    const rules = await repo.alertRules(ctx.db);
    const ruleRow = rules.find((r) => r.category === 'research_signal');
    const calTs = await repo.calendarLastSuccess(ctx.db);
    const newsTs = await repo.newsLastFetch(ctx.db);
    const calMs = calTs ? Date.parse(calTs) : Number.NaN;
    const scan: ScanContext = {
      cfg,
      tfs: (
        await repo.getSetting<string[]>(ctx.db, 'signal_timeframes', ['1h'])
      ).map((t) => parseTimeframe(t) as string),
      mtfTfs: await repo.getSetting<string[]>(ctx.db, 'analysis_timeframes', ['1d', '4h', '1h', '15m']),
      /*
       * Null, not a default, when nothing is stored: the engine then publishes the levels without a
       * lot size rather than sizing against a balance nobody entered.
       */
      risk: await (async () => {
        const stored = await repo.getSetting<unknown>(ctx.db, 'risk_settings', null);
        return stored === null || stored === undefined ? null : riskSettings(stored);
      })(),
      indCfg: indicatorConfig(await repo.getSetting<Record<string, unknown>>(ctx.db, 'indicators', {})),
      strategies: (await repo.strategies(ctx.db))
        .filter((r) => r.enabled && String(r.slug) in ALL_STRATEGIES)
        .map((r) => ({
          slug: String(r.slug),
          params: (r.params as Params) ?? {},
          timeframes: (r.timeframes as string[]) ?? [],
        })),
      news: await repo.news(ctx.db, {
        hours: cfg.news_lookback_hours,
        limit: 150,
        minRelevance: cfg.news_min_relevance,
      }),
      events: await repo.events(
        ctx.db,
        new Date(ctx.now - HOUR).toISOString(),
        new Date(ctx.now + cfg.event_warn_hours * HOUR).toISOString(),
        2,
      ),
      quotes: new Map((await repo.quotes(ctx.db)).map((q) => [String(q.symbol), q])),
      ai: await aiProvider(ctx),
      rule: signalRule(ruleRow?.threshold ?? {}),
      calendarAvailable: Number.isFinite(calMs) && ctx.now - calMs < 24 * HOUR,
      newsCheckedAt: newsTs ?? null,
    };
    for (const p of pairs) {
      try {
        await scanPair(ctx, p, scan, out);
      } catch (e) {
        // one bad pair must not stop the others
        const err = redact(
          `${p.symbol}: ${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`,
        );
        out.errors.push(err);
        await repo.systemEvent(ctx.db, 'ERROR', 'signal_scan', err);
      }
    }
    // deliver everything that is owed: new scenarios, due updates, retries from earlier failed scans
    out.emails = await deliverPending(
      new DbSignalStore(ctx.db),
      (row) => sendSignalEmail(ctx, row),
      ctx.now,
    );
    out.summary = `${out.buy} BUY, ${out.sell} SELL, ${out.wait} WAIT from ${out.evaluated} pair/timeframe evaluations.`;
    if (out.evaluated && !(out.buy || out.sell)) out.summary += ` ${NO_SETUP_MESSAGE}`;
    out.ok = !out.errors.length || out.evaluated > 0;
    return out;
  });
}

async function scanPair(
  ctx: AgentCtx,
  p: repo.PairRow,
  scan: ScanContext,
  out: SignalScanOutput,
): Promise<void> {
  const sym = p.symbol;
  const [base, quote] = sym.split('/');
  const needed = new Set<string>([
    ...scan.tfs,
    ...scan.mtfTfs,
    ...scan.strategies.flatMap((r) => r.timeframes),
  ]);
  const frames = new Map<string, Candles>();
  for (const tf of needed) frames.set(tf, await repo.loadCandles(ctx.db, p.id, tf, 1500));
  const backtests = await repo.signalBacktests(ctx.db, sym);
  const current = new Map<string, SignalRow | null>();
  for (const tf of scan.tfs) current.set(tf, await repo.currentSignal(ctx.db, sym, tf));

  // shared evidence for every signal timeframe of this pair
  const mtfFrames: Array<{ tf: Timeframe; candles: Candles }> = [];
  for (const tfs of scan.mtfTfs) {
    const c = frames.get(tfs);
    if (c && candleCount(c)) {
      mtfFrames.push({ tf: parseTimeframe(tfs), candles: tailCandles(c, 400) });
    }
  }
  const mtf: MtfResult = multiTimeframe(mtfFrames);

  const stances: StrategySignalInput[] = [];
  let evaluated = 0;
  for (const r of scan.strategies) {
    const strat = getStrategy(r.slug, r.params);
    for (const tfs of r.timeframes) {
      const c = frames.get(tfs);
      const tf = parseTimeframe(tfs);
      if (!c || candleCount(c) < 250 || !strat.supports(tf)) continue;
      evaluated += 1;
      const st = strategyStance(strat.signals(c, tf), c.ts, scan.cfg.strategy_max_stance_bars);
      stances.push({
        slug: r.slug,
        name: strat.meta.name,
        timeframe: tfs,
        direction: st.direction,
        bars_since_entry: st.bars_since_entry,
        entry_bar: st.entry_bar,
      } as StrategySignalInput);
    }
  }

  const news: NewsInput[] = [];
  for (const n of scan.news) {
    const currencies = (n.currencies as string[]) ?? [];
    if (!currencies.includes(base) && !currencies.includes(quote)) continue;
    const item = newsmod.newsItem({
      headline: String(n.headline),
      publisher: String(n.publisher),
      url: String(n.url),
      published_at: n.published_at ? String(n.published_at) : null,
    });
    item.interpretation = n.interpretation as newsmod.NewsItem['interpretation'];
    news.push({
      headline: String(n.headline),
      publisher: String(n.publisher),
      url: String(n.url),
      nature: String(n.nature),
      published_at: n.published_at ? String(n.published_at) : null,
      bias: newsmod.pairBias(item, sym),
      relevance: Number(n.relevance),
    });
  }

  const events: EventInput[] = scan.events
    .filter((e) => e.currency === base || e.currency === quote)
    .map((e) => ({
      event: String(e.event_name),
      currency: String(e.currency),
      importance: Number(e.importance),
      scheduled_at: String(e.scheduled_at),
      hours_until: round((Date.parse(String(e.scheduled_at)) - ctx.now) / HOUR, 2) ?? null,
    }));

  const q = scan.quotes.get(sym) ?? {};
  let latestQuote: Record<string, unknown> | null = null;
  if (q.quote_ts) {
    const bid = q.bid === null || q.bid === undefined ? null : Number(q.bid);
    const ask = q.ask === null || q.ask === undefined ? null : Number(q.ask);
    const mid = bid === null || ask === null ? (q.last === null ? null : Number(q.last)) : (bid + ask) / 2;
    latestQuote = { price: mid, ts: String(q.quote_ts) };
  }

  for (const tfs of scan.tfs) {
    const tf = parseTimeframe(tfs);
    const c = frames.get(tfs) ?? null;
    const n = c ? candleCount(c) : 0;
    const lastTs = n && c ? c.ts[n - 1] : null;
    const fresh = freshness(lastTs, tf, ctx.now).status;
    const cur = current.get(tfs) ?? null;
    if (fresh === 'market_closed' && cur !== null) {
      // weekend: keep the stored state, change nothing, send nothing
      out.skipped_market_closed += 1;
      continue;
    }
    let tech = null;
    let missingRatio = 0;
    if (c && n) {
      tech = technicalSnapshot(tailCandles(c, 600), scan.indCfg);
      const recent = tailCandles(c, GAP_WINDOW);
      const missing = detectGaps(recent, tf)[0];
      const bars = candleCount(recent);
      missingRatio = bars ? missing / (missing + bars) : 0;
    }
    const inputs: SignalInputs = signalInputs({
      pair: sym,
      timeframe: tfs,
      detected_at: new Date(ctx.now).toISOString(),
      tech,
      mtf,
      news,
      events,
      calendar_available: scan.calendarAvailable,
      strategy_signals: stances,
      strategies_evaluated: evaluated,
      backtests,
      freshness: fresh,
      missing_ratio: round(missingRatio, 4) ?? 0,
      provider: c && n && c.provider ? c.provider[n - 1] : null,
      price_mode: (q.price_mode as string) || 'unknown',
      latest_quote: latestQuote,
      news_checked_at: scan.newsCheckedAt,
      risk_settings: scan.risk,
    });
    const sig = await classify(inputs, scan.cfg, cur ? cur.classification : null);
    if (
      scan.ai !== null &&
      sig.classification !== 'WAIT' &&
      (cur === null || cur.fingerprint !== sig.fingerprint)
    ) {
      const [text, src] = await explain(scan.ai, sig.explanation, '');
      // wording only; rejected automatically if it adds numbers or certainty
      if (src.startsWith('ai:') && text) sig.ai_summary = text;
    }
    const res = await processSignal(new DbSignalStore(ctx.db), sig, ctx.now, scan.rule);
    out.evaluated += 1;
    if (res.action === 'insert') out.changes += 1;
    if (sig.classification === 'BUY') out.buy += 1;
    else if (sig.classification === 'SELL') out.sell += 1;
    else out.wait += 1;
  }
}

/** The most recent `n` bars of a series (the whole series when it is shorter). */
function tailCandles(c: Candles, n: number): Candles {
  const len = candleCount(c);
  return len <= n ? c : slice(c, len - n, len);
}
