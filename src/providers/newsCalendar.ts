/** News (RSS/Atom) and economic-calendar adapters. */

import { type EconEvent, currencyFor, normalizeImportance } from '../core/econCalendar.js';
import { type NewsItem, newsItem } from '../core/news.js';
import { parseFeed } from '../core/rss.js';
import { HttpClient, type HttpClientOptions, NotConfigured, ProviderError } from './base.js';

/**
 * Default official sources (seeded into news_sources; admins can edit/disable/add in the dashboard).
 * Feed availability changes over time — each source's last fetch status is shown on the Data
 * Providers page.
 */
export const DEFAULT_NEWS_SOURCES = [
  {
    name: 'Federal Reserve — press releases',
    url: 'https://www.federalreserve.gov/feeds/press_all.xml',
    publisher: 'Federal Reserve',
    region: 'US',
    currencies: ['USD'],
  },
  {
    name: 'US BLS — latest releases',
    url: 'https://www.bls.gov/feed/bls_latest.rss',
    publisher: 'US Bureau of Labor Statistics',
    region: 'US',
    currencies: ['USD'],
  },
  {
    name: 'ECB — press releases, speeches',
    url: 'https://www.ecb.europa.eu/rss/press.html',
    publisher: 'European Central Bank',
    region: 'EU',
    currencies: ['EUR'],
  },
  {
    name: 'Bank of England — news',
    url: 'https://www.bankofengland.co.uk/rss/news',
    publisher: 'Bank of England',
    region: 'UK',
    currencies: ['GBP'],
  },
  {
    name: 'UK ONS — release calendar',
    url: 'https://www.ons.gov.uk/releasecalendar?rss',
    publisher: 'Office for National Statistics',
    region: 'UK',
    currencies: ['GBP'],
  },
  {
    name: "Bank of Japan — what's new",
    url: 'https://www.boj.or.jp/en/rss/whatsnew.xml',
    publisher: 'Bank of Japan',
    region: 'JP',
    currencies: ['JPY'],
  },
  {
    name: 'Reserve Bank of Australia — media releases',
    url: 'https://www.rba.gov.au/rss/rss-cb-media-releases.xml',
    publisher: 'Reserve Bank of Australia',
    region: 'AU',
    currencies: ['AUD'],
  },
  {
    name: 'Bank of Canada — press releases',
    url: 'https://www.bankofcanada.ca/content_type/press-releases/feed/',
    publisher: 'Bank of Canada',
    region: 'CA',
    currencies: ['CAD'],
  },
  {
    name: 'Reserve Bank of New Zealand — news',
    url: 'https://www.rbnz.govt.nz/feeds/news',
    publisher: 'Reserve Bank of New Zealand',
    region: 'NZ',
    currencies: ['NZD'],
  },
  {
    name: 'Swiss National Bank — press releases',
    url: 'https://www.snb.ch/public/en/rss/pressrel',
    publisher: 'Swiss National Bank',
    region: 'CH',
    currencies: ['CHF'],
  },
  {
    name: 'IMF — news',
    url: 'https://www.imf.org/en/News/rss?language=eng',
    publisher: 'International Monetary Fund',
    region: 'INTL',
    currencies: [],
  },
  {
    name: 'World Bank — news',
    url: 'https://www.worldbank.org/en/news/all?format=rss',
    publisher: 'World Bank',
    region: 'INTL',
    currencies: [],
  },
];

export interface NewsSource {
  id: number;
  name: string;
  url: string;
  publisher: string;
  /** official | licensed | other */
  source_type: string;
  currencies: string[];
}

export class RssNewsProvider {
  readonly name = 'rss';
  private http: HttpClient;

  constructor(options: HttpClientOptions = {}) {
    this.http = new HttpClient('rss', { timeoutMs: 15_000, ...options });
  }

  async fetch(src: NewsSource): Promise<NewsItem[]> {
    const content = await this.http.getText(src.url, {
      headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
    });
    let entries: ReturnType<typeof parseFeed>;
    try {
      entries = parseFeed(content);
    } catch (e) {
      throw new ProviderError(`${src.name}: feed could not be parsed (${(e as Error)?.name ?? 'Error'})`);
    }
    return entries
      .filter((e) => e.title && e.link)
      .map((e) =>
        newsItem({
          headline: e.title,
          publisher: src.publisher,
          url: e.link,
          published_at: e.published,
          summary: e.summary,
          source_type: src.source_type as NewsItem['source_type'],
          source_currencies: src.currencies,
        }),
      );
  }
}

const dateOnly = (d: Date): string => d.toISOString().slice(0, 10);

/** Dates from these providers are UTC; a value without an offset is read as UTC. */
function utcIso(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const normalised = /[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`;
  const t = Date.parse(normalised);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

/** https://docs.tradingeconomics.com/economic_calendar/ — /calendar/country/All/{d1}/{d2}. Importance 1–3. */
export class TradingEconomicsCalendar {
  readonly name = 'tradingeconomics';
  static readonly BASE = 'https://api.tradingeconomics.com';
  private key: string;
  private http: HttpClient;

  constructor(apiKey: string | null, options: HttpClientOptions = {}) {
    if (!apiKey) throw new NotConfigured('Trading Economics key missing: set TRADINGECONOMICS_API_KEY');
    this.key = apiKey;
    this.http = new HttpClient(this.name, options);
  }

  async fetch(start: Date, end: Date): Promise<EconEvent[]> {
    const data = await this.http.get<unknown>(
      `${TradingEconomicsCalendar.BASE}/calendar/country/All/${dateOnly(start)}/${dateOnly(end)}`,
      { params: { c: this.key, f: 'json' } },
    );
    if (!Array.isArray(data)) throw new ProviderError('tradingeconomics: unexpected response');
    return data
      .map((r) => TradingEconomicsCalendar.parse(r as Record<string, unknown>))
      .filter((e): e is EconEvent => e !== null);
  }

  static parse(r: Record<string, unknown>): EconEvent | null {
    const ccy = currencyFor(String(r.Country ?? ''), str(r.Currency));
    const ts = utcIso(r.Date);
    if (ccy === null || ts === null) return null;
    const forecast = str(r.Forecast);
    const te = str(r.TEForecast);
    return {
      source: 'tradingeconomics',
      source_event_id: str(r.CalendarId),
      event_name: String(r.Event || r.Category || '?'),
      country: String(r.Country ?? ''),
      currency: ccy,
      scheduled_at: ts,
      importance: normalizeImportance(r.Importance),
      previous: str(r.Previous),
      forecast: forecast ?? (te ? `${te} (TE)` : null),
      actual: str(r.Actual),
      unit: str(r.Unit),
      source_url: str(r.SourceURL),
    };
  }
}

/**
 * The ForexFactory calendar, through the public weekly JSON feed Fair Economy publishes for it
 * (`nfs.faireconomy.media/ff_calendar_thisweek.json`). No key, no scraping, no login.
 *
 * What it gives and what it does not, so nothing downstream assumes more than is there:
 *
 * * **One week only.** The feed is the current week; the last-week and next-week files are not
 *   served. A request for a window outside this week returns the part that overlaps it, and nothing
 *   for the rest — which is why `fetch` filters by the window instead of trusting it.
 * * **No actuals.** Each row carries forecast and previous, never the released figure, so release
 *   alerts ("actual vs forecast") stay empty on this provider; Trading Economics or FMP supply those.
 * * **`country` is already a currency code** (`USD`, `EUR`, `XAU` never appears), and impact is a
 *   word, mapped to the system's 1–3 importance.
 */
export class ForexFactoryCalendar {
  readonly name = 'forexfactory';
  static readonly FEED = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
  private http: HttpClient;

  constructor(options: HttpClientOptions = {}) {
    this.http = new HttpClient(this.name, options);
  }

  async fetch(start: Date, end: Date): Promise<EconEvent[]> {
    const data = await this.http.get<unknown>(ForexFactoryCalendar.FEED);
    if (!Array.isArray(data)) throw new ProviderError('forexfactory: unexpected response');
    const from = start.getTime();
    const to = end.getTime();
    return data
      .map((r) => ForexFactoryCalendar.parse(r as Record<string, unknown>))
      .filter((e): e is EconEvent => e !== null)
      .filter((e) => {
        const t = Date.parse(e.scheduled_at);
        return Number.isFinite(t) && t >= from && t <= to;
      });
  }

  static parse(r: Record<string, unknown>): EconEvent | null {
    // The feed's "country" is the currency the event moves; a holiday row has no currency impact.
    const ccy = currencyFor('', str(r.country));
    const ts = utcIso(r.date);
    const title = str(r.title);
    if (ccy === null || ts === null || title === null) return null;
    const impact = String(r.impact ?? '').toLowerCase();
    const importance = impact === 'high' ? 3 : impact === 'medium' ? 2 : impact === 'holiday' ? 1 : 1;
    return {
      source: 'forexfactory',
      // The feed carries no stable id, so the dedupe key is built from the name, time and currency.
      source_event_id: null,
      event_name: title,
      country: ccy,
      currency: ccy,
      scheduled_at: ts,
      importance,
      previous: str(r.previous),
      forecast: str(r.forecast),
      actual: null,
      unit: null,
      source_url: 'https://www.forexfactory.com/calendar',
    };
  }
}

/** Financial Modeling Prep economic calendar (endpoint path configurable via FMP_BASE_URL). */
export class FmpCalendar {
  readonly name = 'fmp';
  private key: string;
  private base: string;
  private http: HttpClient;

  constructor(apiKey: string | null, baseUrl: string, options: HttpClientOptions = {}) {
    if (!apiKey) throw new NotConfigured('FMP key missing: set FMP_API_KEY');
    this.key = apiKey;
    this.base = baseUrl.replace(/\/+$/, '');
    this.http = new HttpClient(this.name, options);
  }

  async fetch(start: Date, end: Date): Promise<EconEvent[]> {
    const data = await this.http.get<unknown>(`${this.base}/economic-calendar`, {
      params: { from: dateOnly(start), to: dateOnly(end), apikey: this.key },
    });
    if (!Array.isArray(data)) {
      throw new ProviderError(`fmp: unexpected response ${String(JSON.stringify(data)).slice(0, 120)}`);
    }
    return data.map((r) => FmpCalendar.parse(r as Record<string, unknown>)).filter((e): e is EconEvent => e !== null);
  }

  static parse(r: Record<string, unknown>): EconEvent | null {
    const ccy = currencyFor(String(r.country ?? ''), str(r.currency));
    const ts = utcIso(r.date);
    if (ccy === null || ts === null) return null;
    return {
      source: 'fmp',
      source_event_id: null,
      event_name: String(r.event ?? '?'),
      country: String(r.country ?? ''),
      currency: ccy,
      scheduled_at: ts,
      importance: normalizeImportance(r.impact),
      previous: str(r.previous),
      forecast: str(r.estimate),
      actual: str(r.actual),
      unit: str(r.unit),
      source_url: null,
    };
  }
}
