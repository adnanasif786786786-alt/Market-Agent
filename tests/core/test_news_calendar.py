from datetime import datetime, timedelta, timezone


from marketmind.core import econ_calendar as ec
from marketmind.core import news
from marketmind.core.rss import parse_feed

RSS = b"""<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
<item><title>Federal Reserve issues FOMC statement</title><link>https://www.federalreserve.gov/newsevents/pressreleases/monetary20240320a.htm?utm_source=rss</link>
<pubDate>Wed, 20 Mar 2024 18:00:00 GMT</pubDate><description>&lt;p&gt;The Committee decided to maintain the target range. Inflation remains elevated.&lt;/p&gt;</description></item>
</channel></rss>"""

ATOM = b"""<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title>
<entry><title>Bank Rate maintained at 5.25%</title><link rel="alternate" href="https://www.bankofengland.co.uk/x"/>
<id>tag:1</id><updated>2024-03-21T12:00:00Z</updated><summary>MPC votes 8-1.</summary></entry></feed>"""

XXE = b"""<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel><item><title>&x;</title><link>https://a.b/c</link></item></channel></rss>"""


def test_parse_rss_and_atom():
    r = parse_feed(RSS)
    assert r[0].title.startswith("Federal Reserve") and r[0].published == datetime(2024, 3, 20, 18, tzinfo=timezone.utc)
    a = parse_feed(ATOM)
    assert a[0].link == "https://www.bankofengland.co.uk/x" and a[0].published.year == 2024


def test_parser_does_not_resolve_external_entities():
    out = parse_feed(XXE)
    assert all("root:" not in (e.title or "") for e in out)


def _item(headline, url="https://example.org/a", summary="", source_type="official", src_ccy=None, ts=None):
    it = news.NewsItem(headline=headline, publisher="X", url=url, summary=summary, source_type=source_type,
                       published_at=ts or datetime(2024, 3, 20, 18, tzinfo=timezone.utc), source_currencies=src_ccy or [])
    return news.process(it, now=datetime(2024, 3, 21, tzinfo=timezone.utc))


def test_processing_tags_and_classifies():
    it = _item("Bank of England raises Bank Rate by 25 basis points", summary="Inflation higher than expected.")
    assert it.currencies == ["GBP"] and it.category == "monetary_policy"
    assert it.nature == "confirmed_announcement"
    assert it.interpretation["GBP"]["bias"] > 0 and it.uncertainty
    assert news.pair_bias(it, "GBP/USD") > 0 and news.pair_bias(it, "EUR/GBP") < 0
    assert it.relevance >= 0.75


def test_word_boundaries_avoid_false_currency_tags():
    it = _item("Committee decisions on conditions for errors", source_type="other")
    assert "GBP" not in it.currencies and "NZD" not in it.currencies


def test_rumor_and_opinion_detection():
    r = _item("ECB reportedly considering larger cut, sources say", source_type="licensed")
    assert r.nature == "rumor" and "UNCONFIRMED" in r.uncertainty and r.confidence == "low"
    s = _item("Powell says policy is well positioned", source_type="official")
    assert s.nature == "speech_or_opinion"


def test_dedup_by_url_and_title():
    a = _item("Fed holds rates steady at March meeting", url="https://www.reuters.com/x?utm_source=feed")
    b = _item("Fed holds rates steady at March meeting", url="https://reuters.com/x/")
    assert a.fingerprint == b.fingerprint
    c = _item("The Fed holds rates steady at the March meeting", url="https://other.com/y")
    recent = [{"fingerprint": a.fingerprint, "title_key": a.title_key, "published_at": a.published_at}]
    assert news.find_duplicate(c, recent) is not None
    d = _item("Bank of Japan ends negative rates", url="https://boj.or.jp/z")
    assert news.find_duplicate(d, recent) is None


def test_missing_timestamp_is_flagged():
    it = news.NewsItem("Headline", "P", "https://a.b/c", None)
    assert "did not provide" in news.process(it).timestamp_note


def test_calendar_parsing_and_upcoming():
    assert ec.parse_value("204K") == 204000 and ec.parse_value("3.1%") == 3.1 and ec.parse_value("-1.2B") == -1.2e9
    assert ec.parse_value("") is None and ec.surprise("215K", "200K") == 15000
    assert ec.normalize_importance("High") == 3 and ec.normalize_importance(2) == 2 and ec.normalize_importance(9) == 3
    assert ec.currency_for("United Kingdom") == "GBP" and ec.currency_for("Germany") == "EUR"
    now = datetime(2024, 3, 6, 12, tzinfo=timezone.utc)
    evs = [ec.EconEvent("te", "1", "Non Farm Payrolls", "United States", "USD", now + timedelta(hours=3), 3),
           ec.EconEvent("te", "2", "Retail Sales", "Canada", "CAD", now + timedelta(hours=2), 2),
           ec.EconEvent("te", "3", "CPI", "Japan", "JPY", now - timedelta(hours=1), 3)]
    up = ec.upcoming(evs, now)
    assert [e.event_name for e in up] == ["Non Farm Payrolls"]
    assert evs[0].dedup_key != evs[1].dedup_key
    assert evs[0].to_dict()["importance_label"] == "high"
