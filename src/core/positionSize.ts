/**
 * Position sizing from a configured account balance and risk percentage.
 *
 * This answers one question and nothing more: *if* a reader chose to act on a hypothetical scenario
 * and placed the stop where the scenario's invalidation level sits, how large a position would put
 * exactly the configured fraction of the account at risk? It is arithmetic on the reader's own
 * numbers — not a recommendation, not a trade instruction, and nothing here places an order.
 *
 * The arithmetic, deliberately kept to one rule:
 *
 *     risk amount = balance × risk%        (how much the reader is prepared to lose)
 *     stop distance = |entry − stop|       (in the quote currency, per unit)
 *     units = risk amount ÷ stop distance
 *
 * That rule holds exactly when the quote currency is the account currency, which covers XAU/USD and
 * every `.../USD` pair. When it is not (USD/JPY, EUR/GBP), the division still gives the right number
 * of units *in quote-currency terms*, but turning the loss into account currency needs a conversion
 * rate this system does not hold — so the result is marked inexact and says so, rather than being
 * quietly wrong by a factor of 150.
 */

import { ValueError, parsePair, pipSize, priceDigits } from './timeframes.js';

/** Units in one standard lot. Gold and silver trade in 100-ounce lots, currencies in 100 000. */
export const CONTRACT_SIZES: Record<string, { units: number; unit_name: string; lot_name: string }> = {
  XAU: { units: 100, unit_name: 'ounce', lot_name: 'lot (100 oz)' },
  XAG: { units: 5000, unit_name: 'ounce', lot_name: 'lot (5 000 oz)' },
};
export const FX_CONTRACT = { units: 100_000, unit_name: 'unit', lot_name: 'standard lot' };

export interface RiskSettings {
  /** Account balance in the account currency. */
  account_balance: number;
  /** Percentage of the balance to risk on one scenario, e.g. 1 for 1%. */
  risk_percent: number;
  /** The currency the balance is held in. Sizing is exact when it matches the quote currency. */
  account_currency: string;
}

export const DEFAULT_RISK_SETTINGS: RiskSettings = {
  account_balance: 10_000,
  risk_percent: 1,
  account_currency: 'USD',
};

/** Validate a stored or submitted risk configuration. Bounds are deliberately conservative. */
export function riskSettings(value: unknown): RiskSettings {
  const src = (value ?? {}) as Record<string, unknown>;
  const out = { ...DEFAULT_RISK_SETTINGS };
  if ('account_balance' in src) {
    const n = Number(src.account_balance);
    if (!Number.isFinite(n) || n <= 0 || n > 1e12) {
      throw new ValueError('account_balance must be a positive number no greater than 1e12');
    }
    out.account_balance = n;
  }
  if ('risk_percent' in src) {
    const n = Number(src.risk_percent);
    // Above 10% of an account on one idea is not risk management; the cap is a guard, not advice.
    if (!Number.isFinite(n) || n <= 0 || n > 10) {
      throw new ValueError('risk_percent must be greater than 0 and no greater than 10');
    }
    out.risk_percent = n;
  }
  if ('account_currency' in src) {
    const c = String(src.account_currency ?? '').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) throw new ValueError('account_currency must be a three-letter code');
    out.account_currency = c;
  }
  return out;
}

export interface PositionSizeResult {
  /** The configured inputs, echoed so the email can show what the numbers rest on. */
  account_balance: number;
  risk_percent: number;
  account_currency: string;
  /** balance × risk%, in the account currency. */
  risk_amount: number;
  entry: number;
  stop: number;
  /** |entry − stop| in quote currency. */
  stop_distance: number;
  stop_pips: number;
  /** Position size that risks exactly `risk_amount` if the stop is hit, with no slippage. */
  units: number;
  lots: number;
  unit_name: string;
  lot_name: string;
  /** Loss per unit per pip, in quote currency. */
  value_per_pip_per_unit: number;
  /** Loss per pip for the whole computed position, in quote currency. */
  value_per_pip: number;
  quote_currency: string;
  /** False when the quote currency differs from the account currency (no conversion rate held). */
  exact: boolean;
  note: string;
}

const round = (x: number, dp: number): number => {
  const f = 10 ** dp;
  return Math.round(x * f) / f;
};

/**
 * Size a hypothetical position. Returns null when it cannot be computed honestly — no entry, no
 * stop, or a stop at the entry price (which would imply infinite size).
 */
export function positionSize(
  pair: string,
  entry: number | null | undefined,
  stop: number | null | undefined,
  settings: RiskSettings = DEFAULT_RISK_SETTINGS,
): PositionSizeResult | null {
  if (entry === null || entry === undefined || stop === null || stop === undefined) return null;
  if (!Number.isFinite(entry) || !Number.isFinite(stop)) return null;
  const distance = Math.abs(entry - stop);
  if (!(distance > 0)) return null;

  const { base, quote, symbol } = parsePair(pair);
  const pip = pipSize(symbol);
  const contract = CONTRACT_SIZES[base] ?? FX_CONTRACT;
  const riskAmount = (settings.account_balance * settings.risk_percent) / 100;
  const units = riskAmount / distance;
  const exact = quote === settings.account_currency;
  const digits = priceDigits(symbol);

  return {
    account_balance: settings.account_balance,
    risk_percent: settings.risk_percent,
    account_currency: settings.account_currency,
    risk_amount: round(riskAmount, 2),
    entry: round(entry, digits),
    stop: round(stop, digits),
    stop_distance: round(distance, digits),
    stop_pips: round(distance / pip, 1),
    units: round(units, 2),
    lots: round(units / contract.units, 3),
    unit_name: contract.unit_name,
    lot_name: contract.lot_name,
    value_per_pip_per_unit: pip,
    value_per_pip: round(units * pip, 2),
    quote_currency: quote,
    exact,
    note: exact
      ? `Risking ${settings.risk_percent}% of ${settings.account_balance} ${settings.account_currency} ` +
        `(${round(riskAmount, 2)} ${settings.account_currency}) if the stop at ${round(stop, digits)} is hit, ` +
        'before spread, slippage and commission. Sizing arithmetic only — not a recommendation.'
      : `Position is sized in ${quote} terms: the account is held in ${settings.account_currency} and this ` +
        `system holds no ${quote}/${settings.account_currency} rate, so the loss in account currency will ` +
        `differ. Convert at the prevailing ${quote}/${settings.account_currency} rate before using this figure.`,
  };
}

/** The rows an email or page shows, in reading order. Empty when sizing is not possible. */
export function positionSizeRows(r: PositionSizeResult | null): Array<[string, string]> {
  if (!r) return [];
  const ccy = r.account_currency;
  return [
    ['Account balance / risk', `${r.account_balance.toLocaleString('en-US')} ${ccy} at ${r.risk_percent}%`],
    ['Amount at risk if stopped', `${r.risk_amount.toLocaleString('en-US')} ${ccy}`],
    ['Stop distance', `${r.stop_distance} (${r.stop_pips} pips)`],
    [
      'Hypothetical position size',
      `${r.units.toLocaleString('en-US')} ${r.unit_name}s (${r.lots} ${r.lot_name})`,
    ],
    ['Value per pip at that size', `${r.value_per_pip.toLocaleString('en-US')} ${r.quote_currency}`],
    [r.exact ? 'Sizing basis' : 'Sizing basis (inexact)', r.note],
  ];
}
