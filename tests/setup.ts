/** Apply the numbered D1 migrations once per test worker, before any test runs. */

import { applyD1Migrations, env } from 'cloudflare:test';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
