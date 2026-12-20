# Example flow: from an event to a widget and a task

Quetta Grocers' admin has set a monthly target of 500,000.00 PKR with `update_company_playbook`. On 19 December 2026 a member records order SO-1061 for Corner Store (customer 7), 12 units, 12,500.00 PKR, and it takes December's sales from 492,000.00 to 504,500.00.

## 1. The server writes two events, with the order

In the same transaction as the order, the server writes:

```json
{ "eventId": "evt_3f1c...", "name": "order.created", "timestamp": "2026-12-19T10:42:07.120Z",
  "data": { "order_no": "SO-1061", "order_date": "2026-12-19", "customer_id": 7, "customer": "Corner Store",
            "units": 12, "order_total": "12500.00", "currency": "PKR" } }
```

```json
{ "eventId": "evt_9a20...", "name": "sales.threshold_reached", "timestamp": "2026-12-19T10:42:07.121Z",
  "data": { "month": "2026-12", "total": "504500.00", "threshold": "500000.00", "currency": "PKR", "order_no": "SO-1061" } }
```

If the order had been refused or rolled back, neither event would exist.

## 2. The events reach the client

- **ChatGPT** subscribed with `events/subscribe` and a webhook URL. The server POSTs each event, signed, and ChatGPT brings it into the conversation.
- **A polling client** calls `events/poll` with its last cursor and gets both events in order.
- **Claude** has no Events support yet. The user asks "anything new?" and the model calls `list_recent_events`, which lists both events with the same IDs and their `follow_ups`.

## 3. The model acts on order.created

> New order SO-1061 from Corner Store: 12 units, 12,500.00 PKR.

Then it calls:

```json
{ "name": "list_orders", "arguments": { "customer_id": 7, "from": "2026-12-19", "to": "2026-12-19" } }
```

The orders table opens, showing SO-1061. Nothing else happens for an order.

## 4. The model acts on sales.threshold_reached

> December's sales reached 504,500.00 PKR, past this month's target of 500,000.00 PKR. SO-1061 took it over.
> Shall I build December's sales report, or chart December's best-selling products?

The user answers "build the report". The model calls:

```json
{ "name": "generate_sales_report", "arguments": { "from": "2026-12", "to": "2026-12" } }
```

A client that follows tasks gets a task, and the task-status widget shows the report being built, then the finished report. A client without tasks gets a `run_id`, and the model follows it with `get_report_status`.

If the user had asked for the chart instead, the model would call:

```json
{ "name": "get_sales_summary", "arguments": { "group_by": "product", "from": "2026-12-01", "to": "2026-12-31" } }
```

and the sales chart would open.

## 5. A second copy of an event

If the webhook is delivered twice (the first answer was lost), the second copy has the same `eventId`. The model has already handled `evt_3f1c...`, so it says nothing more.
