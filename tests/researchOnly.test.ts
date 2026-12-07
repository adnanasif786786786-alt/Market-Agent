/**
 * The research-only guarantee, enforced against the source itself.
 *
 * This is the TypeScript counterpart of `tests/core/test_research_only.py`: it reads every source
 * file and fails if an order-execution path appears — a broker client, an order endpoint, or a
 * provider method that places rather than reads. The guarantee is a product promise, so it is
 * checked mechanically rather than by review.
 */

import { describe, expect, it } from 'vitest';

// Vite inlines the sources at build time, so this runs inside workerd with no file system.
const SOURCES = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<
  string,
  string
>;

/** Words that would only appear if something could trade. */
const FORBIDDEN: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /\bplaceOrder\b/, why: 'an order would be placed' },
  { pattern: /\bsubmitOrder\b/, why: 'an order would be submitted' },
  { pattern: /\bcreateOrder\b/, why: 'an order would be created' },
  { pattern: /\bcancelOrder\b/, why: 'a live order would be managed' },
  { pattern: /\bmodifyOrder\b/, why: 'a live order would be managed' },
  { pattern: /\bclosePosition\b(?!.*paper)/i, why: 'a live position would be closed' },
  { pattern: /\/v3\/accounts\/[^'"`]*\/orders/, why: 'the OANDA order endpoint' },
  { pattern: /\/v3\/accounts\/[^'"`]*\/trades/, why: 'the OANDA trade endpoint' },
  { pattern: /\bmarketOrder\b/i, why: 'a market order' },
  { pattern: /\blimitOrder\b/i, why: 'a limit order' },
  { pattern: /\bMetaTrader\b|\bmt4\b|\bmt5\b/i, why: 'a trading terminal bridge' },
  { pattern: /\bccxt\b/i, why: 'an exchange execution library' },
];

describe('no order-execution path exists', () => {
  it('reads the whole source tree', () => {
    const names = Object.keys(SOURCES);
    expect(names.length).toBeGreaterThan(30);
    expect(names.some((n) => n.endsWith('/index.ts'))).toBe(true);
  });

  for (const { pattern, why } of FORBIDDEN) {
    it(`contains nothing matching ${pattern} (${why})`, () => {
      const offenders = Object.entries(SOURCES)
        .filter(([, text]) => pattern.test(text))
        .map(([name]) => name);
      expect(offenders).toEqual([]);
    });
  }

  it('calls the market data providers only through read methods', () => {
    const providers = Object.entries(SOURCES).filter(([n]) => n.includes('/providers/'));
    expect(providers.length).toBeGreaterThan(2);
    for (const [name, text] of providers) {
      // Any POST in a market-data provider would be a write to a broker.
      if (name.includes('marketData')) {
        expect(text, `${name} must not POST to a market data provider`).not.toMatch(/\.post\(/);
      }
    }
  });

  it('keeps the disclaimer on the signal engine and the portfolio', () => {
    const signals = SOURCES['../src/core/signals.ts'];
    const portfolio = SOURCES['../src/web/pages/portfolio.ts'];
    expect(signals).toMatch(/research/i);
    expect(signals).toMatch(/not (a )?(financial )?advice|research[- ]only|never an order|no live orders/i);
    expect(portfolio).toMatch(/simulated funds only/i);
  });
});
