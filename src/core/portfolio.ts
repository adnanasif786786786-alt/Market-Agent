/** Virtual paper portfolio. Simulated balances only — there is no connection to any broker. */

import { parsePair } from './timeframes.js';

export class ConversionUnavailable extends Error {}

/** Convert `amount` between currencies using mid prices; never guesses a rate. */
export function convert(
  amount: number,
  fromCcy: string,
  toCcy: string,
  mids: Record<string, number>,
): number {
  if (fromCcy === toCcy) return amount;
  const direct = `${fromCcy}/${toCcy}`;
  const inverse = `${toCcy}/${fromCcy}`;
  if (mids[direct]) return amount * mids[direct];
  if (mids[inverse]) return amount / mids[inverse];
  if (fromCcy !== 'USD' && toCcy !== 'USD') {
    try {
      return convert(convert(amount, fromCcy, 'USD', mids), 'USD', toCcy, mids);
    } catch (err) {
      if (!(err instanceof ConversionUnavailable)) throw err;
    }
  }
  throw new ConversionUnavailable(`no price available to convert ${fromCcy} to ${toCcy}`);
}

export interface Quote {
  pair: string;
  bid: number;
  ask: number;
  ts: string;
  /** provider | assumption */
  spread_source: string;
}

export const quoteMid = (q: Quote): number => (q.bid + q.ask) / 2;

export interface Position {
  id: number;
  pair: string;
  direction: 'long' | 'short';
  units: number;
  entry_price: number;
  opened_at: string;
  stop: number | null;
  target: number | null;
  strategy: string | null;
  status: 'open' | 'closed';
  exit_price: number | null;
  closed_at: string | null;
  exit_reason: string | null;
  /** Realised, in the account currency. */
  pnl: number | null;
}

const sign = (p: Position): 1 | -1 => (p.direction === 'long' ? 1 : -1);
const r2 = (x: number): number => Math.round(x * 100) / 100;

export interface PortfolioSnapshot {
  account_currency: string;
  starting_balance: number;
  balance: number;
  unrealized: number;
  equity: number;
  drawdown_pct: number;
  open_positions: number;
  valuation_missing_for: string[];
  label: string;
}

export class PaperPortfolio {
  accountCcy: string;
  startingBalance: number;
  positions: Position[];
  transactions: Array<Record<string, unknown>>;
  equityHistory: Array<[string, number]>;
  private nextId: number;

  constructor(init: {
    accountCcy?: string;
    startingBalance?: number;
    positions?: Position[];
    transactions?: Array<Record<string, unknown>>;
    equityHistory?: Array<[string, number]>;
  } = {}) {
    this.accountCcy = init.accountCcy ?? 'USD';
    this.startingBalance = init.startingBalance ?? 10_000;
    this.positions = init.positions ?? [];
    this.transactions = init.transactions ?? [];
    this.equityHistory = init.equityHistory ?? [];
    this.nextId = Math.max(0, ...this.positions.map((p) => p.id)) + 1;
  }

  // ----------------------------------------------------------- actions

  open(
    pair: string,
    direction: string,
    units: number,
    quote: Quote,
    ts: string,
    stop: number | null = null,
    target: number | null = null,
    strategy: string | null = null,
  ): Position {
    parsePair(pair);
    if (direction !== 'long' && direction !== 'short') throw new Error('direction must be long or short');
    if (!(units > 0)) throw new Error('units must be positive');
    const price = direction === 'long' ? quote.ask : quote.bid;
    if (
      stop !== null &&
      ((direction === 'long' && stop >= price) || (direction === 'short' && stop <= price))
    ) {
      throw new Error('stop must be on the losing side of the entry price');
    }
    if (
      target !== null &&
      ((direction === 'long' && target <= price) || (direction === 'short' && target >= price))
    ) {
      throw new Error('target must be on the winning side of the entry price');
    }
    const p: Position = {
      id: this.nextId++,
      pair,
      direction,
      units,
      entry_price: price,
      opened_at: ts,
      stop,
      target,
      strategy,
      status: 'open',
      exit_price: null,
      closed_at: null,
      exit_reason: null,
      pnl: null,
    };
    this.positions.push(p);
    this.transactions.push({
      ts,
      type: 'open',
      position_id: p.id,
      pair,
      direction,
      units,
      price,
      spread_source: quote.spread_source,
    });
    return p;
  }

  close(
    positionId: number,
    quote: Quote,
    ts: string,
    mids: Record<string, number>,
    reason = 'manual',
  ): Position {
    const p = this.getOpen(positionId);
    const price = p.direction === 'long' ? quote.bid : quote.ask;
    this.finalise(p, price, ts, mids, reason);
    return p;
  }

  checkStops(quotes: Record<string, Quote>, mids: Record<string, number>, ts: string): Position[] {
    const closed: Position[] = [];
    for (const p of this.positions.filter((x) => x.status === 'open')) {
      const q = quotes[p.pair];
      if (!q) continue;
      const px = p.direction === 'long' ? q.bid : q.ask;
      const s = sign(p);
      const hitStop = p.stop !== null && ((s > 0 && px <= p.stop) || (s < 0 && px >= p.stop));
      const hitTarget = p.target !== null && ((s > 0 && px >= p.target) || (s < 0 && px <= p.target));
      if (hitStop || hitTarget) {
        this.finalise(p, px, ts, mids, hitStop ? 'stop' : 'target');
        closed.push(p);
      }
    }
    return closed;
  }

  // ----------------------------------------------------------- valuation

  private pnlQuote(p: Position, exitPrice: number): number {
    return sign(p) * (exitPrice - p.entry_price) * p.units;
  }

  private finalise(
    p: Position,
    price: number,
    ts: string,
    mids: Record<string, number>,
    reason: string,
  ): void {
    const quoteCcy = parsePair(p.pair).quote;
    const pnl = convert(this.pnlQuote(p, price), quoteCcy, this.accountCcy, mids);
    p.status = 'closed';
    p.exit_price = price;
    p.closed_at = ts;
    p.exit_reason = reason;
    p.pnl = r2(pnl);
    this.transactions.push({
      ts,
      type: 'close',
      position_id: p.id,
      pair: p.pair,
      price,
      reason,
      pnl: p.pnl,
    });
  }

  private getOpen(pid: number): Position {
    const p = this.positions.find((x) => x.id === pid && x.status === 'open');
    if (!p) throw new Error(`no open position ${pid}`);
    return p;
  }

  realized(): number {
    return r2(this.positions.filter((p) => p.status === 'closed').reduce((s, p) => s + (p.pnl ?? 0), 0));
  }

  unrealized(quotes: Record<string, Quote>, mids: Record<string, number>): [number, string[]] {
    let total = 0;
    const missing: string[] = [];
    for (const p of this.positions) {
      if (p.status !== 'open') continue;
      const q = quotes[p.pair];
      if (!q) {
        missing.push(p.pair);
        continue;
      }
      const px = p.direction === 'long' ? q.bid : q.ask;
      try {
        total += convert(this.pnlQuote(p, px), parsePair(p.pair).quote, this.accountCcy, mids);
      } catch (err) {
        if (!(err instanceof ConversionUnavailable)) throw err;
        missing.push(p.pair);
      }
    }
    return [r2(total), missing];
  }

  snapshot(quotes: Record<string, Quote>, mids: Record<string, number>, ts: string): PortfolioSnapshot {
    const [unreal, missing] = this.unrealized(quotes, mids);
    const balance = this.startingBalance + this.realized();
    const equity = balance + unreal;
    this.equityHistory.push([ts, r2(equity)]);
    const peak = Math.max(this.startingBalance, ...this.equityHistory.map(([, v]) => v));
    return {
      account_currency: this.accountCcy,
      starting_balance: this.startingBalance,
      balance: r2(balance),
      unrealized: unreal,
      equity: r2(equity),
      drawdown_pct: Math.round(100 * (equity / peak - 1) * 1000) / 1000,
      open_positions: this.positions.filter((p) => p.status === 'open').length,
      valuation_missing_for: missing,
      label: 'VIRTUAL PAPER PORTFOLIO — simulated funds only',
    };
  }

  strategyStats(): Record<string, { trades: number; wins: number; pnl: number; win_rate: number | null }> {
    const out: Record<string, { trades: number; wins: number; pnl: number; win_rate: number | null }> = {};
    for (const p of this.positions) {
      if (p.status !== 'closed') continue;
      const key = p.strategy ?? 'manual';
      const s = (out[key] ??= { trades: 0, wins: 0, pnl: 0, win_rate: null });
      s.trades += 1;
      s.wins += (p.pnl ?? 0) > 0 ? 1 : 0;
      s.pnl = r2(s.pnl + (p.pnl ?? 0));
    }
    for (const s of Object.values(out)) s.win_rate = s.trades ? Math.round((s.wins / s.trades) * 1000) / 1000 : null;
    return out;
  }

  exportCsv(): string {
    const fields: Array<keyof Position> = [
      'id',
      'pair',
      'direction',
      'units',
      'entry_price',
      'opened_at',
      'stop',
      'target',
      'strategy',
      'status',
      'exit_price',
      'closed_at',
      'exit_reason',
      'pnl',
    ];
    const cell = (v: unknown): string => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [fields.join(',')];
    for (const p of this.positions) lines.push(fields.map((f) => cell(p[f])).join(','));
    return `${lines.join('\r\n')}\r\n`;
  }
}
