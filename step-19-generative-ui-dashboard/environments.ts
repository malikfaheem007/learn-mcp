// The deployed environment of this server. Step 18 had two (staging and
// production); step 19 deploys only production, learn-mcp-step-19, because
// the third Cloudflare account has Hyperdrive room for two more configs per
// step and Neon's learn-mcp-2 for one more branch per step (NOTES.md). Local
// dev (`npm run dev`) and production share the step-19 Neon branches.
//
// cloudflare.config.ts reads this file, and so do the scripts (`--env=production`,
// the only name). This file imports nothing, so Node can read it directly,
// without the Worker.
//
// No ID here is a secret. Never put a connection string or a key in this file.

export type EnvironmentName = "production";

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
   * `npm run hyperdrive -- create [NAME]` makes it and prints the ID.
   */
  hyperdrive: { HYPERDRIVE: string; HYPERDRIVE_RETAIL: string };
}

export const ENVIRONMENTS: Record<EnvironmentName, Environment> = {
  production: {
    // The name the bootcamp asks for, so this is the step's live URL.
    worker: "learn-mcp-step-19",
    url: "https://learn-mcp-step-19.learn-mcp-3.workers.dev",
    // No custom domain: I don't own one (step 18, plan.md section 3).
    domain: undefined,
    authDatabase: "168455df-f55b-461d-b18d-335d2832fcfa",
    cache: "22a47d7432a44878b8714d689512385e",
    hyperdrive: {
      HYPERDRIVE: "e59eb028d91d4cd8ab000ba6bbd179ab",
      HYPERDRIVE_RETAIL: "db9136aa80d1469c8a64317fb359ed58",
    },
  },
};

export const isEnvironmentName = (name: unknown): name is EnvironmentName => name === "production";
