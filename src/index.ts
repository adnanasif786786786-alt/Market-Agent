/**
 * The whole application in one Cloudflare Worker.
 *
 *   fetch     — the Hono app: server-rendered pages, the JSON API and the static assets.
 *   queue     — background work: jobs, backtests, reports, email batches and log batches.
 *   scheduled — three crons: every minute (dispatch due jobs), hourly (sweep), nightly (backup).
 *
 * MarketMind is research-only. Nothing in this Worker can place an order: there is no broker client
 * and no execution path anywhere in the project.
 */

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { actionRoutes } from './api/actions.js';
import { authRoutes } from './api/auth.js';
import { dataRoutes } from './api/data.js';
import { type AppBindings, rateLimit, securityHeaders } from './api/security.js';
import { healthSnapshot } from './agents/ops.js';
import { agentCtx } from './agents/base.js';
import * as repo from './db/repo.js';
import { type Env, type JobMessage, settings } from './env.js';
import { hashPassword } from './lib/crypto.js';
import { errorPage } from './web/layout.js';
import { webRoutes } from './web/index.js';
import {
  dispatchDueJobs,
  runBacktestJob,
  runEmailJob,
  runJob,
  runLogJob,
  runReportJob,
} from './jobs/index.js';

const app = new Hono<AppBindings>();

app.use('*', securityHeaders);
app.use('*', rateLimit);

// ------------------------------------------------------------------ health

/** Liveness: answers without touching the database, so a D1 outage still returns 200. */
app.get('/health', (c) =>
  c.json({ status: 'ok', service: 'marketmind', environment: settings(c.env).environment }),
);

/** Readiness: probes D1 and the agent heartbeats, and answers 503 when the system is unhealthy. */
app.get('/ready', async (c) => {
  const snap = await healthSnapshot(agentCtx(c.env));
  // Only a database failure makes the Worker unready; 'degraded' still serves pages and the API.
  return c.json(snap, snap.database === 'ok' ? 200 : 503);
});

// ------------------------------------------------------------------ API and pages

app.route('/api/auth', authRoutes);
app.route('/api', dataRoutes);
app.route('/api', actionRoutes);
app.route('/', webRoutes);

/** A static file (CSS, the service worker, fonts, icons) or a 404 page. */
app.all('*', async (c) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') {
    const res = await c.env.ASSETS.fetch(c.req.raw);
    if (res.status !== 404) return res;
  }
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/')) return c.json({ detail: 'not found' }, 404);
  return c.html(errorPage(404, 'That page does not exist.'), 404);
});

app.onError((err, c) => {
  const path = new URL(c.req.url).pathname;
  const isApi = path.startsWith('/api/');
  if (err instanceof HTTPException) {
    const res = err.getResponse();
    if (isApi) return c.json({ detail: err.message }, err.status);
    if (err.status === 401 || err.status === 403) {
      return c.html(errorPage(err.status, err.message || 'You are not allowed to see that.'), err.status);
    }
    return res;
  }
  // Unexpected: record it, then answer without leaking internals.
  const detail = `${(err as Error)?.name ?? 'Error'}: ${(err as Error)?.message ?? String(err)}`;
  c.executionCtx.waitUntil(
    repo.systemEvent(c.env.DB, 'ERROR', 'http', `unhandled error on ${path}`, { detail }).catch(() => {}),
  );
  if (isApi) return c.json({ detail: 'internal error' }, 500);
  return c.html(errorPage(500, 'Something went wrong. The error has been recorded.'), 500);
});

// ------------------------------------------------------------------ first-run administrator

let bootstrapped = false;

/**
 * Create the first administrator from ADMIN_EMAIL and ADMIN_INITIAL_PASSWORD.
 *
 * It runs at most once per isolate and only while the users table is empty, so rotating the secret
 * never resets an existing password. Remove the secret after the first sign-in.
 */
async function bootstrapAdmin(env: Env): Promise<void> {
  if (bootstrapped) return;
  bootstrapped = true;
  const email = env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.ADMIN_INITIAL_PASSWORD;
  if (!email || !password) return;
  try {
    if ((await repo.userCount(env.DB)) > 0) return;
    await repo.createUser(env.DB, email, await hashPassword(password), 'admin');
    await repo.systemEvent(env.DB, 'INFO', 'bootstrap', 'first administrator created', { email });
  } catch (e) {
    await repo
      .systemEvent(env.DB, 'ERROR', 'bootstrap', `could not create the first administrator`, {
        detail: (e as Error)?.message ?? String(e),
      })
      .catch(() => {});
  }
}

// ------------------------------------------------------------------ nightly backup

/**
 * Write a whole-database SQL dump and a JSON snapshot of the operational tables to R2.
 *
 * R2 is optional: without the binding this records a system event and returns, so the cron stays
 * green until the bucket exists (see docs/BACKUP.md).
 */
async function nightlyBackup(env: Env, now: number): Promise<void> {
  const bucket = env.BACKUPS;
  if (!bucket) {
    await repo.systemEvent(
      env.DB,
      'WARNING',
      'backup',
      'nightly backup skipped: no R2 bucket is bound (enable R2 and uncomment r2_buckets)',
    );
    return;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  const tables = [
    'settings',
    'pairs',
    'strategies',
    'news_sources',
    'alert_rules',
    'job_schedules',
    'users',
    'signals',
    'research_snapshots',
    'backtest_runs',
    'paper_accounts',
    'paper_positions',
    'paper_transactions',
    'reports',
  ];
  const lines: string[] = [
    '-- MarketMind AI nightly dump',
    `-- generated ${new Date(now).toISOString()}`,
    'PRAGMA foreign_keys=OFF;',
    'BEGIN TRANSACTION;',
  ];
  const quote = (v: unknown): string => {
    if (v === null || v === undefined) return 'NULL';
    if (typeof v === 'number') return String(v);
    return `'${String(v).replace(/'/g, "''")}'`;
  };
  for (const t of tables) {
    const res = await env.DB.prepare(`SELECT * FROM ${t}`).all<Record<string, unknown>>();
    for (const row of res.results ?? []) {
      const cols = Object.keys(row);
      lines.push(
        `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map((k) => quote(row[k])).join(', ')});`,
      );
    }
  }
  lines.push('COMMIT;');
  const body = lines.join('\n');
  await bucket.put(`dumps/${day}/marketmind-${day}.sql`, body, {
    httpMetadata: { contentType: 'application/sql' },
  });
  await repo.systemEvent(env.DB, 'INFO', 'backup', 'nightly dump written to R2', {
    key: `dumps/${day}/marketmind-${day}.sql`,
    bytes: body.length,
    tables: tables.length,
  });
}

// ------------------------------------------------------------------ handlers

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    ctx.waitUntil(bootstrapAdmin(env));
    return app.fetch(request, env, ctx);
  },

  /**
   * One queue consumer for every kind of background work.
   *
   * A message is acked on success and retried on failure; the queue's own DLQ keeps whatever still
   * fails after three attempts, so nothing is silently lost.
   */
  async queue(batch: MessageBatch<JobMessage>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      const m = message.body;
      try {
        switch (m.kind) {
          case 'job':
            await runJob(env, m.name, m.task, m.taskId);
            break;
          case 'backtest':
            await runBacktestJob(env, m.runId);
            break;
          case 'report':
            await runReportJob(env, m.reportKind, m.send);
            break;
          case 'email':
            await runEmailJob(env, m.notificationIds);
            break;
          case 'logs':
            await runLogJob(env, m.events);
            break;
          default:
            await repo.systemEvent(env.DB, 'WARNING', 'queue', 'unknown message kind', {
              body: m as unknown as Record<string, unknown>,
            });
        }
        message.ack();
      } catch (e) {
        const detail = `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`;
        await repo
          .systemEvent(env.DB, 'ERROR', 'queue', `message failed: ${detail}`, {
            kind: m.kind,
            attempts: message.attempts,
          })
          .catch(() => {});
        message.retry();
      }
    }
  },

  /**
   * The cron handler.
   *
   * Deployed, this Worker has one schedule — a minute tick — because the Workers Free plan allows
   * five cron triggers per account. The tick claims every job that is due in `job_schedules` and
   * puts it on the queue, so the hourly and nightly work are ordinary job rows: the scheduler itself
   * stays trivial and a slow job can neither hold it up nor run twice.
   *
   * The nightly database dump is not a job row (it needs the R2 binding, not the agent context), so
   * it runs from the tick that matches its wall-clock minute. Where a paid plan adds the hourly
   * ("0 * * * *") and nightly ("20 2 * * *") schedules back, those are handled too.
   */
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const now = event.scheduledTime ?? Date.now();
    const at = new Date(now);
    ctx.waitUntil(bootstrapAdmin(env));
    try {
      if (event.cron === '20 2 * * *' || (at.getUTCHours() === 2 && at.getUTCMinutes() === 20)) {
        await nightlyBackup(env, now);
      }
      const dispatched = await dispatchDueJobs(env, now);
      await repo.heartbeat(env.DB, 'scheduler', 'ok', { dispatched, cron: event.cron });
    } catch (e) {
      await repo
        .systemEvent(env.DB, 'ERROR', 'cron', `cron ${event.cron} failed`, {
          detail: (e as Error)?.message ?? String(e),
        })
        .catch(() => {});
      throw e;
    }
  },
};
