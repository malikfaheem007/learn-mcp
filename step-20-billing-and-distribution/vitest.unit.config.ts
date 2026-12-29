import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";

// The fast suite (`npm run test:unit`): the same Workers runtime and bindings
// as cloudflare.config.ts, but no Neon branch, no database and no network.
// It runs in seconds, and it is what CI runs on every push (GitHub holds no
// secrets). The full suite, `npm test` (vitest.config.ts), runs these files too,
// plus every integration test over MCP against a fresh Neon branch.
//
// What belongs here: logic that needs no database. A test that calls a tool
// over /mcp, or reads a table, belongs in the full suite.

// Nothing listens here: a test that tried to reach the database would fail at
// once with "connection refused", instead of quietly using a real database.
const NO_DATABASE = "postgres://unit:unit@127.0.0.1:9/no_database_in_unit_tests";

// cloudflare.config.ts's Hyperdrive bindings read a local connection string
// from the environment (.env on your machine). CI has no .env, so point them
// at the address above.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = NO_DATABASE;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_RETAIL = NO_DATABASE;

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true, // cloudflare.config.ts
      // No remote bindings, so no Cloudflare login is needed (CI has none).
      remoteBindings: false,
      miniflare: {
        hyperdrives: { HYPERDRIVE: NO_DATABASE, HYPERDRIVE_RETAIL: NO_DATABASE },
        bindings: {
          // Test-only values, not real secrets.
          BETTER_AUTH_SECRET: "unit-test-only-secret-not-used-anywhere-else-0123456789",
          CONFIRMATION_HMAC_KEY: "unit-test-only-confirmation-key-not-used-anywhere-else-0123456789",
          BETTER_AUTH_URL: "http://localhost",
          EMBEDDINGS: "test",
          // Billing (step 20): no calls to Stripe, and test-only values that
          // match no real key's shape. The tests sign webhook events with this one.
          BILLING_API: "test",
          // Every test company is on Team unless a billing test gives it a plan.
          DEFAULT_PLAN: "team",
          BILLING_LINKS: "on",
          STRIPE_SECRET_KEY: "unit-test-only-stripe-key-not-a-secret",
          STRIPE_WEBHOOK_SECRET: "unit-test-only-webhook-secret-not-a-secret",
        },
      },
    }),
  ],
  test: {
    include: [
      "test/unit/**/*.test.ts",
      // Two older tests that read only source files, never the database.
      "test/widget-escaping.test.ts",
      "test/security-register.test.ts",
    ],
    // The same bundling of pg as vitest.config.ts (see the comment there):
    // the Worker's modules import it even though these tests never connect.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          rolldownOptions: { external: [...builtinModules, /^node:/, "pg-native", "cloudflare:sockets"] },
        },
      },
    },
  },
});
