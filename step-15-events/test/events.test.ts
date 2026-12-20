import { describe, expect, it } from "vitest";
import {
  DELIVERY_MODES,
  EVENT_NAMES,
  EVENTS_EXTENSION,
  EventOccurrence,
  OrderCreatedArguments,
  OrderCreatedData,
  ThresholdReachedArguments,
  ThresholdReachedData,
} from "../src/events";
import { newIdentity, rpcAs } from "./helpers";

// The two event types and events/list (src/events.ts), asked the way a
// client with the Events extension asks: raw JSON-RPC on the 2026-07-28
// protocol, declaring the extension in each request's capabilities.

type EventType = {
  name: string;
  description: string;
  delivery: string[];
  inputSchema: { type: string; properties?: Record<string, { type?: string }>; required?: string[]; additionalProperties?: boolean };
  payloadSchema: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties?: boolean };
};

const listEvents = async (role: "admin" | "member" = "member", params: Record<string, unknown> = {}) =>
  rpcAs(newIdentity(role), "events/list", params, { tasks: false, events: true });

const typesOf = (answer: { result?: Record<string, unknown> }) => answer.result?.events as EventType[];

// A payload as the server will send it, for the schema checks below.
const ORDER: OrderCreatedData = {
  order_no: "SO-1061",
  order_date: "2026-12-19",
  customer_id: 7,
  customer: "Quetta Grocers",
  units: 12,
  order_total: "12500.00",
  currency: "PKR",
};
const CROSSED: ThresholdReachedData = {
  month: "2026-12",
  total: "1002500.00",
  threshold: "1000000.00",
  currency: "PKR",
  order_no: "SO-1061",
};

describe("server/discover", () => {
  it("tells clients the server has events, in both spellings", async () => {
    const answer = await rpcAs(newIdentity("member"), "server/discover", {}, { tasks: false, events: true });
    expect(answer.error).toBeUndefined();
    const capabilities = answer.result?.capabilities as Record<string, unknown> & { extensions?: Record<string, unknown> };
    // The specification's extension key, next to the Tasks and Skills ones.
    expect(capabilities.extensions?.[EVENTS_EXTENSION]).toEqual({});
    expect(capabilities.extensions?.["io.modelcontextprotocol/tasks"]).toBeDefined();
    // The plain key ChatGPT's documentation looks for.
    expect(capabilities.events).toEqual({});
  });
});

describe("events/list", () => {
  it("lists order.created and sales.threshold_reached, by poll or webhook", async () => {
    const answer = await listEvents();
    expect(answer.error).toBeUndefined();
    const types = typesOf(answer);
    expect(types.map((t) => t.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const type of types) {
      expect(type.delivery).toEqual(["poll", "webhook"]);
      expect(type.description.length).toBeGreaterThan(50);
    }
    // One page only: no nextCursor.
    expect(answer.result?.nextCursor).toBeUndefined();
  });

  it("describes the subscription arguments, refusing any the event doesn't define", async () => {
    const [order, threshold] = typesOf(await listEvents());
    expect(order!.inputSchema).toMatchObject({ type: "object", additionalProperties: false, properties: { min_total: { type: "number" } } });
    expect(order!.inputSchema.required ?? []).toEqual([]);
    // The target is the company's, so there is nothing to choose.
    expect(threshold!.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect(Object.keys(threshold!.inputSchema.properties ?? {})).toEqual([]);
  });

  it("describes small payloads with IDs and amounts, and no personal data", async () => {
    const [order, threshold] = typesOf(await listEvents());
    expect(Object.keys(order!.payloadSchema.properties).sort()).toEqual(["currency", "customer", "customer_id", "order_date", "order_no", "order_total", "units"]);
    expect(Object.keys(threshold!.payloadSchema.properties).sort()).toEqual(["currency", "month", "order_no", "threshold", "total"]);
    for (const type of [order!, threshold!]) {
      // Every field is always there, and no other field ever is.
      expect(type.payloadSchema.required.sort()).toEqual(Object.keys(type.payloadSchema.properties).sort());
      expect(type.payloadSchema.additionalProperties).toBe(false);
      // Nothing that identifies a person or a company.
      const text = JSON.stringify(type.payloadSchema);
      for (const word of ["email", "phone", "address", "user_id", "userId", "org_id", "orgId"]) {
        expect(text).not.toContain(`"${word}"`);
      }
    }
  });

  it("is the same for a member and an admin", async () => {
    expect(typesOf(await listEvents("member"))).toEqual(typesOf(await listEvents("admin")));
  });

  it("refuses a cursor it never gave out", async () => {
    const answer = await listEvents("member", { cursor: "page-2" });
    expect(answer.result).toBeUndefined();
    expect(answer.error?.code).toBe(-32602);
  });
});

describe("the event schemas", () => {
  it("accept the payloads the server will send", () => {
    expect(OrderCreatedData.parse(ORDER)).toEqual(ORDER);
    expect(ThresholdReachedData.parse(CROSSED)).toEqual(CROSSED);
    // A company that hasn't chosen a currency yet.
    expect(OrderCreatedData.parse({ ...ORDER, currency: null }).currency).toBeNull();
  });

  it("refuse a payload with an extra field, such as personal data", () => {
    expect(OrderCreatedData.safeParse({ ...ORDER, email: "buyer@example.com" }).success).toBe(false);
    expect(ThresholdReachedData.safeParse({ ...CROSSED, org_id: "org-1" }).success).toBe(false);
  });

  it("refuse amounts and dates in the wrong shape", () => {
    expect(OrderCreatedData.safeParse({ ...ORDER, order_total: "12500.5" }).success).toBe(false);
    expect(OrderCreatedData.safeParse({ ...ORDER, order_total: 12500 }).success).toBe(false);
    expect(OrderCreatedData.safeParse({ ...ORDER, order_date: "19/12/2026" }).success).toBe(false);
    expect(ThresholdReachedData.safeParse({ ...CROSSED, month: "2026-13" }).success).toBe(false);
  });

  it("cap a customer's name, since a person typed it", () => {
    expect(OrderCreatedData.safeParse({ ...ORDER, customer: "x".repeat(201) }).success).toBe(false);
    expect(OrderCreatedData.safeParse({ ...ORDER, customer: "" }).success).toBe(false);
  });

  it("check subscription arguments", () => {
    expect(OrderCreatedArguments.parse({})).toEqual({});
    expect(OrderCreatedArguments.parse({ min_total: 50000 })).toEqual({ min_total: 50000 });
    expect(OrderCreatedArguments.safeParse({ min_total: -1 }).success).toBe(false);
    // An argument the event doesn't define, such as a company, is refused.
    expect(OrderCreatedArguments.safeParse({ org_id: "org-1" }).success).toBe(false);
    expect(ThresholdReachedArguments.safeParse({ threshold: 5 }).success).toBe(false);
  });

  it("check a delivered event's envelope", () => {
    const event = { eventId: `evt_${crypto.randomUUID()}`, name: "order.created", timestamp: "2026-12-19T10:00:00.000Z", data: ORDER, cursor: "41" };
    expect(EventOccurrence.parse(event)).toEqual(event);
    expect(EventOccurrence.safeParse({ ...event, name: "order.deleted" }).success).toBe(false);
    expect(EventOccurrence.safeParse({ ...event, eventId: "1" }).success).toBe(false);
  });

  it("name every event type in one list", () => {
    expect(EVENT_NAMES).toEqual(["order.created", "sales.threshold_reached"]);
    expect([...DELIVERY_MODES]).toEqual(["poll", "webhook"]);
  });
});
