"""Transparent research-opportunity ranking.

Every component score, weight and rule is returned with the result so the dashboard can show exactly why
a pair ranked where it did. If no pair meets the configured criteria, the result list of qualifying
opportunities is empty — nothing is manufactured.
"""
from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone


@dataclass
class RankingWeights:
    trend: float = 0.20
    momentum: float = 0.15
    mtf: float = 0.25
    strategy: float = 0.30
    news: float = 0.10


@dataclass
class ResearchCriteria:
    min_score: float = 0.45
    min_data_quality: float = 0.8
    min_agreeing_strategies: int = 2
    max_event_risk: float = 0.7
    allow_mtf_conflicts: bool = False


@dataclass
class StrategySignal:
    slug: str
    direction: int  # +1 / -1
    timeframe: str
    oos_profit_factor: float | None = None
    oos_trades: int = 0


@dataclass
class PairEvidence:
    pair: str
    observed_price: float | None
    observed_at: str | None
    provider: str | None
    trend_score: float = 0.0          # -1..1 (primary timeframe)
    momentum_score: float = 0.0       # -1..1
    mtf: dict = field(default_factory=dict)              # output of mtf.multi_timeframe
    atr_percentile: float | None = None                  # 0..1
    news: list[dict] = field(default_factory=list)       # {"headline","bias": -1..1 for pair,"relevance": 0..1,"nature"}
    events: list[dict] = field(default_factory=list)     # {"event","currency","importance": 1..3,"hours_until"}
    signals: list[StrategySignal] = field(default_factory=list)
    strategies_evaluated: int = 0
    freshness: str = "no_data"                           # fresh | stale | market_closed | no_data
    missing_ratio: float = 0.0


def strategy_credibility(sig: StrategySignal) -> float:
    """Weight of a strategy's vote, based only on its out-of-sample record."""
    if sig.oos_trades >= 30 and sig.oos_profit_factor is not None:
        return float(min(1.0, max(0.1, 0.3 + (sig.oos_profit_factor - 1.0) * 1.4)))
    return 0.2  # unvalidated or small sample: weak vote


def data_quality_score(freshness: str, missing_ratio: float) -> float:
    base = {"fresh": 1.0, "market_closed": 0.9, "stale": 0.4, "no_data": 0.0}.get(freshness, 0.0)
    return round(max(0.0, base - min(missing_ratio, 0.5)), 3)


def event_risk_score(events: list[dict]) -> tuple[float, list[str]]:
    risk, notes = 0.0, []
    for e in events:
        h = e.get("hours_until")
        if h is None or h < -1 or h > 24:
            continue
        r = 1.0 if h <= 2 else 0.7 if h <= 12 else 0.4
        imp = int(e.get("importance", 1))
        r *= {3: 1.0, 2: 0.5}.get(imp, 0.15)
        if r > risk:
            risk = r
        if imp >= 2:
            notes.append(f"{e.get('event')} ({e.get('currency')}) in {h:.1f}h")
    return round(risk, 3), notes


def volatility_suitability(p: float | None) -> tuple[float, str | None]:
    if p is None:
        return 0.5, "Volatility regime unknown."
    if p >= 0.95:
        return 0.3, "Volatility is in the top 5% of the last 200 bars — whipsaw and gap risk elevated."
    if p <= 0.05:
        return 0.5, "Volatility is unusually low — moves may lack follow-through."
    return 1.0, None


def rank_pair(ev: PairEvidence, w: RankingWeights | None = None, crit: ResearchCriteria | None = None) -> dict:
    w, crit = w or RankingWeights(), crit or ResearchCriteria()
    supporting, conflicting, avoid = [], [], []

    # directional components (-1..1)
    strat_sum = sum(s.direction * strategy_credibility(s) for s in ev.signals)
    strat_score = math.tanh(strat_sum)
    news_sum = sum(n.get("bias", 0) * n.get("relevance", 0) * (0.5 if n.get("nature") == "rumor" else 1.0) for n in ev.news)
    news_score = math.tanh(news_sum)
    mtf_score = float(ev.mtf.get("agreement", 0.0)) if ev.mtf.get("status") == "ok" else 0.0
    comps = {"trend": ev.trend_score, "momentum": ev.momentum_score, "mtf": mtf_score,
             "strategy": strat_score, "news": news_score}
    directional = sum(getattr(w, k) * v for k, v in comps.items()) / sum(asdict(w).values())
    direction = 1 if directional > 0 else -1 if directional < 0 else 0
    dir_word = "bullish" if direction > 0 else "bearish" if direction < 0 else "neutral"

    # quality / risk multipliers (0..1)
    dq = data_quality_score(ev.freshness, ev.missing_ratio)
    er, er_notes = event_risk_score(ev.events)
    vs, vs_note = volatility_suitability(ev.atr_percentile)
    score = abs(directional) * (0.5 + 0.5 * vs) * dq * (1 - 0.5 * er)

    agreeing = [s for s in ev.signals if s.direction == direction]
    opposing = [s for s in ev.signals if s.direction == -direction]
    for name, v in comps.items():
        if direction and abs(v) >= 0.2:
            (supporting if math.copysign(1, v) == direction else conflicting).append(f"{name} component {v:+.2f}")
    for s in agreeing:
        supporting.append(f"{s.slug} ({s.timeframe}) signals {dir_word}; out-of-sample PF "
                          f"{'n/a' if s.oos_profit_factor is None else s.oos_profit_factor} over {s.oos_trades} trades")
    for s in opposing:
        conflicting.append(f"{s.slug} ({s.timeframe}) signals the opposite direction")
    for c in ev.mtf.get("conflicts", []):
        conflicting.append("Timeframe conflict: " + c["explanation"])
    for n in ev.news:
        if direction and n.get("bias", 0) * direction < -0.1:
            conflicting.append(f"News leans the other way: {n.get('headline', '')[:120]}")

    # explicit criteria
    if dq < crit.min_data_quality:
        avoid.append(f"Data quality {dq:.2f} below the {crit.min_data_quality:.2f} minimum ({ev.freshness}).")
    if len(agreeing) < crit.min_agreeing_strategies:
        avoid.append(f"Only {len(agreeing)} strategies agree (minimum {crit.min_agreeing_strategies}).")
    if er > crit.max_event_risk:
        avoid.append("High-impact event risk: " + "; ".join(er_notes))
    elif er_notes:
        conflicting.append("Scheduled events nearby: " + "; ".join(er_notes))
    if ev.mtf.get("conflicts") and not crit.allow_mtf_conflicts:
        avoid.append("Timeframes disagree — see conflicts.")
    if ev.mtf.get("status") != "ok":
        avoid.append("Multi-timeframe confirmation unavailable (insufficient history).")
    if vs_note:
        (avoid if vs < 0.5 else conflicting).append(vs_note)
    if score < crit.min_score:
        avoid.append(f"Composite score {score:.2f} below the {crit.min_score:.2f} threshold.")
    if all(s.oos_trades < 30 for s in agreeing) and agreeing:
        avoid.append("Agreeing strategies lack a 30-trade out-of-sample record.")
    qualifies = direction != 0 and not any(
        a for a in avoid if not a.startswith("Agreeing strategies lack"))

    validated = any(s.oos_trades >= 30 for s in agreeing)
    if qualifies and validated and score >= 0.65 and not conflicting and len(agreeing) >= 3:
        confidence = "high"
    elif qualifies:
        confidence = "medium"
    else:
        confidence = "low"
    return {
        "pair": ev.pair, "direction": dir_word, "score": round(score, 4), "directional_score": round(directional, 4),
        "qualifies": qualifies, "confidence": confidence,
        "components": {k: round(v, 4) for k, v in comps.items()},
        "multipliers": {"data_quality": dq, "event_risk": er, "volatility_suitability": vs},
        "weights": asdict(w), "criteria": asdict(crit),
        "agreeing_strategies": len(agreeing), "strategies_evaluated": ev.strategies_evaluated,
        "supporting": supporting, "conflicting": conflicting, "reasons_to_avoid": avoid,
        "observed_price": ev.observed_price, "observed_at": ev.observed_at, "provider": ev.provider,
        "disclaimer": "Research observation from historical/current data. Not a prediction and not a trade instruction.",
    }


def rank_all(evidence: list[PairEvidence], w: RankingWeights | None = None, crit: ResearchCriteria | None = None) -> dict:
    ranked = sorted((rank_pair(e, w, crit) for e in evidence), key=lambda r: r["score"], reverse=True)
    opportunities = [r for r in ranked if r["qualifies"]]
    return {"generated_at": datetime.now(timezone.utc).isoformat(), "ranked": ranked, "opportunities": opportunities,
            "summary": (f"{len(opportunities)} of {len(ranked)} pairs met the research criteria."
                        if opportunities else "No pair met the configured research criteria in this scan.")}
