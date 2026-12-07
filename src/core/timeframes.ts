/** Timeframe definitions and currency-pair helpers. */

export const TIMEFRAMES = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];

const MINUTES: Record<Timeframe, number> = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '30m': 30,
  '1h': 60,
  '4h': 240,
  '1d': 1440,
  '1w': 10080,
};

const ALIASES: Record<string, Timeframe> = {
  '1min': '1m',
  '5min': '5m',
  '15min': '15m',
  '30min': '30m',
  '60m': '1h',
  '1hour': '1h',
  '240m': '4h',
  d: '1d',
  daily: '1d',
  '1day': '1d',
  w: '1w',
  weekly: '1w',
  '1week': '1w',
  m1: '1m',
  m5: '5m',
  m15: '15m',
  m30: '30m',
  h1: '1h',
  h4: '4h',
  d1: '1d',
  w1: '1w',
};

export function tfMinutes(tf: Timeframe): number {
  return MINUTES[tf];
}

export function tfSeconds(tf: Timeframe): number {
  return MINUTES[tf] * 60;
}

export function tfMillis(tf: Timeframe): number {
  return MINUTES[tf] * 60_000;
}

export function isIntraday(tf: Timeframe): boolean {
  return MINUTES[tf] < 1440;
}

export class ValueError extends Error {}

export function parseTimeframe(value: string): Timeframe {
  const v = String(value ?? '').trim().toLowerCase();
  if ((TIMEFRAMES as readonly string[]).includes(v)) return v as Timeframe;
  const alias = ALIASES[v];
  if (alias) return alias;
  throw new ValueError(`Unknown timeframe: ${JSON.stringify(value)}`);
}

export function isTimeframe(v: unknown): v is Timeframe {
  return typeof v === 'string' && (TIMEFRAMES as readonly string[]).includes(v);
}

/** Approximate bars per year for annualisation (FX trades ~5 days x 24h, 52 weeks). */
export const BARS_PER_YEAR: Record<Timeframe, number> = {
  '1m': (52 * 5 * 1440) / 1,
  '5m': (52 * 5 * 1440) / 5,
  '15m': (52 * 5 * 1440) / 15,
  '30m': (52 * 5 * 1440) / 30,
  '1h': (52 * 5 * 1440) / 60,
  '4h': (52 * 5 * 1440) / 240,
  '1d': 260,
  '1w': 52,
};

export interface Pair {
  base: string;
  quote: string;
  symbol: string;
}

export function parsePair(symbol: string): Pair {
  const s = String(symbol ?? '').trim().toUpperCase().replace(/[_-]/g, '/');
  const normalised = !s.includes('/') && s.length === 6 ? `${s.slice(0, 3)}/${s.slice(3)}` : s;
  const [base, quote] = normalised.split('/');
  const ok = (x: string | undefined): x is string => !!x && x.length === 3 && /^[A-Z]{3}$/.test(x);
  if (!ok(base) || !ok(quote)) throw new ValueError(`Invalid currency pair: ${JSON.stringify(symbol)}`);
  return { base, quote, symbol: `${base}/${quote}` };
}

/**
 * Instruments that are not currency pairs but are quoted like them.
 *
 * Gold and silver are priced in dollars, not in the fourth decimal, so a "pip" has to mean what the
 * market means by it or every stop, target and spread figure the system prints would be wrong by
 * orders of magnitude. The conventions here are the common broker ones: ten cents a pip on gold
 * (XAU/USD 2 650.40 → 2 650.50 is one pip) and one cent on silver.
 */
export const METALS: Record<string, { pip: number; digits: number }> = {
  'XAU/USD': { pip: 0.1, digits: 2 },
  'XAG/USD': { pip: 0.01, digits: 3 },
};

export function pipSize(symbol: string): number {
  const p = parsePair(symbol);
  const metal = METALS[p.symbol];
  if (metal) return metal.pip;
  return p.quote === 'JPY' ? 0.01 : 0.0001;
}

export function priceDigits(symbol: string): number {
  const metal = METALS[parsePair(symbol).symbol];
  if (metal) return metal.digits;
  return pipSize(symbol) === 0.01 ? 3 : 5;
}

export const DEFAULT_PAIRS = [
  // Gold first: it is the instrument this deployment watches most closely.
  'XAU/USD',
  'EUR/USD',
  'GBP/USD',
  'USD/JPY',
  'USD/CHF',
  'USD/CAD',
  'AUD/USD',
  'NZD/USD',
  'EUR/GBP',
  'EUR/JPY',
  'GBP/JPY',
  'GBP/CHF',
  'AUD/JPY',
  'EUR/AUD',
  'GBP/AUD',
];

/** Higher timeframe used by multi-timeframe rules, mirroring the original _HIGHER map. */
export const HIGHER_TF: Partial<Record<Timeframe, Timeframe>> = {
  '1m': '15m',
  '5m': '1h',
  '15m': '1h',
  '30m': '4h',
  '1h': '4h',
  '4h': '1d',
  '1d': '1w',
};
