/**
 * Password hashing (PBKDF2-SHA256 via Web Crypto), session tokens, digests and
 * authenticated encryption of provider credentials (AES-GCM).
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * PBKDF2-SHA256 work factor.
 *
 * 100,000 is the ceiling workerd enforces ("iteration counts above 100000 are not supported"), so it
 * is also the strongest setting this platform can run. The count is stored inside each hash, so
 * raising it later re-hashes gradually instead of invalidating anyone's password.
 */
export const PBKDF2_ITERATIONS = 100_000;
const DK_BYTES = 32;
const SALT_BYTES = 16;

function b64(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomBytes(n: number): Uint8Array {
  const u8 = new Uint8Array(n);
  crypto.getRandomValues(u8);
  return u8;
}

/** URL-safe random token, like secrets.token_urlsafe. */
export function newToken(nbytes = 32): string {
  return b64(randomBytes(nbytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

export async function sha1Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-1', enc.encode(s)));
}

/** Session cookies store only this digest, never the token itself. */
export async function tokenHash(token: string): Promise<string> {
  return sha256Hex(token);
}

export class PasswordPolicyError extends Error {}

export function validatePassword(pw: string): void {
  if (pw.length < 12) throw new PasswordPolicyError('password must be at least 12 characters');
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
  if (classes < 3) {
    throw new PasswordPolicyError('password must mix at least three of: lowercase, uppercase, digits, symbols');
  }
}

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as unknown as BufferSource, iterations },
    key,
    DK_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  validatePassword(password);
  const salt = randomBytes(SALT_BYTES);
  const dk = await derive(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(dk)}`;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  try {
    const [algo, iter, saltB64, dkB64] = encoded.split('$');
    if (algo !== 'pbkdf2-sha256') return false;
    const iterations = Number.parseInt(iter, 10);
    if (!Number.isFinite(iterations) || iterations < 1000) return false;
    const dk = await derive(password, unb64(saltB64), iterations);
    return constantTimeEqual(dk, unb64(dkB64));
  } catch {
    return false;
  }
}

/** A hash of a throwaway password, used to equalise timing when an account does not exist. */
export const DUMMY_HASH = `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${b64(new Uint8Array(SALT_BYTES))}$${b64(new Uint8Array(DK_BYTES))}`;

// ------------------------------------------------------------------ credential encryption

export class SecretKeyMissing extends Error {}
export class SecretDecryptError extends Error {}

/** Generates a key suitable for MARKETMIND_SECRETS_KEY (32 random bytes, base64). */
export function generateSecretsKey(): string {
  return b64(randomBytes(32));
}

/**
 * Encrypts provider credentials at rest with AES-256-GCM under MARKETMIND_SECRETS_KEY.
 * Stored form: `v1:<base64(iv || ciphertext||tag)>`.
 */
export class SecretBox {
  private keyPromise: Promise<CryptoKey>;

  constructor(rawKey: string | null | undefined) {
    if (!rawKey) throw new SecretKeyMissing('MARKETMIND_SECRETS_KEY is not set');
    let bytes: Uint8Array;
    try {
      bytes = unb64(rawKey.replace(/-/g, '+').replace(/_/g, '/'));
    } catch {
      // Anything that is not base64 at all gets the same clear message as a wrong-length key: during
      // a key rotation an operator needs to be told what the key should look like, not what atob
      // thought of it. The key itself is never included in the message.
      throw new SecretKeyMissing('MARKETMIND_SECRETS_KEY must be 32 bytes, base64-encoded');
    }
    if (bytes.length !== 32) {
      throw new SecretKeyMissing('MARKETMIND_SECRETS_KEY must be 32 bytes, base64-encoded');
    }
    this.keyPromise = crypto.subtle.importKey('raw', bytes as unknown as BufferSource, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
  }

  async encrypt(plaintext: string): Promise<string> {
    const iv = randomBytes(12);
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      await this.keyPromise,
      enc.encode(plaintext),
    );
    const joined = new Uint8Array(iv.length + ct.byteLength);
    joined.set(iv, 0);
    joined.set(new Uint8Array(ct), iv.length);
    return `v1:${b64(joined)}`;
  }

  async decrypt(token: string): Promise<string> {
    try {
      const body = token.startsWith('v1:') ? token.slice(3) : token;
      const joined = unb64(body);
      const iv = joined.slice(0, 12);
      const ct = joined.slice(12);
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as unknown as BufferSource },
        await this.keyPromise,
        ct as unknown as BufferSource,
      );
      return dec.decode(pt);
    } catch {
      throw new SecretDecryptError('cannot decrypt secret — wrong MARKETMIND_SECRETS_KEY?');
    }
  }
}

export function mask(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.length > 8 ? '•'.repeat(8) + value.slice(-4) : '•'.repeat(8);
}

const REDACTIONS: Array<[RegExp, string]> = [
  [/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]'],
  [/(Authorization["']?\s*[:=]\s*["']?(?:apikey|token|basic)\s+)[^\s"']+/gi, '$1[REDACTED]'],
  [
    /(apikey|api_key|token|access_token|refresh_token|password|secret|client_secret)("?\s*[:=]\s*"?)([^\s"&,]+)/gi,
    '$1$2[REDACTED]',
  ],
];

/** Strips credentials out of anything that might reach a log, an email or the dashboard. */
export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}
