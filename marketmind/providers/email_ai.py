"""Email senders (SMTP incl. Gmail app password; Gmail API) and optional AI text providers."""
from __future__ import annotations

import base64
import smtplib
import ssl
from email.message import EmailMessage

from ..core import ai_guard
from .base import HttpClient, NotConfigured, ProviderError


def build_message(sender: str, to: list[str], subject: str, html: str, text: str) -> EmailMessage:
    msg = EmailMessage()
    msg["From"], msg["To"], msg["Subject"] = sender, ", ".join(to), subject
    msg.set_content(text)
    msg.add_alternative(html, subtype="html")
    return msg


class SmtpSender:
    """Works with Gmail (smtp.gmail.com:587 + 16-character App Password; account needs 2-Step Verification)."""

    name = "smtp"

    def __init__(self, host: str, port: int, username: str | None, password: str | None, sender: str | None):
        if not (username and password):
            raise NotConfigured("SMTP credentials missing: set SMTP_USERNAME and SMTP_PASSWORD (Gmail: use an App Password)")
        self.host, self.port, self.user, self.pw = host, port, username, password
        self.sender = sender or username

    def send(self, to: list[str], subject: str, html: str, text: str) -> None:
        msg = build_message(self.sender, to, subject, html, text)
        ctx = ssl.create_default_context()
        if self.port == 465:
            with smtplib.SMTP_SSL(self.host, self.port, context=ctx, timeout=30) as s:
                s.login(self.user, self.pw)
                s.send_message(msg)
        else:
            with smtplib.SMTP(self.host, self.port, timeout=30) as s:
                s.starttls(context=ctx)
                s.login(self.user, self.pw)
                s.send_message(msg)


class GmailApiSender:
    """Gmail API via OAuth2 refresh token (scope: https://www.googleapis.com/auth/gmail.send)."""

    name = "gmail_api"
    TOKEN_URL = "https://oauth2.googleapis.com/token"
    SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"

    def __init__(self, client_id: str | None, client_secret: str | None, refresh_token: str | None, sender: str | None):
        if not (client_id and client_secret and refresh_token and sender):
            raise NotConfigured("Gmail API needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN and GMAIL_SENDER")
        self.cid, self.secret, self.refresh, self.sender = client_id, client_secret, refresh_token, sender
        self.http = HttpClient("gmail_api")

    def send(self, to: list[str], subject: str, html: str, text: str) -> None:
        tok = self.http.post(self.TOKEN_URL, data={"client_id": self.cid, "client_secret": self.secret,
                                                   "refresh_token": self.refresh, "grant_type": "refresh_token"})
        access = tok.get("access_token")
        if not access:
            raise ProviderError("gmail_api: could not obtain access token")
        raw = base64.urlsafe_b64encode(build_message(self.sender, to, subject, html, text).as_bytes()).decode()
        self.http.post(self.SEND_URL, json={"raw": raw}, headers={"Authorization": f"Bearer {access}"})


# ------------------------------------------------------------------ optional AI
SYSTEM_PROMPT = ("You are a cautious FX research assistant. Explain the supplied facts in plain English in at most 120 words. "
                 "Use ONLY numbers that appear in the facts. Never predict prices, never give trading instructions, "
                 "never express certainty. Mention conflicting evidence and uncertainty.")


class AIProvider:
    name = "none"

    def complete(self, system: str, prompt: str) -> str:  # pragma: no cover - interface
        raise NotImplementedError


class OllamaAI(AIProvider):
    name = "ollama"

    def __init__(self, url: str, model: str):
        self.url, self.model, self.http = url.rstrip("/"), model, HttpClient("ollama", timeout=60)

    def complete(self, system, prompt):
        r = self.http.post(f"{self.url}/api/generate", json={"model": self.model, "system": system, "prompt": prompt, "stream": False,
                                                             "options": {"temperature": 0.2}})
        return r.get("response", "")


class OpenAICompatibleAI(AIProvider):
    name = "openai_compatible"

    def __init__(self, base_url: str, api_key: str | None, model: str):
        if not api_key:
            raise NotConfigured("OPENAI_API_KEY missing")
        self.base, self.key, self.model, self.http = base_url.rstrip("/"), api_key, model, HttpClient("openai_compatible", timeout=60)

    def complete(self, system, prompt):
        r = self.http.post(f"{self.base}/chat/completions", headers={"Authorization": f"Bearer {self.key}"},
                           json={"model": self.model, "temperature": 0.2,
                                 "messages": [{"role": "system", "content": system}, {"role": "user", "content": prompt}]})
        return r["choices"][0]["message"]["content"]


class AnthropicAI(AIProvider):
    name = "anthropic"

    def __init__(self, api_key: str | None, model: str):
        if not api_key:
            raise NotConfigured("ANTHROPIC_API_KEY missing")
        self.key, self.model, self.http = api_key, model, HttpClient("anthropic", timeout=60)

    def complete(self, system, prompt):
        r = self.http.post("https://api.anthropic.com/v1/messages",
                           headers={"x-api-key": self.key, "anthropic-version": "2023-06-01"},
                           json={"model": self.model, "max_tokens": 400, "system": system,
                                 "messages": [{"role": "user", "content": prompt}]})
        return "".join(b.get("text", "") for b in r.get("content", []))


def explain(ai: AIProvider | None, facts: str, fallback: str) -> tuple[str, str]:
    """Return (text, source). AI output is used only if it passes the numeric/certainty guard."""
    if ai is None:
        return fallback, "template"
    try:
        out = ai.complete(SYSTEM_PROMPT, f"Facts:\n{facts}\n\nExplain these facts.")
    except Exception:  # noqa: BLE001 - AI is optional; never break analysis
        return fallback, "template (AI unavailable)"
    ok, _reason = ai_guard.check(out, facts)
    return (out.strip(), f"ai:{ai.name}") if ok else (fallback, "template (AI output rejected by guard)")
