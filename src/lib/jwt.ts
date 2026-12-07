/**
 * RS256 ID-token verification with Web Crypto, for Google sign-in.
 *
 * Both token shapes this app accepts are RS256 JWTs signed by Google and published as JWK sets, so
 * the public keys import directly — no X.509 parsing:
 *
 * * a **Firebase** ID token (`iss https://securetoken.google.com/<project>`, `aud <project>`), the
 *   shape the Firebase client SDKs produce;
 * * a **Google Identity Services** ID token (`iss https://accounts.google.com`, `aud <client id>`),
 *   the shape the "Sign in with Google" button produces on its own.
 *
 * Verification is strict: the signature, the algorithm, the key id, the issuer, the audience, the
 * expiry and `email_verified` all have to hold. A token that fails any of them is rejected with a
 * reason, and the reason is never the token itself.
 */

export const FIREBASE_JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
export const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';

export class TokenError extends Error {}

export interface IdTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  exp: number;
  iat: number;
  email?: string;
  email_verified?: boolean;
  name?: string;
  [key: string]: unknown;
}

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

/** Keys live for an hour per isolate: Google rotates slowly and publishes overlapping keys. */
const KEY_TTL_MS = 60 * 60 * 1000;
const cache = new Map<string, { at: number; keys: Jwk[] }>();

/** Exposed for the tests, which install their own key set. */
export function primeJwks(url: string, keys: Jwk[], at = Date.now()): void {
  cache.set(url, { at, keys });
}

export function clearJwks(): void {
  cache.clear();
}

async function jwks(url: string, now: number, fetchImpl: typeof fetch): Promise<Jwk[]> {
  const hit = cache.get(url);
  if (hit && now - hit.at < KEY_TTL_MS) return hit.keys;
  const r = await fetchImpl(url, { method: 'GET' });
  if (!r.ok) throw new TokenError(`could not fetch the signing keys (${r.status})`);
  const body = (await r.json()) as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  if (!keys.length) throw new TokenError('the signing key set was empty');
  cache.set(url, { at: now, keys });
  return keys;
}

function b64url(part: string): Uint8Array {
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function jsonPart<T>(part: string): T {
  try {
    return JSON.parse(new TextDecoder().decode(b64url(part))) as T;
  } catch {
    throw new TokenError('the token is not a JWT');
  }
}

export interface VerifyOptions {
  jwksUrl: string;
  issuers: string[];
  audiences: string[];
  now?: number;
  /** Tolerance for clock skew, in seconds. */
  leewaySeconds?: number;
  fetchImpl?: typeof fetch;
}

export async function verifyIdToken(token: string, opts: VerifyOptions): Promise<IdTokenClaims> {
  const now = opts.now ?? Date.now();
  const leeway = opts.leewaySeconds ?? 60;
  const fetchImpl = opts.fetchImpl ?? fetch.bind(globalThis);
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('the token is not a JWT');
  const [rawHeader, rawPayload, rawSignature] = parts;
  const header = jsonPart<{ alg?: string; kid?: string }>(rawHeader);
  if (header.alg !== 'RS256') throw new TokenError(`unsupported algorithm ${header.alg ?? 'none'}`);
  if (!header.kid) throw new TokenError('the token has no key id');

  const keys = await jwks(opts.jwksUrl, now, fetchImpl);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new TokenError('the token was signed by an unknown key');

  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signed = new TextEncoder().encode(`${rawHeader}.${rawPayload}`);
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64url(rawSignature) as unknown as ArrayBuffer,
    signed,
  );
  if (!ok) throw new TokenError('the token signature is invalid');

  const claims = jsonPart<IdTokenClaims>(rawPayload);
  if (!opts.issuers.includes(String(claims.iss))) throw new TokenError('the token issuer is not accepted');
  if (!opts.audiences.includes(String(claims.aud))) throw new TokenError('the token was issued for another app');
  const seconds = Math.floor(now / 1000);
  if (!Number.isFinite(claims.exp) || claims.exp + leeway < seconds) throw new TokenError('the token has expired');
  if (Number.isFinite(claims.iat) && claims.iat - leeway > seconds) throw new TokenError('the token is not valid yet');
  if (!claims.email) throw new TokenError('the token carries no email address');
  if (claims.email_verified === false) throw new TokenError('the Google account’s email address is not verified');
  return claims;
}
