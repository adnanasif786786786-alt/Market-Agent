"""News normalisation, deduplication, currency tagging, classification and cautious interpretation.

Interpretation is a transparent keyword model, not a forecast: it labels the *conventional* reading of
a headline (e.g. "rate hike" is conventionally supportive of that currency) with LOW confidence by default
and always attaches an uncertainty statement.
"""
from __future__ import annotations

import hashlib
import html
import re
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

CURRENCIES = ["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD"]

CURRENCY_KEYWORDS: dict[str, list[str]] = {
    "USD": ["federal reserve", "the fed", "fed ", "fomc", "powell", "u.s.", "united states", "us cpi", "nonfarm",
            "non-farm", "payrolls", "bureau of labor statistics", "bls", "treasury", "dollar", "federal funds", "us gdp",
            "jobless claims", "pce"],
    "EUR": ["european central bank", "ecb", "eurozone", "euro area", "euro zone", "lagarde", "eurostat", "euro ",
            "germany", "german", "france", "bund"],
    "GBP": ["bank of england", "boe", "office for national statistics", "ons", "united kingdom", " uk ", "uk ", "britain",
            "british", "sterling", "pound", "bailey", "mpc"],
    "JPY": ["bank of japan", "boj", "japan", "japanese", "yen", "ueda", "tokyo cpi"],
    "CHF": ["swiss national bank", "snb", "switzerland", "swiss", "franc"],
    "CAD": ["bank of canada", "boc", "canada", "canadian", "loonie", "macklem"],
    "AUD": ["reserve bank of australia", "rba", "australia", "australian", "aussie", "bullock"],
    "NZD": ["reserve bank of new zealand", "rbnz", "new zealand", "kiwi", "orr"],
}

CATEGORIES = {
    "monetary_policy": ["interest rate", "rate decision", "policy rate", "bank rate", "monetary policy", "rate hike",
                        "rate cut", "raises rates", "cuts rates", "holds rates", "basis point", "quantitative", "balance sheet",
                        "fomc", "mpc", "governing council", "minutes"],
    "inflation": ["inflation", "cpi", "consumer price", "producer price", "ppi", "pce", "hicp", "prices"],
    "employment": ["employment", "unemployment", "payroll", "jobs", "labour market", "labor market", "jobless", "wages", "earnings"],
    "growth": ["gdp", "gross domestic product", "growth", "recession", "pmi", "retail sales", "industrial production", "output"],
    "trade": ["trade balance", "exports", "imports", "tariff", "current account"],
    "fiscal": ["budget", "fiscal", "deficit", "debt", "spending"],
    "financial_stability": ["financial stability", "bank failure", "stress test", "liquidity"],
}

HAWKISH = ["rate hike", "raises rates", "raised rates", "raise rates", "hikes", "tighten", "tightening", "higher than expected",
           "above expectations", "beats expectations", "stronger than expected", "accelerat", "hot inflation", "hawkish",
           "inflation rises", "inflation rose", "unemployment falls", "unemployment fell", "robust", "surge"]
DOVISH = ["rate cut", "cuts rates", "cut rates", "lowers rates", "lowered", "eases", "easing", "lower than expected",
          "below expectations", "misses expectations", "weaker than expected", "slowdown", "contraction", "dovish",
          "inflation falls", "inflation fell", "unemployment rises", "unemployment rose", "recession", "stimulus"]
RUMOR = ["sources say", "according to sources", "people familiar", "reportedly", "rumor", "rumour", "unconfirmed",
         "speculation", "could consider", "is said to", "considering"]
OPINION = ["speech", "remarks", "interview", "says", "said", "testimony", "op-ed", "opinion", "comments", "blog", "panel"]

TRACKING_PARAMS = {"utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "cmpid", "ref", "rss", "src"}


@dataclass
class NewsItem:
    headline: str
    publisher: str
    url: str
    published_at: datetime | None
    summary: str = ""
    source_type: str = "other"          # official | licensed | other
    source_currencies: list[str] = field(default_factory=list)
    # derived
    fingerprint: str = ""
    title_key: str = ""
    currencies: list[str] = field(default_factory=list)
    category: str = "other"
    nature: str = "unknown"             # confirmed_announcement | speech_or_opinion | rumor | report
    relevance: float = 0.0
    interpretation: dict = field(default_factory=dict)  # currency -> {"bias": -1..1, "reading": str}
    confidence: str = "low"
    uncertainty: str = ""
    timestamp_note: str = ""
    historical_context: str | None = None

    def to_dict(self) -> dict:
        d = asdict(self)
        d["published_at"] = self.published_at.isoformat() if self.published_at else None
        return d


def clean_text(s: str | None, limit: int | None = None) -> str:
    s = html.unescape(re.sub(r"<[^>]+>", " ", s or ""))
    s = re.sub(r"\s+", " ", s).strip()
    if limit and len(s) > limit:
        cut = s[:limit].rsplit(" ", 1)[0]
        s = cut + "…"
    return s


def canonical_url(url: str) -> str:
    p = urlsplit(url.strip())
    q = [(k, v) for k, v in parse_qsl(p.query, keep_blank_values=False) if k.lower() not in TRACKING_PARAMS]
    path = p.path.rstrip("/") or "/"
    return urlunsplit((p.scheme.lower() or "https", p.netloc.lower().removeprefix("www."), path, urlencode(sorted(q)), ""))


def title_key(title: str) -> str:
    words = re.findall(r"[a-z0-9%]+", title.lower())
    stop = {"the", "a", "an", "of", "to", "in", "on", "for", "and", "at", "by", "as", "is", "with", "from"}
    return " ".join(w for w in words if w not in stop)


def _jaccard(a: str, b: str) -> float:
    sa, sb = set(a.split()), set(b.split())
    return len(sa & sb) / len(sa | sb) if sa and sb else 0.0


def extractive_summary(text: str, max_sentences: int = 2, limit: int = 400) -> str:
    t = clean_text(text)
    sentences = re.split(r"(?<=[.!?])\s+", t)
    return clean_text(" ".join(sentences[:max_sentences]), limit)


_CCY_PATTERNS = {c: re.compile("|".join(rf"(?<![a-z]){re.escape(k.strip())}(?![a-z])" for k in kws))
                 for c, kws in CURRENCY_KEYWORDS.items()}


def tag_currencies(text: str, defaults: list[str] | None = None) -> list[str]:
    low = text.lower()
    found = [c for c, pat in _CCY_PATTERNS.items() if pat.search(low)]
    for d in defaults or []:
        if d not in found:
            found.append(d)
    return [c for c in CURRENCIES if c in found]


def classify_category(text: str) -> str:
    low = text.lower()
    best, hits = "other", 0
    for cat, kws in CATEGORIES.items():
        n = sum(1 for k in kws if k in low)
        if n > hits:
            best, hits = cat, n
    return best


def classify_nature(headline: str, summary: str, source_type: str) -> str:
    low = f"{headline} {summary}".lower()
    if any(k in low for k in RUMOR):
        return "rumor"
    if any(re.search(rf"\b{re.escape(k)}\b", headline.lower()) for k in OPINION):
        return "speech_or_opinion"
    if source_type == "official":
        return "confirmed_announcement"
    return "report"


def interpret(item: NewsItem) -> None:
    low = f"{item.headline} {item.summary}".lower()
    h = sum(1 for k in HAWKISH if k in low)
    d = sum(1 for k in DOVISH if k in low)
    raw = 0.0 if h == d else (1.0 if h > d else -1.0) * min(1.0, abs(h - d) / 2)
    reading = "neutral / unclear" if raw == 0 else ("conventionally supportive" if raw > 0 else "conventionally negative")
    item.interpretation = {c: {"bias": raw, "reading": reading} for c in item.currencies}
    if raw == 0:
        item.confidence = "low"
    elif item.nature == "confirmed_announcement" and abs(h - d) >= 2:
        item.confidence = "medium"
    else:
        item.confidence = "low"
    item.uncertainty = ("Keyword-based reading of the headline only. Market reaction depends on expectations already "
                        "priced in, the full statement and other news; the effect may be opposite or absent.")
    if item.nature == "rumor":
        item.uncertainty = "UNCONFIRMED report. " + item.uncertainty


def relevance(item: NewsItem) -> float:
    score = 0.2
    score += {"official": 0.35, "licensed": 0.2}.get(item.source_type, 0.0)
    score += {"monetary_policy": 0.35, "inflation": 0.3, "employment": 0.25, "growth": 0.2, "trade": 0.1,
              "fiscal": 0.1, "financial_stability": 0.2}.get(item.category, 0.0)
    if not item.currencies:
        score *= 0.3
    if item.nature == "rumor":
        score *= 0.6
    return round(min(score, 1.0), 3)


def pair_bias(item: NewsItem, pair: str) -> float:
    """Bias for a pair: positive = conventionally supportive of the pair (base up / quote down)."""
    base, quote = pair.split("/")
    b = item.interpretation.get(base, {}).get("bias", 0.0)
    q = item.interpretation.get(quote, {}).get("bias", 0.0)
    return max(-1.0, min(1.0, b - q))


def process(item: NewsItem, now: datetime | None = None) -> NewsItem:
    now = now or datetime.now(timezone.utc)
    item.headline = clean_text(item.headline, 300)
    item.summary = extractive_summary(item.summary) if item.summary else ""
    item.url = item.url.strip()
    item.fingerprint = hashlib.sha256(canonical_url(item.url).encode()).hexdigest() if item.url else \
        hashlib.sha256(f"{item.publisher}|{item.headline}".encode()).hexdigest()
    item.title_key = title_key(item.headline)
    if item.published_at is None:
        item.timestamp_note = "Publisher did not provide a publication time."
    elif item.published_at > now + timedelta(minutes=10):
        item.timestamp_note = "Publication time is in the future relative to our clock; shown as provided."
    text = f"{item.headline} {item.summary}"
    item.currencies = tag_currencies(text, item.source_currencies)
    item.category = classify_category(text)
    item.nature = classify_nature(item.headline, item.summary, item.source_type)
    interpret(item)
    item.relevance = relevance(item)
    return item


def find_duplicate(item: NewsItem, recent: list[dict], window_hours: int = 48, threshold: float = 0.8) -> dict | None:
    """Return the matching recent item (dict with fingerprint, title_key, published_at) if ``item`` is a duplicate."""
    for r in recent:
        if r.get("fingerprint") == item.fingerprint:
            return r
    if not item.title_key:
        return None
    for r in recent:
        pa = r.get("published_at")
        if item.published_at and pa and abs((item.published_at - pa).total_seconds()) > window_hours * 3600:
            continue
        if _jaccard(item.title_key, r.get("title_key", "")) >= threshold:
            return r
    return None


GENERAL_TOPIC = "HIGH-IMPACT FOREX NEWS"


def alert_topic(item: NewsItem) -> str:
    """Subject label for news alerts so Federal Reserve, Bank of England and UK items are recognisable at a glance."""
    pub = (item.publisher or "").lower()
    if "federal reserve" in pub:
        return "US FEDERAL RESERVE ANNOUNCEMENT"
    if "bank of england" in pub:
        return "BANK OF ENGLAND ANNOUNCEMENT"
    if "office for national statistics" in pub or (item.source_type == "official" and item.currencies == ["GBP"]):
        return "UK ECONOMIC UPDATE"
    return GENERAL_TOPIC
