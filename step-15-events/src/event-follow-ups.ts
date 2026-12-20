import { OrderCreatedData, ThresholdReachedData, type EventOccurrence } from "./events";
import { WIDGETS } from "./widgets";

// What an event leads to (step 15, prompt 5). An event on its own only tells
// the model that something happened. What makes it useful is the next step:
// a tool call that shows the user a widget, or starts a task.
//
// This file writes that step down once, as data, for each event type:
//
//   order.created            -> list_orders           orders-table widget
//   sales.threshold_reached  -> generate_sales_report  a report task (step 14),
//                                                      with the task-status widget
//                            -> get_sales_summary     sales-chart widget
//
// The same mapping is said in words in each event's description (events/list,
// src/events.ts), which is what a client's model reads, and walked through in
// the stockroom-events skill. Here it is code, so the tests can follow it
// and check that every suggested call really works (test/event-flows.test.ts),
// and so list_recent_events (src/event-tools.ts) can hand it to the model.
//
// Rules:
// - The arguments come only from the event's payload: the company is never
//   an argument, because every tool already acts for the caller's company.
// - Only the payload's own fields are copied, after the payload is checked
//   against its schema. The customer's name is never copied into an
//   argument: it is text a person typed (src/events.ts).
// - An order only shows something. A report is costly (a Workflow run), so it
//   is offered, never started on its own: `ask` says the model must ask the
//   user first.

export type FollowUp = {
  tool: "list_orders" | "get_sales_summary" | "generate_sales_report";
  arguments: Record<string, string | number>;
  // What the user sees: a widget, or a task that ends in one.
  shows: { kind: "widget"; uri: string } | { kind: "task"; uri: string };
  // true: ask the user before making the call.
  ask: boolean;
  // One line for the model: why this call follows the event.
  why: string;
};

// The last day of a month given as YYYY-MM, as YYYY-MM-DD. Day 0 of the next
// month is the last day of this one, in UTC so no time zone moves it.
export function lastDayOf(month: string): string {
  const [year, mon] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, mon, 0)).toISOString().slice(0, 10);
}

// The follow-up calls for one event, best first. An event whose payload
// doesn't match its schema (it can't happen for an event this server wrote,
// but a stored event is still read as untrusted) gets none.
export function followUpsFor(event: Pick<EventOccurrence, "name" | "data">): FollowUp[] {
  if (event.name === "order.created") {
    const order = OrderCreatedData.safeParse(event.data);
    if (!order.success) return [];
    const { customer_id, order_date, order_no } = order.data;
    return [
      {
        tool: "list_orders",
        arguments: { customer_id, from: order_date, to: order_date },
        shows: { kind: "widget", uri: WIDGETS.ordersTable.uri },
        ask: false,
        why: `Shows ${order_no} in the orders table, with the customer's other orders that day.`,
      },
    ];
  }

  if (event.name === "sales.threshold_reached") {
    const crossed = ThresholdReachedData.safeParse(event.data);
    if (!crossed.success) return [];
    const { month } = crossed.data;
    return [
      {
        tool: "generate_sales_report",
        arguments: { from: month, to: month },
        shows: { kind: "task", uri: WIDGETS.taskStatus.uri },
        ask: true,
        why: `Builds ${month}'s sales report in the background, as a task; offer it, and start it only if the user says yes.`,
      },
      {
        tool: "get_sales_summary",
        arguments: { group_by: "product", from: `${month}-01`, to: lastDayOf(month) },
        shows: { kind: "widget", uri: WIDGETS.salesChart.uri },
        ask: true,
        why: `Charts which products took ${month} over the target.`,
      },
    ];
  }

  return [];
}
