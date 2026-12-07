/**
 * The Worker end to end: security headers, the sign-in flow, role checks and a rendered page.
 *
 * These run against the real `fetch` handler in the workerd runtime, so the CSP, the cookie flags and
 * the CSRF check are the ones a browser would actually get.
 */

import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import * as repo from '../src/db/repo.js';
import { hashPassword } from '../src/lib/crypto.js';
import { CSP } from '../src/api/security.js';

const BASE = 'http://localhost';
const ADMIN = { email: 'admin@example.test', password: 'a-long-admin-password-1' };
const VIEWER = { email: 'viewer@example.test', password: 'a-long-viewer-password-1' };

/** The session cookie value from a sign-in response, ready to send back. */
function cookieFrom(res: Response): string {
  const raw = res.headers.get('Set-Cookie') ?? '';
  const first = raw.split(';')[0];
  expect(first).toContain('=');
  return first;
}

interface Session {
  cookie: string;
  csrf: string;
}

/**
 * Sign in, reusing the session per account. The login route is rate limited to ten attempts a
 * minute, which is a real protection worth keeping — so the suite signs each account in once rather
 * than tripping its own defence. `fresh` asks for a new session, for the sign-out test.
 */
const sessions = new Map<string, Session>();
async function signIn(creds: { email: string; password: string }, fresh = false): Promise<Session> {
  const cached = sessions.get(creds.email);
  if (cached && !fresh) return cached;
  const res = await SELF.fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(creds),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { csrf: string };
  const session = { cookie: cookieFrom(res), csrf: body.csrf };
  if (!fresh) sessions.set(creds.email, session);
  return session;
}

beforeAll(async () => {
  await repo.createUser(env.DB, ADMIN.email, await hashPassword(ADMIN.password), 'admin');
  await repo.createUser(env.DB, VIEWER.email, await hashPassword(VIEWER.password), 'viewer');
});

describe('health', () => {
  it('answers liveness without a session', async () => {
    const res = await SELF.fetch(`${BASE}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', service: 'marketmind' });
  });

  it('answers readiness with the database probe', async () => {
    const res = await SELF.fetch(`${BASE}/ready`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.database).toBe('ok');
    expect(['ok', 'degraded']).toContain(body.status);
  });

  it('publishes each agent staleness budget, so an unmonitored age is not read as ill health', async () => {
    /*
     * Only some agents are dispatched on their own schedule; the rest run inside one of those, or
     * only when a page asks for them, and keep their last result until something asks again.
     * technical_analysis held an 'error' for twenty-two hours over a candle shortage fixed within
     * the hour, and without a budget on the row nothing said that age was expected. A null budget
     * is the honest answer for those; stale_agents stays the figure to alert on.
     */
    const res = await SELF.fetch(`${BASE}/ready`);
    const body = (await res.json()) as Record<string, unknown>;
    const agents = (body.agents ?? []) as Array<Record<string, unknown>>;
    for (const a of agents) {
      const budget = a.stale_after_minutes;
      expect(budget === null || (typeof budget === 'number' && budget > 0)).toBe(true);
    }
    expect(Array.isArray(body.stale_agents)).toBe(true);
  });
});

describe('security headers', () => {
  it('serves the exact content security policy on a page', async () => {
    const res = await SELF.fetch(`${BASE}/login`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toBe(CSP);
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
  });

  it('allows no inline script, style or event handler in the policy', async () => {
    const policy = CSP;
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain("style-src 'self'");
    expect(policy).not.toContain('unsafe-inline');
    expect(policy).not.toContain('unsafe-eval');
  });

  it('never caches an API response', async () => {
    const res = await SELF.fetch(`${BASE}/api/auth/me`);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('the rendered sign-in page', () => {
  it('carries no inline script, style attribute or on* handler', async () => {
    const html = await (await SELF.fetch(`${BASE}/login`)).text();
    expect(html).toContain('MarketMind');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\sstyle="/i);
    expect(html).not.toMatch(/\son[a-z]+="/i);
    expect(html).toContain('Research-only system');
  });
});

describe('sessions', () => {
  it('sends anyone without a session to the sign-in page', async () => {
    const res = await SELF.fetch(`${BASE}/overview`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toContain('/login');
  });

  it('answers 401, not a redirect, on the API', async () => {
    const res = await SELF.fetch(`${BASE}/api/overview`);
    expect(res.status).toBe(401);
  });

  it('sets a host-only, HttpOnly, SameSite cookie on sign-in', async () => {
    const res = await SELF.fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ADMIN),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get('Set-Cookie') ?? '';
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/');
  });

  it('refuses a wrong password without saying which part was wrong', async () => {
    const res = await SELF.fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN.email, password: 'not-the-password' }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { detail?: string };
    expect(String(body.detail)).not.toMatch(/password|e-?mail/i);
  });

  it('renders the dashboard for a signed-in user', async () => {
    const { cookie } = await signIn(ADMIN);
    const res = await SELF.fetch(`${BASE}/overview`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Overview');
    expect(html).toContain('Research-only system');
    expect(html).toContain('<nav class="nav-links"');
    expect(html).not.toMatch(/\son[a-z]+="/i);
  });
});

describe('CSRF', () => {
  it('rejects a write without the header, and accepts it with', async () => {
    const { cookie, csrf } = await signIn(ADMIN);
    const without = await SELF.fetch(`${BASE}/api/admin/settings/primary_timeframe`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ value: '1h' }),
    });
    expect(without.status).toBe(403);

    const with_ = await SELF.fetch(`${BASE}/api/admin/settings/primary_timeframe`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf },
      body: JSON.stringify({ value: '1h' }),
    });
    expect(with_.status).toBe(200);
  });
});

describe('position sizing settings', () => {
  it('stores a balance and risk percentage, and reads them back', async () => {
    const { cookie, csrf } = await signIn(ADMIN);
    const res = await SELF.fetch(`${BASE}/api/admin/risk-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf },
      body: JSON.stringify({ account_balance: 25_000, risk_percent: 0.75, account_currency: 'usd' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      value: { account_balance: 25_000, risk_percent: 0.75, account_currency: 'USD' },
    });
    const stored = await repo.getSetting<Record<string, unknown>>(env.DB, 'risk_settings', {});
    expect(stored).toMatchObject({ account_balance: 25_000, risk_percent: 0.75 });
  });

  it('refuses a risk percentage that is not risk management, and an absurd balance', async () => {
    const { cookie, csrf } = await signIn(ADMIN);
    const head = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf };
    for (const body of [
      { account_balance: 10_000, risk_percent: 50 },
      { account_balance: 0, risk_percent: 1 },
      { account_balance: -10, risk_percent: 1 },
      { account_balance: 10_000, risk_percent: 0 },
    ]) {
      const res = await SELF.fetch(`${BASE}/api/admin/risk-settings`, {
        method: 'PUT',
        headers: head,
        body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('is closed to a viewer and to an anonymous caller', async () => {
    const anon = await SELF.fetch(`${BASE}/api/admin/risk-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_balance: 1000, risk_percent: 1 }),
    });
    expect(anon.status).toBe(401);

    const { cookie, csrf } = await signIn(VIEWER);
    const viewer = await SELF.fetch(`${BASE}/api/admin/risk-settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf },
      body: JSON.stringify({ account_balance: 1000, risk_percent: 1 }),
    });
    expect(viewer.status).toBe(403);
  });
});

describe('re-encrypting stored credentials', () => {
  it('reports what it re-encrypted, and is open to an admin only', async () => {
    const { cookie, csrf } = await signIn(ADMIN);
    const res = await SELF.fetch(`${BASE}/api/admin/credentials/rekey`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, failed: [] });
    expect(typeof body.total).toBe('number');
    expect(typeof body.rekeyed).toBe('number');
    // Counts only: no credential value, and no key, may appear in the response.
    expect(JSON.stringify(body)).not.toMatch(/MARKETMIND_SECRETS_KEY|encrypted_value|v1:/);

    const viewer = await signIn(VIEWER);
    const refused = await SELF.fetch(`${BASE}/api/admin/credentials/rekey`, {
      method: 'POST',
      headers: { Cookie: viewer.cookie, 'X-CSRF-Token': viewer.csrf },
    });
    expect(refused.status).toBe(403);
  });
});

describe('roles', () => {
  it('lets a viewer read but not write', async () => {
    const { cookie, csrf } = await signIn(VIEWER);
    const read = await SELF.fetch(`${BASE}/api/overview`, { headers: { Cookie: cookie } });
    expect(read.status).toBe(200);

    const write = await SELF.fetch(`${BASE}/api/admin/analysis/pause`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf },
    });
    expect(write.status).toBe(403);
  });

  it('hides an admin-only page from a viewer', async () => {
    const { cookie } = await signIn(VIEWER);
    const res = await SELF.fetch(`${BASE}/settings`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('admin');
  });

  it('signs a user out, and the cookie stops working', async () => {
    // A session of its own: signing out the shared one would break every later viewer test.
    const { cookie, csrf } = await signIn(VIEWER, true);
    const out = await SELF.fetch(`${BASE}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf },
    });
    expect(out.status).toBe(200);
    const after = await SELF.fetch(`${BASE}/api/auth/me`, { headers: { Cookie: cookie } });
    expect(after.status).toBe(401);
  });
});

describe('research-only', () => {
  it('exposes no endpoint that could place an order', async () => {
    const { cookie, csrf } = await signIn(ADMIN);
    for (const path of ['/api/orders', '/api/trade', '/api/execute', '/api/broker']) {
      const res = await SELF.fetch(`${BASE}${path}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'X-CSRF-Token': csrf },
      });
      expect(res.status).toBe(404);
    }
  });

  it('labels the virtual portfolio as simulated in its own payload', async () => {
    const { cookie } = await signIn(ADMIN);
    const res = await SELF.fetch(`${BASE}/api/portfolio`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(JSON.stringify(body).toLowerCase()).toContain('virtual');
  });
});

describe('not found', () => {
  it('returns an HTML page for a browser and JSON for the API', async () => {
    const page = await SELF.fetch(`${BASE}/no-such-page`);
    expect(page.status).toBe(404);
    expect(page.headers.get('Content-Type')).toContain('text/html');

    // Unauthenticated, an unknown API path answers 401 before anything can be learned from it.
    const anonymous = await SELF.fetch(`${BASE}/api/no-such-endpoint`);
    expect(anonymous.status).toBe(401);

    const { cookie } = await signIn(ADMIN);
    const api = await SELF.fetch(`${BASE}/api/no-such-endpoint`, { headers: { Cookie: cookie } });
    expect(api.status).toBe(404);
    expect(await api.json()).toMatchObject({ detail: 'not found' });
  });
});
