/**
 * Provider interfaces and the shared HTTP helper (Workers `fetch`).
 *
 * RESEARCH-ONLY: market-data providers expose read methods only (candles, quotes). There is
 * deliberately no order, trade or position method anywhere in this package.
 */

import { redact } from '../lib/crypto.js';
import type { Candles } from '../lib/series.js';
import { TransientError, retryCall } from '../core/retry.js';
import type { Timeframe } from '../core/timeframes.js';

export const USER_AGENT = 'MarketMindAI/1.0 (+research-only)';

/** Non-retryable provider error (bad key, unsupported request, malformed response). */
export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Raised when a required credential is missing. The message says exactly what to set. */
export class NotConfigured extends ProviderError {
  constructor(message: string) {
    super(message);
    this.name = 'NotConfigured';
  }
}

export interface ProviderCapabilities {
  timeframes: string[];
  bid_ask: boolean;
  /** none | tick | real */
  volume: string;
  /** realtime | delayed | unknown */
  price_mode: string;
  delay_minutes?: number | null;
  max_candles_per_request?: number;
  notes: string[];
}

export function supportsTimeframe(caps: ProviderCapabilities, tf: Timeframe): boolean {
  return caps.timeframes.includes(tf);
}

/** Candles plus the provenance the data-quality layer records with them. */
export interface CandleBatch {
  pair: string;
  timeframe: Timeframe;
  /** Raw rows: `ts` may be an ISO string or epoch millis; naive values are read in `source_tz`. */
  rows: RawRow[];
  provider: string;
  /** mid | bid | ask */
  price_type: string;
  source_tz: string;
  volume_type: string;
}

export interface RawRow {
  ts: string | number;
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
  volume?: number | string | null;
}

export interface ProviderQuote {
  pair: string;
  ts: string;
  provider: string;
  bid: number | null;
  ask: number | null;
  last: number | null;
  price_mode: string;
}

export function quoteMid(q: ProviderQuote): number | null {
  if (q.bid !== null && q.ask !== null) return (q.bid + q.ask) / 2;
  return q.last;
}

export interface MarketDataProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;
  getCandles(pair: string, timeframe: Timeframe, start: Date, end: Date): Promise<CandleBatch>;
  getQuotes(pairs: string[]): Promise<ProviderQuote[]>;
}

/** Called with the provider name before each request; may wait or throw TransientError. */
export type RateLimiter = (provider: string) => Promise<void>;

export interface HttpClientOptions {
  limiter?: RateLimiter | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpClient {
  readonly provider: string;
  private limiter: RateLimiter | null;
  private timeoutMs: number;
  private fetchImpl: typeof fetch;

  constructor(provider: string, options: HttpClientOptions = {}) {
    this.provider = provider;
    this.limiter = options.limiter ?? null;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    // Bound on purpose: workerd's global fetch rejects a call whose `this` is anything but the
    // global scope ("Illegal invocation"), which is what calling it as `this.fetchImpl(...)` does.
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
  }

  async get<T = unknown>(
    url: string,
    opts: { params?: Record<string, string | number | undefined>; headers?: Record<string, string> } = {},
  ): Promise<T> {
    return retryCall(() => this.once<T>('GET', url, opts, false), { retries: 3, base: 2.0 });
  }

  async getText(
    url: string,
    opts: { params?: Record<string, string | number | undefined>; headers?: Record<string, string> } = {},
  ): Promise<string> {
    return retryCall(() => this.once<string>('GET', url, opts, true), { retries: 3, base: 2.0 });
  }

  async post<T = unknown>(
    url: string,
    opts: {
      json?: unknown;
      form?: Record<string, string>;
      headers?: Record<string, string>;
    } = {},
  ): Promise<T> {
    return retryCall(() => this.once<T>('POST', url, opts, false), { retries: 2, base: 2.0 });
  }

  private async once<T>(
    method: string,
    url: string,
    opts: {
      params?: Record<string, string | number | undefined>;
      headers?: Record<string, string>;
      json?: unknown;
      form?: Record<string, string>;
    },
    asText: boolean,
  ): Promise<T> {
    if (this.limiter) await this.limiter(this.provider);
    const target = new URL(url);
    for (const [k, v] of Object.entries(opts.params ?? {})) {
      if (v !== undefined && v !== null) target.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { 'User-Agent': USER_AGENT, ...(opts.headers ?? {}) };
    let body: string | undefined;
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers['Content-Type'] = 'application/json';
    } else if (opts.form) {
      body = new URLSearchParams(opts.form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const controller = new AbortController();
    const timeout = method === 'POST' ? Math.max(this.timeoutMs, 60_000) : this.timeoutMs;
    const timer = setTimeout(() => controller.abort(), timeout);
    let r: Response;
    try {
      // `body` is only set for POST: workerd rejects a GET whose init carries a body key at all.
      const init: RequestInit = { method, headers, signal: controller.signal };
      if (body !== undefined) init.body = body;
      r = await this.fetchImpl(target.toString(), init);
    } catch (e) {
      const name = (e as Error)?.name ?? 'Error';
      // The message is redacted: a provider URL can carry an API key in its query string.
      const detail = redact((e as Error)?.message ?? String(e));
      throw new TransientError(`${this.provider}: network error ${name}: ${detail}`);
    } finally {
      clearTimeout(timer);
    }
    return this.check<T>(r, asText);
  }

  private async check<T>(r: Response, asText: boolean): Promise<T> {
    if (r.status === 429) {
      const ra = r.headers.get('Retry-After');
      const after = ra && /^\d+$/.test(ra.trim()) ? Number(ra.trim()) : null;
      throw new TransientError(`${this.provider}: rate limited (429)`, after);
    }
    if (r.status >= 500) throw new TransientError(`${this.provider}: server error ${r.status}`);
    if (r.status === 401 || r.status === 403) {
      throw new ProviderError(`${this.provider}: authentication failed (${r.status}) — check the API key`);
    }
    if (r.status >= 400) {
      const text = await r.text().catch(() => '');
      throw new ProviderError(redact(`${this.provider}: HTTP ${r.status}: ${text.slice(0, 300)}`));
    }
    if (asText) return (await r.text()) as unknown as T;
    const text = await r.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ProviderError(`${this.provider}: non-JSON response`);
    }
  }
}

/** Candles helper for providers that build rows one at a time. */
export function rowsToCandles(rows: RawRow[]): Candles {
  const out: Candles = { ts: [], open: [], high: [], low: [], close: [], volume: [] };
  for (const r of rows) {
    const t = typeof r.ts === 'number' ? r.ts : Date.parse(String(r.ts));
    if (Number.isNaN(t)) continue;
    out.ts.push(t);
    out.open.push(Number(r.open));
    out.high.push(Number(r.high));
    out.low.push(Number(r.low));
    out.close.push(Number(r.close));
    out.volume.push(r.volume === null || r.volume === undefined || r.volume === '' ? Number.NaN : Number(r.volume));
  }
  return out;
}
