import type { D1Migration } from "cloudflare:test";

// The extra bindings vitest.config.ts passes to the tests.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // The host of this run's Neon branch, to check DATABASE_URL points there.
      TEST_DATABASE_HOST: string;
    }
  }
}
