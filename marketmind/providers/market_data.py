"""Market-data adapters: Twelve Data, OANDA v20 (read-only GET endpoints), CSV import.

Where to configure keys: see docs/PROVIDERS.md (env vars or Admin → Data Providers, stored encrypted).
"""
from __future__ import annotations

import io
from datetime import datetime, timedelta, timezone

import pandas as pd

from ..core.retry import TransientError
from ..core.timeframes import Pair, Timeframe
from .base import (CandleBatch, HttpClient, MarketDataProvider, NotConfigured, ProviderCapabilities, ProviderError,
                   ProviderQuote, RateLimiter)


# ------------------------------------------------------------------ Twelve Data
class TwelveDataProvider(MarketDataProvider):
    """https://twelvedata.com/docs — /time_series and /quote. Forex series carry no volume."""

    name = "twelvedata"
    BASE = "https://api.twelvedata.com"
    INTERVAL = {Timeframe.M1: "1min", Timeframe.M5: "5min", Timeframe.M15: "15min", Timeframe.M30: "30min",
                Timeframe.H1: "1h", Timeframe.H4: "4h", Timeframe.D1: "1day", Timeframe.W1: "1week"}

    def __init__(self, api_key: str | None, price_mode: str = "unknown", limiter: RateLimiter | None = None, http: HttpClient | None = None):
        if not api_key:
            raise NotConfigured("Twelve Data API key missing: set TWELVEDATA_API_KEY or add it under Admin → Data Providers")
        self.key = api_key
        self.http = http or HttpClient(self.name, limiter)
        self.capabilities = ProviderCapabilities(
            timeframes=[tf.value for tf in self.INTERVAL], bid_ask=False, volume="none", price_mode=price_mode,
            notes=["Bid/ask are not provided; spread is shown as 'not provided' and backtests use configured spread assumptions.",
                   "Real-time vs delayed depends on your Twelve Data plan — set TWELVEDATA_PRICE_MODE accordingly.",
                   "History depth for intraday intervals depends on plan; missing ranges are reported, never filled."])

    def _headers(self):
        return {"Authorization": f"apikey {self.key}"}

    def get_candles(self, pair, timeframe, start, end):
        Pair.parse(pair)
        frames, cursor = [], start
        for _ in range(200):  # hard stop on pagination
            data = self.http.get(f"{self.BASE}/time_series", headers=self._headers(), params={
                "symbol": pair, "interval": self.INTERVAL[timeframe], "start_date": cursor.strftime("%Y-%m-%d %H:%M:%S"),
                "end_date": end.strftime("%Y-%m-%d %H:%M:%S"), "timezone": "UTC", "outputsize": 5000, "order": "asc"})
            if data.get("status") == "error":
                code = data.get("code")
                if code == 429:
                    raise TransientError("twelvedata: rate limited")
                if code == 400 and "No data" in str(data.get("message", "")):
                    break
                raise ProviderError(f"twelvedata: {data.get('message', 'error')}")
            values = data.get("values") or []
            if not values:
                break
            df = pd.DataFrame(values).rename(columns={"datetime": "ts"})
            frames.append(df)
            last = pd.Timestamp(df["ts"].iloc[-1]).to_pydatetime().replace(tzinfo=timezone.utc)
            if len(values) < 5000 or last >= end:
                break
            cursor = last + timedelta(minutes=timeframe.minutes)
        df = pd.concat(frames, ignore_index=True) if frames else pd.DataFrame(columns=["ts", "open", "high", "low", "close"])
        df["volume"] = float("nan")
        return CandleBatch(pair, timeframe, df[["ts", "open", "high", "low", "close", "volume"]], self.name, "mid", "UTC", "none")

    def get_quotes(self, pairs):
        data = self.http.get(f"{self.BASE}/quote", headers=self._headers(), params={"symbol": ",".join(pairs), "timezone": "UTC"})
        if isinstance(data, dict) and data.get("status") == "error":
            raise ProviderError(f"twelvedata: {data.get('message')}")
        items = {pairs[0]: data} if len(pairs) == 1 else data
        out = []
        for p in pairs:
            q = items.get(p)
            if not isinstance(q, dict) or q.get("status") == "error" or q.get("close") is None:
                continue
            ts = datetime.fromtimestamp(int(q["timestamp"]), tz=timezone.utc) if q.get("timestamp") else datetime.now(timezone.utc)
            out.append(ProviderQuote(p, ts, self.name, last=float(q["close"]), price_mode=self.capabilities.price_mode))
        return out


# ------------------------------------------------------------------ OANDA v20 (GET only)
class OandaProvider(MarketDataProvider):
    """OANDA v20 REST — instrument candles and account pricing. ONLY read (GET) endpoints are used."""

    name = "oanda"
    HOSTS = {"practice": "https://api-fxpractice.oanda.com", "live": "https://api-fxtrade.oanda.com"}
    GRAN = {Timeframe.M1: "M1", Timeframe.M5: "M5", Timeframe.M15: "M15", Timeframe.M30: "M30",
            Timeframe.H1: "H1", Timeframe.H4: "H4", Timeframe.D1: "D", Timeframe.W1: "W"}

    def __init__(self, token: str | None, account_id: str | None, env: str = "practice", limiter: RateLimiter | None = None,
                 http: HttpClient | None = None):
        if not token:
            raise NotConfigured("OANDA token missing: set OANDA_API_TOKEN (and OANDA_ACCOUNT_ID for bid/ask quotes)")
        self.token, self.account_id = token, account_id
        self.base = self.HOSTS.get(env, self.HOSTS["practice"])
        self.http = http or HttpClient(self.name, limiter)
        self.capabilities = ProviderCapabilities(
            timeframes=[tf.value for tf in self.GRAN], bid_ask=bool(account_id), volume="tick", price_mode="realtime",
            notes=["Volume is tick volume (number of price updates), not traded volume.",
                   "Daily candles are aligned to 17:00 New York by default.",
                   "OANDA API tokens are not scope-limited; MarketMind only calls GET endpoints. A practice account is recommended."])

    def _h(self):
        return {"Authorization": f"Bearer {self.token}", "Accept-Datetime-Format": "RFC3339"}

    def get_candles(self, pair, timeframe, start, end):
        inst = Pair.parse(pair).symbol.replace("/", "_")
        rows, cursor = [], start
        for _ in range(500):
            data = self.http.get(f"{self.base}/v3/instruments/{inst}/candles", headers=self._h(), params={
                "price": "M", "granularity": self.GRAN[timeframe], "from": cursor.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "count": 5000, "includeFirst": "true"})
            candles = data.get("candles") or []
            if not candles:
                break
            last_ts = None
            for c in candles:
                ts = pd.Timestamp(c["time"]).tz_convert("UTC")
                if ts > pd.Timestamp(end):
                    break
                last_ts = ts
                if not c.get("complete"):
                    continue  # never store an in-progress bar
                m = c["mid"]
                rows.append({"ts": ts, "open": m["o"], "high": m["h"], "low": m["l"], "close": m["c"], "volume": c.get("volume")})
            if last_ts is None or len(candles) < 5000 or last_ts >= pd.Timestamp(end):
                break
            cursor = (last_ts + pd.Timedelta(minutes=timeframe.minutes)).to_pydatetime()
        df = pd.DataFrame(rows, columns=["ts", "open", "high", "low", "close", "volume"])
        return CandleBatch(pair, timeframe, df, self.name, "mid", "UTC", "tick")

    def get_quotes(self, pairs):
        if not self.account_id:
            raise NotConfigured("OANDA_ACCOUNT_ID is required for bid/ask pricing")
        insts = ",".join(Pair.parse(p).symbol.replace("/", "_") for p in pairs)
        data = self.http.get(f"{self.base}/v3/accounts/{self.account_id}/pricing", headers=self._h(), params={"instruments": insts})
        out = []
        for p in data.get("prices", []):
            bids, asks = p.get("bids") or [], p.get("asks") or []
            if not bids or not asks:
                continue
            out.append(ProviderQuote(p["instrument"].replace("_", "/"), pd.Timestamp(p["time"]).to_pydatetime(), self.name,
                                     bid=float(bids[0]["price"]), ask=float(asks[0]["price"]), price_mode="realtime"))
        return out


# ------------------------------------------------------------------ CSV import (historical backfill)
def parse_history_csv(content: bytes, fmt: str, pair: str, timeframe: Timeframe) -> CandleBatch:
    """Import real historical data exported from HistData.com, Dukascopy, or a generic CSV.

    * histdata:  ``20240102 000000;1.10427;1.10429;1.10421;1.10423;0``  — EST without DST (UTC-5), per HistData docs
    * dukascopy: header ``Gmt time,Open,High,Low,Close,Volume`` with ``01.01.2024 00:00:00.000``  (UTC)
    * generic:   header ``ts,open,high,low,close[,volume]``  — ISO timestamps; naive values are treated as UTC
    """
    Pair.parse(pair)
    text = content.decode("utf-8-sig")
    if fmt == "histdata":
        df = pd.read_csv(io.StringIO(text), sep=";", header=None, names=["ts", "open", "high", "low", "close", "volume"])
        df["ts"] = pd.to_datetime(df["ts"], format="%Y%m%d %H%M%S")
        return CandleBatch(pair, timeframe, df, "csv:histdata", "bid", "Etc/GMT+5", "tick")
    if fmt == "dukascopy":
        df = pd.read_csv(io.StringIO(text))
        df.columns = [c.strip().lower() for c in df.columns]
        tcol = "gmt time" if "gmt time" in df.columns else None
        if tcol is None:
            raise ProviderError("Dukascopy export must use 'Gmt time' (export in GMT, not local time)")
        df = df.rename(columns={tcol: "ts"})
        df["ts"] = pd.to_datetime(df["ts"], format="%d.%m.%Y %H:%M:%S.%f")
        return CandleBatch(pair, timeframe, df[["ts", "open", "high", "low", "close", "volume"]], "csv:dukascopy", "bid", "UTC", "tick")
    if fmt == "generic":
        df = pd.read_csv(io.StringIO(text))
        df.columns = [c.strip().lower() for c in df.columns]
        missing = {"ts", "open", "high", "low", "close"} - set(df.columns)
        if missing:
            raise ProviderError(f"CSV missing columns: {sorted(missing)}")
        if "volume" not in df.columns:
            df["volume"] = float("nan")
        return CandleBatch(pair, timeframe, df[["ts", "open", "high", "low", "close", "volume"]], "csv:generic", "mid", "UTC", "unknown")
    raise ProviderError(f"unknown CSV format {fmt!r}")
