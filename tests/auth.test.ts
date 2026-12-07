/**
 * The optional sign-in widgets: Cloudflare Turnstile, and Google (Firebase / GIS) ID tokens.
 *
 * Both are off unless configured, so the tests drive the pieces directly — `verifyTurnstile` and
 * `verifyIdToken` with their own fetch and their own RSA key — rather than reconfiguring the Worker.
 * What matters is that each failure is a refusal: an unreachable service, a wrong audience, an
 * expired token and an unverified address must never come back as a pass.
 */

import { SELF, env } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { cspFor } from '../src/api/security.js';
import { FIREBASE_JWKS, TokenError, clearJwks, primeJwks, verifyIdToken } from '../src/lib/jwt.js';
import { TurnstileError, verifyTurnstile } from '../src/lib/turnstile.js';
import type { Env } from '../src/env.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const PROJECT = 'marketmind-test';
const ISSUER = `https://securetoken.google.com/${PROJECT}`;

/** A real RSA-2048 key pair, a real RS256 signature — no stubbing of the crypto itself. */
async function signer(): Promise<{
  kid: string;
  sign: (claims: Record<string, unknown>, header?: Record<string, unknown>) => Promise<string>;
}> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  const kid = 'test-key-1';
  primeJwks(FIREBASE_JWKS, [{ kid, kty: 'RSA', alg: 'RS256', use: 'sig', n: pub.n, e: pub.e }]);
  const enc = (o: unknown): string =>
    btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {
    kid,
    async sign(claims, header = {}) {
      const h = enc({ alg: 'RS256', kid, typ: 'JWT', ...header });
      const p = enc(claims);
      const sig = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        pair.privateKey,
        new TextEncoder().encode(`${h}.${p}`),
      );
      const bytes = new Uint8Array(sig);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      return `${h}.${p}.${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
    },
  };
}

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const valid = {
  iss: ISSUER,
  aud: PROJECT,
  sub: 'uid-1',
  iat: Math.floor(NOW / 1000) - 30,
  exp: Math.floor(NOW / 1000) + 3600,
  email: 'analyst@example.test',
  email_verified: true,
};
const OPTS = { jwksUrl: FIREBASE_JWKS, issuers: [ISSUER], audiences: [PROJECT], now: NOW };

describe('Google ID tokens', () => {
  it('accepts a correctly signed token', async () => {
    const { sign } = await signer();
    const claims = await verifyIdToken(await sign(valid), OPTS);
    expect(claims.email).toBe('analyst@example.test');
    expect(claims.sub).toBe('uid-1');
  });

  it('rejects a token signed by another key', async () => {
    const a = await signer();
    const token = await a.sign(valid);
    // Replace the published key with a different one: same kid, different modulus.
    const other = await signer();
    expect(other.kid).toBe(a.kid);
    await expect(verifyIdToken(token, OPTS)).rejects.toThrow(/signature is invalid/);
  });

  it('rejects an unknown key id, a wrong issuer, a wrong audience and an expired token', async () => {
    const { sign } = await signer();
    await expect(verifyIdToken(await sign(valid, { kid: 'nope' }), OPTS)).rejects.toThrow(/unknown key/);
    await expect(
      verifyIdToken(await sign({ ...valid, iss: 'https://evil.test' }), OPTS),
    ).rejects.toThrow(/issuer is not accepted/);
    await expect(verifyIdToken(await sign({ ...valid, aud: 'other-app' }), OPTS)).rejects.toThrow(
      /issued for another app/,
    );
    await expect(
      verifyIdToken(await sign({ ...valid, exp: Math.floor(NOW / 1000) - 120 }), OPTS),
    ).rejects.toThrow(/expired/);
  });

  it('refuses alg none and an unverified address', async () => {
    const { sign } = await signer();
    await expect(verifyIdToken(await sign(valid, { alg: 'none' }), OPTS)).rejects.toThrow(
      /unsupported algorithm/,
    );
    await expect(
      verifyIdToken(await sign({ ...valid, email_verified: false }), OPTS),
    ).rejects.toThrow(/not verified/);
    await expect(verifyIdToken('not-a-jwt', OPTS)).rejects.toBeInstanceOf(TokenError);
  });

  it('fetches the key set once and caches it', async () => {
    clearJwks();
    let calls = 0;
    const keys = { keys: [{ kid: 'k', kty: 'RSA', n: 'x', e: 'AQAB' }] };
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse(keys);
    }) as unknown as typeof fetch;
    // Both calls fail on the signature, but only the first may fetch the keys.
    const token = `${btoa('{"alg":"RS256","kid":"k"}')}.${btoa('{}')}.sig`;
    for (let i = 0; i < 2; i += 1) await verifyIdToken(token, { ...OPTS, fetchImpl }).catch(() => {});
    expect(calls).toBe(1);
    clearJwks();
  });
});

describe('Turnstile', () => {
  it('passes a successful check and fails a rejected one', async () => {
    const ok = (async () => jsonResponse({ success: true })) as unknown as typeof fetch;
    expect((await verifyTurnstile('secret', 'token', '1.2.3.4', ok)).success).toBe(true);

    const bad = (async () =>
      jsonResponse({ success: false, 'error-codes': ['invalid-input-response'] })) as unknown as typeof fetch;
    const r = await verifyTurnstile('secret', 'token', null, bad);
    expect(r.success).toBe(false);
    expect(r.codes).toEqual(['invalid-input-response']);
  });

  it('sends the secret, the response and the caller address as a form', async () => {
    let body = '';
    const spy = (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return jsonResponse({ success: true });
    }) as unknown as typeof fetch;
    await verifyTurnstile('s3cret', 'tok', '9.9.9.9', spy);
    const form = new URLSearchParams(body);
    expect(form.get('secret')).toBe('s3cret');
    expect(form.get('response')).toBe('tok');
    expect(form.get('remoteip')).toBe('9.9.9.9');
  });

  it('treats an unreachable or failing service as a failure, never a pass', async () => {
    const down = (async () => {
      throw new TypeError('network');
    }) as unknown as typeof fetch;
    await expect(verifyTurnstile('s', 't', null, down)).rejects.toBeInstanceOf(TurnstileError);
    const five = (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch;
    await expect(verifyTurnstile('s', 't', null, five)).rejects.toThrow(/failed to respond/);
  });
});

describe('the policy follows what is configured', () => {
  const base = {} as Env;
  it('stays strict with no widgets', () => {
    const csp = cspFor(base);
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toContain('challenges.cloudflare.com');
    expect(csp).not.toContain('frame-src');
  });

  it('allows exactly Turnstile when Turnstile is on', () => {
    const csp = cspFor({ TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' } as unknown as Env);
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com;");
    expect(csp).toContain('frame-src https://challenges.cloudflare.com');
    expect(csp).not.toContain('accounts.google.com');
    expect(csp).not.toContain("'unsafe-inline'");
  });

  it('allows exactly Google when Google sign-in is on', () => {
    const csp = cspFor({ GOOGLE_CLIENT_ID: 'client.apps.googleusercontent.com' } as unknown as Env);
    expect(csp).toContain('https://accounts.google.com');
    expect(csp).toContain('img-src \'self\' data: https://lh3.googleusercontent.com');
    expect(csp).not.toContain('challenges.cloudflare.com');
    expect(csp).not.toContain("'unsafe-inline'");
  });
});

describe('the sign-in endpoint and page honour the configuration', () => {
  const BASE = 'https://marketmind.test';

  afterEach(() => {
    delete (env as Record<string, unknown>).TURNSTILE_SECRET_KEY;
    delete (env as Record<string, unknown>).TURNSTILE_SITE_KEY;
    delete (env as Record<string, unknown>).GOOGLE_CLIENT_ID;
  });

  it('refuses a sign-in with no Turnstile token once Turnstile is configured', async () => {
    (env as Record<string, unknown>).TURNSTILE_SECRET_KEY = 'test-secret';
    (env as Record<string, unknown>).TURNSTILE_SITE_KEY = 'test-site';
    const res = await SELF.fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.test', password: 'whatever-it-says' }),
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/human check is missing/);
  });

  it('renders the widgets only when they are configured, and never inline script', async () => {
    const plain = await (await SELF.fetch(`${BASE}/login`)).text();
    expect(plain).not.toContain('cf-turnstile');
    expect(plain).not.toContain('g_id_onload');

    (env as Record<string, unknown>).TURNSTILE_SECRET_KEY = 'test-secret';
    (env as Record<string, unknown>).TURNSTILE_SITE_KEY = 'test-site';
    (env as Record<string, unknown>).GOOGLE_CLIENT_ID = 'client.apps.googleusercontent.com';
    const res = await SELF.fetch(`${BASE}/login`);
    const html = await res.text();
    expect(html).toContain('data-sitekey="test-site"');
    expect(html).toContain('data-client_id="client.apps.googleusercontent.com"');
    expect(html).toContain('data-callback="mmGoogle"');
    // Still no inline script and no event-handler attribute: both widgets load their own file.
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain('https://challenges.cloudflare.com');
    expect(csp).toContain('https://accounts.google.com');
  });

  it('answers 404 for Google sign-in while it is not configured', async () => {
    const res = await SELF.fetch(`${BASE}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'a.b.c-not-a-real-token' }),
    });
    expect(res.status).toBe(404);
  });
});
