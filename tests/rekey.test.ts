/**
 * Rotating MARKETMIND_SECRETS_KEY without losing a stored provider credential.
 *
 * The sequence under test is the one an operator actually performs: set the new key, keep the old
 * one as MARKETMIND_SECRETS_KEY_PREVIOUS, re-encrypt, then drop the previous key. What must hold at
 * every step is that a credential written under the old key can still be read, and that once the
 * previous key is gone the rows are readable under the new key alone.
 *
 * No test here asserts on a secret's value in a message — only that the right plaintext comes back
 * through the normal accessor.
 */

import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { SecretBox, generateSecretsKey } from '../src/lib/crypto.js';
import * as repo from '../src/db/repo.js';
import type { Env } from '../src/env.js';

const OLD_KEY = generateSecretsKey();
const NEW_KEY = generateSecretsKey();
const VALUE = 'td-key-written-under-the-old-key';

/** The Worker env, with whichever keys this step of the rotation has in place. */
function withKeys(current: string | undefined, previous?: string): Env {
  return {
    ...(env as unknown as Env),
    MARKETMIND_SECRETS_KEY: current,
    MARKETMIND_SECRETS_KEY_PREVIOUS: previous,
  } as Env;
}

describe('rotating the encryption key', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM provider_credentials').run();
    await repo.setCredential(withKeys(OLD_KEY), 'twelvedata', 'TWELVEDATA_API_KEY', VALUE, null);
  });

  it('keeps a credential readable while both keys are present, then under the new key alone', async () => {
    // Step 1: the new key is live, the old one is kept for reading. Nothing has been rewritten yet.
    const during = withKeys(NEW_KEY, OLD_KEY);
    expect(await repo.credential(during, 'twelvedata', 'TWELVEDATA_API_KEY')).toBe(VALUE);

    // Step 2: re-encrypt.
    const result = await repo.rekeyCredentials(during);
    expect(result).toEqual({ total: 1, rekeyed: 1, failed: [] });

    // Step 3: the previous key is deleted. The row still opens.
    const after = withKeys(NEW_KEY);
    expect(await repo.credential(after, 'twelvedata', 'TWELVEDATA_API_KEY')).toBe(VALUE);
  });

  it('proves the row really was rewritten: the old key alone can no longer open it', async () => {
    const stored = async (): Promise<string> => {
      const row = await env.DB.prepare(
        'SELECT encrypted_value FROM provider_credentials WHERE name = ?',
      )
        .bind('TWELVEDATA_API_KEY')
        .first<{ encrypted_value: string }>();
      return row?.encrypted_value as string;
    };
    const before = await stored();
    await repo.rekeyCredentials(withKeys(NEW_KEY, OLD_KEY));
    const after = await stored();
    expect(after).not.toBe(before);
    expect(after.startsWith('v1:')).toBe(true);

    await expect(new SecretBox(OLD_KEY).decrypt(after)).rejects.toThrow();
    expect(await new SecretBox(NEW_KEY).decrypt(after)).toBe(VALUE);
  });

  it('refuses to lose a row it cannot open, and names it instead', async () => {
    // A third key nobody kept: the row is left exactly as it was, and reported.
    const result = await repo.rekeyCredentials(withKeys(generateSecretsKey()));
    expect(result.total).toBe(1);
    expect(result.rekeyed).toBe(0);
    expect(result.failed).toEqual(['twelvedata:TWELVEDATA_API_KEY']);
    const count = await env.DB.prepare('SELECT count(*) AS n FROM provider_credentials').first<{ n: number }>();
    expect(count?.n).toBe(1);
    // Restoring the old key recovers it, so a mistaken rotation is not a data loss.
    expect(await repo.credential(withKeys(OLD_KEY), 'twelvedata', 'TWELVEDATA_API_KEY')).toBe(VALUE);
  });

  it('will not re-encrypt with no key at all', async () => {
    await expect(repo.rekeyCredentials(withKeys(undefined))).rejects.toThrow(/MARKETMIND_SECRETS_KEY/);
  });

  it('is a no-op, not an error, when nothing is stored', async () => {
    await env.DB.prepare('DELETE FROM provider_credentials').run();
    expect(await repo.rekeyCredentials(withKeys(NEW_KEY, OLD_KEY))).toEqual({
      total: 0,
      rekeyed: 0,
      failed: [],
    });
  });

  it('generates a key of the right shape, and rejects one that is not', () => {
    const key = generateSecretsKey();
    expect(atob(key.replace(/-/g, '+').replace(/_/g, '/')).length).toBe(32);
    expect(() => new SecretBox('too-short')).toThrow(/32 bytes/);
    expect(() => new SecretBox('')).toThrow(/not set/);
    expect(generateSecretsKey()).not.toBe(key);
  });

  it('falls back to the environment variable only when no row is stored', async () => {
    const e = { ...withKeys(NEW_KEY, OLD_KEY), TWELVEDATA_API_KEY: 'from-the-environment' } as Env;
    // The stored row wins while it exists.
    expect(await repo.credential(e, 'twelvedata', 'TWELVEDATA_API_KEY')).toBe(VALUE);
    await repo.deleteCredential(env.DB, 'twelvedata', 'TWELVEDATA_API_KEY');
    expect(await repo.credential(e, 'twelvedata', 'TWELVEDATA_API_KEY')).toBe('from-the-environment');
  });
});
