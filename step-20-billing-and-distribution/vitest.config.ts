import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { Client } from "pg";
import { defineConfig } from "vitest/config";
import { migrate } from "./scripts/migrate.ts";
import { setConnectorPassword } from "./scripts/set-connector-password.ts";
import { createTestBranch, deleteTestBranch } from "./test/neon-branch.ts";

// Runs the tests inside the Workers runtime, as cloudflare.config.ts
// describes the Worker.
// - Sign-in data: the auth tables come from the same migrations/ folder
//   `npm run auth:migrate` applies to D1, so the tests use exactly the
//   deployed schema.
// - Business data: this run gets its own Neon branch with every migration in
//   db/migrations/ applied from zero. The test Worker's HYPERDRIVE binding
//   connects to it as the connector role, exactly as the deployed Worker
//   does; the owner's string is a separate test-only binding for fixtures.
//   test/global-setup.ts deletes the branch afterwards.
// - A dedicated company: a second database on the same branch, tenant_retail,
//   stands in for an enterprise company's own Neon project. It gets the same
//   migrations and its own Hyperdrive binding, HYPERDRIVE_RETAIL, so the
//   tenant router is tested exactly as deployed: the router only ever sees a
//   binding's connection string, never which project is behind it.

// The dedicated test database (see test/router.test.ts). Its binding,
// HYPERDRIVE_RETAIL, is the one cloudflare.config.ts declares; here it points at
// tenant_retail on this run's branch instead of the real retail project.
const DEDICATED_DATABASE = "tenant_retail";

// The same connection string, for another database on the same branch.
function onDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

// Creates the dedicated test database on this run's branch. The branch is
// new and empty, so the database never exists already.
async function createDatabase(ownerUrl: string, database: string): Promise<void> {
  const client = new Client({ connectionString: ownerUrl });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    // CREATE DATABASE takes no parameters; the name is a constant above.
    await client.query(`CREATE DATABASE ${database}`);
  } finally {
    await client.end();
  }
}

export default defineConfig(async () => {
  // The Worker imports the built widgets (src/widgets.ts). Stop before making
  // a Neon branch if they were never built, with the command that fixes it.
  if (!existsSync("./widgets/dist/widgets.ts")) {
    throw new Error("The widgets aren't built. Run `npm test` (it builds them first) or `npm run build:widgets`.");
  }
  // The same for the skills (src/skills.ts imports skills/dist/skills.ts).
  if (!existsSync("./skills/dist/skills.ts")) {
    throw new Error("The skills aren't built. Run `npm test` (it builds them first) or `npm run build:skills`.");
  }
  const migrations = await readD1Migrations("./migrations");

  const branch = await createTestBranch();
  // Shared with test/global-setup.ts, which runs in this same Node process.
  process.env.TEST_BRANCH_ID = branch.id;
  process.env.TEST_BRANCH_NAME = branch.name;
  let connectorUrl: string;
  let dedicatedOwnerUrl: string;
  try {
    const { skipped } = await migrate(branch.connectionString);
    // The default branch must stay empty, so every run proves the
    // migrations work on a fresh database.
    if (skipped.length > 0) {
      throw new Error(
        `The Neon project's default branch already has migrations (${skipped.join(", ")}). Keep it empty: run migrations only on the step-20 branch.`,
      );
    }
    // Migration 0005 made the role without a password; give it one for this
    // run only. The branch, and the password with it, is deleted afterwards.
    connectorUrl = await setConnectorPassword(branch.connectionString);

    // The dedicated company's database gets the very same migrations, as
    // npm run db:migrate does for every tenant database.
    await createDatabase(branch.connectionString, DEDICATED_DATABASE);
    dedicatedOwnerUrl = onDatabase(branch.connectionString, DEDICATED_DATABASE);
    await migrate(dedicatedOwnerUrl);
  } catch (error) {
    // No test will run, so global-setup's clean-up won't either.
    await deleteTestBranch(branch.id);
    throw error;
  }

  // The local Hyperdrive string for this run, in place of the dev branch's
  // one that `npm run dev` reads from .env.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connectorUrl;
  // Roles belong to the whole branch, so the connector's name and password
  // work on the dedicated database too; only the database name changes.
  const dedicatedConnectorUrl = onDatabase(connectorUrl, DEDICATED_DATABASE);
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_RETAIL = dedicatedConnectorUrl;

  return {
    plugins: [
      cloudflareTest({
        config: true, // cloudflare.config.ts
        // No remote bindings: the AI binding would call Cloudflare (and need a
        // login). The tests use the test embedder instead (EMBEDDINGS below),
        // so they need no network beyond their own Neon branch.
        remoteBindings: false,
        miniflare: {
          hyperdrives: { HYPERDRIVE: connectorUrl, HYPERDRIVE_RETAIL: dedicatedConnectorUrl },
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, not real secrets: the test Worker never
            // leaves this machine, and the branch is deleted after the run.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            CONFIRMATION_HMAC_KEY: "test-only-confirmation-key-not-used-anywhere-else-0123456789",
            BETTER_AUTH_URL: "http://localhost",
            // The test embedder (src/test-embedder.ts), not bge-m3.
            EMBEDDINGS: "test",
            // Billing (step 20): no calls to Stripe, and test-only values that
            // match no real key's shape. The tests sign webhook events with this one.
            BILLING_API: "test",
            // Every test company is on Team unless a billing test gives it a plan.
            DEFAULT_PLAN: "team",
            BILLING_LINKS: "on",
            STRIPE_SECRET_KEY: "test-only-stripe-key-not-a-secret",
            STRIPE_WEBHOOK_SECRET: "test-only-webhook-secret-not-a-secret",
            // The owner's string, for fixtures only (test/owner-db.ts).
            TEST_OWNER_DATABASE_URL: branch.connectionString,
            // The same, for the dedicated company's database.
            TEST_DEDICATED_OWNER_DATABASE_URL: dedicatedOwnerUrl,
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
      // Every test here reaches Neon in Singapore over the internet, and a run
      // of about 90 minutes sees a dropped connection now and then. A failed
      // test runs once more; Vitest marks one that passed only on the retry
      // ("retry x1"), so a test that fails for a real reason still fails, and
      // a flaky one is still visible. The fast suite has no retry: it has no
      // network to blame.
      retry: 1,
      setupFiles: ["./test/apply-migrations.ts"],
      globalSetup: ["./test/global-setup.ts"],
      // pg is CommonJS: it require()s its own files one by one, and on
      // Windows the test runtime can't resolve those relative requires
      // (Cloudflare's Vitest known issues: module resolution). So Vite bundles
      // pg into one module first. Node's built-ins stay outside the bundle,
      // because the Workers runtime provides them (Node.js compatibility).
      // Only the tests need this; `cf dev` and deploy bundle pg anyway.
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
