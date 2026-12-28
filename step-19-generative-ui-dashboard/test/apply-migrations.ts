import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates the auth tables in the test D1 database before the tests run.
// Already-applied migrations are skipped, so running this per file is safe.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
