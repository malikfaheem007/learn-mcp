import { existsSync } from "node:fs";
import { bindings, defineConfig, exports, triggers } from "cf/config";
import { ENVIRONMENTS, type EnvironmentName } from "./environments.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Everything Cloudflare needs to know about this Worker: its name, what it may
// reach (env) and what starts it (triggers). The Cloudflare CLI reads this file
// (`npm run dev`, `npm run deploy`), and so do the tests and `cf workers types`,
// which writes the Worker's Env type from it.
//
// No ID in this file is a secret. Never put a connection string or a key here.

// The modes (environments.ts):
//   development  `npm run dev`: on this machine only, every binding local
//                except Workers AI and Neon, which is the step-20 branches
//                through the connector strings in the git-ignored env files
//   test         Vitest: local bindings and a throwaway Neon branch
//   production   `npm run deploy`: Worker learn-mcp-step-20
// Step 18 also had staging. Steps 19 and 20 deploy only production (environments.ts),
// and every name below still comes from the one Worker name.

// The connector's connection strings `npm run dev` uses. A string set in the
// git-ignored .env (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>)
// wins; otherwise it is the one `npm run db:connector` wrote to the
// git-ignored .env.step-20, the same branch production's Hyperdrive reaches.
// Read only in development, so they can never end up in a build or a deploy.
const CONNECTOR_VARIABLE: Record<string, string> = {
  HYPERDRIVE: "CONNECTOR_DATABASE_URL",
  HYPERDRIVE_RETAIL: "TENANT_CONNECTOR_URL_RETAIL",
};
function localConnectionString(binding: string): { connectionString?: string } {
  for (const file of [".env", ".env.step-20"]) if (existsSync(file)) process.loadEnvFile(file);
  const local = process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`];
  return { connectionString: local || process.env[CONNECTOR_VARIABLE[binding] ?? ""] };
}

// Which environment's resources a mode uses. Development and the tests run
// everything locally (local D1, KV, queues, Durable Objects and Workflows,
// whatever their IDs say), so they take production's names and IDs. A mode
// that isn't listed stops here, so a typo can never deploy. cf's API commands
// (secrets, tail) leave the mode undefined: they act on production.
function environmentFor(mode: string | undefined): EnvironmentName {
  switch (mode) {
    case "production":
    case "development":
    case "test":
    case undefined:
      return "production";
    default:
      throw new Error(`Unknown mode "${mode}". Use development, test or production (environments.ts).`);
  }
}

// `mode` is "development" for `cf dev`, "test" for Vitest, and "production"
// for `cf build` and `cf deploy`.
export default defineConfig(({ mode }) => {
  const local = mode === "development";
  const environment = ENVIRONMENTS[environmentFor(mode)];
  const WORKER = environment.worker;

  // The Workflow's name at Cloudflare. Names are shared by the whole account,
  // so the step number is in it: no other Worker may
  // take over these runs.
  const REPORT_WORKFLOW = `${WORKER}-sales-report`;

  // The queues. Queue names are shared by the whole account too, and a queue
  // has one consumer. src/queues.ts tells them apart by what follows the
  // Worker's name (src/queues.ts, from step 18's two environments).
  const IMPORT_QUEUE = `${WORKER}-order-imports`; // bulk imports (step 12)
  const EVENT_QUEUE = `${WORKER}-events`; // events (step 15)
  const AUDIT_QUEUE = `${WORKER}-audit`; // the audit log (step 16)

  // A Hyperdrive config that hasn't been made yet stops a deploy here, with
  // the command that makes it, instead of a Worker that can't reach Neon.
  const hyperdriveId = (binding: keyof typeof environment.hyperdrive): string => {
    const id = environment.hyperdrive[binding];
    // Only a build or deploy (mode production) stops: cf workers types and the
    // API commands leave the mode undefined and need no Hyperdrive.
    if (!id && mode === "production") {
      const name = binding === "HYPERDRIVE" ? "" : ` ${binding.replace("HYPERDRIVE_", "")}`;
      throw new Error(`No Hyperdrive ID for ${binding} in environments.ts. Run \`npm run hyperdrive -- create${name}\` first.`);
    }
    return id;
  };

  return {
    // The third Cloudflare account, used from step 17 on: the first two are
    // each at the Workers Free limit of 10 Hyperdrive configs, and their
    // servers stay live for grading (steps 1 to 11 on the first, 12 to 16 on
    // the second).
    accountId: "fedbeef2ce027ade6586f8c3b154be32",
    worker: {
      name: WORKER,
      entrypoint,
      // Step 20 was created on 2026-12-28, but the Workers runtime pinned in
      // package-lock.json (workerd 1.20261210.1, used by the tests and cf dev)
      // runs dates up to 2026-12-24 only, so this is the newest date it can run
      // (NOTES.md). Node.js compatibility is on by default from 2026-08-04, so
      // no nodejs_compat flag is needed.
      compatibilityDate: "2026-12-24",
      // A custom domain, if the environment has one (environments.ts). cf
      // deploy attaches it and Cloudflare makes its DNS record and
      // certificate. None: production stays on workers.dev.
      ...(environment.domain && { domains: [environment.domain] }),
      // Workers Logs and traces (step 17, OBSERVABILITY.md). Every request is
      // logged and traced while the server is small: lower the sampling rates
      // once traffic grows. Query strings are removed from logged URLs,
      // because the OAuth pages carry codes and state in them.
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 },
        traces: { enabled: true, headSamplingRate: 1 },
      },
      env: {
        // Business data lives in Neon Postgres, reached ONLY through
        // Hyperdrive, which keeps warm, pooled connections to this
        // environment's Neon branch. The Worker holds no connection string.
        // Each config (made by `npm run hyperdrive -- create`, its ID
        // kept in environments.ts) connects as the least-privilege
        // stockroom_connector role, to Neon's direct host, with query caching
        // off.
        //
        // One binding per tenant database (TENANCY.md). HYPERDRIVE is the
        // shared database; HYPERDRIVE_<NAME> is a dedicated company's own Neon
        // project, made with `npm run hyperdrive -- create <NAME>`. The tenant
        // router (src/db.ts) picks one per request from the tenants table.
        HYPERDRIVE: bindings.hyperdrive({
          id: hyperdriveId("HYPERDRIVE"),
          ...(local && { dev: localConnectionString("HYPERDRIVE") }),
        }),
        // The retail company's own project, stockroom-tenant-retail-2 (the first
        // one reached Neon's free limit of 10 branches at step 16).
        HYPERDRIVE_RETAIL: bindings.hyperdrive({
          id: hyperdriveId("HYPERDRIVE_RETAIL"),
          ...(local && { dev: localConnectionString("HYPERDRIVE_RETAIL") }),
        }),

        // A cache, never a source of truth: each company's settings (from Neon)
        // under org:<orgId>:settings, built with tenantKey(). Entries expire
        // after five minutes and are deleted when an admin changes the settings.
        CACHE: bindings.kv({ id: environment.cache }),

        // Sign-in data only (users, sessions, companies, members, OAuth clients
        // and tokens), kept by Better Auth. Business data never goes here. Its
        // tables come from migrations/, applied with `npm run auth:migrate`.
        DB: bindings.d1({ name: `${WORKER}-auth`, id: environment.authDatabase }),

        // Background work (step 12): the bulk_import_orders tool sends its
        // messages here. The consumers are under `triggers` below.
        ORDER_IMPORTS: bindings.queue({ name: IMPORT_QUEUE }),

        // Long jobs (step 13): starts and looks up runs of the sales report
        // Workflow, the class under `exports` below. The tools and the tests
        // reach it through this binding.
        SALES_REPORTS: bindings.workflow({ name: REPORT_WORKFLOW, worker: WORKER, exportName: "SalesReportWorkflow" }),

        // Events (step 15): after an order and its events commit, the tool
        // puts one small message here ("this company has new events"). The
        // consumer under `triggers` below delivers them to webhook
        // subscribers, so a slow endpoint never slows a tool call down.
        EVENTS: bindings.queue({ name: EVENT_QUEUE }),

        // The audit log (step 16, src/audit.ts): after every tool call, one
        // small message (who, which tool, when, how it ended) goes here, and
        // the consumer under `triggers` saves it in the company's audit_log
        // table. The tool never waits for the database to write it.
        AUDIT: bindings.queue({ name: AUDIT_QUEUE }),

        // Workers AI, for embeddings (bge-m3, src/embeddings.ts). There is no
        // local copy of the models, so `npm run dev` calls Cloudflare too
        // (which needs `cf auth login` and counts toward the daily free
        // allowance). The tests never call it: they set EMBEDDINGS to "test"
        // and turn remote bindings off (vitest.config.ts).
        AI: bindings.ai({ dev: { remote: true } }),

        // The public address of this Worker. Better Auth uses it as the issuer
        // and to build its links.
        BETTER_AUTH_URL: bindings.text(local ? "http://localhost:8787" : environment.url),

        // Signs sessions and tokens. Only its name is here. Its value is set at
        // Cloudflare for the deployed Worker, and in the git-ignored .dev.vars
        // for local runs.
        BETTER_AUTH_SECRET: bindings.secret(),

        // Seals the confirmations of destructive tools (step 16,
        // src/confirm.ts): an HMAC key of at least 32 bytes, kept apart from
        // BETTER_AUTH_SECRET so either can be rotated alone. Rotating it
        // only voids confirmations that are open at that moment.
        CONFIRMATION_HMAC_KEY: bindings.secret(),

        // Stripe, test mode only (step 20, src/stripe.ts): the secret key
        // (sk_test_...) that creates Checkout sessions, and the signing
        // secret (whsec_...) of this Worker's webhook endpoint, which proves
        // a POST to /stripe/webhook came from Stripe. Only their names are
        // here; the learner sets the values with `npx cf workers secrets
        // update` in their own terminal, and in .dev.vars for local runs.
        STRIPE_SECRET_KEY: bindings.secret(),
        STRIPE_WEBHOOK_SECRET: bindings.secret(),

        // Where billing calls go: "stripe" (Stripe's API, test mode) or
        // "test" (a made-up Checkout session, no network: the tests).
        BILLING_API: bindings.text("stripe"),

        // The plan of a company that has never paid (src/company-usage.ts).
        // The tests set "team", so only the billing tests meet Free's limits.
        DEFAULT_PLAN: bindings.text("free"),

        // Whether the server may point people to upgrades (src/company-usage.ts):
        // "on" here. "off" is for a listing that may not show plans, promote
        // upgrades or link to checkout (OpenAI's plugin guidelines, 5.1): the
        // limits stay exactly the same, but refusals carry no upgrade link,
        // get_my_plan shows no price, and upgrade_plan isn't offered at all.
        BILLING_LINKS: bindings.text("on"),

        // Picks the embedder: "workers-ai" (bge-m3, the real model) or "test"
        // (the test embedder: no network, for the tests).
        EMBEDDINGS: bindings.text("workers-ai"),
      },
      exports: {
        // Per-user state (step 11, src/user-state.ts): one UserState Durable
        // Object per signed-in user in each company, named
        // org:<orgId>:user:<userId>. It holds the user's draft order and
        // rate-limit count, nothing else. The class lives in this same Worker,
        // so the code reaches it through `exports`, without a binding in `env`.
        // Its data is in SQLite, the storage the Workers Free plan allows.
        UserState: exports.durableObject({ storage: "sqlite" }),

        // The yearly sales report (step 13, src/report-workflow.ts): a job of
        // saved steps that survives crashes and deploys. Each run's report is
        // kept in Neon, because Cloudflare forgets a finished run after a few
        // days.
        SalesReportWorkflow: exports.workflow({ name: REPORT_WORKFLOW }),

        // Events (step 15, src/company-events.ts): one CompanyEvents Durable
        // Object per company, named org:<orgId>. It holds the company's
        // webhook subscriptions, the endpoints that passed verification and
        // the delivery ledger, so the consumer finds every subscriber of a
        // company-wide event in one place, and sends each event once.
        CompanyEvents: exports.durableObject({ storage: "sqlite" }),

        // Plans (step 20, src/company-usage.ts): one CompanyUsage Durable
        // Object per company, named org:<orgId>. It counts the company's
        // monthly usage and keeps a copy of its plan, so the check at the
        // start of every tool call is one step that twenty calls at once
        // can't get past together.
        CompanyUsage: exports.durableObject({ storage: "sqlite" }),
      },
      triggers: [
        // Bulk order imports (step 12). This one Worker is both sides of the
        // queue: the tool sends the messages (ORDER_IMPORTS above) and the
        // queue() handler in src/index.ts works through them. A queue can have
        // only one consumer, so the step number is in the names: a later step
        // that copied this config would otherwise take this step's messages.
        triggers.queue({
          name: IMPORT_QUEUE,
          // One message holds up to 50 rows, so one run of the consumer handles
          // up to 250. Each message is saved and acknowledged on its own.
          maxBatchSize: 5,
          // Don't wait longer than this (seconds) for a batch to fill up: the
          // user is in the chat, waiting for the import.
          maxBatchTimeout: 2,
          // Tries after the first one. With the delay below, a message keeps
          // trying for at least two and a half minutes, long enough for a
          // database that is waking up or briefly away.
          maxRetries: 5,
          // Seconds before a failed message is tried again, so a database in
          // trouble gets time to recover instead of more calls.
          retryDelay: 30,
          // At most this many consumers at once. One company's batches wait for
          // each other anyway (order numbers are given out one at a time), and
          // the database has few connections to share with the tools.
          maxConcurrency: 2,
          // Where a message goes when its tries run out. Without this it would
          // be deleted, and its rows would never be accounted for.
          deadLetterQueue: `${IMPORT_QUEUE}-dlq`,
        }),
        // The dead-letter queue, with a consumer of its own: it marks the
        // message's rows as failed, so the import still finishes. Nothing is
        // behind it: a message that fails here too is deleted after its last
        // try, so it gets more tries, further apart (about 10 minutes).
        triggers.queue({
          name: `${IMPORT_QUEUE}-dlq`,
          maxBatchSize: 5,
          maxBatchTimeout: 5,
          maxRetries: 10,
          retryDelay: 60,
          maxConcurrency: 1,
        }),
        // Event delivery (step 15, src/event-consumer.ts). A message only
        // says "this company has new events"; the outbox in Neon is the
        // record, so a message that is lost or fails for good loses nothing:
        // the next message for the company picks up where delivery stopped.
        triggers.queue({
          name: EVENT_QUEUE,
          // Messages for the same company in one batch are handled once.
          maxBatchSize: 10,
          // Deliver soon after the order: the subscriber is waiting to hear.
          maxBatchTimeout: 1,
          // For errors like an unreachable database. A webhook that fails is
          // retried by the consumer itself, per event (5 tries over about 7
          // minutes), with a new, delayed message.
          maxRetries: 5,
          retryDelay: 30,
          // One run at a time is enough here, and the ledger would stop two
          // runs from sending one event twice anyway.
          maxConcurrency: 1,
          // Kept for a look in the dashboard; nothing consumes it, because
          // nothing is lost when a message ends up there.
          deadLetterQueue: `${EVENT_QUEUE}-dlq`,
        }),
        // The audit log (step 16, src/audit.ts). Lines wait up to 5 seconds
        // to share a batch, so a company's lines are saved in one insert.
        triggers.queue({
          name: AUDIT_QUEUE,
          maxBatchSize: 100,
          maxBatchTimeout: 5,
          // A database waking up or briefly away: try again for a while.
          maxRetries: 10,
          retryDelay: 60,
          maxConcurrency: 1,
          // A line that still can't be saved is kept here, never dropped:
          // an audit log with holes is worth much less. Nothing consumes it;
          // an operator looks at it in the dashboard.
          deadLetterQueue: `${AUDIT_QUEUE}-dlq`,
        }),
      ],
    },
  };
});
