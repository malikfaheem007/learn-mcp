import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { migrate } from "./scripts/migrate.ts";
import { setConnectorPassword } from "./scripts/set-connector-password.ts";
import { createTestBranch, deleteTestBranch } from "./test/neon-branch.ts";

// Runs the tests inside the Workers runtime, using this step's wrangler config.
// - Sign-in data: the auth tables come from the same migrations/ folder
//   Wrangler applies to D1, so the tests use exactly the deployed schema.
// - Business data: this run gets its own Neon branch with every migration in
//   db/migrations/ applied from zero. The test Worker's HYPERDRIVE binding
//   connects to it as the connector role, exactly as the deployed Worker
//   does; the owner's string is a separate test-only binding for fixtures.
//   test/global-setup.ts deletes the branch afterwards.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");

  const branch = await createTestBranch();
  // Shared with test/global-setup.ts, which runs in this same Node process.
  process.env.TEST_BRANCH_ID = branch.id;
  process.env.TEST_BRANCH_NAME = branch.name;
  let connectorUrl: string;
  try {
    const { skipped } = await migrate(branch.connectionString);
    // The default branch must stay empty, so every run proves the
    // migrations work on a fresh database.
    if (skipped.length > 0) {
      throw new Error(
        `The Neon project's default branch already has migrations (${skipped.join(", ")}). Keep it empty: run migrations only on the dev and step-07 branches.`,
      );
    }
    // Migration 0005 made the role without a password; give it one for this
    // run only. The branch, and the password with it, is deleted afterwards.
    connectorUrl = await setConnectorPassword(branch.connectionString);
  } catch (error) {
    // No test will run, so global-setup's clean-up won't either.
    await deleteTestBranch(branch.id);
    throw error;
  }

  // The local Hyperdrive string for this run, in place of the dev branch's
  // one that `npm run dev` reads from .env.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connectorUrl;

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: connectorUrl },
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, not real secrets: the test Worker never
            // leaves this machine, and the branch is deleted after the run.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            BETTER_AUTH_URL: "http://localhost",
            // The owner's string, for fixtures only (test/owner-db.ts).
            TEST_OWNER_DATABASE_URL: branch.connectionString,
            // Lets a test check that it really is on this run's branch, not
            // the dev branch.
            TEST_DATABASE_HOST: new URL(branch.connectionString).host,
          },
        },
      }),
    ],
    test: {
      // Each tool call opens its own connection to Neon (in Singapore) and
      // runs BEGIN, set_config and COMMIT around its queries. Locally there is
      // no Hyperdrive pool to keep connections warm, so a test that calls a
      // few tools can take more than Vitest's default 5 seconds.
      testTimeout: 30_000,
      // The same for beforeAll: seeding a company copies six tables, each a
      // read and a write (scripts/seed-my-company.ts), while other test files
      // seed theirs at the same time.
      hookTimeout: 60_000,
      setupFiles: ["./test/apply-migrations.ts"],
      globalSetup: ["./test/global-setup.ts"],
      // pg is CommonJS: it require()s its own files one by one, and on
      // Windows the test runtime can't resolve those relative requires
      // (Cloudflare's Vitest known issues: module resolution). So Vite bundles
      // pg into one module first. Node's built-ins stay outside the bundle,
      // because the Workers runtime provides them (Node.js compatibility).
      // Only the tests need this; `wrangler dev` and deploy bundle pg anyway.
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
  };
});
