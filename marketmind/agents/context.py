"""Builds providers from configuration + stored credentials. Missing credentials surface as NotConfigured
errors with an exact instruction — the system never falls back to simulated data."""
from __future__ import annotations

from ..config import Settings, get_settings
from ..db import repo
from ..providers.base import MarketDataProvider, NotConfigured, RateLimiter
from ..providers.email_ai import AIProvider, AnthropicAI, GmailApiSender, OllamaAI, OpenAICompatibleAI, SmtpSender
from ..providers.market_data import OandaProvider, TwelveDataProvider
from ..providers.news_calendar import FmpCalendar, RssNewsProvider, TradingEconomicsCalendar

_limiter: RateLimiter | None = None


def set_rate_limiter(fn: RateLimiter | None) -> None:
    global _limiter
    _limiter = fn


def market_provider(conn, s: Settings | None = None) -> MarketDataProvider:
    s = s or get_settings()
    if s.market_data_provider == "twelvedata":
        return TwelveDataProvider(repo.credential(conn, "twelvedata", "TWELVEDATA_API_KEY"), s.twelvedata_price_mode, _limiter)
    if s.market_data_provider == "oanda":
        return OandaProvider(repo.credential(conn, "oanda", "OANDA_API_TOKEN"), repo.credential(conn, "oanda", "OANDA_ACCOUNT_ID"),
                             s.oanda_env, _limiter)
    raise NotConfigured("No market data provider selected: set MARKET_DATA_PROVIDER to 'twelvedata' or 'oanda'")


def calendar_provider(conn, s: Settings | None = None):
    s = s or get_settings()
    if s.calendar_provider == "tradingeconomics":
        return TradingEconomicsCalendar(repo.credential(conn, "tradingeconomics", "TRADINGECONOMICS_API_KEY"), _limiter)
    if s.calendar_provider == "fmp":
        return FmpCalendar(repo.credential(conn, "fmp", "FMP_API_KEY"), s.fmp_base_url, _limiter)
    raise NotConfigured("No economic calendar provider selected: set CALENDAR_PROVIDER to 'tradingeconomics' or 'fmp'")


def news_provider() -> RssNewsProvider:
    return RssNewsProvider(_limiter)


def email_sender(conn, s: Settings | None = None):
    s = s or get_settings()
    if s.email_backend == "smtp":
        return SmtpSender(s.smtp_host, s.smtp_port, repo.credential(conn, "smtp", "SMTP_USERNAME"),
                          repo.credential(conn, "smtp", "SMTP_PASSWORD"), s.smtp_from)
    if s.email_backend == "gmail_api":
        return GmailApiSender(repo.credential(conn, "gmail_api", "GMAIL_CLIENT_ID"), repo.credential(conn, "gmail_api", "GMAIL_CLIENT_SECRET"),
                              repo.credential(conn, "gmail_api", "GMAIL_REFRESH_TOKEN"), s.gmail_sender)
    raise NotConfigured("Email is disabled: set EMAIL_BACKEND to 'smtp' or 'gmail_api'")


def ai_provider(conn, s: Settings | None = None) -> AIProvider | None:
    s = s or get_settings()
    try:
        if s.ai_provider == "ollama":
            return OllamaAI(s.ollama_url, s.ollama_model)
        if s.ai_provider == "openai_compatible":
            return OpenAICompatibleAI(s.openai_base_url, repo.credential(conn, "openai_compatible", "OPENAI_API_KEY"), s.openai_model)
        if s.ai_provider == "anthropic":
            return AnthropicAI(repo.credential(conn, "anthropic", "ANTHROPIC_API_KEY"), s.anthropic_model)
    except NotConfigured:
        return None  # AI is optional: deterministic templates are used instead
    return None
