"""Hypothetical, educational market scenarios. Never live trade instructions; nothing is executed."""
from __future__ import annotations

from .price_action import Level

LABEL = "SIMULATED RESEARCH SCENARIO — educational only, not a trade instruction. No order is placed."


def _rr(entry: float, invalidation: float, target: float) -> float | None:
    risk = abs(entry - invalidation)
    return round(abs(target - entry) / risk, 2) if risk > 0 else None


def _directional(direction: int, price: float, atr: float, levels: list[Level], digits: int) -> dict:
    above = sorted(lv.price for lv in levels if lv.price > price)
    below = sorted((lv.price for lv in levels if lv.price < price), reverse=True)
    if direction > 0:
        zone = (price - 0.25 * atr, price + 0.05 * atr)
        nearest_support = below[0] if below else None
        inval = min(nearest_support - 0.2 * atr, price - 1.0 * atr) if nearest_support else price - 1.5 * atr
        entry_mid = sum(zone) / 2
        risk = entry_mid - inval
        tgts = [t for t in above if t - entry_mid >= 1.0 * risk][:2] or [entry_mid + 1.5 * risk, entry_mid + 2.5 * risk]
        basis = "nearest resistance levels" if above and tgts[0] in above else "1.5R / 2.5R multiples (no resistance level found)"
    else:
        zone = (price - 0.05 * atr, price + 0.25 * atr)
        nearest_res = above[0] if above else None
        inval = max(nearest_res + 0.2 * atr, price + 1.0 * atr) if nearest_res else price + 1.5 * atr
        entry_mid = sum(zone) / 2
        risk = inval - entry_mid
        tgts = [t for t in below if entry_mid - t >= 1.0 * risk][:2] or [entry_mid - 1.5 * risk, entry_mid - 2.5 * risk]
        basis = "nearest support levels" if below and tgts[0] in below else "1.5R / 2.5R multiples (no support level found)"
    r = lambda x: round(x, digits)  # noqa: E731
    return {"entry_zone": [r(zone[0]), r(zone[1])], "invalidation": r(inval), "targets": [r(t) for t in tgts],
            "risk_reward": [_rr(entry_mid, inval, t) for t in tgts], "target_basis": basis}


def build_scenarios(ranked: dict, price: float, atr: float, levels: list[Level], pip: float,
                    news: list[dict] | None = None) -> list[dict]:
    """Bullish, bearish and neutral scenarios for one pair. The ranked direction (if any) is listed first."""
    if price is None or atr is None or atr <= 0:
        return []
    digits = 3 if pip == 0.01 else 5
    base = {"pair": ranked["pair"], "observed_price": price, "observed_at": ranked.get("observed_at"),
            "provider": ranked.get("provider"), "label": LABEL,
            "supporting_evidence": ranked.get("supporting", [])[:6],
            "relevant_news": [n.get("headline") for n in (news or [])][:5]}
    bull = {**base, "kind": "bullish", **_directional(1, price, atr, levels, digits),
            "conditions": "Hypothetically holds only if price stays above the invalidation level and bullish evidence persists.",
            "risks": ["Scheduled data or central-bank surprises", "Spread widening around news", "Trend reversal"]}
    bear = {**base, "kind": "bearish", **_directional(-1, price, atr, levels, digits),
            "conditions": "Hypothetically holds only if price stays below the invalidation level and bearish evidence persists.",
            "risks": ["Scheduled data or central-bank surprises", "Short squeezes", "Trend reversal"]}
    sup = max((lv.price for lv in levels if lv.price < price), default=round(price - atr, digits))
    res = min((lv.price for lv in levels if lv.price > price), default=round(price + atr, digits))
    neutral = {**base, "kind": "neutral", "range": [sup, res],
               "conditions": f"Price rotates between {sup} and {res}; no directional view is formed.",
               "risks": ["A break of either boundary invalidates the range view"]}
    order = {"bullish": [bull, bear, neutral], "bearish": [bear, bull, neutral]}.get(ranked.get("direction"), [neutral, bull, bear])
    order[0]["role"] = "primary"
    for s in order[1:]:
        s["role"] = "alternative"
    limits = ["Levels are derived from past swings and ATR and may not hold.",
              "Historical statistics do not predict future outcomes.",
              f"Confidence of the underlying observation: {ranked.get('confidence', 'low')}."]
    for s in order:
        s["limitations"] = limits
    return order
