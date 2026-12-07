/**
 * Change detection, notification state and dashboard shaping for research signals.
 *
 * An unchanged fingerprint never produces a new row or a new email: the current row is only
 * "touched" (its last_confirmed_at moves forward).
 */

import { MINUTE } from '../lib/time.js';
import { MAX_NOTIFY_ATTEMPTS, NO_SETUP_MESSAGE, type SignalResult } from './signals.js';

/** Notification behaviour for the `research_signal` alert rule (stored in alert_rules.threshold). */
export interface SignalRule {
  notify_on_withdrawal: boolean;
  /** Withdrawals caused by stale data are covered by the data-feed alert. */
  notify_on_data_withdrawal: boolean;
  /** Evidence-only updates for one pair/timeframe are spaced at least this far apart. */
  min_minutes_between_updates: number;
  /**
   * Confidence a BUY or SELL must reach before it is worth an email.
   *
   * 80 is the engine's own boundary for the 'high' band (`band()` in core/signals.ts), so the
   * mailbox holds the signals the system itself calls strong. The default used to be 0, which
   * emailed every BUY and SELL down to the 60 the classifier needs to label one at all — a
   * 'moderate' scenario with the bare minimum of confirmations is not what anyone sets up alerts
   * for, and burying the strong ones among them is how an alert stops being read.
   */
  min_confidence_to_email: number;
}

export const DEFAULT_SIGNAL_RULE: SignalRule = {
  notify_on_withdrawal: true,
  notify_on_data_withdrawal: false,
  min_minutes_between_updates: 120,
  min_confidence_to_email: 80,
};

export function signalRule(d?: Record<string, unknown> | null): SignalRule {
  const out = { ...DEFAULT_SIGNAL_RULE };
  for (const k of Object.keys(DEFAULT_SIGNAL_RULE) as Array<keyof SignalRule>) {
    if (d && k in d) (out as unknown as Record<string, unknown>)[k] = (d as Record<string, unknown>)[k];
  }
  return out;
}

export interface SignalRow {
  id: number;
  pair: string;
  timeframe: string;
  classification: string;
  fingerprint: string;
  confidence: number;
  detected_at: string;
  last_confirmed_at?: string | null;
  previous_classification?: string | null;
  change_type?: string | null;
  notify_state?: string | null;
  notify_after?: string | null;
  notify_attempts?: number;
  notified_at?: string | null;
  episode_notified?: boolean;
  is_current?: boolean;
  observed_price?: number | null;
  provider?: string | null;
  freshness?: string | null;
  main_reason?: string | null;
  payload?: Record<string, unknown> | null;
  latest?: Record<string, unknown> | null;
}

export type ChangeType = 'initial' | 'new_scenario' | 'reversal' | 'evidence_update' | 'withdrawn' | null;

export interface Transition {
  action: 'insert' | 'touch';
  change_type: ChangeType;
  notify: 'now' | 'deferred' | 'none';
  notify_after: number | null;
  reason: string;
  previous_classification: string | null;
  episode_notified: boolean | null;
}

/**
 * Compare a fresh classification with the stored current one.
 *
 * Returns `action` (insert | touch), `change_type` and `notify` (now | deferred | none).
 */
export function decideTransition(
  prev: SignalRow | null,
  sig: SignalResult,
  now: number,
  rule: SignalRule = DEFAULT_SIGNAL_RULE,
  lastNotifiedAt: number | null = null,
): Transition {
  const cls = sig.classification;
  if (prev !== null && prev.fingerprint === sig.fingerprint) {
    return {
      action: 'touch',
      change_type: null,
      notify: 'none',
      notify_after: null,
      reason: 'unchanged scenario',
      previous_classification: null,
      episode_notified: null,
    };
  }
  const prevCls = prev ? prev.classification : null;
  // has the reader already received an email about the scenario that is currently stored?
  const told = prev !== null && (Boolean(prev.episode_notified) || prev.notify_state === 'sent');
  const out: Transition = {
    action: 'insert',
    change_type: null,
    notify: 'none',
    notify_after: null,
    reason: '',
    previous_classification: prevCls,
    episode_notified: told && prevCls === cls,
  };
  if (cls === 'WAIT') {
    if (prevCls === 'BUY' || prevCls === 'SELL') {
      out.change_type = 'withdrawn';
      if (!rule.notify_on_withdrawal) out.reason = 'withdrawal emails disabled';
      else if (!told) out.reason = 'the withdrawn scenario was never emailed, so no withdrawal email is needed';
      else if (sig.data_problem && !rule.notify_on_data_withdrawal) {
        out.reason = 'withdrawn because of a data problem — covered by the data-feed alert';
      } else out.notify = 'now';
    } else {
      out.change_type = 'initial';
      out.reason = 'WAIT is not emailed';
    }
    return out;
  }
  if (prevCls === cls) {
    out.change_type = 'evidence_update';
    if (prev !== null && !told && (prev.change_type === 'new_scenario' || prev.change_type === 'reversal')) {
      // the scenario itself was never delivered → this email is still the first one the reader sees
      out.change_type = prev.change_type as ChangeType;
      out.previous_classification = prev.previous_classification ?? null;
    }
  } else if (prevCls === 'BUY' || prevCls === 'SELL') {
    out.change_type = 'reversal';
  } else {
    out.change_type = 'new_scenario';
  }
  if (sig.confidence.score < rule.min_confidence_to_email) {
    out.reason = 'below min_confidence_to_email';
    return out;
  }
  out.notify = 'now';
  if (out.change_type === 'evidence_update' && lastNotifiedAt !== null) {
    const due = lastNotifiedAt + rule.min_minutes_between_updates * MINUTE;
    if (due > now) {
      out.notify = 'deferred';
      out.notify_after = due;
      out.reason = 'evidence update spaced out';
    }
  }
  return out;
}

export interface SignalStore {
  current(pair: string, timeframe: string): Promise<SignalRow | null>;
  lastNotifiedAt(pair: string, timeframe: string): Promise<number | null>;
  insert(
    sig: SignalResult,
    changeType: ChangeType,
    previousClassification: string | null,
    notifyState: string,
    notifyAfter: number | null,
    episodeNotified: boolean,
  ): Promise<number>;
  touch(rowId: number, sig: SignalResult, replacePayload: boolean): Promise<void>;
  pending(now: number): Promise<SignalRow[]>;
  setNotify(rowId: number, state: string, note: string | null, countAttempt: boolean): Promise<void>;
}

/** Persist a classification: touch the current row if nothing material changed, otherwise supersede it. */
export async function processSignal(
  store: SignalStore,
  sig: SignalResult,
  now: number,
  rule: SignalRule = DEFAULT_SIGNAL_RULE,
): Promise<Transition & { row_id: number }> {
  const prev = await store.current(sig.pair, sig.timeframe);
  const t = decideTransition(prev, sig, now, rule, await store.lastNotifiedAt(sig.pair, sig.timeframe));
  if (t.action === 'touch' && prev) {
    await store.touch(prev.id, sig, sig.classification === 'WAIT');
    return { ...t, row_id: prev.id };
  }
  const state = t.notify === 'none' ? 'none' : 'pending';
  const rowId = await store.insert(
    sig,
    t.change_type,
    t.previous_classification,
    state,
    t.notify_after,
    Boolean(t.episode_notified),
  );
  return { ...t, row_id: rowId };
}

/** Map an email attempt to (new notify_state, count_as_attempt). */
export function notifyOutcome(status: string, reason: string | null): [string, boolean] {
  if (status === 'sent') return ['sent', true];
  if (status === 'suppressed') {
    // already delivered (e.g. the worker crashed after sending) → never send twice
    if (reason === 'duplicate') return ['sent', false];
    // try again on a later scan
    if (reason === 'hourly_cap') return ['pending', false];
    // rule disabled / no recipients
    return ['skipped', false];
  }
  return ['failed', true];
}

export interface DeliveryCounts {
  sent: number;
  failed: number;
  deferred: number;
  skipped: number;
}

/** Send every due notification for CURRENT rows (new ones and retries after failures or restarts). */
export async function deliverPending(
  store: SignalStore,
  send: (row: SignalRow) => Promise<[string, string | null]>,
  now: number,
): Promise<DeliveryCounts> {
  const out: DeliveryCounts = { sent: 0, failed: 0, deferred: 0, skipped: 0 };
  for (const row of await store.pending(now)) {
    let status: string;
    let reason: string | null;
    try {
      [status, reason] = await send(row);
    } catch (e) {
      // a failed send must never lose the pending state
      status = 'failed';
      reason = `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`;
    }
    let [state, count] = notifyOutcome(status, reason);
    if (state === 'failed' && (row.notify_attempts ?? 0) + 1 >= MAX_NOTIFY_ATTEMPTS) {
      state = 'skipped';
      reason = `gave up after ${MAX_NOTIFY_ATTEMPTS} attempts: ${reason}`;
    }
    await store.setNotify(row.id, state, reason, count);
    const key = ({ sent: 'sent', failed: 'failed', pending: 'deferred', skipped: 'skipped' } as const)[
      state as 'sent' | 'failed' | 'pending' | 'skipped'
    ];
    out[key] += 1;
  }
  return out;
}

// ------------------------------------------------------------------ dashboard board

export interface BoardRow {
  id: number | undefined;
  pair: string;
  timeframe: string;
  classification: string;
  confidence: number;
  detected_at: string | undefined;
  last_confirmed_at: string | null | undefined;
  main_reason: unknown;
  lean: unknown;
  freshness: string | null | undefined;
  conflicts: string[];
}

/** Group current signals for the dashboard: ranked BUY, ranked SELL, WAIT, conflicts, upcoming events. */
export function buildBoard(
  current: SignalRow[],
  events: Array<Record<string, unknown>> | null = null,
): Record<string, unknown> {
  const brief = (r: SignalRow): BoardRow => {
    const p = r.payload ?? {};
    return {
      id: r.id,
      pair: r.pair,
      timeframe: r.timeframe,
      classification: r.classification,
      confidence: r.confidence ?? 0,
      detected_at: r.detected_at,
      last_confirmed_at: r.last_confirmed_at,
      main_reason: r.main_reason || (p as Record<string, unknown>).main_reason,
      lean: (p as Record<string, unknown>).lean,
      freshness: r.freshness,
      conflicts: ((p as Record<string, unknown>).conflict_summary as string[]) ?? [],
    };
  };
  const rows = current.map(brief);
  const rank = (cls: string): BoardRow[] =>
    rows.filter((r) => r.classification === cls).sort((a, b) => Number(b.confidence || 0) - Number(a.confidence || 0));
  const buy = rank('BUY');
  const sell = rank('SELL');
  const wait = rows
    .filter((r) => r.classification === 'WAIT')
    .sort((a, b) => a.pair.localeCompare(b.pair) || a.timeframe.localeCompare(b.timeframe));
  const conflicting = rows
    .filter((r) => r.conflicts.length)
    .map((r) => ({
      pair: r.pair,
      timeframe: r.timeframe,
      classification: r.classification,
      conflicts: r.conflicts,
    }));
  return {
    buy,
    sell,
    wait,
    conflicting,
    upcoming_events: events ?? [],
    evaluated: rows.length,
    message: buy.length || sell.length ? null : NO_SETUP_MESSAGE,
  };
}

/** Compact row for lists (dashboard table / API); the full evidence stays in the stored payload. */
export function signalBrief(r: SignalRow): Record<string, unknown> {
  const p = (r.payload ?? {}) as Record<string, unknown>;
  const factors = (p.factors as Array<Record<string, unknown>>) ?? [];
  const backtests = (p.backtests as Array<Record<string, unknown>>) ?? [];
  const news = (p.news as Array<Record<string, unknown>>) ?? [];
  const sup = (p.supporting_strategies as Array<{ name: string; timeframes: string[] }>) ?? [];
  const BT_KEYS = ['strategy', 'timeframe', 'is_oos', 'total_trades', 'win_rate', 'profit_factor'] as const;
  return {
    id: r.id,
    pair: r.pair,
    timeframe: r.timeframe,
    classification: r.classification,
    previous_classification: r.previous_classification ?? null,
    change_type: r.change_type ?? null,
    confidence: r.confidence,
    confidence_band: ((p.confidence as Record<string, unknown>) ?? {}).band,
    detected_at: r.detected_at,
    last_confirmed_at: r.last_confirmed_at ?? null,
    is_current: r.is_current ?? true,
    observed_price: r.observed_price ?? null,
    provider: r.provider ?? null,
    freshness: r.freshness ?? null,
    main_reason: r.main_reason ?? null,
    lean: p.lean,
    supporting_indicators: factors.filter((f) => f.status === 'confirms').map((f) => f.label),
    contradictory_evidence: ((p.evidence_against as string[]) ?? []).slice(0, 5),
    news_context: news.slice(0, 3).map((n) => n.headline),
    supporting_strategies: sup.map((x) => `${x.name} (${(x.timeframes ?? []).join('/')})`),
    historical_performance: backtests
      .slice(0, 4)
      .map((b) => Object.fromEntries(BT_KEYS.map((k) => [k, b[k] ?? null]))),
    notify_state: r.notify_state ?? null,
    notified_at: r.notified_at ?? null,
    latest: r.latest ?? {},
  };
}
