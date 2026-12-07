/**
 * Not sending: duplicate suppression, cooldowns, the hourly cap, and recovery from a run that
 * never reported back.
 *
 * The inbox is the part of this system a person actually lives with, so the rules that keep it
 * quiet are tested against the real database rather than against stubs: the gate's `wasSent` and
 * `sentCount` here are the same D1-backed functions the Worker uses.
 */

import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { AlertGate, type AlertCandidate, type AlertRule, alertRule, makeKey } from '../src/core/alerts.js';
import { DEFAULT_SIGNAL_RULE, decideTransition, type SignalRow } from '../src/core/signalState.js';
import type { SignalResult } from '../src/core/signals.js';
import * as repo from '../src/db/repo.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;

async function candidate(key: string, category = 'research_signal'): Promise<AlertCandidate> {
  return {
    category,
    dedup_key: await makeKey(key),
    subject: `test ${key}`,
    html: '<p>test</p>',
    text: 'test',
    details: {},
  };
}

/** The gate, wired to this database exactly as the notify agent wires it. */
function gate(rules: Record<string, AlertRule>, maxPerHour = 12) {
  return new AlertGate(
    rules,
    (key, since) => repo.wasSent(env.DB, key, since === null ? null : new Date(since).toISOString()),
    (since) => repo.sentCount(env.DB, new Date(since).toISOString()),
    maxPerHour,
  );
}

describe('an alert is not sent twice', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM notifications').run();
  });

  it('suppresses the identical alert inside the cooldown and allows it after', async () => {
    const rules = { research_signal: alertRule({ category: 'research_signal', cooldown_minutes: 60, recipients: ['a@example.test'] }) };
    const c = await candidate('same-setup');
    const now = Date.now();

    const [first, why] = await gate(rules).decide(c, now);
    expect([first, why]).toEqual([true, 'ok']);

    // Record the send the way the notify agent does, then ask again.
    await repo.logNotification(env.DB, c, ['a@example.test'], 'sent');
    const [second, why2] = await gate(rules).decide(c, now);
    expect([second, why2]).toEqual([false, 'duplicate']);

    // Far enough past the cooldown, the same key is allowed again: a setup that comes back is news.
    const [later] = await gate(rules).decide(c, now + 61 * MINUTE);
    expect(later).toBe(true);
  });

  it('suppresses a one-shot category forever, not just for an hour', async () => {
    // cooldown 0 means "never twice": the gate looks for the key at any time, not within a window.
    const rules = { economic_release: alertRule({ category: 'economic_release', cooldown_minutes: 0, recipients: ['a@example.test'] }) };
    const c = await candidate('fomc-2026-12-09', 'economic_release');
    expect((await gate(rules).decide(c, Date.now()))[0]).toBe(true);
    await repo.logNotification(env.DB, c, ['a@example.test'], 'sent');
    expect(await gate(rules).decide(c, Date.now() + 400 * HOUR)).toEqual([false, 'duplicate']);
  });

  it('lets a different setup through while the first is suppressed', async () => {
    const rules = { research_signal: alertRule({ category: 'research_signal', cooldown_minutes: 60, recipients: ['a@example.test'] }) };
    const first = await candidate('setup-one');
    await repo.logNotification(env.DB, first, ['a@example.test'], 'sent');
    expect((await gate(rules).decide(first, Date.now()))[0]).toBe(false);
    expect((await gate(rules).decide(await candidate('setup-two'), Date.now()))[0]).toBe(true);
  });

  it('counts only sends: a suppressed record does not itself block anything', async () => {
    const rules = { research_signal: alertRule({ category: 'research_signal', cooldown_minutes: 60, recipients: ['a@example.test'] }) };
    const c = await candidate('never-left-the-building');
    await repo.logNotification(env.DB, c, ['a@example.test'], 'suppressed', 'hourly_cap');
    expect((await gate(rules).decide(c, Date.now()))[0]).toBe(true);
  });

  it('caps the hour, and exempts system failures from the cap', async () => {
    const rules = {
      research_signal: alertRule({ category: 'research_signal', cooldown_minutes: 60, recipients: ['a@example.test'] }),
      server_failure: alertRule({ category: 'server_failure', cooldown_minutes: 0, recipients: ['a@example.test'] }),
    };
    for (let i = 0; i < 3; i++) {
      await repo.logNotification(env.DB, await candidate(`filler-${i}`), ['a@example.test'], 'sent');
    }
    const g = gate(rules, 3);
    expect(await g.decide(await candidate('one-too-many'), Date.now())).toEqual([false, 'hourly_cap']);
    // A failure the reader needs to know about is never hidden by the volume of ordinary alerts.
    expect((await g.decide(await candidate('worker-down', 'server_failure'), Date.now()))[0]).toBe(true);
  });

  it('refuses to send with no recipient, or with the rule switched off', async () => {
    const c = await candidate('nowhere-to-go');
    const noOne = { research_signal: alertRule({ category: 'research_signal', recipients: [] }) };
    expect(await gate(noOne).decide(c, Date.now())).toEqual([false, 'no_recipients']);
    const off = { research_signal: alertRule({ category: 'research_signal', enabled: false, recipients: ['a@example.test'] }) };
    expect(await gate(off).decide(c, Date.now())).toEqual([false, 'rule_disabled']);
    expect(await gate({}).decide(c, Date.now())).toEqual([false, 'rule_disabled']);
  });
});

describe('what counts as worth an email at all', () => {
  const sig = (classification: string, fingerprint: string, score = 80): SignalResult =>
    ({
      pair: 'XAU/USD',
      timeframe: '1h',
      classification,
      fingerprint,
      confidence: { score },
      data_problem: false,
    }) as unknown as SignalResult;

  const row = (over: Partial<SignalRow>): SignalRow =>
    ({ id: 1, pair: 'XAU/USD', timeframe: '1h', classification: 'WAIT', fingerprint: 'f0', ...over }) as SignalRow;

  it('emails a strong scenario but not a bare-minimum one', () => {
    /*
     * 60 is only what the classifier needs to label a BUY at all; 80 is the engine's own 'high'
     * band. The default used to be 0, so every moderate scenario mailed out and the strong ones
     * were buried among them.
     */
    expect(DEFAULT_SIGNAL_RULE.min_confidence_to_email).toBe(80);
    expect(decideTransition(null, sig('BUY', 'b-strong', 86), Date.now()).notify).toBe('now');
    expect(decideTransition(null, sig('BUY', 'b-edge', 80), Date.now()).notify).toBe('now');

    for (const weak of [79, 65, 60]) {
      const t = decideTransition(null, sig('BUY', `b-${weak}`, weak), Date.now());
      expect(t.notify).toBe('none');
      expect(t.reason).toBe('below min_confidence_to_email');
      // the signal itself is still recorded — only the email is withheld
      expect(t.change_type).toBe('new_scenario');
    }
  });

  it('never emails a WAIT, however many times it is recomputed', () => {
    const t = decideTransition(null, sig('WAIT', 'w1'), Date.now());
    expect(t.notify).toBe('none');
    expect(t.reason).toMatch(/WAIT is not emailed/);
  });

  it('says nothing at all when the scenario has not changed', () => {
    const t = decideTransition(row({ classification: 'BUY', fingerprint: 'abc' }), sig('BUY', 'abc'), Date.now());
    expect([t.action, t.notify]).toEqual(['touch', 'none']);
    expect(t.reason).toMatch(/unchanged/);
  });

  it('emails a new scenario, and a reversal, at once', () => {
    const fresh = decideTransition(row({ classification: 'WAIT', fingerprint: 'w' }), sig('BUY', 'b1'), Date.now());
    expect([fresh.change_type, fresh.notify]).toEqual(['new_scenario', 'now']);

    const flip = decideTransition(
      row({ classification: 'BUY', fingerprint: 'b1', notify_state: 'sent' }),
      sig('SELL', 's1'),
      Date.now(),
    );
    expect([flip.change_type, flip.notify]).toEqual(['reversal', 'now']);
  });

  it('spaces out mere evidence updates on the same scenario', () => {
    const now = Date.now();
    const prev = row({ classification: 'BUY', fingerprint: 'b1', notify_state: 'sent', episode_notified: true });

    const tooSoon = decideTransition(prev, sig('BUY', 'b2'), now, DEFAULT_SIGNAL_RULE, now - 30 * MINUTE);
    expect([tooSoon.change_type, tooSoon.notify]).toEqual(['evidence_update', 'deferred']);
    expect(tooSoon.notify_after).toBe(now - 30 * MINUTE + 120 * MINUTE);

    const due = decideTransition(prev, sig('BUY', 'b3'), now, DEFAULT_SIGNAL_RULE, now - 121 * MINUTE);
    expect(due.notify).toBe('now');
  });

  it('withdraws only what the reader was actually told about', () => {
    const told = row({ classification: 'BUY', fingerprint: 'b1', notify_state: 'sent', episode_notified: true });
    expect(decideTransition(told, sig('WAIT', 'w2'), Date.now()).notify).toBe('now');

    const never = row({ classification: 'BUY', fingerprint: 'b1', notify_state: 'pending' });
    const quiet = decideTransition(never, sig('WAIT', 'w3'), Date.now());
    expect(quiet.notify).toBe('none');
    expect(quiet.reason).toMatch(/never emailed/);
  });

  it('does not email a withdrawal that is really a data outage', () => {
    const told = row({ classification: 'BUY', fingerprint: 'b1', notify_state: 'sent', episode_notified: true });
    const broken = { ...sig('WAIT', 'w4'), data_problem: true } as SignalResult;
    const t = decideTransition(told, broken, Date.now());
    expect(t.notify).toBe('none');
    expect(t.reason).toMatch(/data-feed alert/);
  });

  it('honours a configured minimum confidence to email', () => {
    const rule = { ...DEFAULT_SIGNAL_RULE, min_confidence_to_email: 75 };
    const weak = decideTransition(null, sig('BUY', 'b9', 60), Date.now(), rule);
    expect(weak.notify).toBe('none');
    expect(weak.reason).toMatch(/min_confidence_to_email/);
    expect(decideTransition(null, sig('BUY', 'b9', 80), Date.now(), rule).notify).toBe('now');
  });
});

describe('a run that never reported back', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM job_runs').run();
  });

  it('is marked failed with a reason, so it cannot block the job for ever', async () => {
    const stale = await repo.startJobRun(env.DB, 'signal_scan', 'task-stale');
    await env.DB.prepare("UPDATE job_runs SET started_at = datetime('now', '-40 minutes') WHERE id = ?")
      .bind(stale)
      .run();
    const fresh = await repo.startJobRun(env.DB, 'signal_scan', 'task-fresh');

    const reaped = await repo.reapStaleRuns(env.DB, 900);
    expect(reaped).toBe(1);

    const rows = await env.DB.prepare('SELECT id, status, error, finished_at FROM job_runs ORDER BY id').all();
    const byId = new Map((rows.results as Array<Record<string, unknown>>).map((r) => [r.id as number, r]));
    expect(byId.get(stale)?.status).toBe('failed');
    expect(String(byId.get(stale)?.error)).toMatch(/did not report back/);
    expect(byId.get(stale)?.finished_at).not.toBeNull();

    // A run that is simply still going is left alone.
    expect(byId.get(fresh)?.status).toBe('running');
    expect(await repo.reapStaleRuns(env.DB, 900)).toBe(0);
  });

  it('leaves a finished run untouched, whatever its age', async () => {
    const done = await repo.startJobRun(env.DB, 'signal_scan', 'task-done');
    await repo.finishJobRun(env.DB, done, 'ok', null, { results: [] });
    await env.DB.prepare("UPDATE job_runs SET started_at = datetime('now', '-3 days') WHERE id = ?").bind(done).run();
    expect(await repo.reapStaleRuns(env.DB, 900)).toBe(0);
    const row = await env.DB.prepare('SELECT status, error FROM job_runs WHERE id = ?').bind(done).first();
    expect(row?.status).toBe('ok');
    expect(row?.error).toBeNull();
  });

  it('records the reason a run failed, rather than an empty error column', async () => {
    const id = await repo.startJobRun(env.DB, 'market_sync', 'task-err');
    await repo.finishJobRun(env.DB, id, 'failed', 'twelvedata: 401 unauthorised', { results: [] });
    const row = await env.DB.prepare('SELECT status, error FROM job_runs WHERE id = ?').bind(id).first();
    expect(row?.status).toBe('failed');
    expect(String(row?.error)).toContain('401');
  });
});
