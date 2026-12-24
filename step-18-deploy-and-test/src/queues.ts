// Which consumer a queue's batch belongs to.
//
// Every queue name is the Worker's name plus a fixed ending
// (cloudflare.config.ts): learn-mcp-step-18-audit in production,
// learn-mcp-step-18-staging-audit in staging. So the queue() handler goes by
// the ending, and the same code consumes both environments' queues. Each
// Worker is subscribed only to its own environment's queues, so a staging
// Worker never receives a production message.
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
