"""Environment-driven configuration. Secrets are never hard-coded; see .env.example."""
from __future__ import annotations

import os
from functools import lru_cache

from pydantic import BaseModel


def _env(name: str, default: str | None = None) -> str | None:
    v = os.environ.get(name)
    return v if v not in (None, "") else default


def _bool(name: str, default: bool) -> bool:
    v = _env(name)
    return default if v is None else v.strip().lower() in ("1", "true", "yes", "on")


def _int(name: str, default: int) -> int:
    v = _env(name)
    return default if v is None else int(v)


class Settings(BaseModel):
    environment: str = "production"
    database_url: str = "postgresql+psycopg2://marketmind:marketmind@db:5432/marketmind"
    redis_url: str = "redis://redis:6379/0"
    secrets_key: str | None = None
    app_base_url: str = "http://localhost:8000"
    cookie_secure: bool = True
    session_hours: int = 12
    display_timezone: str = "UTC"
    log_level: str = "INFO"

    market_data_provider: str = "twelvedata"     # twelvedata | oanda | none
    twelvedata_price_mode: str = "unknown"       # realtime | delayed | unknown (depends on your Twelve Data plan)
    oanda_env: str = "practice"                  # practice | live  (read-only use either way)
    calendar_provider: str = "tradingeconomics"  # tradingeconomics | fmp | none
    fmp_base_url: str = "https://financialmodelingprep.com/stable"

    email_backend: str = "smtp"                  # smtp | gmail_api | none
    smtp_host: str = "smtp.gmail.com"
    smtp_port: int = 587
    smtp_from: str | None = None
    gmail_sender: str | None = None
    alert_recipients: list[str] = []
    max_emails_per_hour: int = 12

    ai_provider: str = "none"                    # none | ollama | openai_compatible | anthropic
    ollama_url: str = "http://ollama:11434"
    ollama_model: str = "llama3.1"
    openai_base_url: str = "https://api.openai.com/v1"
    openai_model: str = "gpt-4o-mini"
    anthropic_model: str = "claude-sonnet-4-5"

    healthcheck_ping_url: str | None = None
    admin_email: str | None = None
    admin_initial_password: str | None = None
    history_days: int = 730
    rate_limit_per_minute: int = 120
    login_rate_limit_per_minute: int = 10


# Names of credentials that may be supplied via env OR stored encrypted in the DB by an admin.
CREDENTIAL_NAMES = {
    "twelvedata": ["TWELVEDATA_API_KEY"],
    "oanda": ["OANDA_API_TOKEN", "OANDA_ACCOUNT_ID"],
    "tradingeconomics": ["TRADINGECONOMICS_API_KEY"],
    "fmp": ["FMP_API_KEY"],
    "smtp": ["SMTP_USERNAME", "SMTP_PASSWORD"],
    "gmail_api": ["GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "GMAIL_REFRESH_TOKEN"],
    "openai_compatible": ["OPENAI_API_KEY"],
    "anthropic": ["ANTHROPIC_API_KEY"],
}


@lru_cache
def get_settings() -> Settings:
    return Settings(
        environment=_env("ENVIRONMENT", "production"),
        database_url=_env("DATABASE_URL", Settings.model_fields["database_url"].default),
        redis_url=_env("REDIS_URL", "redis://redis:6379/0"),
        secrets_key=_env("MARKETMIND_SECRETS_KEY"),
        app_base_url=_env("APP_BASE_URL", "http://localhost:8000"),
        cookie_secure=_bool("COOKIE_SECURE", True),
        session_hours=_int("SESSION_HOURS", 12),
        display_timezone=_env("DISPLAY_TIMEZONE", "UTC"),
        log_level=_env("LOG_LEVEL", "INFO"),
        market_data_provider=_env("MARKET_DATA_PROVIDER", "twelvedata"),
        twelvedata_price_mode=_env("TWELVEDATA_PRICE_MODE", "unknown"),
        oanda_env=_env("OANDA_ENV", "practice"),
        calendar_provider=_env("CALENDAR_PROVIDER", "tradingeconomics"),
        fmp_base_url=_env("FMP_BASE_URL", "https://financialmodelingprep.com/stable"),
        email_backend=_env("EMAIL_BACKEND", "smtp"),
        smtp_host=_env("SMTP_HOST", "smtp.gmail.com"),
        smtp_port=_int("SMTP_PORT", 587),
        smtp_from=_env("SMTP_FROM"),
        gmail_sender=_env("GMAIL_SENDER"),
        alert_recipients=[x.strip() for x in (_env("ALERT_RECIPIENTS", "") or "").split(",") if x.strip()],
        max_emails_per_hour=_int("MAX_EMAILS_PER_HOUR", 12),
        ai_provider=_env("AI_PROVIDER", "none"),
        ollama_url=_env("OLLAMA_URL", "http://ollama:11434"),
        ollama_model=_env("OLLAMA_MODEL", "llama3.1"),
        openai_base_url=_env("OPENAI_BASE_URL", "https://api.openai.com/v1"),
        openai_model=_env("OPENAI_MODEL", "gpt-4o-mini"),
        anthropic_model=_env("ANTHROPIC_MODEL", "claude-sonnet-4-5"),
        healthcheck_ping_url=_env("HEALTHCHECK_PING_URL"),
        admin_email=_env("ADMIN_EMAIL"),
        admin_initial_password=_env("ADMIN_INITIAL_PASSWORD"),
        history_days=_int("HISTORY_DAYS", 730),
        rate_limit_per_minute=_int("RATE_LIMIT_PER_MINUTE", 120),
        login_rate_limit_per_minute=_int("LOGIN_RATE_LIMIT_PER_MINUTE", 10),
    )
