import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { builtinModules } from "node:module";
import { defineConfig } from "vitest/config";
import { migrate } from "./scripts/migrate.ts";
import { createTestBranch, deleteTestBranch } from "./test/neon-branch.ts";

// Runs the tests inside the Workers runtime, using this step's wrangler config.
// - Sign-in data: the auth tables come from the same migrations/ folder
//   Wrangler applies to D1, so the tests use exactly the deployed schema.
// - Business data: this run gets its own Neon branch with every migration in
//   db/migrations/ applied from zero, and the test Worker's DATABASE_URL
//   points at it. test/global-setup.ts deletes the branch afterwards.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");

  const branch = await createTestBranch();
  // Shared with test/global-setup.ts, which runs in this same Node process.
  process.env.TEST_BRANCH_ID = branch.id;
  process.env.TEST_BRANCH_NAME = branch.name;
  try {
    const { skipped } = await migrate(branch.connectionString);
    // The default branch must stay empty, so every run proves the
    // migrations work on a fresh database.
    if (skipped.length > 0) {
      throw new Error(
        `The Neon project's default branch already has migrations (${skipped.join(", ")}). Keep it empty: run migrations only on the dev and step-06 branches.`,
      );
    }
  } catch (error) {
    // No test will run, so global-setup's clean-up won't either.
    await deleteTestBranch(branch.id);
    throw error;
  }

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, not real secrets: the test Worker never
            // leaves this machine, and the branch is deleted after the run.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            BETTER_AUTH_URL: "http://localhost",
            DATABASE_URL: branch.connectionString,
            // Lets a test check that it really is on this run's branch, not
            // the dev branch from .dev.vars.
            TEST_DATABASE_HOST: new URL(branch.connectionString).host,
          },
        },
      }),
    ],
    test: {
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
