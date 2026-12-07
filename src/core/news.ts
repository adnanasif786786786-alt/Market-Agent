/**
 * News normalisation, deduplication, currency tagging, classification and cautious interpretation.
 *
 * Interpretation is a transparent keyword model, not a forecast: it labels the *conventional*
 * reading of a headline (e.g. "rate hike" is conventionally supportive of that currency) with LOW
 * confidence by default and always attaches an uncertainty statement.
 */

import { sha256Hex } from '../lib/crypto.js';
import { MINUTE } from '../lib/time.js';

export const CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD'] as const;
export type Currency = (typeof CURRENCIES)[number];

export const CURRENCY_KEYWORDS: Record<Currency, string[]> = {
  USD: [
    'federal reserve',
    'the fed',
    'fed ',
    'fomc',
    'powell',
    'u.s.',
    'united states',
    'us cpi',
    'nonfarm',
    'non-farm',
    'payrolls',
    'bureau of labor statistics',
    'bls',
    'treasury',
    'dollar',
    'federal funds',
    'us gdp',
    'jobless claims',
    'pce',
  ],
  EUR: [
    'european central bank',
    'ecb',
    'eurozone',
    'euro area',
    'euro zone',
    'lagarde',
    'eurostat',
    'euro ',
    'germany',
    'german',
    'france',
    'bund',
  ],
  GBP: [
    'bank of england',
    'boe',
    'office for national statistics',
    'ons',
    'united kingdom',
    ' uk ',
    'uk ',
    'britain',
    'british',
    'sterling',
    'pound',
    'bailey',
    'mpc',
  ],
  JPY: ['bank of japan', 'boj', 'japan', 'japanese', 'yen', 'ueda', 'tokyo cpi'],
  CHF: ['swiss national bank', 'snb', 'switzerland', 'swiss', 'franc'],
  CAD: ['bank of canada', 'boc', 'canada', 'canadian', 'loonie', 'macklem'],
  AUD: ['reserve bank of australia', 'rba', 'australia', 'australian', 'aussie', 'bullock'],
  NZD: ['reserve bank of new zealand', 'rbnz', 'new zealand', 'kiwi', 'orr'],
};

export const CATEGORIES: Record<string, string[]> = {
  monetary_policy: [
    'interest rate',
    'rate decision',
    'policy rate',
    'bank rate',
    'monetary policy',
    'rate hike',
    'rate cut',
    'raises rates',
    'cuts rates',
    'holds rates',
    'basis point',
    'quantitative',
    'balance sheet',
    'fomc',
    'mpc',
    'governing council',
    'minutes',
  ],
  inflation: ['inflation', 'cpi', 'consumer price', 'producer price', 'ppi', 'pce', 'hicp', 'prices'],
  employment: [
    'employment',
    'unemployment',
    'payroll',
    'jobs',
    'labour market',
    'labor market',
    'jobless',
    'wages',
    'earnings',
  ],
  growth: ['gdp', 'gross domestic product', 'growth', 'recession', 'pmi', 'retail sales', 'industrial production', 'output'],
  trade: ['trade balance', 'exports', 'imports', 'tariff', 'current account'],
  fiscal: ['budget', 'fiscal', 'deficit', 'debt', 'spending'],
  financial_stability: ['financial stability', 'bank failure', 'stress test', 'liquidity'],
};

export const HAWKISH = [
  'rate hike',
  'raises rates',
  'raised rates',
  'raise rates',
  'hikes',
  'tighten',
  'tightening',
  'higher than expected',
  'above expectations',
  'beats expectations',
  'stronger than expected',
  'accelerat',
  'hot inflation',
  'hawkish',
  'inflation rises',
  'inflation rose',
  'unemployment falls',
  'unemployment fell',
  'robust',
  'surge',
];

export const DOVISH = [
  'rate cut',
  'cuts rates',
  'cut rates',
  'lowers rates',
  'lowered',
  'eases',
  'easing',
  'lower than expected',
  'below expectations',
  'misses expectations',
  'weaker than expected',
  'slowdown',
  'contraction',
  'dovish',
  'inflation falls',
  'inflation fell',
  'unemployment rises',
  'unemployment rose',
  'recession',
  'stimulus',
];

export const RUMOR = [
  'sources say',
  'according to sources',
  'people familiar',
  'reportedly',
  'rumor',
  'rumour',
  'unconfirmed',
  'speculation',
  'could consider',
  'is said to',
  'considering',
];

export const OPINION = [
  'speech',
  'remarks',
  'interview',
  'says',
  'said',
  'testimony',
  'op-ed',
  'opinion',
  'comments',
  'blog',
  'panel',
];

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'cmpid',
  'ref',
  'rss',
  'src',
]);

export type Nature = 'confirmed_announcement' | 'speech_or_opinion' | 'rumor' | 'report' | 'unknown';

export interface Interpretation {
  bias: number;
  reading: string;
}

export interface NewsItem {
  headline: string;
  publisher: string;
  url: string;
  published_at: string | null;
  summary: string;
  source_type: 'official' | 'licensed' | 'other';
  source_currencies: string[];
  // derived
  fingerprint: string;
  title_key: string;
  currencies: string[];
  category: string;
  nature: Nature;
  relevance: number;
  interpretation: Record<string, Interpretation>;
  confidence: 'low' | 'medium' | 'high';
  uncertainty: string;
  timestamp_note: string;
  historical_context: string | null;
}

export function newsItem(init: Partial<NewsItem>): NewsItem {
  return {
    headline: '',
    publisher: '',
    url: '',
    published_at: null,
    summary: '',
    source_type: 'other',
    source_currencies: [],
    fingerprint: '',
    title_key: '',
    currencies: [],
    category: 'other',
    nature: 'unknown',
    relevance: 0,
    interpretation: {},
    confidence: 'low',
    uncertainty: '',
    timestamp_note: '',
    historical_context: null,
    ...init,
  };
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  pound: '£',
  euro: '€',
  deg: '°',
};

export function unescapeHtml(s: string): string {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

export function cleanText(s: string | null | undefined, limit?: number): string {
  let out = unescapeHtml(String(s ?? '').replace(/<[^>]+>/g, ' '));
  out = out.replace(/\s+/g, ' ').trim();
  if (limit && out.length > limit) {
    const cut = out.slice(0, limit);
    const atSpace = cut.lastIndexOf(' ');
    out = `${atSpace > 0 ? cut.slice(0, atSpace) : cut}…`;
  }
  return out;
}

export function canonicalUrl(url: string): string {
  const raw = String(url ?? '').trim();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    try {
      u = new URL(`https://${raw}`);
    } catch {
      return raw;
    }
  }
  const params: Array<[string, string]> = [];
  u.searchParams.forEach((v, k) => {
    if (!TRACKING_PARAMS.has(k.toLowerCase()) && v !== '') params.push([k, v]);
  });
  params.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const query = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const host = u.host.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '') || '/';
  const scheme = (u.protocol.replace(':', '') || 'https').toLowerCase();
  return `${scheme}://${host}${path}${query ? `?${query}` : ''}`;
}

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'to',
  'in',
  'on',
  'for',
  'and',
  'at',
  'by',
  'as',
  'is',
  'with',
  'from',
]);

export function titleKey(title: string): string {
  const words = String(title ?? '').toLowerCase().match(/[a-z0-9%]+/g) ?? [];
  return words.filter((w) => !STOPWORDS.has(w)).join(' ');
}

function jaccard(a: string, b: string): number {
  const sa = new Set(a.split(' ').filter(Boolean));
  const sb = new Set(b.split(' ').filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function extractiveSummary(text: string, maxSentences = 2, limit = 400): string {
  const t = cleanText(text);
  const sentences = t.split(/(?<=[.!?])\s+/);
  return cleanText(sentences.slice(0, maxSentences).join(' '), limit);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CCY_PATTERNS: Array<[Currency, RegExp]> = (Object.keys(CURRENCY_KEYWORDS) as Currency[]).map((c) => [
  c,
  new RegExp(
    CURRENCY_KEYWORDS[c].map((k) => `(?<![a-z])${escapeRe(k.trim())}(?![a-z])`).join('|'),
    'i',
  ),
]);

export function tagCurrencies(text: string, defaults?: string[] | null): string[] {
  const low = String(text ?? '').toLowerCase();
  const found = new Set<string>();
  for (const [c, pat] of CCY_PATTERNS) if (pat.test(low)) found.add(c);
  for (const d of defaults ?? []) found.add(d);
  return CURRENCIES.filter((c) => found.has(c));
}

export function classifyCategory(text: string): string {
  const low = String(text ?? '').toLowerCase();
  let best = 'other';
  let hits = 0;
  for (const [cat, kws] of Object.entries(CATEGORIES)) {
    const n = kws.filter((k) => low.includes(k)).length;
    if (n > hits) {
      best = cat;
      hits = n;
    }
  }
  return best;
}

export function classifyNature(headline: string, summary: string, sourceType: string): Nature {
  const low = `${headline} ${summary}`.toLowerCase();
  if (RUMOR.some((k) => low.includes(k))) return 'rumor';
  const h = headline.toLowerCase();
  if (OPINION.some((k) => new RegExp(`\\b${escapeRe(k)}\\b`).test(h))) return 'speech_or_opinion';
  if (sourceType === 'official') return 'confirmed_announcement';
  return 'report';
}

export function interpret(item: NewsItem): void {
  const low = `${item.headline} ${item.summary}`.toLowerCase();
  const h = HAWKISH.filter((k) => low.includes(k)).length;
  const d = DOVISH.filter((k) => low.includes(k)).length;
  const raw = h === d ? 0 : (h > d ? 1 : -1) * Math.min(1, Math.abs(h - d) / 2);
  const reading =
    raw === 0 ? 'neutral / unclear' : raw > 0 ? 'conventionally supportive' : 'conventionally negative';
  item.interpretation = Object.fromEntries(item.currencies.map((c) => [c, { bias: raw, reading }]));
  if (raw === 0) item.confidence = 'low';
  else if (item.nature === 'confirmed_announcement' && Math.abs(h - d) >= 2) item.confidence = 'medium';
  else item.confidence = 'low';
  item.uncertainty =
    'Keyword-based reading of the headline only. Market reaction depends on expectations already ' +
    'priced in, the full statement and other news; the effect may be opposite or absent.';
  if (item.nature === 'rumor') item.uncertainty = `UNCONFIRMED report. ${item.uncertainty}`;
}

export function relevance(item: NewsItem): number {
  let score = 0.2;
  score += ({ official: 0.35, licensed: 0.2 } as Record<string, number>)[item.source_type] ?? 0;
  score +=
    (
      {
        monetary_policy: 0.35,
        inflation: 0.3,
        employment: 0.25,
        growth: 0.2,
        trade: 0.1,
        fiscal: 0.1,
        financial_stability: 0.2,
      } as Record<string, number>
    )[item.category] ?? 0;
  if (!item.currencies.length) score *= 0.3;
  if (item.nature === 'rumor') score *= 0.6;
  return Math.round(Math.min(score, 1.0) * 1000) / 1000;
}

/** Bias for a pair: positive = conventionally supportive of the pair (base up / quote down). */
export function pairBias(item: Pick<NewsItem, 'interpretation'>, pair: string): number {
  const [base, quote] = pair.split('/');
  const b = item.interpretation?.[base]?.bias ?? 0;
  const q = item.interpretation?.[quote]?.bias ?? 0;
  return Math.max(-1, Math.min(1, b - q));
}

export async function process(item: NewsItem, now = Date.now()): Promise<NewsItem> {
  item.headline = cleanText(item.headline, 300);
  item.summary = item.summary ? extractiveSummary(item.summary) : '';
  item.url = String(item.url ?? '').trim();
  item.fingerprint = item.url
    ? await sha256Hex(canonicalUrl(item.url))
    : await sha256Hex(`${item.publisher}|${item.headline}`);
  item.title_key = titleKey(item.headline);
  const published = item.published_at === null ? null : Date.parse(item.published_at);
  if (item.published_at === null || published === null || Number.isNaN(published)) {
    if (item.published_at === null) item.timestamp_note = 'Publisher did not provide a publication time.';
  } else if (published > now + 10 * MINUTE) {
    item.timestamp_note = 'Publication time is in the future relative to our clock; shown as provided.';
  }
  const text = `${item.headline} ${item.summary}`;
  item.currencies = tagCurrencies(text, item.source_currencies);
  item.category = classifyCategory(text);
  item.nature = classifyNature(item.headline, item.summary, item.source_type);
  interpret(item);
  item.relevance = relevance(item);
  return item;
}

export interface RecentKey {
  id?: number;
  fingerprint?: string;
  title_key?: string;
  published_at?: string | null;
}

/** Return the matching recent item if `item` is a duplicate. */
export function findDuplicate(
  item: Pick<NewsItem, 'fingerprint' | 'title_key' | 'published_at'>,
  recent: RecentKey[],
  windowHours = 48,
  threshold = 0.8,
): RecentKey | null {
  for (const r of recent) if (r.fingerprint === item.fingerprint) return r;
  if (!item.title_key) return null;
  const mine = item.published_at ? Date.parse(item.published_at) : Number.NaN;
  for (const r of recent) {
    const theirs = r.published_at ? Date.parse(r.published_at) : Number.NaN;
    if (
      !Number.isNaN(mine) &&
      !Number.isNaN(theirs) &&
      Math.abs(mine - theirs) > windowHours * 3600 * 1000
    ) {
      continue;
    }
    if (jaccard(item.title_key, r.title_key ?? '') >= threshold) return r;
  }
  return null;
}

export const GENERAL_TOPIC = 'HIGH-IMPACT FOREX NEWS';

/** Subject label so Federal Reserve, Bank of England and UK items are recognisable at a glance. */
export function alertTopic(item: Pick<NewsItem, 'publisher' | 'source_type' | 'currencies'>): string {
  const pub = (item.publisher ?? '').toLowerCase();
  if (pub.includes('federal reserve')) return 'US FEDERAL RESERVE ANNOUNCEMENT';
  if (pub.includes('bank of england')) return 'BANK OF ENGLAND ANNOUNCEMENT';
  if (
    pub.includes('office for national statistics') ||
    (item.source_type === 'official' && item.currencies.length === 1 && item.currencies[0] === 'GBP')
  ) {
    return 'UK ECONOMIC UPDATE';
  }
  return GENERAL_TOPIC;
}

// ------------------------------------------------------------------ failing sources

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Failures tolerated before a source is rested at all. */
export const SOURCE_FAILURES_BEFORE_BACKOFF = 3;

/**
 * How long to leave a repeatedly failing feed alone.
 *
 * A feed behind bot protection answers 403 for ever, and polling it on every cycle wrote a warning
 * every six minutes — which buries the failures that are worth reading. The wait doubles with each
 * further failure and stops at six hours, so a feed that comes back is still picked up the same day
 * without anyone intervening.
 */
export function sourceBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures < SOURCE_FAILURES_BEFORE_BACKOFF) return 0;
  const steps = Math.min(consecutiveFailures - SOURCE_FAILURES_BEFORE_BACKOFF, 5);
  return Math.min(6 * HOUR_MS, 15 * MINUTE_MS * 2 ** steps);
}

/**
 * Whether to leave this source alone on this cycle. A source that has never been fetched is always
 * tried, so a new feed is not held back by a counter it has not earned.
 */
export function skipSource(
  consecutiveFailures: number,
  lastFetchedAt: string | null | undefined,
  now: number,
): boolean {
  const wait = sourceBackoffMs(consecutiveFailures);
  if (wait === 0 || !lastFetchedAt) return false;
  const last = Date.parse(String(lastFetchedAt));
  return Number.isFinite(last) && now - last < wait;
}
