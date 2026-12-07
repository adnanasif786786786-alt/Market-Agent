/** Sign-in, sign-out, the current session and password changes. */

import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import * as repo from '../db/repo.js';
import { settings } from '../env.js';
import { PasswordPolicyError, hashPassword, verifyPassword } from '../lib/crypto.js';
import { FIREBASE_JWKS, GOOGLE_JWKS, TokenError, verifyIdToken } from '../lib/jwt.js';
import { TurnstileError, verifyTurnstile } from '../lib/turnstile.js';
import {
  type AppBindings,
  type AppContext,
  authenticate,
  clearSessionCookie,
  clientIp,
  createSession,
  currentUser,
  revoke,
  sessionToken,
  setSessionCookie,
} from './security.js';

const loginSchema = z.object({
  email: z.string().min(3).max(254),
  password: z.string().min(1).max(256),
  /** Turnstile's token. Required only when Turnstile is configured; see `requireTurnstile`. */
  turnstile: z.string().max(4096).optional(),
});

const googleSchema = z.object({
  /** A Firebase ID token, or a Google Identity Services ID token. */
  credential: z.string().min(16).max(8192),
});

/**
 * Check the human-verification token, when one is configured.
 *
 * The check runs before the password is looked at, and a failure is recorded in the audit log, so a
 * script posting straight to this endpoint is stopped at the same gate as the form.
 */
async function requireTurnstile(c: AppContext, token: string | undefined, email: string): Promise<void> {
  const s = settings(c.env);
  if (!s.turnstileSecret) return;
  const ip = clientIp(c);
  const fail = async (reason: string): Promise<never> => {
    await repo.audit(c.env.DB, null, 'login_failed', email, { reason }, ip);
    throw new HTTPException(400, { message: reason });
  };
  if (!token) await fail('the human check is missing — reload the page and try again');
  try {
    const result = await verifyTurnstile(s.turnstileSecret, token as string, ip);
    if (!result.success) {
      await fail(`the human check did not pass${result.codes.length ? ` (${result.codes.join(', ')})` : ''}`);
    }
  } catch (e) {
    if (e instanceof TurnstileError) await fail(e.message);
    throw e;
  }
}

const passwordSchema = z.object({
  current: z.string().max(256),
  new: z.string().min(12).max(256),
});

export const authRoutes = new Hono<AppBindings>();

authRoutes.post('/login', zValidator('json', loginSchema), async (c) => {
  const body = c.req.valid('json');
  await requireTurnstile(c as AppContext, body.turnstile, body.email);
  const [u, msg] = await authenticate(c.env, body.email, body.password);
  const ip = clientIp(c as AppContext);
  await repo.audit(
    c.env.DB,
    u ? u.id : null,
    u ? 'login' : 'login_failed',
    body.email,
    u ? {} : { reason: msg },
    ip,
  );
  if (!u) throw new HTTPException(401, { message: msg });
  const [token, csrf] = await createSession(c.env, u.id, ip, c.req.header('user-agent') ?? null);
  setSessionCookie(c as AppContext, token);
  return c.json({ id: u.id, email: u.email, role: u.role, csrf });
});

/**
 * Google sign-in, when it is configured.
 *
 * The token is verified against Google's own published keys — issuer, audience, expiry, signature
 * and `email_verified` all have to hold. There is no self-registration: the address has to already
 * belong to an enabled user, because who may read this dashboard is an administrator's decision, not
 * Google's. A matching user signs in with the ordinary session cookie, so everything downstream —
 * CSRF, roles, revocation — is unchanged.
 */
authRoutes.post('/google', zValidator('json', googleSchema), async (c) => {
  const s = settings(c.env);
  const ip = clientIp(c as AppContext);
  const audiences = [s.firebaseProjectId, s.googleClientId].filter((x): x is string => Boolean(x));
  if (!audiences.length) throw new HTTPException(404, { message: 'Google sign-in is not configured' });

  // Pick the key set from the issuer the token names, and accept only the one that is configured.
  const token = c.req.valid('json').credential;
  const unverified = token.split('.')[1] ?? '';
  let iss = '';
  try {
    iss = String(JSON.parse(atob(unverified.replace(/-/g, '+').replace(/_/g, '/'))).iss ?? '');
  } catch {
    throw new HTTPException(400, { message: 'the token is not a JWT' });
  }
  const firebaseIssuer = s.firebaseProjectId ? `https://securetoken.google.com/${s.firebaseProjectId}` : null;
  const isFirebase = Boolean(firebaseIssuer) && iss === firebaseIssuer;
  const jwksUrl = isFirebase ? FIREBASE_JWKS : GOOGLE_JWKS;
  const issuers = isFirebase
    ? [firebaseIssuer as string]
    : ['https://accounts.google.com', 'accounts.google.com'];

  let email: string;
  try {
    const claims = await verifyIdToken(token, { jwksUrl, issuers, audiences });
    email = String(claims.email);
  } catch (e) {
    const reason = e instanceof TokenError ? e.message : 'the Google token could not be verified';
    await repo.audit(c.env.DB, null, 'login_failed', 'google', { reason }, ip);
    throw new HTTPException(401, { message: reason });
  }

  const row = await repo.userByEmail(c.env.DB, email.toLowerCase());
  if (!row || !row.is_active) {
    await repo.audit(c.env.DB, null, 'login_failed', email, { reason: 'no such user' }, ip);
    throw new HTTPException(401, { message: 'this Google account has no access to MarketMind' });
  }
  const [session, csrf] = await createSession(c.env, row.id, ip, c.req.header('user-agent') ?? null);
  setSessionCookie(c as AppContext, session);
  await repo.recordLoginSuccess(c.env.DB, row.id);
  await repo.audit(c.env.DB, row.id, 'login', email, { method: 'google' }, ip);
  return c.json({ id: row.id, email: row.email, role: row.role, csrf });
});

authRoutes.post('/logout', async (c) => {
  await currentUser(c as AppContext);
  await revoke(c.env, sessionToken(c as AppContext));
  clearSessionCookie(c as AppContext);
  return c.json({ ok: true });
});

authRoutes.get('/me', async (c) => {
  const u = await currentUser(c as AppContext);
  return c.json({ id: u.id, email: u.email, role: u.role, csrf: u.csrf });
});

authRoutes.post('/change-password', zValidator('json', passwordSchema), async (c) => {
  const u = await currentUser(c as AppContext);
  const body = c.req.valid('json');
  const row = await repo.userById(c.env.DB, u.id);
  if (!row || !(await verifyPassword(body.current, row.password_hash))) {
    throw new HTTPException(400, { message: 'current password is incorrect' });
  }
  let hash: string;
  try {
    hash = await hashPassword(body.new);
  } catch (e) {
    if (e instanceof PasswordPolicyError) throw new HTTPException(400, { message: e.message });
    throw e;
  }
  await repo.setUserPassword(c.env.DB, u.id, hash);
  await repo.revokeUserSessions(c.env.DB, u.id);
  await repo.audit(c.env.DB, u.id, 'password_changed', u.email, {}, clientIp(c as AppContext));
  return c.json({ ok: true, note: 'All sessions were signed out; please log in again.' });
});
