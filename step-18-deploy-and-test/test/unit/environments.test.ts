import { describe, expect, it } from "vitest";
import configText from "../../cloudflare.config.ts?raw";
import { ENVIRONMENTS } from "../../environments";
import { QUEUE_ROLES, queueRole } from "../../src/queues";

// The environments (plan.md): staging and production share nothing, and the
// same code consumes each one's queues.

const { staging, production } = ENVIRONMENTS;

describe("staging and production", () => {
  it("are separate Workers with separate addresses", () => {
    expect(staging.worker).not.toBe(production.worker);
    expect(production.worker).toBe("learn-mcp-step-18");
    expect(staging.url).not.toBe(production.url);
    for (const environment of [staging, production]) {
      // The address is the Worker's own (or its custom domain's), so sign-in
      // tokens from one environment are never accepted by the other.
      expect(environment.url).toBe(
        environment.domain ? `https://${environment.domain}` : `https://${environment.worker}.learn-mcp-3.workers.dev`,
      );
    }
  });

  it("share no D1 database, KV namespace or Hyperdrive config", () => {
    expect(staging.authDatabase).not.toBe(production.authDatabase);
    expect(staging.cache).not.toBe(production.cache);
    const productionHyperdrives = Object.values(production.hyperdrive);
    for (const id of Object.values(staging.hyperdrive)) {
      if (id) expect(productionHyperdrives).not.toContain(id);
    }
  });

  it("take every queue and Workflow name from the Worker's name", () => {
    // No name is written out in the config, so none can point at the other
    // environment's queue or Workflow.
    expect(configText).not.toMatch(/name: "learn-mcp-step-18/);
    expect(configText).toContain("const IMPORT_QUEUE = `${WORKER}-order-imports`");
    expect(configText).toContain("const EVENT_QUEUE = `${WORKER}-events`");
    expect(configText).toContain("const AUDIT_QUEUE = `${WORKER}-audit`");
    expect(configText).toContain("const REPORT_WORKFLOW = `${WORKER}-sales-report`");
  });

  it("stop at an unknown mode instead of deploying it", () => {
    expect(configText).toMatch(/default:\s*throw new Error\(`Unknown mode/);
  });
});

describe("queueRole", () => {
  it("finds the consumer in both environments", () => {
    for (const worker of [staging.worker, production.worker]) {
      expect(queueRole(`${worker}-order-imports`)).toBe("order-imports");
      expect(queueRole(`${worker}-order-imports-dlq`)).toBe("order-imports-dlq");
      expect(queueRole(`${worker}-events`)).toBe("events");
      expect(queueRole(`${worker}-audit`)).toBe("audit");
    }
  });

  it("has no consumer for the event and audit dead-letter queues, or any other queue", () => {
    expect(queueRole(`${production.worker}-events-dlq`)).toBeUndefined();
    expect(queueRole(`${production.worker}-audit-dlq`)).toBeUndefined();
    expect(queueRole("some-other-queue")).toBeUndefined();
    expect(QUEUE_ROLES).toHaveLength(4);
  });
});
