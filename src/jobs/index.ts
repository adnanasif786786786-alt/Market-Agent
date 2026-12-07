/** Job registry, D1-driven dispatcher and the locked job runner. */

import { type AlertCandidate, makeKey, volatilitySpike } from '../core/alerts.js';
import * as repo from '../db/repo.js';
import type { Env, JobMessage } from '../env.js';
import { redact } from '../lib/crypto.js';
import { candleCount } from '../lib/series.js';
import { type AgentCtx, agentCtx } from '../agents/base.js';
import { emailSender, setRateLimiter } from '../agents/context.js';
import { economicCalendarAgent, newsIntelligenceAgent } from '../agents/intel.js';
import { marketDataAgent } from '../agents/market.js';
import { candidate, notify } from '../agents/notify.js';
import { markPaperPortfolio, reportGenerationAgent, systemHealthAgent } from '../agents/ops.js';
import { backtestingAgent, researchScan, strategyValidation } from '../agents/research.js';
import { signalScanAgent } from '../agents/signals.js';
import { NotConfigured } from '../providers/base.js';
import type { EmailSender } from '../providers/emailAi.js';
import { fixedWindowLimiter } from './rateLimit.js';

/**
 * How long a job may hold its lease.
 *
 * Fifteen minutes: that is the ceiling a queue consumer invocation can run for, so no honest run can
 * hold the lease longer, and a run whose isolate was killed (a deploy mid-flight, a timeout) blocks
 * its job for fifteen minutes at most instead of an hour.
 */
export const LOCK_TTL_SECONDS = 900;

async function volatilityWatch(ctx: AgentCtx): Promise<{ spikes: number }> {
  const rules = await repo.alertRules(ctx.db);
  const thr = rules.find((r) => r.category === 'volatility')?.threshold ?? {};
  const tf = String(thr.timeframe ?? '15m');
  const multiple = Number(thr.range_atr_multiple ?? 2.5);
  const cands: AlertCandidate[] = [];
  for (const p of await repo.pairs(ctx.db)) {
    const c = await repo.loadCandles(ctx.db, p.id, tf, 60);
    const n = candleCount(c);
    if (n < 20) continue;
    const spike = volatilitySpike(c, multiple);
    if (!spike) continue;
    cands.push(
      candidate(
        ctx,
        'volatility',
        await makeKey('vol', p.symbol, spike.bar),
        `Volatility spike: ${p.symbol} (${tf})`,
        [
          ['Bar (UTC)', spike.bar],
          ['Range', `${(spike.range / p.pip_size).toFixed(1)} pips`],
          ['ATR(14) before bar', `${(spike.atr / p.pip_size).toFixed(1)} pips`],
          ['Range / ATR', String(spike.ratio)],
          ['Direction of bar', spike.direction],
          ['Data provider', c.provider ? c.provider[n - 1] : '?'],
        ],
        'Observed fact from closed candles. Large ranges often coincide with news; check the News page.',
        '/#/market',
      ),
    );
  }
  if (cands.length) await notify(ctx, cands);
  return { spikes: cands.length };
}

async function housekeeping(ctx: AgentCtx): Promise<{ pruned: boolean; reaped: number }> {
  await repo.prune(ctx.db);
  // A run whose isolate died never wrote its own ending; say so rather than leaving it "running".
  const reaped = await repo.reapStaleRuns(ctx.db, LOCK_TTL_SECONDS);
  return { pruned: true, reaped };
}

/** Every schedulable task, keyed exactly as `job_schedules.task`. */
export const JOB_TASKS: Record<string, (ctx: AgentCtx) => Promise<unknown>> = {
  'jobs.market_quotes': (ctx) => marketDataAgent(ctx, { mode: 'quotes' }),
  'jobs.market_candles': (ctx) => marketDataAgent(ctx, { mode: 'candles' }),
  'jobs.history_backfill': (ctx) => marketDataAgent(ctx, { mode: 'backfill', max_requests: 60 }),
  'jobs.news': (ctx) => newsIntelligenceAgent(ctx, {}),
  'jobs.calendar': (ctx) => economicCalendarAgent(ctx, {}),
  'jobs.research_scan': (ctx) => researchScan(ctx, {}),
  'jobs.signal_scan': (ctx) => signalScanAgent(ctx, {}),
  'jobs.volatility_watch': volatilityWatch,
  'jobs.strategy_validation': async (ctx) => {
    const res = await strategyValidation(ctx);
    // the runs themselves go on the queue so no single invocation has to finish them all
    for (const runId of res.queued) {
      await ctx.env.JOBS.send({ kind: 'backtest', runId } satisfies JobMessage);
    }
    return res;
  },
  'jobs.paper_portfolio': (ctx) => markPaperPortfolio(ctx),
  'jobs.reports': async (ctx) => [
    await reportGenerationAgent(ctx, { kind: 'daily' }),
    await reportGenerationAgent(ctx, { kind: 'weekly' }),
  ],
  'jobs.system_health': (ctx) => systemHealthAgent(ctx, {}),
  'jobs.housekeeping': housekeeping,
};

interface AgentLike {
  ok?: boolean;
  errors?: string[];
}

/**
 * Reduce an agent's output (or a list of them) to a run status, the stored details and the first
 * error, so the System page's Error column says what went wrong without opening the details.
 */
function summarise(result: unknown): [string, Record<string, unknown>, string | null] {
  const items = Array.isArray(result) ? result : [result];
  const details: unknown[] = [];
  const errors: string[] = [];
  let status = 'ok';
  for (const r of items) {
    const a = r as AgentLike | null;
    if (a && typeof a === 'object' && 'ok' in a) {
      if (a.ok === false) status = 'failed';
      else if (a.errors?.length && status === 'ok') status = 'partial';
      errors.push(...(a.errors ?? []));
    }
    details.push(r);
  }
  return [status, { results: details }, errors.length ? errors.join('; ') : null];
}

/**
 * Claim every due job and put it on the queue. Each claim moves `next_run_at` forward in the same
 * statement, so two overlapping dispatches cannot enqueue the same job twice.
 */
export async function dispatchDueJobs(env: Env, now = Date.now()): Promise<string[]> {
  const ctx = agentCtx(env, now);
  const dispatched: string[] = [];
  for (const job of await repo.dueJobs(ctx.db)) {
    if (!(await repo.claimJob(ctx.db, job.name))) continue;
    await env.JOBS.send({
      kind: 'job',
      name: job.name,
      task: job.task,
      taskId: crypto.randomUUID(),
    } satisfies JobMessage);
    dispatched.push(job.name);
  }
  await repo.heartbeat(ctx.db, 'scheduler', 'ok', { dispatched });
  return dispatched;
}

/** Run one job under its lease, with full bookkeeping in `job_runs` and `job_schedules`. */
export async function runJob(
  env: Env,
  name: string,
  task: string,
  taskId: string,
  now = Date.now(),
): Promise<{ status: string }> {
  const ctx = agentCtx(env, now);
  setRateLimiter(fixedWindowLimiter(env));
  const fn = JOB_TASKS[task];
  if (!fn) {
    await repo.systemEvent(ctx.db, 'ERROR', 'scheduler', `unknown task ${task} for job ${name}`);
    return { status: 'failed' };
  }
  const paused = Boolean(await repo.getSetting<boolean>(ctx.db, 'analysis_paused', false));
  const schedules = await repo.jobSchedules(ctx.db);
  const schedule = schedules.find((j) => j.name === name);
  if (paused && schedule?.is_analysis) {
    const runId = await repo.startJobRun(ctx.db, name, taskId, 'running');
    await repo.finishJobRun(ctx.db, runId, 'skipped_paused', null, {});
    return { status: 'skipped_paused' };
  }
  const got = await repo.acquireJobLock(ctx.db, name, taskId, LOCK_TTL_SECONDS);
  if (!got) {
    const runId = await repo.startJobRun(ctx.db, name, taskId, 'running');
    await repo.finishJobRun(ctx.db, runId, 'skipped_overlap', null, {});
    return { status: 'skipped_overlap' };
  }
  const runId = await repo.startJobRun(ctx.db, name, taskId, 'running');
  let status = 'failed';
  let details: Record<string, unknown> = {};
  // `err` is what the run reports — an agent's own errors, or the exception. `thrown` is set only by
  // an exception, because that is the one worth an entry in the system log: an agent error such as a
  // missing API key would otherwise be written there every minute until the key is set.
  let err: string | null = null;
  let thrown: string | null = null;
  try {
    [status, details, err] = summarise(await fn(ctx));
  } catch (e) {
    // recorded, surfaced on the dashboard and via health alerts
    const stack = String((e as Error)?.stack ?? '').slice(-1500);
    thrown = redact(`${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}\n${stack}`);
    err = thrown;
    console.error(`job ${name} failed`, thrown);
  } finally {
    await repo.releaseJobLock(ctx.db, name, taskId);
  }
  await repo.finishJobRun(ctx.db, runId, status, err, details);
  if (thrown) await repo.systemEvent(ctx.db, 'ERROR', `job:${name}`, thrown.split('\n')[0]);
  return { status };
}

/** Manual trigger from the dashboard: same lock, same bookkeeping. */
export async function runNow(env: Env, name: string): Promise<{ status: string }> {
  const schedules = await repo.jobSchedules(env.DB);
  const job = schedules.find((j) => j.name === name);
  if (!job) return { status: 'unknown job' };
  await env.JOBS.send({
    kind: 'job',
    name,
    task: String(job.task),
    taskId: crypto.randomUUID(),
  } satisfies JobMessage);
  return { status: 'queued' };
}

/** Run one queued backtest (its own queue message so a long run cannot block the scheduler). */
export async function runBacktestJob(env: Env, runId: number, now = Date.now()): Promise<unknown> {
  const ctx = agentCtx(env, now);
  setRateLimiter(fixedWindowLimiter(env));
  return backtestingAgent(ctx, { run_id: runId });
}

/** Generate (and optionally send) a report on demand. */
export async function runReportJob(
  env: Env,
  kind: 'daily' | 'weekly',
  send: boolean,
  now = Date.now(),
): Promise<unknown> {
  const ctx = agentCtx(env, now);
  return reportGenerationAgent(ctx, { kind, force: true, send });
}

/**
 * Deliver (or retry) notification rows carried by an `email` queue message.
 *
 * The alert gate has already decided these may go out — the row exists, with the rendered bodies and
 * recipients. Only `queued` and `failed` rows are picked up, so a redelivered queue message cannot
 * send the same email twice. A failure is recorded and rethrown so the queue retries it.
 */
export async function runEmailJob(
  env: Env,
  notificationIds: number[],
  now = Date.now(),
): Promise<{ sent: number; failed: number }> {
  const ctx = agentCtx(env, now);
  const pending = await repo.deliverableNotifications(ctx.db, notificationIds);
  if (!pending.length) return { sent: 0, failed: 0 };
  let sender: EmailSender;
  try {
    sender = await emailSender(ctx);
  } catch (e) {
    if (!(e instanceof NotConfigured)) throw e;
    for (const r of pending) await repo.markNotificationFailed(ctx.db, Number(r.id), e.message);
    return { sent: 0, failed: pending.length };
  }
  let sent = 0;
  let failed = 0;
  let lastError: string | null = null;
  for (const r of pending) {
    const recipients = (r.recipients as string[]) ?? [];
    if (!recipients.length) {
      await repo.markNotificationFailed(ctx.db, Number(r.id), 'no recipients configured');
      failed += 1;
      continue;
    }
    try {
      await sender.send(recipients, String(r.subject), String(r.body_html), String(r.body_text));
      await repo.markNotificationSent(ctx.db, Number(r.id));
      sent += 1;
    } catch (e) {
      lastError = redact(`${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`);
      await repo.markNotificationFailed(ctx.db, Number(r.id), lastError);
      await repo.systemEvent(ctx.db, 'ERROR', 'email_queue', `email send failed: ${lastError}`, {
        notification_id: r.id,
      });
      failed += 1;
    }
  }
  if (failed && lastError) throw new Error(lastError); // let the queue retry the batch
  return { sent, failed };
}

/** Write a batch of log lines in one D1 round trip. */
export async function runLogJob(
  env: Env,
  events: Array<{ level: string; component: string; message: string; details?: unknown }>,
  now = Date.now(),
): Promise<{ written: number }> {
  const ctx = agentCtx(env, now);
  for (const e of events.slice(0, 200)) {
    await repo.systemEvent(
      ctx.db,
      e.level,
      e.component,
      e.message,
      (e.details ?? null) as Record<string, unknown> | null,
    );
  }
  return { written: Math.min(events.length, 200) };
}
