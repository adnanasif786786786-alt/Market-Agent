/**
 * Tests run in the real workerd runtime through @cloudflare/vitest-pool-workers, against a throwaway
 * D1 database built per test run from the numbered migrations in migrations/d1.
 *
 * The bindings below come from wrangler.jsonc; only the few values a test needs are overridden here,
 * and the secrets key is a fixed test-only value so the credential tests can encrypt and decrypt.
 */

import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';

const migrations = await readD1Migrations('./migrations/d1');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        compatibilityDate: '2025-11-01',
        compatibilityFlags: ['nodejs_compat'],
        bindings: {
          TEST_MIGRATIONS: migrations,
          // 32 bytes, base64: a fixed test-only key, never a real secret.
          MARKETMIND_SECRETS_KEY: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
          ENVIRONMENT: 'test',
          COOKIE_SECURE: 'false',
          ALERT_RECIPIENTS: 'research@example.test',
          AI_PROVIDER: 'none',
          EMAIL_BACKEND: 'none',
        },
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['./tests/setup.ts'],
    testTimeout: 30_000,
  },
});
