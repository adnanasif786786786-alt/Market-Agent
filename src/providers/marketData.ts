/**
 * Market-data adapters: Twelve Data, OANDA v20 (read-only GET endpoints), CSV import.
 *
 * Where to configure keys: secrets (`wrangler secret put`) or Admin → Data Providers, where they are
 * stored encrypted with AES-GCM.
 */

import { TransientError } from '../core/retry.js';
import { type Timeframe, parsePair, tfMinutes } from '../core/timeframes.js';
import {
  type CandleBatch,
  HttpClient,
  type HttpClientOptions,
  type MarketDataProvider,
  NotConfigured,
  type ProviderCapabilities,
  ProviderError,
  type ProviderQuote,
  type RawRow,
} from './base.js';

const pad = (n: number): string => String(n).padStart(2, '0');

/** `YYYY-MM-DD HH:MM:SS` in UTC, as Twelve Data expects. */
function tdStamp(d: Date): string {
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

// ------------------------------------------------------------------ Twelve Data

interface TdSeries {
  status?: string;
  code?: number;
  message?: string;
  values?: Array<Record<string, string>>;
}

/** https://twelvedata.com/docs — /time_series and /quote. Forex series carry no volume. */
export class TwelveDataProvider implements MarketDataProvider {
  readonly name = 'twelvedata';
  static readonly BASE = 'https://api.twelvedata.com';
  static readonly INTERVAL: Record<Timeframe, string> = {
    '1m': '1min',
    '5m': '5min',
    '15m': '15min',
    '30m': '30min',
    '1h': '1h',
    '4h': '4h',
    '1d': '1day',
    '1w': '1week',
  };

  readonly capabilities: ProviderCapabilities;
  private key: string;
  private http: HttpClient;

  constructor(apiKey: string | null, priceMode = 'unknown', options: HttpClientOptions = {}) {
    if (!apiKey) {
      throw new NotConfigured(
        'Twelve Data API key missing: set TWELVEDATA_API_KEY or add it under Admin → Data Providers',
      );
    }
    this.key = apiKey;
    this.http = new HttpClient(this.name, options);
    this.capabilities = {
      timeframes: Object.keys(TwelveDataProvider.INTERVAL),
      bid_ask: false,
      volume: 'none',
      price_mode: priceMode,
      max_candles_per_request: 5000,
      notes: [
        "Bid/ask are not provided; spread is shown as 'not provided' and backtests use configured spread assumptions.",
        'Real-time vs delayed depends on your Twelve Data plan — set TWELVEDATA_PRICE_MODE accordingly.',
        'History depth for intraday intervals depends on plan; missing ranges are reported, never filled.',
      ],
    };
  }

  private headers(): Record<string, string> {
    return { Authorization: `apikey ${this.key}` };
  }

  async getCandles(pair: string, timeframe: Timeframe, start: Date, end: Date): Promise<CandleBatch> {
    parsePair(pair);
    const rows: RawRow[] = [];
    let cursor = start;
    for (let page = 0; page < 200; page++) {
      // hard stop on pagination
      const data = await this.http.get<TdSeries>(`${TwelveDataProvider.BASE}/time_series`, {
        headers: this.headers(),
        params: {
          symbol: pair,
          interval: TwelveDataProvider.INTERVAL[timeframe],
          start_date: tdStamp(cursor),
          end_date: tdStamp(end),
          timezone: 'UTC',
          outputsize: 5000,
          order: 'asc',
        },
      });
      if (data.status === 'error') {
        const code = Number(data.code);
        if (code === 429) throw new TransientError('twelvedata: rate limited');
        if (code === 400 && String(data.message ?? '').includes('No data')) break;
        throw new ProviderError(`twelvedata: ${data.message ?? 'error'}`);
      }
      const values = data.values ?? [];
      if (!values.length) break;
      for (const v of values) {
        rows.push({
          ts: v.datetime,
          open: v.open,
          high: v.high,
          low: v.low,
          close: v.close,
          volume: null,
        });
      }
      const lastStr = values[values.length - 1].datetime;
      const last = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(lastStr) ? lastStr : `${lastStr.replace(' ', 'T')}Z`);
      if (values.length < 5000 || Number.isNaN(last) || last >= end.getTime()) break;
      cursor = new Date(last + tfMinutes(timeframe) * 60_000);
    }
    return {
      pair,
      timeframe,
      rows,
      provider: this.name,
      price_type: 'mid',
      source_tz: 'UTC',
      volume_type: 'none',
    };
  }

  async getQuotes(pairs: string[]): Promise<ProviderQuote[]> {
    const data = await this.http.get<Record<string, unknown>>(`${TwelveDataProvider.BASE}/quote`, {
      headers: this.headers(),
      params: { symbol: pairs.join(','), timezone: 'UTC' },
    });
    if (data && data.status === 'error') throw new ProviderError(`twelvedata: ${data.message}`);
    const items: Record<string, Record<string, unknown>> =
      pairs.length === 1 ? { [pairs[0]]: data } : (data as Record<string, Record<string, unknown>>);
    const out: ProviderQuote[] = [];
    for (const p of pairs) {
      const q = items[p];
      if (!q || typeof q !== 'object' || q.status === 'error' || q.close === null || q.close === undefined) continue;
      /*
       * Twelve Data sends two clocks on /quote, and only one of them is the tick:
       *   timestamp     — the OPEN of the current daily bar. For XAU/USD that is 20:00Z the
       *                   previous day, so reading it makes a live price look ~14 hours stale and
       *                   the pair is then reported no_data while the market is plainly open.
       *   last_quote_at — the moment the last price actually arrived.
       * Prefer the tick, fall back to the bar, and only then to our own clock.
       */
      const tickSeconds = Number(q.last_quote_at ?? q.timestamp);
      const ts = Number.isFinite(tickSeconds) && tickSeconds > 0
        ? new Date(tickSeconds * 1000).toISOString()
        : new Date().toISOString();
      out.push({
        pair: p,
        ts,
        provider: this.name,
        bid: null,
        ask: null,
        last: Number(q.close),
        price_mode: this.capabilities.price_mode,
      });
    }
    return out;
  }
}

// ------------------------------------------------------------------ OANDA v20 (GET only)

interface OandaCandles {
  candles?: Array<{
    time: string;
    complete?: boolean;
    volume?: number;
    mid?: { o: string; h: string; l: string; c: string };
  }>;
}

interface OandaPricing {
  prices?: Array<{
    instrument: string;
    time: string;
    bids?: Array<{ price: string }>;
    asks?: Array<{ price: string }>;
  }>;
}

/** OANDA v20 REST — instrument candles and account pricing. ONLY read (GET) endpoints are used. */
export class OandaProvider implements MarketDataProvider {
  readonly name = 'oanda';
  static readonly HOSTS: Record<string, string> = {
    practice: 'https://api-fxpractice.oanda.com',
    live: 'https://api-fxtrade.oanda.com',
  };
  static readonly GRAN: Record<Timeframe, string> = {
    '1m': 'M1',
    '5m': 'M5',
    '15m': 'M15',
    '30m': 'M30',
    '1h': 'H1',
    '4h': 'H4',
    '1d': 'D',
    '1w': 'W',
  };

  readonly capabilities: ProviderCapabilities;
  private token: string;
  private accountId: string | null;
  private base: string;
  private http: HttpClient;

  constructor(
    token: string | null,
    accountId: string | null,
    environment = 'practice',
    options: HttpClientOptions = {},
  ) {
    if (!token) {
      throw new NotConfigured(
        'OANDA token missing: set OANDA_API_TOKEN (and OANDA_ACCOUNT_ID for bid/ask quotes)',
      );
    }
    this.token = token;
    this.accountId = accountId;
    this.base = OandaProvider.HOSTS[environment] ?? OandaProvider.HOSTS.practice;
    this.http = new HttpClient(this.name, options);
    this.capabilities = {
      timeframes: Object.keys(OandaProvider.GRAN),
      bid_ask: Boolean(accountId),
      volume: 'tick',
      price_mode: 'realtime',
      max_candles_per_request: 5000,
      notes: [
        'Volume is tick volume (number of price updates), not traded volume.',
        'Daily candles are aligned to 17:00 New York by default.',
        'OANDA API tokens are not scope-limited; MarketMind only calls GET endpoints. A practice account is recommended.',
      ],
    };
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, 'Accept-Datetime-Format': 'RFC3339' };
  }

  async getCandles(pair: string, timeframe: Timeframe, start: Date, end: Date): Promise<CandleBatch> {
    const inst = parsePair(pair).symbol.replace('/', '_');
    const rows: RawRow[] = [];
    let cursor = start;
    for (let page = 0; page < 500; page++) {
      const data = await this.http.get<OandaCandles>(`${this.base}/v3/instruments/${inst}/candles`, {
        headers: this.headers(),
        params: {
          price: 'M',
          granularity: OandaProvider.GRAN[timeframe],
          from: `${cursor.toISOString().slice(0, 19)}Z`,
          count: 5000,
          includeFirst: 'true',
        },
      });
      const candles = data.candles ?? [];
      if (!candles.length) break;
      let lastTs: number | null = null;
      for (const c of candles) {
        const ts = Date.parse(c.time);
        if (Number.isNaN(ts)) continue;
        if (ts > end.getTime()) break;
        lastTs = ts;
        if (!c.complete) continue; // never store an in-progress bar
        const m = c.mid;
        if (!m) continue;
        rows.push({ ts, open: m.o, high: m.h, low: m.l, close: m.c, volume: c.volume ?? null });
      }
      if (lastTs === null || candles.length < 5000 || lastTs >= end.getTime()) break;
      cursor = new Date(lastTs + tfMinutes(timeframe) * 60_000);
    }
    return {
      pair,
      timeframe,
      rows,
      provider: this.name,
      price_type: 'mid',
      source_tz: 'UTC',
      volume_type: 'tick',
    };
  }

  async getQuotes(pairs: string[]): Promise<ProviderQuote[]> {
    if (!this.accountId) throw new NotConfigured('OANDA_ACCOUNT_ID is required for bid/ask pricing');
    const insts = pairs.map((p) => parsePair(p).symbol.replace('/', '_')).join(',');
    const data = await this.http.get<OandaPricing>(`${this.base}/v3/accounts/${this.accountId}/pricing`, {
      headers: this.headers(),
      params: { instruments: insts },
    });
    const out: ProviderQuote[] = [];
    for (const p of data.prices ?? []) {
      const bids = p.bids ?? [];
      const asks = p.asks ?? [];
      if (!bids.length || !asks.length) continue;
      out.push({
        pair: p.instrument.replace('_', '/'),
        ts: new Date(Date.parse(p.time)).toISOString(),
        provider: this.name,
        bid: Number(bids[0].price),
        ask: Number(asks[0].price),
        last: null,
        price_mode: 'realtime',
      });
    }
    return out;
  }
}

// ------------------------------------------------------------------ CSV import (historical backfill)

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function csvRows(text: string, sep: ',' | ';'): string[][] {
  return text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '')
    .map((l) => (sep === ',' ? splitCsvLine(l) : l.split(';')));
}

/**
 * Import real historical data exported from HistData.com, Dukascopy, or a generic CSV.
 *
 *  * histdata:  `20240102 000000;1.10427;1.10429;1.10421;1.10423;0` — EST without DST (UTC-5), per HistData docs
 *  * dukascopy: header `Gmt time,Open,High,Low,Close,Volume` with `01.01.2024 00:00:00.000` (UTC)
 *  * generic:   header `ts,open,high,low,close[,volume]` — ISO timestamps; naive values are treated as UTC
 */
export function parseHistoryCsv(
  content: string,
  fmt: string,
  pair: string,
  timeframe: Timeframe,
): CandleBatch {
  parsePair(pair);
  if (fmt === 'histdata') {
    const rows: RawRow[] = [];
    for (const f of csvRows(content, ';')) {
      if (f.length < 5) continue;
      const m = /^(\d{4})(\d{2})(\d{2})\s+(\d{2})(\d{2})(\d{2})$/.exec(f[0].trim());
      if (!m) continue;
      rows.push({
        ts: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`,
        open: f[1],
        high: f[2],
        low: f[3],
        close: f[4],
        volume: f[5] ?? null,
      });
    }
    return {
      pair,
      timeframe,
      rows,
      provider: 'csv:histdata',
      price_type: 'bid',
      source_tz: 'Etc/GMT+5',
      volume_type: 'tick',
    };
  }
  const all = csvRows(content, ',');
  if (!all.length) throw new ProviderError('CSV is empty');
  const header = all[0].map((c) => c.trim().toLowerCase());
  const body = all.slice(1);
  const index = (name: string): number => header.indexOf(name);
  if (fmt === 'dukascopy') {
    const t = index('gmt time');
    if (t < 0) throw new ProviderError("Dukascopy export must use 'Gmt time' (export in GMT, not local time)");
    const o = index('open');
    const h = index('high');
    const l = index('low');
    const c = index('close');
    const v = index('volume');
    const rows: RawRow[] = [];
    for (const f of body) {
      const m = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(f[t]?.trim() ?? '');
      if (!m) continue;
      rows.push({
        ts: `${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}.${(m[7] ?? '0').padEnd(3, '0')}Z`,
        open: f[o],
        high: f[h],
        low: f[l],
        close: f[c],
        volume: v >= 0 ? f[v] : null,
      });
    }
    return {
      pair,
      timeframe,
      rows,
      provider: 'csv:dukascopy',
      price_type: 'bid',
      source_tz: 'UTC',
      volume_type: 'tick',
    };
  }
  if (fmt === 'generic') {
    const missing = ['ts', 'open', 'high', 'low', 'close'].filter((k) => index(k) < 0);
    if (missing.length) throw new ProviderError(`CSV missing columns: ${JSON.stringify(missing)}`);
    const t = index('ts');
    const o = index('open');
    const h = index('high');
    const l = index('low');
    const c = index('close');
    const v = index('volume');
    const rows: RawRow[] = body
      .filter((f) => f[t]?.trim())
      .map((f) => ({
        ts: f[t].trim(),
        open: f[o],
        high: f[h],
        low: f[l],
        close: f[c],
        volume: v >= 0 ? f[v] : null,
      }));
    return {
      pair,
      timeframe,
      rows,
      provider: 'csv:generic',
      price_type: 'mid',
      source_tz: 'UTC',
      volume_type: 'unknown',
    };
  }
  throw new ProviderError(`unknown CSV format '${fmt}'`);
}
