// The deployed environment of this server. Step 18 had two (staging and
// production); steps 19 and 20 deploy only production, here learn-mcp-step-20,
// because the third Cloudflare account has Hyperdrive room for only two
// configs per step (10 of 10 with step 20) and Neon's learn-mcp-2 for only one
// branch per step (NOTES.md). Local dev (`npm run dev`) and production share
// the step-20 Neon branches.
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
    worker: "learn-mcp-step-20",
    url: "https://learn-mcp-step-20.learn-mcp-3.workers.dev",
    // No custom domain: I don't own one (step 18, plan.md section 3).
    domain: undefined,
    authDatabase: "6f46233f-3fc3-42f1-9972-2789a3b16aa6",
    cache: "cda4dfca8ce44172a8d353e9e0cef3ae",
    hyperdrive: {
      HYPERDRIVE: "a697e00e4ce848e2928723c1f304b000",
      HYPERDRIVE_RETAIL: "d8b249becb3c4f21b5f8b8e3bc651ec4",
    },
  },
};

export const isEnvironmentName = (name: unknown): name is EnvironmentName => name === "production";
