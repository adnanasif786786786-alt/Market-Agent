"""Guardrails for optional AI-generated prose.

AI text may explain, never compute. ``check`` rejects text that introduces numbers absent from the facts
supplied, or that uses certainty language. Callers fall back to deterministic template text on rejection.
"""
from __future__ import annotations

import re

_NUM = re.compile(r"(?<![A-Za-z])[-+]?\d+(?:[.,]\d+)*%?")
CERTAINTY = ["guarantee", "guaranteed", "certain to", "will definitely", "can't lose", "cannot lose", "risk-free",
             "sure thing", "100% sure", "will surely", "no risk"]


def _norm(tok: str) -> str:
    t = tok.replace(",", "").rstrip("%").lstrip("+")
    try:
        f = float(t)
    except ValueError:
        return t
    return f"{f:.6g}"


def numbers_in(text: str) -> set[str]:
    return {_norm(m.group()) for m in _NUM.finditer(text)}


def check(ai_text: str, facts_text: str) -> tuple[bool, str]:
    if not ai_text or not ai_text.strip():
        return False, "empty"
    low = ai_text.lower()
    for w in CERTAINTY:
        if w in low:
            return False, f"certainty language: {w!r}"
    allowed = numbers_in(facts_text) | {"1", "2", "3", "4", "5"}  # list ordinals
    extra = numbers_in(ai_text) - allowed
    if extra:
        return False, f"numbers not present in facts: {sorted(extra)[:5]}"
    return True, "ok"
