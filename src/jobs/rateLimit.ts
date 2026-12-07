/**
 * Provider rate limiting with fixed-window counters.
 *
 * Redis is not available in a Worker. The counters live in the isolate, which is enough because
 * `job_locks` already guarantees that only one run of a given job is in flight at a time: the
 * requests a provider sees from one job all come from the same invocation. If a second isolate does
 * run concurrently, the limiter errs on the side of letting the request through and the provider's
 * own 429 is handled by `HttpClient` (TransientError + backoff).
 */

import { TransientError } from '../core/retry.js';
import type { Env } from '../env.js';
import type { RateLimiter } from '../providers/base.js';

export const DEFAULT_LIMITS: Record<string, number> = {
  twelvedata: 8,
  oanda: 100,
  rss: 60,
  tradingeconomics: 30,
  fmp: 30,
  gmail_api: 60,
  ollama: 60,
  openai_compatible: 60,
  anthropic: 30,
};

export function limits(env: Env): Record<string, number> {
  const out = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(out)) {
    const v = env[`${k.toUpperCase()}_REQUESTS_PER_MINUTE`];
    const n = Number.parseInt(String(v ?? ''), 10);
    if (Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

const counters = new Map<string, number>();

/** A limiter that counts requests per provider per wall-clock minute. */
export function fixedWindowLimiter(env: Env): RateLimiter {
  const lim = limits(env);
  return async (provider: string): Promise<void> => {
    const cap = lim[provider] ?? 60;
    const window = Math.trunc(Date.now() / 60_000);
    const key = `${provider}:${window}`;
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    // keep the map small: only the current and previous windows matter
    for (const k of counters.keys()) {
      const w = Number(k.slice(k.lastIndexOf(':') + 1));
      if (w < window - 1) counters.delete(k);
    }
    if (n > cap) {
      throw new TransientError(`${provider}: local rate limit (${cap}/min) reached`, 30);
    }
  };
}
