import type { D1Migration } from "cloudflare:test";

// The extra bindings vitest.config.ts passes to the tests.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // This run's Neon branch as the owner role, for fixtures only (see
      // test/owner-db.ts). The Worker itself has no connection string.
      TEST_OWNER_DATABASE_URL: string;
      // The dedicated test company's database (tenant_retail), as the owner.
      TEST_DEDICATED_OWNER_DATABASE_URL: string;
      // The host of this run's Neon branch, to check the tests are on it.
      TEST_DATABASE_HOST: string;
    }
  }
}
