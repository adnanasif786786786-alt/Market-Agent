"""Provider adapters tested against recorded response *shapes* (no network). The values in these payloads
exist only to exercise parsing; they are never stored or shown by the application."""
from datetime import datetime, timezone

import pytest

from marketmind.core.retry import TransientError
from marketmind.core.timeframes import Timeframe
from marketmind.providers.base import HttpClient, NotConfigured, ProviderError
from marketmind.providers.market_data import OandaProvider, TwelveDataProvider, parse_history_csv
from marketmind.providers.news_calendar import FmpCalendar, TradingEconomicsCalendar

START, END = datetime(2024, 3, 4, tzinfo=timezone.utc), datetime(2024, 3, 5, tzinfo=timezone.utc)


class FakeHttp(HttpClient):
    def __init__(self, responses):
        self.responses, self.calls = list(responses), []

    def get(self, url, params=None, headers=None, raw=False):
        self.calls.append((url, params, headers))
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def test_twelvedata_parses_and_never_puts_key_in_query():
    http = FakeHttp([{"status": "ok", "values": [{"datetime": "2024-03-04 10:00:00", "open": "1.0850", "high": "1.0860", "low": "1.0840", "close": "1.0855"}]}])
    td = TwelveDataProvider("KEY", http=http)
    b = td.get_candles("EUR/USD", Timeframe.H1, START, END)
    assert len(b.df) == 1 and b.provider == "twelvedata" and b.volume_type == "none"
    url, params, headers = http.calls[0]
    assert "apikey" not in params and headers["Authorization"] == "apikey KEY"
    assert params["interval"] == "1h" and params["timezone"] == "UTC"
    assert not td.capabilities.bid_ask


def test_twelvedata_errors():
    td = TwelveDataProvider("K", http=FakeHttp([{"status": "error", "code": 429, "message": "limit"}]))
    with pytest.raises(TransientError):
        td.get_candles("EUR/USD", Timeframe.H1, START, END)
    td = TwelveDataProvider("K", http=FakeHttp([{"status": "error", "code": 401, "message": "bad key"}]))
    with pytest.raises(ProviderError):
        td.get_candles("EUR/USD", Timeframe.H1, START, END)
    with pytest.raises(NotConfigured, match="TWELVEDATA_API_KEY"):
        TwelveDataProvider(None)


def test_twelvedata_quotes_multi():
    http = FakeHttp([{"EUR/USD": {"close": "1.0851", "timestamp": 1709550000}, "GBP/USD": {"status": "error"}}])
    q = TwelveDataProvider("K", http=http).get_quotes(["EUR/USD", "GBP/USD"])
    assert len(q) == 1 and q[0].bid is None and q[0].last == 1.0851


def test_oanda_skips_incomplete_and_reads_bid_ask():
    candles = {"candles": [
        {"time": "2024-03-04T10:00:00.000000000Z", "complete": True, "volume": 812, "mid": {"o": "1.08500", "h": "1.08600", "l": "1.08400", "c": "1.08550"}},
        {"time": "2024-03-04T11:00:00.000000000Z", "complete": False, "volume": 10, "mid": {"o": "1.08550", "h": "1.08560", "l": "1.08540", "c": "1.08555"}}]}
    prices = {"prices": [{"instrument": "EUR_USD", "time": "2024-03-04T11:05:00.000000000Z", "bids": [{"price": "1.08548"}], "asks": [{"price": "1.08556"}]}]}
    o = OandaProvider("TOKEN", "ACC", http=FakeHttp([candles, prices]))
    b = o.get_candles("EUR/USD", Timeframe.H1, START, END)
    assert len(b.df) == 1 and b.volume_type == "tick"
    q = o.get_quotes(["EUR/USD"])[0]
    assert q.pair == "EUR/USD" and q.bid == 1.08548 and q.ask == 1.08556
    assert OandaProvider("T", None, http=FakeHttp([])).capabilities.bid_ask is False


def test_histdata_csv_timezone():
    b = parse_history_csv(b"20240104 170000;1.09400;1.09420;1.09390;1.09410;0\n", "histdata", "EUR/USD", Timeframe.M1)
    from marketmind.core.candles import normalize_candles
    df, _ = normalize_candles(b.df, b.source_tz)
    assert df.index[0].isoformat() == "2024-01-04T22:00:00+00:00"  # EST (UTC-5, no DST) → UTC


def test_generic_csv_requires_columns():
    with pytest.raises(ProviderError):
        parse_history_csv(b"time,price\n1,2\n", "generic", "EUR/USD", Timeframe.H1)


def test_calendar_parsers():
    te = TradingEconomicsCalendar.parse({"CalendarId": "1", "Date": "2024-03-08T13:30:00", "Country": "United States", "Event": "Non Farm Payrolls",
                                         "Actual": "275K", "Previous": "229K", "Forecast": "200K", "Importance": 3, "Currency": ""})
    assert te.currency == "USD" and te.importance == 3 and te.scheduled_at.tzinfo is not None
    assert TradingEconomicsCalendar.parse({"Date": "2024-03-08T13:30:00", "Country": "Brazil"}) is None
    fmp = FmpCalendar.parse({"date": "2024-03-08 13:30:00", "country": "US", "currency": "USD", "event": "Unemployment Rate", "impact": "High",
                             "previous": 3.7, "estimate": 3.7, "actual": 3.9})
    assert fmp.importance == 3 and fmp.actual == "3.9"
    with pytest.raises(NotConfigured):
        TradingEconomicsCalendar(None)
