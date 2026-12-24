// The two deployed environments of this server (plan.md): staging, where a
// release is tested first, and production, which Stockroom's clients use.
// Each has its own Worker and its own resources. Nothing is shared, so a
// mistake in staging can never reach production data.
//
// cloudflare.config.ts picks one by mode (`cf deploy --mode staging`), and the
// scripts pick one with --env (`npm run auth:migrate:staging`). This file
// imports nothing, so Node can read it directly, without the Worker.
//
// No ID here is a secret. Never put a connection string or a key in this file.

export type EnvironmentName = "staging" | "production";

export interface Environment {
  /** The Worker's name. Every queue and Workflow name starts with it. */
  worker: string;
  /** The public address: Better Auth's issuer, the base of every link. */
  url: string;
  /**
   * A custom domain for this Worker, or undefined. `cf deploy` attaches it,
   * and `url` must then be https://<domain>. Changing it changes the sign-in
   * issuer, so every client has to connect again.
   */
  domain: string | undefined;
  /** The D1 sign-in database's ID (cf d1 commands take the ID, not the name). */
  authDatabase: string;
  /** The KV namespace for the settings cache. */
  cache: string;
  /**
   * One Hyperdrive config per tenant database. "" means it is not made yet:
   * `npm run hyperdrive:<env> -- create [NAME]` makes it and prints the ID.
   */
  hyperdrive: { HYPERDRIVE: string; HYPERDRIVE_RETAIL: string };
}

export const ENVIRONMENTS: Record<EnvironmentName, Environment> = {
  staging: {
    worker: "learn-mcp-step-18-staging",
    url: "https://learn-mcp-step-18-staging.learn-mcp-3.workers.dev",
    domain: undefined,
    authDatabase: "5f09ca7c-582f-41d9-af5d-9d8c12dbe47c",
    cache: "aa80baed33e8415eae46150865c78a04",
    hyperdrive: {
      HYPERDRIVE: "a0bae462cf194732b62671e9337d7a41",
      HYPERDRIVE_RETAIL: "21731a0eb2204627898f97f350d9f044",
    },
  },
  production: {
    // The name the bootcamp asks for, so this is the step's live URL.
    worker: "learn-mcp-step-18",
    url: "https://learn-mcp-step-18.learn-mcp-3.workers.dev",
    // No custom domain yet: I don't own one (plan.md, section 3). To add one
    // whose zone is active on this Cloudflare account, set
    // domain: "mcp.<my-domain>" and url: "https://mcp.<my-domain>".
    domain: undefined,
    authDatabase: "fbbc28cf-33f6-42fb-b72a-7d402511807d",
    cache: "4f2f3f1b2bd14b2683fe81e48f04bd38",
    hyperdrive: {
      HYPERDRIVE: "fd55afb20f9d41a1b08e44f1cff023db",
      HYPERDRIVE_RETAIL: "dbe0412c5a684932b0605646df31f37e",
    },
  },
};

export const isEnvironmentName = (name: unknown): name is EnvironmentName => name === "staging" || name === "production";
