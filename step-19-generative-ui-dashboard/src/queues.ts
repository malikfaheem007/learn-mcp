// Which consumer a queue's batch belongs to.
//
// Every queue name is the Worker's name plus a fixed ending
// (cloudflare.config.ts), for example learn-mcp-step-19-audit. So the queue()
// handler goes by the ending, not the whole name: step 18 had two
// environments (learn-mcp-step-18-audit and learn-mcp-step-18-staging-audit)
// and the same code consumed both. Each Worker is subscribed only to its own
// queues.
//
// The longer ending is checked first: "-order-imports-dlq" also contains
// "-order-imports".

export const QUEUE_ROLES = ["order-imports-dlq", "order-imports", "events", "audit"] as const;
export type QueueRole = (typeof QUEUE_ROLES)[number];

// The role of a queue, or undefined for a queue this Worker has no consumer
// for (the events and audit dead-letter queues, or any other name).
export function queueRole(queueName: string): QueueRole | undefined {
  return QUEUE_ROLES.find((role) => queueName.endsWith(`-${role}`));
}
