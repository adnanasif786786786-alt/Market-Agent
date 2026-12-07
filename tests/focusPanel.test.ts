/**
 * The overview's focus panel: what someone sees the moment they open the site.
 *
 * The point of these tests is not that the panel renders — it is that a WAIT never carries an
 * entry, a stop, a target or a position size. Those four numbers are the ones a reader would act
 * on, and the system has no business showing any of them until a scenario actually qualifies. The
 * BUY case is tested alongside so that "nothing is shown" cannot pass by the panel simply being
 * broken.
 */

import { SELF, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as repo from '../src/db/repo.js';
import { hashPassword } from '../src/lib/crypto.js';

const BASE = 'http://localhost';
const ADMIN = { email: 'admin@example.test', password: 'a-long-admin-password-1' };

let cookie = '';

beforeAll(async () => {
  await repo.createUser(env.DB, ADMIN.email, await hashPassword(ADMIN.password), 'admin');
});

async function signIn(): Promise<string> {
  if (cookie) return cookie;
  const res = await SELF.fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ADMIN),
  });
  expect(res.status).toBe(200);
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  return cookie;
}

/** The pair the panel will pick: whichever one the deployment actually monitors. */
async function monitoredPair(): Promise<string> {
  const row = await env.DB.prepare(
    'SELECT symbol FROM currency_pairs WHERE enabled = 1 ORDER BY id LIMIT 1',
  ).first<{ symbol: string }>();
  return String(row?.symbol);
}

async function putSignal(
  pair: string,
  classification: string,
  payload: Record<string, unknown>,
  reason: string,
): Promise<void> {
  await env.DB.prepare('DELETE FROM research_signals WHERE pair = ?').bind(pair).run();
  await env.DB.prepare(
    `INSERT INTO research_signals(pair, timeframe, classification, change_type, confidence, fingerprint,
       observed_price, observed_at, provider, freshness, main_reason, explanation, payload)
     VALUES (?, '1h', ?, 'initial', ?, ?, 3780.17, '2026-12-07T09:49:00.000Z', 'twelvedata', 'fresh', ?, '', ?)`,
  )
    .bind(
      pair,
      classification,
      classification === 'WAIT' ? 30 : 86,
      `fp-${classification}`,
      reason,
      JSON.stringify(payload),
    )
    .run();
}

async function overviewHtml(): Promise<string> {
  const res = await SELF.fetch(`${BASE}/overview`, { headers: { Cookie: await signIn() } });
  expect(res.status).toBe(200);
  return res.text();
}

describe('the focus panel on the overview', () => {
  let pair = '';

  beforeEach(async () => {
    pair = await monitoredPair();
    expect(pair).toMatch(/^[A-Z]{3}\/[A-Z]{3}$/);
    /*
     * Monitor one pair only, which is how a gold-focused deployment is actually configured. It
     * also makes the negative assertions below exact: with a second pair enabled, its own WAIT
     * panel would supply the very strings these tests check are absent.
     */
    await env.DB.prepare('UPDATE currency_pairs SET enabled = 0 WHERE symbol != ?').bind(pair).run();
  });

  it('answers "what is the system seeing?" for the monitored pair even with no setup', async () => {
    await putSignal(pair, 'WAIT', { trend: 'mixed' }, 'Required confirmation missing — trend is mixed');
    const html = await overviewHtml();

    expect(html).toContain(pair);
    expect(html).toContain('Required confirmation missing');
    expect(html).toContain('Confidence');
    expect(html).toContain('Direction');
    // the panel says plainly why there are no levels, rather than leaving blanks to interpret
    expect(html).toContain('published only when a scenario qualifies');
  });

  it('shows no entry, stop, target or size for a WAIT — not even an empty row', async () => {
    await putSignal(
      pair,
      'WAIT',
      {
        trend: 'mixed',
        // a stale set of levels left on the payload must still not be rendered for a WAIT
        hypothetical_levels: {
          entry_zone: [3724.96, 3725.49],
          invalidation: 3717.65,
          targets: [3736.59, 3744.16],
          risk_reward: [1.5, 2.5],
        },
      },
      'Required confirmation missing',
    );
    const html = await overviewHtml();

    for (const label of ['Entry zone', 'Stop loss', 'Take profit 1', 'Take profit 2']) {
      expect(html).not.toContain(label);
    }
    // and none of the numbers leak through under another heading
    for (const n of ['3724.96', '3717.65', '3736.59', '3744.16']) {
      expect(html).not.toContain(n);
    }
  });

  it('shows the full setup for a BUY that carries levels', async () => {
    await putSignal(
      pair,
      'BUY',
      {
        trend: 'uptrend',
        hypothetical_levels: {
          entry_zone: [3724.96, 3725.49],
          invalidation: 3717.65,
          targets: [3736.59, 3744.16],
          risk_reward: [1.5, 2.5],
          position_size: {
            ok: true,
            units: 13.2,
            lots: 0.132,
            lot_label: '0.132 lot (100 oz)',
            unit_label: '13.2 ounces',
            risk_amount: 100,
            stop_distance: 7.57,
            value_per_pip: 1.32,
            account_balance: 10000,
            risk_percent: 1,
            basis: 'Risking 1% of 10000 USD',
            note: null,
            inexact: false,
          },
        },
      },
      'All required confirmations are present',
    );
    const html = await overviewHtml();

    expect(html).toContain('Entry zone');
    expect(html).toContain('Stop loss');
    expect(html).toContain('Take profit 1');
    expect(html).toContain('Take profit 2');
    expect(html).toContain('3717.65');
    expect(html).toContain('Risk / reward');
    expect(html).not.toContain('published only when a scenario qualifies');
  });

  it('gives every table cell the label a phone needs to stack it', async () => {
    /*
     * Under 720px bp.css turns each row into a label/value card using content: attr(data-label).
     * Without the attribute the stacked layout silently loses every heading, so the markup that
     * feeds it is worth asserting rather than assuming.
     */
    await putSignal(pair, 'WAIT', { trend: 'mixed' }, 'Required confirmation missing');
    const html = await overviewHtml();

    const cells = html.match(/<td[^>]*>/g) ?? [];
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.every((c) => c.includes('data-label="'))).toBe(true);
    // a heading the phone layout will show in place of the hidden table head
    expect(html).toMatch(/data-label="(Pair|Price|Provider|When|Event)"/);
  });

  it('shows the technical readings the classification rests on', async () => {
    await putSignal(
      pair,
      'WAIT',
      {
        trend: 'mixed',
        readings: [
          { name: 'Trend analysis', value: 'EMA50 above EMA200; swing structure: range' },
          { name: 'RSI', value: '54.2 (neutral)' },
        ],
      },
      'Required confirmation missing',
    );
    const html = await overviewHtml();

    expect(html).toContain('Technical analysis');
    expect(html).toContain('swing structure: range');
    expect(html).toContain('54.2 (neutral)');
  });

  it('states plainly when no news bore on the pair, instead of leaving a blank', async () => {
    /*
     * An empty news section would read as "not checked yet". The pair is monitored continuously, so
     * "nothing relevant was published" is a result, and the panel has to say which of the two it is.
     */
    await putSignal(pair, 'WAIT', { trend: 'mixed', news: [] }, 'Required confirmation missing');
    const noNews = await overviewHtml();

    expect(noNews).toContain('News analysis');
    expect(noNews).toMatch(/No news in the lookback window bore on/);
    expect(noNews).toContain('checked result, not a gap');

    await putSignal(
      pair,
      'WAIT',
      {
        trend: 'mixed',
        news: [
          {
            headline: 'Fed holds rates steady',
            publisher: 'Federal Reserve',
            bias: 'neutral',
            published_at: '2026-12-07T09:30:00.000Z',
            relevance: 0.8,
          },
        ],
      },
      'Required confirmation missing',
    );
    const withNews = await overviewHtml();

    expect(withNews).toContain('Fed holds rates steady');
    expect(withNews).toContain('Federal Reserve');
    expect(withNews).not.toMatch(/No news in the lookback window bore on/);
  });

  it('never calls any of it an order, whatever the label', async () => {
    await putSignal(pair, 'BUY', { trend: 'uptrend' }, 'All required confirmations are present');
    const html = await overviewHtml();
    expect(html).toContain('never an order');
    expect(html).not.toMatch(/place (?:the )?order|execute (?:the )?trade|broker order/i);
  });
});
