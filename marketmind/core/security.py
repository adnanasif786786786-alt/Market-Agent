"""Password hashing (scrypt, stdlib), tokens, secret encryption (Fernet) and redaction."""
from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets

from cryptography.fernet import Fernet, InvalidToken

SCRYPT_N, SCRYPT_R, SCRYPT_P = 2 ** 15, 8, 1


def hash_password(password: str) -> str:
    validate_password(password)
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, maxmem=2 ** 26, dklen=32)
    return "scrypt${}${}${}${}${}".format(SCRYPT_N, SCRYPT_R, SCRYPT_P, base64.b64encode(salt).decode(), base64.b64encode(dk).decode())


def verify_password(password: str, encoded: str) -> bool:
    try:
        algo, n, r, p, salt_b64, dk_b64 = encoded.split("$")
        if algo != "scrypt":
            return False
        dk = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt_b64), n=int(n), r=int(r), p=int(p),
                            maxmem=2 ** 26, dklen=32)
        return hmac.compare_digest(dk, base64.b64decode(dk_b64))
    except (ValueError, TypeError):
        return False


def validate_password(pw: str) -> None:
    if len(pw) < 12:
        raise ValueError("password must be at least 12 characters")
    classes = sum(bool(re.search(p, pw)) for p in (r"[a-z]", r"[A-Z]", r"\d", r"[^A-Za-z0-9]"))
    if classes < 3:
        raise ValueError("password must mix at least three of: lowercase, uppercase, digits, symbols")


def new_token(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class SecretBox:
    """Encrypts provider credentials at rest with a key from MARKETMIND_SECRETS_KEY."""

    def __init__(self, key: str):
        if not key:
            raise ValueError("MARKETMIND_SECRETS_KEY is not set")
        self._f = Fernet(key.encode() if isinstance(key, str) else key)

    def encrypt(self, plaintext: str) -> str:
        return self._f.encrypt(plaintext.encode()).decode()

    def decrypt(self, token: str) -> str:
        try:
            return self._f.decrypt(token.encode()).decode()
        except InvalidToken as e:
            raise ValueError("cannot decrypt secret — wrong MARKETMIND_SECRETS_KEY?") from e


def generate_secrets_key() -> str:
    return Fernet.generate_key().decode()


def mask(value: str | None) -> str | None:
    if not value:
        return None
    return "•" * 8 + value[-4:] if len(value) > 8 else "•" * 8


_REDACT = [
    (re.compile(r"(Bearer\s+)[A-Za-z0-9\-._~+/]+=*", re.I), r"\1[REDACTED]"),
    (re.compile(r"(Authorization[\"']?\s*[:=]\s*[\"']?(?:apikey|token|basic)\s+)[^\s\"']+", re.I), r"\1[REDACTED]"),
    (re.compile(r"(apikey|api_key|token|access_token|refresh_token|password|secret|client_secret)(\"?\s*[:=]\s*\"?)([^\s\"&,]+)", re.I), r"\1\2[REDACTED]"),
]


def redact(text: str) -> str:
    for pat, rep in _REDACT:
        text = pat.sub(rep, text)
    return text
