/** News Intelligence Agent (#2) and Economic Calendar Agent (#3). */

import { type AlertCandidate, makeKey } from '../core/alerts.js';
import { IMPORTANCE_LABEL, dedupKey, surprise } from '../core/econCalendar.js';
import * as newsmod from '../core/news.js';
import * as repo from '../db/repo.js';
import { redact } from '../lib/crypto.js';
import { fg } from '../lib/fmt.js';
import { DAY, HOUR, MINUTE, formatUtc } from '../lib/time.js';
import { NotConfigured } from '../providers/base.js';
import { TransientError } from '../core/retry.js';
import type { AIProvider } from '../providers/emailAi.js';
import { explain } from '../providers/emailAi.js';
import type { NewsSource } from '../providers/newsCalendar.js';
import { type AgentCtx, type AgentOutput, agentOutput, runAgent } from './base.js';
import { aiProvider, calendarProvider, newsProvider } from './context.js';
import { candidate, notify } from './notify.js';

const CONTEXT_KEYWORDS: Record<string, string> = {
  inflation: 'CPI',
  employment: 'Employment',
  monetary_policy: 'Interest Rate',
  growth: 'GDP',
};

export interface NewsInput {
  source_ids?: number[] | null;
}

export interface NewsOutput extends AgentOutput {
  fetched: number;
  stored: number;
  duplicates: number;
  sources_failed: number;
  /** Sources left alone this cycle because they are in failure backoff. */
  sources_skipped: number;
}

/** The most recent comparable release for one of the item's currencies, as plain context. */
async function historicalContext(ctx: AgentCtx, it: newsmod.NewsItem): Promise<string | null> {
  const kw = CONTEXT_KEYWORDS[it.category];
  if (!kw) return null;
  for (const c of it.currencies.slice(0, 2)) {
    const ev = await repo.lastEventValue(ctx.db, c, kw);
    if (ev) {
      const when = String(ev.scheduled_at ?? '').slice(0, 10);
      return (
        `Most recent ${c} '${ev.event_name}' release (${when}): actual ${ev.actual}, ` +
        `forecast ${ev.forecast ?? 'n/a'}, previous ${ev.previous ?? 'n/a'}.`
      );
    }
  }
  return null;
}

async function newsAlert(
  ctx: AgentCtx,
  it: newsmod.NewsItem,
  ai: AIProvider | null,
): Promise<AlertCandidate> {
  const readings =
    Object.entries(it.interpretation)
      .map(([c, v]) => `${c}: ${v.reading}`)
      .join('; ') || 'no currency-specific reading';
  const facts =
    `Headline: ${it.headline}\nPublisher: ${it.publisher}\n` +
    `Currencies: ${it.currencies.join(', ')}\nReading: ${readings}`;
  const [body] = await explain(ai, facts, it.summary ?? '');
  return candidate(
    ctx,
    'breaking_news',
    await makeKey('news', it.fingerprint),
    `${newsmod.alertTopic(it)} — ${it.headline.slice(0, 130)}`,
    [
      ['Publisher', it.publisher],
      ['Published', it.published_at ? formatUtc(it.published_at, 'datetime') : 'not provided'],
      ['Type', it.nature.replace(/_/g, ' ')],
      ['Currencies', it.currencies.join(', ') || '—'],
      ['Conventional reading', readings],
      ['Confidence', it.confidence],
      ['Uncertainty', it.uncertainty],
      ['Source', it.url],
    ],
    body,
    '/#/news',
  );
}

export async function newsIntelligenceAgent(ctx: AgentCtx, inp: NewsInput = {}): Promise<NewsOutput> {
  return runAgent(ctx, 'news_intelligence', async () => {
    const out = agentOutput('news_intelligence', {
      fetched: 0,
      stored: 0,
      duplicates: 0,
      sources_failed: 0,
      sources_skipped: 0,
    });
    const prov = newsProvider();
    const all = await repo.newsSources(ctx.db);
    const sources = all.filter((s) => !inp.source_ids?.length || inp.source_ids.includes(Number(s.id)));
    const recent: newsmod.RecentKey[] = (await repo.recentNewsKeys(ctx.db)).map((r) => ({
      id: Number(r.id),
      fingerprint: String(r.fingerprint),
      title_key: String(r.title_key),
      published_at: r.published_at ? String(r.published_at) : null,
    }));
    const rules = await repo.alertRules(ctx.db);
    const thr = rules.find((r) => r.category === 'breaking_news')?.threshold ?? {};
    const ai = await aiProvider(ctx);
    const alerts: AlertCandidate[] = [];
    for (const s of sources) {
      // Rest a feed that keeps refusing us, rather than writing the same warning every cycle.
      if (newsmod.skipSource(Number(s.consecutive_failures ?? 0), s.last_fetched_at as string | null, ctx.now)) {
        out.sources_skipped += 1;
        continue;
      }
      const src: NewsSource = {
        id: Number(s.id),
        name: String(s.name),
        url: String(s.url),
        publisher: String(s.publisher),
        source_type: String(s.source_type),
        currencies: (s.currencies as string[]) ?? [],
      };
      let items: newsmod.NewsItem[];
      try {
        items = await prov.fetch(src);
      } catch (e) {
        const err = redact(`${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`);
        await repo.markSource(ctx.db, src.id, false, err);
        await repo.systemEvent(ctx.db, 'WARNING', 'news_intelligence', `${src.name}: ${err}`);
        out.sources_failed += 1;
        out.warnings.push(`${src.name}: ${err}`);
        continue;
      }
      out.fetched += items.length;
      await repo.markSource(ctx.db, src.id, true);
      for (const it of items) {
        await newsmod.process(it, ctx.now);
        const dup = newsmod.findDuplicate(it, recent);
        if (dup) {
          out.duplicates += 1;
          if (dup.id && dup.fingerprint !== it.fingerprint) await repo.bumpDuplicate(ctx.db, dup.id);
          continue;
        }
        it.historical_context = await historicalContext(ctx, it);
        const nid = await repo.insertNews(ctx.db, src.id, it);
        if (nid === null) {
          out.duplicates += 1;
          continue;
        }
        recent.push({
          id: nid,
          fingerprint: it.fingerprint,
          title_key: it.title_key,
          published_at: it.published_at,
        });
        out.stored += 1;
        const published = it.published_at ? Date.parse(it.published_at) : Number.NaN;
        const fresh = Number.isFinite(published) && ctx.now - published < 2 * HOUR;
        let minRel = Number(thr.min_relevance ?? 0.75);
        if (newsmod.alertTopic(it) !== newsmod.GENERAL_TOPIC) {
          // Fed / Bank of England / UK items
          minRel = Number(thr.priority_min_relevance ?? minRel);
        }
        const officialOnly = thr.official_only === undefined ? true : Boolean(thr.official_only);
        if (
          fresh &&
          it.relevance >= minRel &&
          (it.source_type === 'official' || !officialOnly) &&
          it.nature !== 'rumor'
        ) {
          alerts.push(await newsAlert(ctx, it, ai));
        }
      }
    }
    if (alerts.length) await notify(ctx, alerts);
    out.ok = out.sources_failed < Math.max(1, sources.length);
    return out;
  });
}

// ------------------------------------------------------------------ Economic Calendar Agent

export interface CalendarInput {
  days_back?: number;
  days_ahead?: number;
}

export interface CalendarOutput extends AgentOutput {
  provider: string | null;
  upserted: number;
  pre_alerts: number;
  release_alerts: number;
}

export async function economicCalendarAgent(
  ctx: AgentCtx,
  inp: CalendarInput = {},
): Promise<CalendarOutput> {
  return runAgent(ctx, 'economic_calendar', async () => {
    const out = agentOutput('economic_calendar', {
      provider: null as string | null,
      upserted: 0,
      pre_alerts: 0,
      release_alerts: 0,
    });
    const daysBack = inp.days_back ?? 2;
    const daysAhead = inp.days_ahead ?? 10;
    let prov: Awaited<ReturnType<typeof calendarProvider>>;
    try {
      prov = await calendarProvider(ctx);
    } catch (e) {
      if (!(e instanceof NotConfigured)) throw e;
      out.ok = false;
      out.errors = [e.message];
      await repo.systemEvent(ctx.db, 'WARNING', 'economic_calendar', e.message);
      return out;
    }
    out.provider = prov.name;
    /*
     * A calendar that has just rate-limited us will rate-limit us again: calling it on the next
     * tick only turns one refusal into a failed job every quarter of an hour. While the circuit is
     * open we report a warning and keep the events already stored, which stay valid for days.
     */
    if (await repo.circuitOpen(ctx.db, prov.name)) {
      const note = `${prov.name}: backing off after a rate limit; stored events are still in use`;
      out.warnings = [...(out.warnings ?? []), note];
      await repo.systemEvent(ctx.db, 'WARNING', 'economic_calendar', note);
      return out;
    }
    let evs: Awaited<ReturnType<typeof prov.fetch>>;
    try {
      evs = await prov.fetch(new Date(ctx.now - daysBack * DAY), new Date(ctx.now + daysAhead * DAY));
    } catch (e) {
      const err = redact((e as Error)?.message ?? String(e));
      /*
       * Honour Retry-After when the provider sent one, and otherwise hold off for half an hour —
       * long enough that a scraped calendar stops refusing us, short enough that a release landing
       * today is still picked up well before it matters.
       */
      const after = e instanceof TransientError ? e.retryAfter : null;
      const openMinutes = e instanceof TransientError ? Math.max(1, Math.ceil((after ?? 1800) / 60)) : 0;
      await repo.providerFailed(ctx.db, prov.name, 'calendar', err, openMinutes);
      out.ok = false;
      out.errors = [err];
      return out;
    }
    for (const ev of evs) await repo.upsertEvent(ctx.db, ev, await dedupKey(ev));
    await repo.providerOk(ctx.db, prov.name, 'calendar');
    out.upserted = evs.length;
    const rules = await repo.alertRules(ctx.db);
    out.pre_alerts = await preEventAlerts(
      ctx,
      rules.find((r) => r.category === 'high_impact_event')?.threshold ?? {},
    );
    out.release_alerts = await releaseAlerts(
      ctx,
      rules.find((r) => r.category === 'economic_release')?.threshold ?? {},
    );
    return out;
  });
}

/** Email the published actual value of important events once (GBP and USD at a lower importance by default). */
export async function releaseAlerts(ctx: AgentCtx, thr: Record<string, unknown>): Promise<number> {
  const minImp = Number(thr.min_importance ?? 3);
  const prio = new Set<string>((thr.priority_currencies as string[]) ?? []);
  const prioImp = Number(thr.priority_min_importance ?? minImp);
  const rows = await repo.releasedEvents(ctx.db, Number(thr.max_age_hours ?? 6), Math.min(minImp, prioImp));
  const pairs = (await repo.pairs(ctx.db)).map((p) => p.symbol);
  const due = rows.filter(
    (e) => Number(e.importance) >= (prio.has(String(e.currency)) ? prioImp : minImp),
  );
  const cands: AlertCandidate[] = [];
  const keyFor = new Map<string, string>();
  for (const e of due) {
    const diff = surprise(e.actual, e.forecast);
    const label = e.currency === 'GBP' ? 'UK ECONOMIC UPDATE' : 'ECONOMIC RELEASE';
    const affected = pairs.filter((p) => p.includes(String(e.currency)));
    const key = await makeKey('release', e.dedup_key);
    keyFor.set(String(e.id), key);
    cands.push(
      candidate(
        ctx,
        'economic_release',
        key,
        `${label} — ${e.currency} ${e.event_name}: actual ${e.actual}`,
        [
          ['Event', String(e.event_name)],
          ['Country / currency', `${e.country} / ${e.currency}`],
          ['Scheduled release time', formatUtc(String(e.scheduled_at), 'datetime')],
          ['Actual', String(e.actual)],
          ['Forecast', e.forecast ? String(e.forecast) : '–'],
          ['Previous', e.previous ? String(e.previous) : '–'],
          ['Actual minus forecast', diff === null ? 'n/a' : `${diff >= 0 ? '+' : ''}${fg(diff)}`],
          ['Importance', IMPORTANCE_LABEL[Number(e.importance)]],
          ['Affected monitored pairs', affected.join(', ') || 'none'],
          ['Source', String(e.source)],
        ],
        'Reported fact from the economic calendar provider (it may arrive some minutes after the official release). ' +
          'Market reaction depends on expectations and other news; this is not a forecast.',
        '/#/calendar',
      ),
    );
  }
  let failed = new Set<string>();
  if (cands.length) {
    const res = await notify(ctx, cands);
    failed = new Set(res.results.filter((r) => r.status === 'failed').map((r) => r.dedup_key));
  }
  // anything that could not be sent stays queued and is retried on the next calendar sync
  const sentIds = rows
    .filter((e) => {
      const k = keyFor.get(String(e.id));
      return k === undefined || !failed.has(k);
    })
    .map((e) => Number(e.id));
  await repo.markResultsSent(ctx.db, sentIds);
  return cands.length - failed.size;
}

export async function preEventAlerts(ctx: AgentCtx, thr: Record<string, unknown>): Promise<number> {
  const lead = Number(thr.lead_minutes ?? 60);
  const minImp = Number(thr.min_importance ?? 3);
  const all = await repo.events(
    ctx.db,
    new Date(ctx.now).toISOString(),
    new Date(ctx.now + lead * MINUTE).toISOString(),
    minImp,
  );
  const due = all.filter((e) => !e.pre_alert_sent);
  const pairs = (await repo.pairs(ctx.db)).map((p) => p.symbol);
  const cands: AlertCandidate[] = [];
  for (const e of due) {
    const affected = pairs.filter((p) => p.includes(String(e.currency)));
    const mins = Math.trunc((Date.parse(String(e.scheduled_at)) - ctx.now) / MINUTE);
    cands.push(
      candidate(
        ctx,
        'high_impact_event',
        await makeKey('event', e.dedup_key),
        `High-impact event in ${mins} min: ${e.currency} ${e.event_name}`,
        [
          ['Event', String(e.event_name)],
          ['Country / currency', `${e.country} / ${e.currency}`],
          ['Scheduled', formatUtc(String(e.scheduled_at), 'datetime')],
          ['Previous', e.previous ? String(e.previous) : '–'],
          ['Forecast', e.forecast ? String(e.forecast) : '–'],
          ['Affected monitored pairs', affected.join(', ') || 'none'],
          ['Source', String(e.source)],
        ],
        'Spreads often widen and prices can gap around scheduled releases. This is a calendar notice, not a forecast.',
        '/#/calendar',
      ),
    );
  }
  if (cands.length) {
    await notify(ctx, cands);
    await repo.markPreAlertSent(
      ctx.db,
      due.map((e) => Number(e.id)),
    );
  }
  return cands.length;
}
