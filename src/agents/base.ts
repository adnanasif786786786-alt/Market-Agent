/**
 * Agent base: typed input/output + heartbeat + structured logging.
 *
 * A Worker has no thread-local transaction, so every agent is handed an `AgentCtx` carrying the
 * environment (and therefore the D1 binding). D1 has no interactive transactions either; related
 * writes are grouped with `db.batch()` where atomicity matters.
 */

import type { Env } from '../env.js';
import { type Settings, settings } from '../env.js';
import * as repo from '../db/repo.js';

export interface AgentCtx {
  env: Env;
  db: D1Database;
  settings: Settings;
  /** Fixed clock for the whole run, so every row of one run agrees on "now". */
  now: number;
}

export function agentCtx(env: Env, now = Date.now()): AgentCtx {
  return { env, db: env.DB, settings: settings(env), now };
}

export interface AgentOutput {
  agent: string;
  ok: boolean;
  warnings: string[];
  errors: string[];
  duration_ms: number;
}

export function agentOutput<T extends object>(agent: string, extra: T): AgentOutput & T {
  return { agent, ok: true, warnings: [], errors: [], duration_ms: 0, ...extra };
}

/** Run one agent body, record the heartbeat and stamp the duration. */
export async function runAgent<O extends AgentOutput>(
  ctx: AgentCtx,
  name: string,
  body: () => Promise<O>,
): Promise<O> {
  const t0 = Date.now();
  let out: O;
  try {
    out = await body();
  } catch (e) {
    const err = `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? String(e)}`;
    await repo.heartbeat(ctx.db, name, 'error', { errors: [err] }).catch(() => undefined);
    await repo.systemEvent(ctx.db, 'ERROR', name, err).catch(() => undefined);
    throw e;
  }
  out.duration_ms = Date.now() - t0;
  const status = out.ok && !out.errors.length ? 'ok' : out.ok ? 'degraded' : 'error';
  await repo.heartbeat(ctx.db, name, status, {
    warnings: out.warnings.slice(0, 10),
    errors: out.errors.slice(0, 10),
    duration_ms: out.duration_ms,
  });
  return out;
}

export const uniqueStrings = (xs: string[]): string[] => [...new Set(xs)];
