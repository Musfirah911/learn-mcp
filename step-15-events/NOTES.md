# Step 15 notes: events

Live URL: _(add after you deploy)_

## What is built so far

- Two events: `order.created` and `sales.threshold_reached` (this month's sales reach `monthly_revenue_target`, UTC month).
- Delivery by poll, push (`events/stream`) and signed webhook.
- Not built yet: `list_recent_events` and the example flow.

## Where the state lives, and why

### Subscriptions: in each user's `UserState` Durable Object

A subscription belongs to one person in one company, and that is what `UserState` already is (`org:<orgId>:user:<userId>`). The event, filter, address, signing secret, expiry and delivery records sit together there.

| | Per user, in `UserState` (chosen) | One object per company |
| --- | --- | --- |
| New Cloudflare resource | None | A new class |
| Removing someone | Clear one object | Search the company's list |
| Who can be reached | Only current members are ever asked | Anyone left in the list, unless it is cleaned |
| Live stream | The object that gets the event also holds the socket | One more hop |
| Cost of one event | One call per member, even for members who follow nothing | One call |

The last row is the price. An event is offered to at most 150 members, the oldest memberships first, and a log line says when a company is over that. A bigger company would need a per-company list of who subscribes.

### The outbox and "already sent this month": in Neon (`public.events`)

- The event row is written in the same transaction as the order, so there is never an order without its event, or an event for an order that was rolled back.
- If the queue send fails after the commit, the order still stands. The row stays unpublished, and the next event or the daily sweep sends it.
- The target event's ID is the month plus the target, and it is the primary key, so the month's record and the order commit together. In a Durable Object it could say "sent" for an order that was then rolled back.
- A lock per company while recording stops two orders at once from both missing the target, or both sending it.

### The queue: shared with imports

Events use the `order-imports` queue and its dead-letter queue, told apart by `kind`. This needs no new resource, but an event can wait behind a running import.

## Push without keeping Neon awake

- The Worker holds the app's stream. `UserState` holds only a hibernating WebSocket, so it sleeps between events. If the object held the stream, one always-open connection would use about 83% of the free plan's daily duration.
- The stream sends a heartbeat every 30 seconds and closes after 5 minutes. The app then reconnects with its cursor.
- Connecting reads the company's placement from KV (up to 1 hour old) and membership from D1. Missed events come from `UserState`, kept for 24 hours.
- Not tested: real Cloudflare billing, and whether Neon really stays asleep. Both need a deploy.

## Duplicates

Delivery is at least once. A repeated queue message is caught by the published mark and by each subscriber's delivery records. One gap remains: a crash after a POST and before it is recorded sends that event again. It carries the same `eventId`, so the receiver can drop it.

## Storage

`order.created` rows are deleted after 7 days and target rows after 40. This keeps the table small. It does not lower the 82% already used.

## Client support

_(fill in after testing in Claude and ChatGPT)_

## Practice Questions

_(your answers)_

## Reflection

_(yours to write: what I learned, what was hard and how I got past it, what I will learn next on my own)_
