"""Virtual paper portfolio. Simulated balances only — there is no connection to any broker."""
from __future__ import annotations

import csv
import io
import itertools
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone

from .timeframes import Pair


class ConversionUnavailable(Exception):
    """Raised when no price is available to convert P&L into the account currency (never guessed)."""


def convert(amount: float, from_ccy: str, to_ccy: str, mids: dict[str, float]) -> float:
    if from_ccy == to_ccy:
        return amount
    direct, inverse = f"{from_ccy}/{to_ccy}", f"{to_ccy}/{from_ccy}"
    if mids.get(direct):
        return amount * mids[direct]
    if mids.get(inverse):
        return amount / mids[inverse]
    # one-hop via USD
    if "USD" not in (from_ccy, to_ccy):
        try:
            return convert(convert(amount, from_ccy, "USD", mids), "USD", to_ccy, mids)
        except ConversionUnavailable:
            pass
    raise ConversionUnavailable(f"no price available to convert {from_ccy} to {to_ccy}")


@dataclass
class Quote:
    pair: str
    bid: float
    ask: float
    ts: str
    spread_source: str = "provider"  # provider | assumption

    @property
    def mid(self) -> float:
        return (self.bid + self.ask) / 2


@dataclass
class Position:
    id: int
    pair: str
    direction: str
    units: float
    entry_price: float
    opened_at: str
    stop: float | None = None
    target: float | None = None
    strategy: str | None = None
    status: str = "open"
    exit_price: float | None = None
    closed_at: str | None = None
    exit_reason: str | None = None
    pnl: float | None = None  # account currency, realised

    @property
    def sign(self) -> int:
        return 1 if self.direction == "long" else -1


@dataclass
class PaperPortfolio:
    account_ccy: str = "USD"
    starting_balance: float = 10_000.0
    positions: list[Position] = field(default_factory=list)
    transactions: list[dict] = field(default_factory=list)
    equity_history: list[tuple[str, float]] = field(default_factory=list)

    def __post_init__(self):
        self._ids = itertools.count(max((p.id for p in self.positions), default=0) + 1)

    # ----------------------------------------------------------- actions
    def open(self, pair: str, direction: str, units: float, quote: Quote, ts: str, stop: float | None = None,
             target: float | None = None, strategy: str | None = None) -> Position:
        Pair.parse(pair)
        if direction not in ("long", "short"):
            raise ValueError("direction must be long or short")
        if units <= 0:
            raise ValueError("units must be positive")
        price = quote.ask if direction == "long" else quote.bid
        if stop is not None and ((direction == "long" and stop >= price) or (direction == "short" and stop <= price)):
            raise ValueError("stop must be on the losing side of the entry price")
        if target is not None and ((direction == "long" and target <= price) or (direction == "short" and target >= price)):
            raise ValueError("target must be on the winning side of the entry price")
        p = Position(next(self._ids), pair, direction, units, price, ts, stop, target, strategy)
        self.positions.append(p)
        self.transactions.append({"ts": ts, "type": "open", "position_id": p.id, "pair": pair, "direction": direction,
                                  "units": units, "price": price, "spread_source": quote.spread_source})
        return p

    def close(self, position_id: int, quote: Quote, ts: str, mids: dict[str, float], reason: str = "manual") -> Position:
        p = self._get_open(position_id)
        price = quote.bid if p.direction == "long" else quote.ask
        self._finalise(p, price, ts, mids, reason)
        return p

    def check_stops(self, quotes: dict[str, Quote], mids: dict[str, float], ts: str) -> list[Position]:
        closed = []
        for p in [p for p in self.positions if p.status == "open"]:
            q = quotes.get(p.pair)
            if not q:
                continue
            px = q.bid if p.direction == "long" else q.ask
            hit_stop = p.stop is not None and ((p.sign > 0 and px <= p.stop) or (p.sign < 0 and px >= p.stop))
            hit_tgt = p.target is not None and ((p.sign > 0 and px >= p.target) or (p.sign < 0 and px <= p.target))
            if hit_stop or hit_tgt:
                self._finalise(p, px, ts, mids, "stop" if hit_stop else "target")
                closed.append(p)
        return closed

    # ----------------------------------------------------------- valuation
    def _pnl_quote(self, p: Position, exit_price: float) -> float:
        return p.sign * (exit_price - p.entry_price) * p.units

    def _finalise(self, p: Position, price: float, ts: str, mids: dict[str, float], reason: str):
        quote_ccy = Pair.parse(p.pair).quote
        pnl = convert(self._pnl_quote(p, price), quote_ccy, self.account_ccy, mids)
        p.status, p.exit_price, p.closed_at, p.exit_reason, p.pnl = "closed", price, ts, reason, round(pnl, 2)
        self.transactions.append({"ts": ts, "type": "close", "position_id": p.id, "pair": p.pair, "price": price,
                                  "reason": reason, "pnl": p.pnl})

    def _get_open(self, pid: int) -> Position:
        for p in self.positions:
            if p.id == pid and p.status == "open":
                return p
        raise KeyError(f"no open position {pid}")

    def realized(self) -> float:
        return round(sum(p.pnl or 0 for p in self.positions if p.status == "closed"), 2)

    def unrealized(self, quotes: dict[str, Quote], mids: dict[str, float]) -> tuple[float, list[str]]:
        total, missing = 0.0, []
        for p in self.positions:
            if p.status != "open":
                continue
            q = quotes.get(p.pair)
            if not q:
                missing.append(p.pair)
                continue
            px = q.bid if p.direction == "long" else q.ask
            try:
                total += convert(self._pnl_quote(p, px), Pair.parse(p.pair).quote, self.account_ccy, mids)
            except ConversionUnavailable:
                missing.append(p.pair)
        return round(total, 2), missing

    def snapshot(self, quotes: dict[str, Quote], mids: dict[str, float], ts: str) -> dict:
        unreal, missing = self.unrealized(quotes, mids)
        balance = self.starting_balance + self.realized()
        equity = balance + unreal
        self.equity_history.append((ts, round(equity, 2)))
        peak = max([self.starting_balance] + [v for _, v in self.equity_history])
        return {"account_currency": self.account_ccy, "starting_balance": self.starting_balance, "balance": round(balance, 2),
                "unrealized": unreal, "equity": round(equity, 2), "drawdown_pct": round(100 * (equity / peak - 1), 3),
                "open_positions": sum(p.status == "open" for p in self.positions),
                "valuation_missing_for": missing, "label": "VIRTUAL PAPER PORTFOLIO — simulated funds only"}

    def strategy_stats(self) -> dict:
        out: dict[str, dict] = {}
        for p in self.positions:
            if p.status != "closed":
                continue
            s = out.setdefault(p.strategy or "manual", {"trades": 0, "wins": 0, "pnl": 0.0})
            s["trades"] += 1
            s["wins"] += int((p.pnl or 0) > 0)
            s["pnl"] = round(s["pnl"] + (p.pnl or 0), 2)
        for s in out.values():
            s["win_rate"] = round(s["wins"] / s["trades"], 3) if s["trades"] else None
        return out

    def export_csv(self) -> str:
        buf = io.StringIO()
        fields = list(asdict(self.positions[0]).keys()) if self.positions else ["id"]
        w = csv.DictWriter(buf, fieldnames=fields)
        w.writeheader()
        for p in self.positions:
            w.writerow(asdict(p))
        return buf.getvalue()


def now_iso() -> str:  # pragma: no cover
    return datetime.now(timezone.utc).isoformat()
