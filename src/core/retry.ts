/** Retry with exponential backoff + jitter, and a simple circuit breaker. */

export class TransientError extends Error {
  /** Seconds, when the provider supplied a Retry-After. */
  retryAfter: number | null;
  constructor(message: string, retryAfter: number | null = null) {
    super(message);
    this.name = 'TransientError';
    this.retryAfter = retryAfter;
  }
}

export class CircuitOpen extends Error {
  constructor(message = 'provider temporarily disabled after repeated failures') {
    super(message);
    this.name = 'CircuitOpen';
  }
}

export const sleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, seconds) * 1000));

export interface RetryOptions {
  retries?: number;
  base?: number;
  cap?: number;
  sleepFn?: (seconds: number) => Promise<void>;
  random?: () => number;
}

export async function retryCall<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 4;
  const base = options.base ?? 1.0;
  const cap = options.cap ?? 60.0;
  const nap = options.sleepFn ?? sleep;
  const rand = options.random ?? Math.random;
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof TransientError)) throw err;
      attempt += 1;
      if (attempt > retries) throw err;
      const delay =
        err.retryAfter && err.retryAfter > 0
          ? err.retryAfter
          : Math.min(cap, base * 2 ** (attempt - 1)) * (0.5 + rand() / 2);
      await nap(delay);
    }
  }
}

export type CircuitState = 'closed' | 'half_open' | 'open';

export class CircuitBreaker {
  failures = 0;
  openedAt: number | null = null;

  constructor(
    public failureThreshold = 3,
    /** Seconds before an open circuit is retried. */
    public resetAfter = 300,
    private clock: () => number = () => Date.now() / 1000,
  ) {}

  get state(): CircuitState {
    if (this.openedAt === null) return 'closed';
    return this.clock() - this.openedAt >= this.resetAfter ? 'half_open' : 'open';
  }

  async call<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'open') throw new CircuitOpen();
    let out: T;
    try {
      out = await fn();
    } catch (err) {
      this.failures += 1;
      if (this.failures >= this.failureThreshold) this.openedAt = this.clock();
      throw err;
    }
    this.failures = 0;
    this.openedAt = null;
    return out;
  }
}
