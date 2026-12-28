import { describe, expect, it } from "vitest";
import configText from "../../cloudflare.config.ts?raw";
import { ENVIRONMENTS } from "../../environments";
import { QUEUE_ROLES, queueRole } from "../../src/queues";

// The deployed environment (environments.ts): step 20 deploys only
// production, and every resource name comes from its Worker's name.

const { production } = ENVIRONMENTS;

describe("production", () => {
  it("is this step's own Worker at its own address", () => {
    expect(Object.keys(ENVIRONMENTS)).toEqual(["production"]);
    expect(production.worker).toBe("learn-mcp-step-20");
    // The address is the Worker's own (or its custom domain's), so sign-in
    // tokens from another step's server are never accepted here.
    expect(production.url).toBe(
      production.domain ? `https://${production.domain}` : `https://${production.worker}.learn-mcp-3.workers.dev`,
    );
  });

  it("take every queue and Workflow name from the Worker's name", () => {
    // No name is written out in the config, so none can point at an earlier
    // step's queue or Workflow.
    expect(configText).not.toMatch(/name: "learn-mcp-step-1/);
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
  it("finds the consumer by the ending, as for step 18's two environments", () => {
    for (const worker of [production.worker, "learn-mcp-step-18-staging"]) {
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
