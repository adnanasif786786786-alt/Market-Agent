/**
 * Authentication (server-side sessions), RBAC, CSRF, rate limiting and security headers.
 *
 * The session cookie is a `__Host-` cookie: host-only, path `/`, Secure — a prefix the browser itself
 * enforces, so a subdomain cannot set or overwrite it. Only the SHA-256 hash of the token is stored,
 * so a database dump cannot be replayed as a session.
 */

import type { Context, MiddlewareHandler, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import * as repo from '../db/repo.js';
import type { Env } from '../env.js';
import { settings } from '../env.js';
import { DUMMY_HASH, newToken, tokenHash, verifyPassword } from '../lib/crypto.js';
import { TURNSTILE_SCRIPT_ORIGIN } from '../lib/turnstile.js';
import { MINUTE } from '../lib/time.js';

/** `__Host-` requires Secure + path=/ + no Domain; local HTTP dev falls back to a plain name. */
export const COOKIE_SECURE_NAME = '__Host-mm_session';
export const COOKIE_DEV_NAME = 'mm_session';

export const ROLE_RANK: Record<string, number> = { viewer: 1, analyst: 2, admin: 3 };
export const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

/**
 * The policy as sent. It is the strict one above unless a sign-in widget is configured, and then it
 * grows by exactly the origins that widget needs — nothing is relaxed for a feature that is off, and
 * `'unsafe-inline'` is never added: both widgets run from their own origin's script.
 */
export function cspFor(env: Env): string {
  const s = settings(env);
  const scripts: string[] = [];
  const frames: string[] = [];
  const connects: string[] = [];
  if (s.turnstileSiteKey && s.turnstileSecret) {
    scripts.push(TURNSTILE_SCRIPT_ORIGIN);
    frames.push(TURNSTILE_SCRIPT_ORIGIN);
  }
  const images: string[] = [];
  if (s.googleClientId) {
    scripts.push('https://accounts.google.com');
    frames.push('https://accounts.google.com');
    connects.push('https://accounts.google.com');
    images.push('https://lh3.googleusercontent.com');
  }
  if (!scripts.length) return CSP;
  return CSP.replace("script-src 'self'", `script-src 'self' ${scripts.join(' ')}`)
    .replace("connect-src 'self'", `connect-src 'self'${connects.length ? ` ${connects.join(' ')}` : ''}`)
    .replace("img-src 'self' data:", `img-src 'self' data:${images.length ? ` ${images.join(' ')}` : ''}`)
    .concat(frames.length ? `; frame-src ${frames.join(' ')}` : '');
}

export interface SessionUser {
  id: number;
  email: string;
  role: string;
  csrf: string;
}

export interface AppBindings {
  Bindings: Env;
  Variables: { user?: SessionUser };
}

export type AppContext = Context<AppBindings>;

export function cookieName(env: Env): string {
  return settings(env).cookieSecure ? COOKIE_SECURE_NAME : COOKIE_DEV_NAME;
}

/** Accept either name so a deployment can flip COOKIE_SECURE without logging everyone out twice. */
export function sessionToken(c: AppContext): string | undefined {
  return getCookie(c, cookieName(c.env)) ?? getCookie(c, COOKIE_DEV_NAME) ?? getCookie(c, COOKIE_SECURE_NAME);
}

export function setSessionCookie(c: AppContext, token: string): void {
  const s = settings(c.env);
  const parts = [
    `${cookieName(c.env)}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${s.sessionHours * 3600}`,
  ];
  if (s.cookieSecure) parts.push('Secure');
  c.header('Set-Cookie', parts.join('; '), { append: true });
}

export function clearSessionCookie(c: AppContext): void {
  const s = settings(c.env);
  for (const name of new Set([cookieName(c.env), COOKIE_DEV_NAME])) {
    const parts = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
    if (s.cookieSecure) parts.push('Secure');
    c.header('Set-Cookie', parts.join('; '), { append: true });
  }
}

export async function createSession(
  env: Env,
  userId: number,
  ip: string | null,
  userAgent: string | null,
): Promise<[string, string]> {
  const token = newToken();
  const csrf = newToken(16);
  await repo.createSession(
    env.DB,
    await tokenHash(token),
    userId,
    csrf,
    settings(env).sessionHours,
    ip,
    userAgent,
  );
  return [token, csrf];
}

/**
 * Verify credentials. Timing is equalised by hashing against a dummy record when the account does
 * not exist, so a wrong e-mail is indistinguishable from a wrong password. Five failures lock the
 * account for fifteen minutes.
 */
export async function authenticate(
  env: Env,
  email: string,
  password: string,
): Promise<[repo.UserRow | null, string]> {
  const u = await repo.userByEmail(env.DB, email);
  if (!u) {
    await verifyPassword(password, DUMMY_HASH); // equalise timing
    return [null, 'invalid credentials'];
  }
  if (!u.is_active) return [null, 'account disabled'];
  if (u.locked_until && Date.parse(u.locked_until) > Date.now()) {
    return [null, 'account temporarily locked after repeated failures'];
  }
  if (!(await verifyPassword(password, u.password_hash))) {
    await repo.recordLoginFailure(env.DB, u.id, u.failed_logins + 1);
    return [null, 'invalid credentials'];
  }
  await repo.recordLoginSuccess(env.DB, u.id);
  return [u, 'ok'];
}

export async function revoke(env: Env, token: string | undefined): Promise<void> {
  if (token) await repo.revokeSession(env.DB, await tokenHash(token));
}

/** First hop of X-Forwarded-For, else the Cloudflare-connecting IP. */
export function clientIp(c: AppContext): string {
  const fwd = c.req.header('X-Forwarded-For');
  if (fwd) return fwd.split(',')[0].trim();
  return c.req.header('CF-Connecting-IP') ?? 'unknown';
}

/** Resolve the session, touch `last_seen_at` and enforce CSRF on unsafe methods. */
export async function currentUser(c: AppContext): Promise<SessionUser> {
  const token = sessionToken(c);
  if (!token) throw new HTTPException(401, { message: 'not authenticated' });
  const hash = await tokenHash(token);
  const r = await repo.sessionUser(c.env.DB, hash);
  if (!r) throw new HTTPException(401, { message: 'session expired' });
  await repo.touchSession(c.env.DB, hash);
  const user: SessionUser = { id: r.id, email: r.email, role: r.role, csrf: r.csrf_token };
  if (UNSAFE.has(c.req.method) && c.req.header('X-CSRF-Token') !== user.csrf) {
    throw new HTTPException(403, { message: 'CSRF token missing or invalid' });
  }
  c.set('user', user);
  return user;
}

/** Middleware requiring at least `role`. */
export function require(role: 'viewer' | 'analyst' | 'admin'): MiddlewareHandler<AppBindings> {
  return async (c, next: Next) => {
    const user = await currentUser(c as AppContext);
    if (ROLE_RANK[user.role] < ROLE_RANK[role]) {
      throw new HTTPException(403, { message: `${role} role required` });
    }
    await next();
  };
}

export function user(c: AppContext): SessionUser {
  const u = c.get('user');
  if (!u) throw new HTTPException(401, { message: 'not authenticated' });
  return u;
}

/**
 * Per-IP rate limiting on the API, using the Cloudflare Rate Limiting bindings (LOGIN_RL for sign-in,
 * API_RL for everything else). The bindings are enforced at the edge across all isolates.
 */
export const rateLimit: MiddlewareHandler<AppBindings> = async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (path.startsWith('/api/')) {
    const login = path === '/api/auth/login';
    const binding = login ? c.env.LOGIN_RL : c.env.API_RL;
    const key = `${login ? 'login' : 'all'}:${clientIp(c as AppContext)}`;
    if (binding) {
      const { success } = await binding.limit({ key });
      if (!success) {
        return c.json({ detail: 'rate limit exceeded' }, 429, { 'Retry-After': '60' });
      }
    }
  }
  await next();
};

export const securityHeaders: MiddlewareHandler<AppBindings> = async (c, next) => {
  await next();
  const h = c.res.headers;
  if (!h.has('Content-Security-Policy')) h.set('Content-Security-Policy', cspFor(c.env));
  if (!h.has('X-Content-Type-Options')) h.set('X-Content-Type-Options', 'nosniff');
  if (!h.has('X-Frame-Options')) h.set('X-Frame-Options', 'DENY');
  if (!h.has('Referrer-Policy')) h.set('Referrer-Policy', 'same-origin');
  if (!h.has('Permissions-Policy')) {
    h.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  }
  if (settings(c.env).cookieSecure && !h.has('Strict-Transport-Security')) {
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  if (new URL(c.req.url).pathname.startsWith('/api/') && !h.has('Cache-Control')) {
    h.set('Cache-Control', 'no-store');
  }
};

export { MINUTE };
