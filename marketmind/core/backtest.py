"""Event-driven historical backtester (research only — simulated trades, no orders).

Bias controls
-------------
* Look-ahead: signals are evaluated on the CLOSE of bar t and filled at the OPEN of bar t+1. Stops/targets
  use ATR from the signal bar. Strategies themselves are verified causal by ``check_causality``.
* Intrabar ambiguity: if a bar touches both stop and target, the STOP is assumed first (conservative).
  Gaps through a stop fill at the bar's open.
* Costs: half the configured spread plus slippage is paid on entry and again on exit; optional commission
  (in pips, round trip).
* Data selection: walk-forward folds choose parameters on in-sample data only and report out-of-sample
  results separately. Results are only as representative as the data supplied.

Prices are assumed to be mid prices (as provided by most data vendors).
"""
from __future__ import annotations

import itertools
import math
from dataclasses import asdict, dataclass, field

import numpy as np
import pandas as pd

from . import indicators as ind
from .strategies.base import Strategy
from .timeframes import Timeframe, pip_size


@dataclass
class CostModel:
    spread_pips: float = 1.0
    slippage_pips: float = 0.2
    commission_pips: float = 0.0  # round trip

    def __post_init__(self):
        if min(self.spread_pips, self.slippage_pips, self.commission_pips) < 0:
            raise ValueError("costs must be non-negative")


@dataclass
class BacktestConfig:
    initial_equity: float = 10_000.0
    risk_per_trade: float = 0.01  # fraction of equity risked per simulated trade
    costs: CostModel = field(default_factory=CostModel)
    allow_short: bool = True

    def __post_init__(self):
        if not 0 < self.risk_per_trade <= 0.1:
            raise ValueError("risk_per_trade must be in (0, 0.1]")
        if isinstance(self.costs, dict):
            self.costs = CostModel(**self.costs)


@dataclass
class Trade:
    direction: str
    entry_ts: str
    entry_price: float
    stop: float
    target: float
    exit_ts: str | None = None
    exit_price: float | None = None
    exit_reason: str | None = None
    pips: float | None = None
    r_multiple: float | None = None
    bars_held: int = 0
    sample: str = "full"

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class BacktestResult:
    trades: list[Trade]
    metrics: dict
    equity_curve: list[tuple[str, float]]

    def to_dict(self) -> dict:
        return {"metrics": self.metrics, "trades": [t.to_dict() for t in self.trades],
                "equity_curve": self.equity_curve}


def run_backtest(df: pd.DataFrame, strategy: Strategy, tf: Timeframe, pair: str,
                 config: BacktestConfig | None = None, trade_from: int = 0, trade_to: int | None = None,
                 sample: str = "full") -> BacktestResult:
    """Simulate ``strategy`` on ``df``. Entries are only allowed for fills in [trade_from, trade_to);
    any position still open at ``trade_to - 1`` is closed at that bar's close ("end_of_window")."""
    cfg = config or BacktestConfig()
    n = len(df)
    trade_to = n if trade_to is None else min(trade_to, n)
    pip = pip_size(pair)
    half_cost = (cfg.costs.spread_pips / 2 + cfg.costs.slippage_pips) * pip
    commission = cfg.costs.commission_pips * pip

    sig = strategy.signals(df, tf)
    le, se = sig["long_entry"].to_numpy(), sig["short_entry"].to_numpy()
    lx, sx = sig["long_exit"].to_numpy(), sig["short_exit"].to_numpy()
    a = ind.atr(df, int(strategy.params.get("atr_n", 14))).to_numpy()
    o, h, l, c = (df[k].to_numpy(dtype=float) for k in ("open", "high", "low", "close"))
    ts = df.index
    stop_mult, rr, max_bars = float(strategy.params["stop_atr"]), float(strategy.params["rr"]), int(strategy.params["max_bars"])

    trades: list[Trade] = []
    pos: dict | None = None
    pending_entry: int = 0  # +1 long, -1 short
    pending_atr = math.nan
    pending_exit = False

    def close(i: int, raw_price: float, reason: str):
        nonlocal pos
        d = pos["dir"]
        fill = raw_price - d * half_cost
        pnl = d * (fill - pos["entry"]) - commission
        risk = abs(pos["entry"] - pos["stop"])
        t = pos["trade"]
        t.exit_ts, t.exit_price, t.exit_reason = ts[i].isoformat(), round(fill, 6), reason
        t.pips = round(pnl / pip, 2)
        t.r_multiple = round(pnl / risk, 4) if risk > 0 else 0.0
        t.bars_held = i - pos["i"]
        trades.append(t)
        pos = None

    for i in range(n):
        # 1) orders decided at the previous close execute at this open
        if pos is not None and pending_exit:
            close(i, o[i], pos.pop("exit_reason", "signal"))
        pending_exit = False
        if pos is None and pending_entry and trade_from <= i < trade_to - 1 and not math.isnan(pending_atr):
            d = pending_entry
            entry = o[i] + d * half_cost
            dist = stop_mult * pending_atr
            stop = entry - d * dist
            target = entry + d * rr * dist
            t = Trade("long" if d > 0 else "short", ts[i].isoformat(), round(entry, 6), round(stop, 6), round(target, 6), sample=sample)
            pos = {"dir": d, "entry": entry, "stop": stop, "target": target, "i": i, "trade": t}
        pending_entry = 0

        # 2) intrabar stop / target (stop first if both touched)
        if pos is not None:
            d, stop, target = pos["dir"], pos["stop"], pos["target"]
            if d > 0:
                if o[i] <= stop and i > pos["i"]:
                    close(i, o[i], "stop_gap")
                elif l[i] <= stop:
                    close(i, stop, "stop")
                elif h[i] >= target:
                    close(i, target, "target")
            else:
                if o[i] >= stop and i > pos["i"]:
                    close(i, o[i], "stop_gap")
                elif h[i] >= stop:
                    close(i, stop, "stop")
                elif l[i] <= target:
                    close(i, target, "target")
            # stop/target are quoted at the level; close() applies exit costs (half spread + slippage).

        # 3) end of window
        if pos is not None and i >= trade_to - 1:
            close(i, c[i], "end_of_window")
            continue
        if i >= trade_to - 1:
            continue

        # 4) evaluate signals on this close
        if pos is not None:
            d = pos["dir"]
            if (d > 0 and (lx[i] or se[i])) or (d < 0 and (sx[i] or le[i])):
                pending_exit = True
                pos["exit_reason"] = "signal"
            elif i - pos["i"] + 1 >= max_bars:
                pending_exit = True
                pos["exit_reason"] = "max_bars"
        flat_next = pos is None or pending_exit
        if flat_next:
            if le[i]:
                pending_entry, pending_atr = 1, a[i]
            elif se[i] and cfg.allow_short:
                pending_entry, pending_atr = -1, a[i]

    if pos is not None:  # pragma: no cover - guarded by end_of_window
        close(n - 1, c[n - 1], "end_of_data")

    curve = equity_curve(trades, cfg)
    metrics = compute_metrics(trades, cfg, curve, tf)
    metrics.update({"pair": pair, "timeframe": tf.value, "strategy": strategy.slug, "params": strategy.params,
                    "bars": int(max(trade_to - trade_from, 0)), "sample": sample,
                    "period_start": ts[trade_from].isoformat() if n and trade_from < n else None,
                    "period_end": ts[trade_to - 1].isoformat() if n and trade_to > 0 else None})
    return BacktestResult(trades, metrics, curve)


def equity_curve(trades: list[Trade], cfg: BacktestConfig) -> list[tuple[str, float]]:
    eq = cfg.initial_equity
    curve = []
    for t in sorted(trades, key=lambda x: x.exit_ts or ""):
        eq *= 1 + cfg.risk_per_trade * (t.r_multiple or 0.0)
        curve.append((t.exit_ts, round(eq, 2)))
    return curve


def compute_metrics(trades: list[Trade], cfg: BacktestConfig, curve: list[tuple[str, float]], tf: Timeframe) -> dict:
    n = len(trades)
    if n == 0:
        return {"total_trades": 0, "note": "No simulated trades met the strategy rules in this period."}
    r = np.array([t.r_multiple for t in trades], dtype=float)
    pips = np.array([t.pips for t in trades], dtype=float)
    wins, losses = r[r > 0], r[r <= 0]
    gross_win, gross_loss = wins.sum(), -losses.sum()
    eq = np.array([cfg.initial_equity] + [v for _, v in curve])
    peak = np.maximum.accumulate(eq)
    dd = (eq - peak) / peak
    m = {
        "total_trades": n,
        "long_trades": sum(t.direction == "long" for t in trades),
        "short_trades": sum(t.direction == "short" for t in trades),
        "win_rate": round(len(wins) / n, 4),
        "profit_factor": round(gross_win / gross_loss, 3) if gross_loss > 0 else None,
        "avg_r": round(r.mean(), 4),
        "avg_win_r": round(wins.mean(), 4) if len(wins) else None,
        "avg_loss_r": round(losses.mean(), 4) if len(losses) else None,
        "payoff_ratio": round(wins.mean() / -losses.mean(), 3) if len(wins) and len(losses) and losses.mean() < 0 else None,
        "expectancy_r": round(r.mean(), 4),
        "avg_return_pct": round(100 * cfg.risk_per_trade * r.mean(), 4),
        "total_return_pct": round(100 * (eq[-1] / eq[0] - 1), 3),
        "max_drawdown_pct": round(100 * dd.min(), 3),
        "total_pips": round(pips.sum(), 1),
        "avg_pips": round(pips.mean(), 2),
        "avg_bars_held": round(float(np.mean([t.bars_held for t in trades])), 1),
        "exit_reasons": pd.Series([t.exit_reason for t in trades]).value_counts().to_dict(),
        "costs": asdict(cfg.costs),
        "risk_per_trade": cfg.risk_per_trade,
        "drawdown_note": "Drawdown is measured on closed-trade equity; intra-trade drawdown is not included.",
    }
    m["sharpe"], m["sharpe_note"] = _sharpe(curve, cfg)
    if n < 30:
        m["sample_warning"] = f"Only {n} simulated trades — statistics are not reliable."
    return m


def _sharpe(curve: list[tuple[str, float]], cfg: BacktestConfig) -> tuple[float | None, str]:
    if len(curve) < 10:
        return None, "Not computed: fewer than 10 trades."
    s = pd.Series([v for _, v in curve], index=pd.to_datetime([t for t, _ in curve], utc=True))
    s = s[~s.index.duplicated(keep="last")]
    start = s.index[0].normalize() - pd.Timedelta(days=1)
    s = pd.concat([pd.Series([cfg.initial_equity], index=[start]), s])
    daily = s.resample("1D").last().ffill()
    daily = daily[daily.index.dayofweek < 5]
    rets = daily.pct_change().dropna()
    if len(rets) < 60 or rets.std() == 0:
        return None, "Not computed: fewer than 60 daily observations."
    return round(float(rets.mean() / rets.std() * np.sqrt(260)), 3), "Annualised from daily closed-trade equity, risk-free rate = 0."


# ------------------------------------------------------------------ walk-forward
def _grid(param_grid: dict[str, list] | None, cap: int = 50) -> list[dict]:
    if not param_grid:
        return [{}]
    keys = sorted(param_grid)
    combos = [dict(zip(keys, vals)) for vals in itertools.product(*(param_grid[k] for k in keys))]
    return combos[:cap]


def walk_forward(df: pd.DataFrame, strategy_cls: type[Strategy], tf: Timeframe, pair: str,
                 config: BacktestConfig | None = None, base_params: dict | None = None,
                 param_grid: dict[str, list] | None = None, train_bars: int = 2000, test_bars: int = 500,
                 objective: str = "expectancy_r", min_trades: int = 10) -> dict:
    """Rolling walk-forward: optimise on each training window, evaluate on the following unseen window."""
    cfg = config or BacktestConfig()
    n = len(df)
    if train_bars < 200 or test_bars < 50:
        raise ValueError("train_bars must be >= 200 and test_bars >= 50")
    if n < train_bars + test_bars:
        raise ValueError(f"need at least {train_bars + test_bars} bars, have {n}")
    folds, oos_trades = [], []
    start = 0
    while start + train_bars + test_bars <= n:
        tr_end, te_end = start + train_bars, start + train_bars + test_bars
        best, best_score, best_is = None, -np.inf, None
        for combo in _grid(param_grid):
            strat = strategy_cls({**(base_params or {}), **combo})
            res = run_backtest(df.iloc[:tr_end], strat, tf, pair, cfg, trade_from=start, trade_to=tr_end, sample="in_sample")
            score = res.metrics.get(objective)
            if res.metrics["total_trades"] >= min_trades and score is not None and score > best_score:
                best, best_score, best_is = combo, score, res.metrics
        chosen = best if best is not None else {}
        strat = strategy_cls({**(base_params or {}), **chosen})
        if best_is is None:
            best_is = run_backtest(df.iloc[:tr_end], strat, tf, pair, cfg, start, tr_end, "in_sample").metrics
        # signals use data up to te_end only; earlier bars serve as indicator warm-up (no leakage — causal)
        oos = run_backtest(df.iloc[:te_end], strat, tf, pair, cfg, trade_from=tr_end, trade_to=te_end, sample="out_of_sample")
        oos_trades.extend(oos.trades)
        folds.append({"train": [df.index[start].isoformat(), df.index[tr_end - 1].isoformat()],
                      "test": [df.index[tr_end].isoformat(), df.index[te_end - 1].isoformat()],
                      "params": chosen, "optimised": best is not None,
                      "in_sample": _brief(best_is), "out_of_sample": _brief(oos.metrics)})
        start += test_bars
    curve = equity_curve(oos_trades, cfg)
    agg = compute_metrics(oos_trades, cfg, curve, tf)
    return {"folds": folds, "out_of_sample_metrics": agg, "out_of_sample_trades": [t.to_dict() for t in oos_trades],
            "equity_curve": curve, "objective": objective,
            "note": "Only out-of-sample results should be used to judge the strategy; past results do not predict future returns."}


def train_test(df: pd.DataFrame, strategy: Strategy, tf: Timeframe, pair: str,
               config: BacktestConfig | None = None, train_frac: float = 0.7) -> dict:
    """Single chronological split: in-sample metrics and untouched out-of-sample metrics."""
    if not 0.3 <= train_frac <= 0.9:
        raise ValueError("train_frac must be between 0.3 and 0.9")
    n = len(df)
    split = int(n * train_frac)
    is_res = run_backtest(df.iloc[:split], strategy, tf, pair, config, 0, split, "in_sample")
    oos_res = run_backtest(df, strategy, tf, pair, config, split, n, "out_of_sample")
    return {"split_at": df.index[split].isoformat() if split < n else None,
            "in_sample": is_res.to_dict(), "out_of_sample": oos_res.to_dict()}


def _brief(m: dict) -> dict:
    keys = ["total_trades", "win_rate", "profit_factor", "expectancy_r", "max_drawdown_pct", "total_return_pct"]
    return {k: m.get(k) for k in keys}
