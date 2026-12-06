import type { D1Migration } from "cloudflare:test";

// The migrations vitest.config.ts passes to the tests as a binding.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
