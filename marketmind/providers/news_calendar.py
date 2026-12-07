"""News (RSS/Atom) and economic-calendar adapters."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timezone

from ..core.econ_calendar import EconEvent, currency_for, normalize_importance
from ..core.news import NewsItem
from ..core.rss import parse_feed
from .base import HttpClient, NotConfigured, ProviderError, RateLimiter

# Default official sources (seeded into news_sources; admins can edit/disable/add in the dashboard).
# Feed availability changes over time — each source's last fetch status is shown on the Data Providers page.
DEFAULT_NEWS_SOURCES = [
    {"name": "Federal Reserve — press releases", "url": "https://www.federalreserve.gov/feeds/press_all.xml", "publisher": "Federal Reserve", "region": "US", "currencies": ["USD"]},
    {"name": "US BLS — latest releases", "url": "https://www.bls.gov/feed/bls_latest.rss", "publisher": "US Bureau of Labor Statistics", "region": "US", "currencies": ["USD"]},
    {"name": "ECB — press releases, speeches", "url": "https://www.ecb.europa.eu/rss/press.html", "publisher": "European Central Bank", "region": "EU", "currencies": ["EUR"]},
    {"name": "Bank of England — news", "url": "https://www.bankofengland.co.uk/rss/news", "publisher": "Bank of England", "region": "UK", "currencies": ["GBP"]},
    {"name": "UK ONS — release calendar", "url": "https://www.ons.gov.uk/releasecalendar?rss", "publisher": "Office for National Statistics", "region": "UK", "currencies": ["GBP"]},
    {"name": "Bank of Japan — what's new", "url": "https://www.boj.or.jp/en/rss/whatsnew.xml", "publisher": "Bank of Japan", "region": "JP", "currencies": ["JPY"]},
    {"name": "Reserve Bank of Australia — media releases", "url": "https://www.rba.gov.au/rss/rss-cb-media-releases.xml", "publisher": "Reserve Bank of Australia", "region": "AU", "currencies": ["AUD"]},
    {"name": "Bank of Canada — press releases", "url": "https://www.bankofcanada.ca/content_type/press-releases/feed/", "publisher": "Bank of Canada", "region": "CA", "currencies": ["CAD"]},
    {"name": "Reserve Bank of New Zealand — news", "url": "https://www.rbnz.govt.nz/feeds/news", "publisher": "Reserve Bank of New Zealand", "region": "NZ", "currencies": ["NZD"]},
    {"name": "Swiss National Bank — press releases", "url": "https://www.snb.ch/public/en/rss/pressrel", "publisher": "Swiss National Bank", "region": "CH", "currencies": ["CHF"]},
    {"name": "IMF — news", "url": "https://www.imf.org/en/News/rss?language=eng", "publisher": "International Monetary Fund", "region": "INTL", "currencies": []},
    {"name": "World Bank — news", "url": "https://www.worldbank.org/en/news/all?format=rss", "publisher": "World Bank", "region": "INTL", "currencies": []},
]


@dataclass
class NewsSource:
    id: int
    name: str
    url: str
    publisher: str
    source_type: str  # official | licensed | other
    currencies: list[str]


class RssNewsProvider:
    name = "rss"

    def __init__(self, limiter: RateLimiter | None = None, http: HttpClient | None = None):
        self.http = http or HttpClient("rss", limiter, timeout=15)

    def fetch(self, src: NewsSource) -> list[NewsItem]:
        content = self.http.get(src.url, raw=True, headers={"Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml"})
        try:
            entries = parse_feed(content)
        except Exception as e:  # noqa: BLE001
            raise ProviderError(f"{src.name}: feed could not be parsed ({type(e).__name__})") from e
        return [NewsItem(headline=e.title, publisher=src.publisher, url=e.link, published_at=e.published, summary=e.summary,
                         source_type=src.source_type, source_currencies=src.currencies) for e in entries if e.title and e.link]


class TradingEconomicsCalendar:
    """https://docs.tradingeconomics.com/economic_calendar/ — /calendar/country/All/{d1}/{d2}. Importance 1–3."""

    name = "tradingeconomics"
    BASE = "https://api.tradingeconomics.com"

    def __init__(self, api_key: str | None, limiter: RateLimiter | None = None, http: HttpClient | None = None):
        if not api_key:
            raise NotConfigured("Trading Economics key missing: set TRADINGECONOMICS_API_KEY")
        self.key, self.http = api_key, http or HttpClient(self.name, limiter)

    def fetch(self, start: date, end: date) -> list[EconEvent]:
        data = self.http.get(f"{self.BASE}/calendar/country/All/{start.isoformat()}/{end.isoformat()}", params={"c": self.key, "f": "json"})
        if not isinstance(data, list):
            raise ProviderError("tradingeconomics: unexpected response")
        return [e for e in (self.parse(r) for r in data) if e is not None]

    @staticmethod
    def parse(r: dict) -> EconEvent | None:
        ccy = currency_for(r.get("Country", ""), r.get("Currency"))
        if ccy is None or not r.get("Date"):
            return None
        ts = datetime.fromisoformat(str(r["Date"]).replace("Z", "")).replace(tzinfo=timezone.utc)  # TE dates are UTC
        forecast = r.get("Forecast") or None
        return EconEvent(source="tradingeconomics", source_event_id=str(r.get("CalendarId") or "") or None,
                         event_name=r.get("Event") or r.get("Category") or "?", country=r.get("Country", ""), currency=ccy,
                         scheduled_at=ts, importance=normalize_importance(r.get("Importance")), previous=r.get("Previous") or None,
                         forecast=forecast or (f"{r['TEForecast']} (TE)" if r.get("TEForecast") else None),
                         actual=r.get("Actual") or None, unit=r.get("Unit") or None, source_url=r.get("SourceURL") or None)


class FmpCalendar:
    """Financial Modeling Prep economic calendar (endpoint path configurable via FMP_BASE_URL)."""

    name = "fmp"

    def __init__(self, api_key: str | None, base_url: str, limiter: RateLimiter | None = None, http: HttpClient | None = None):
        if not api_key:
            raise NotConfigured("FMP key missing: set FMP_API_KEY")
        self.key, self.base, self.http = api_key, base_url.rstrip("/"), http or HttpClient(self.name, limiter)

    def fetch(self, start: date, end: date) -> list[EconEvent]:
        data = self.http.get(f"{self.base}/economic-calendar", params={"from": start.isoformat(), "to": end.isoformat(), "apikey": self.key})
        if not isinstance(data, list):
            raise ProviderError(f"fmp: unexpected response {str(data)[:120]}")
        return [e for e in (self.parse(r) for r in data) if e is not None]

    @staticmethod
    def parse(r: dict) -> EconEvent | None:
        ccy = currency_for(r.get("country", ""), r.get("currency"))
        if ccy is None or not r.get("date"):
            return None
        ts = datetime.fromisoformat(str(r["date"]).replace("Z", "")).replace(tzinfo=timezone.utc)
        s = lambda v: None if v in (None, "") else str(v)  # noqa: E731
        return EconEvent(source="fmp", source_event_id=None, event_name=r.get("event", "?"), country=r.get("country", ""),
                         currency=ccy, scheduled_at=ts, importance=normalize_importance(r.get("impact")),
                         previous=s(r.get("previous")), forecast=s(r.get("estimate")), actual=s(r.get("actual")), unit=r.get("unit"))
