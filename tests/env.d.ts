/**
 * Types for the test bindings.
 *
 * `cloudflare:test` exposes `env` as `Cloudflare.Env`, which the Workers types leave empty for the
 * project to fill in. Declaring it here gives every test the real binding types from src/env.ts plus
 * the migrations array the pool passes in through vitest.config.ts.
 */

import type { D1Migration } from '@cloudflare/vitest-pool-workers';
import type { Env as AppEnv } from '../src/env.js';

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
