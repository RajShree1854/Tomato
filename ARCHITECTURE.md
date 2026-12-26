# Tomato Live Architecture

## System Overview

```mermaid
flowchart LR
  Customer --> API["API (Fastify 5)"]
  Restaurant --> API
  Rider --> API
  Payment["Payment Provider"] --> API

  API -->|"transactions & locks"| PG[("PostgreSQL (truth)")]
  API <-->|"GEO pings, rate limits, pub/sub"| Redis[("Redis")]
  API -->|"enqueue jobs"| Queue["BullMQ Queue"]
  Queue --> Worker["Dispatch Worker"]
  Worker -->|"lock, reserve, expire"| PG
  Worker -->|"GEOSEARCH, Lua sweep, publish"| Redis
  Redis -.->|"order:{id} events"| API
  API -.->|"SSE stream"| Customer
```

### Core Design Rules

1. **PostgreSQL owns assignment truth.** Redis GEO only proposes candidate riders.
2. **HTTP handlers never dispatch.** They commit state transitions to Postgres and enqueue jobs into BullMQ.
3. **Every job is idempotent.** Re-running dispatch, expiry, or reconciliation is safe.
4. **Side effects follow commit.** Jobs, Redis updates, and SSE events publish only after Postgres commits.

## Order & Offer Lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant (PAID)
  ACCEPTED --> READY: restaurant (enqueues dispatch)
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider (frees slot)
  PLACED --> CANCELLED: customer / restaurant / admin
  ACCEPTED --> CANCELLED: restaurant / admin
  READY --> CANCELLED: admin (revokes offer/assignment)
  DELIVERED --> [*]
  CANCELLED --> [*]
```

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> ACCEPTED: rider accepts before expires_at
  PENDING --> EXPIRED: 30s timeout
  PENDING --> DECLINED: rider declines
  PENDING --> REVOKED: order cancelled or rider offline
```

## Dispatch Sequence

```mermaid
sequenceDiagram
  participant C as Customer
  participant P as Payment
  participant R as Restaurant
  participant A as API
  participant Q as BullMQ / Worker
  participant D as Rider

  C->>A: POST /api/orders (Idempotency-Key)
  P->>A: POST /api/payments/webhook (HMAC-SHA256)
  R->>A: POST /api/orders/:id/status (ACCEPTED)
  R->>A: POST /api/orders/:id/status (READY)
  A->>Q: enqueue dispatch-order
  Q->>Q: GEOSEARCH + lock order + reserve slot + insert offer
  D->>A: GET /api/riders/:id/offers
  D->>A: POST /api/riders/:id/offers/:offerId/accept
  A-->>D: 200 (or 409 if expired/taken)
  D->>A: POST /api/riders/:id/location (every 5s)
  A-->>C: SSE (snapshot, status, rider_location, eta)
  D->>A: PICKED_UP -> DELIVERED (frees slot)
  A->>Q: enqueue dispatch-waiting
```

## Data Model

### PostgreSQL (`migrations/001_init.sql`)

| Table | Purpose | Key Constraints & Indexes |
| --- | --- | --- |
| `users` | Customers, restaurants, riders, admins | `role` check, unique `email`, `lat`/`lng` |
| `riders` | Per-rider capacity and slot counters | `capacity > 0`, `active_count >= 0`, `reserved_count >= 0`, `CHECK (active_count + reserved_count <= capacity)` |
| `orders` | Order lifecycle, payment state, idempotency | `UNIQUE (customer_id, idempotency_key)`, partial index `waiting_orders` on `(ready_at) WHERE status = 'READY' AND rider_id IS NULL`, partial index `orders_by_rider` |
| `offers` | Dispatch offers per order/rider/round | `UNIQUE (order_id, rider_id, round)`, partial unique index `one_live_offer` on `(order_id) WHERE status IN ('PENDING', 'ACCEPTED')`, index `pending_by_rider` |
| `payment_events` | Processed payment webhook event IDs | `event_id` PK enforces replay rejection |
| `order_events` | Append-only audit & timeline log | `order_events_by_order (order_id, at)` supports timeline, ETA-at-pickup, and delay classification |

### Redis Keys

| Key | Type | Purpose |
| --- | --- | --- |
| `riders:geo` | GEO | Live coordinates of online riders (`GEOSEARCH` / `GEOPOS`) |
| `riders:seen` | ZSET | Last ping timestamp (ms) per rider for 60s offline filtering |
| `rider:{id}:pos` | Hash | Latest `lat`, `lng`, `at` (expired 600s after going offline so 2-minute revocation reads exact last ping) |
| `rider:{id}:orders` | Set | Active order IDs carried by the rider |
| `order:{id}:meta` | Hash | Cached order coordinates/status/accepted time (24h TTL) to keep pings SQL-free |
| `order:{id}` | Pub/Sub | Real-time tracking events for SSE clients |
| `rl:{scope}:{id}` | String | Fixed-window rate limit counter managed by Lua |
| `bull:tomato-dispatch:*` | BullMQ | Async dispatch, 30s expiry, and waiting-order jobs |

## Concurrency & Failure Guarantees

- **Consistent lock order:** Every mutating path locks `order` -> `rider` -> `offer`, preventing deadlocks.
- **No double assignment:** Order row lock + `rider_id IS NULL` conditional update + unique partial index `one_live_offer`.
- **No over-capacity:** Slot reserved at offer time via conditional `UPDATE riders SET reserved_count = reserved_count + 1 WHERE active_count + reserved_count < capacity`, backed by DB `CHECK`.
- **Late accept safety:** Accept requires `status = 'PENDING' AND expires_at > now()`, rejecting late accepts even if the delayed expiry job hasn't run yet.
- **Atomic offline sweep:** `REMOVE_STALE_LUA` checks `ZSCORE` before removing each member from `riders:seen` and `riders:geo`, preventing removal of a rider who pings mid-sweep.
- **Lost-job recovery:** A non-overlapping 5s reconciler expires overdue pending offers and re-enqueues unassigned `READY` orders with deduplicated BullMQ job IDs.
- **Raw-body webhook security:** Payment route runs inside an encapsulated Fastify plugin with `parseAs: 'buffer'`, verifying `t=<unix>,v1=<hmac>` in constant time with a 300s skew limit before parsing JSON.
- **Grounded AI support:** `POST /api/support/ask` exposes read-only tools (`get_order`, `get_order_timeline`, `get_rider_position`) scoped to the caller's own order via `OrderReader`. Code always supplies `status`, `eta_seconds`, and `delay`, falling back to `source: "rules"` if no LLM key is set, the model errors, or the response names a contradicting status.

## Key Trade-offs & Decision Log

| Decision | Why | Trade-off |
| --- | --- | --- |
| PostgreSQL decides ownership | Row locks, transactions, and partial unique indexes enforce hard safety invariants across multiple workers | Higher write cost per state change than Redis-only locking |
| Reserve slot at offer creation time | Prevents a rider from receiving more simultaneous offers than free slots | Briefly holds a slot for up to 30s if a rider ignores an offer |
| SSE instead of WebSocket | Tracking is one-way server-to-client over plain HTTP with automatic browser reconnection and simple proxy support | No bidirectional client-to-server frames on the same socket |
| Async BullMQ worker + 5s reconciler | Keeps HTTP handlers fast and isolates dispatch failures; reconciler recovers lost jobs | Dispatch happens asynchronously (~1s) rather than inline |
| Redis GEO + cached `order:{id}:meta` | Zero SQL writes on the 5s rider ping hot path; `GEOPOS` avoids per-rider `HGETALL` fan-out | Brief position loss on Redis restart (rebuilt on next ping) |
| Straight-line distance x 1.3 at 20 km/h | Deterministic, dependency-free, zero external API cost or rate limits | Less accurate than live road-network routing |
| `BatchingRanker` behind `BATCHING_ENABLED` | Keeps default dispatch strictly nearest-rider outside surge; surge zones auto-enable batching | Strict 300m/1.5km/<8min filter skips incompatible partial-load riders during surge |
| Single `SurgeService` 2s TTL cache | Coalesces concurrent worker snapshots into one DB+Redis read | Surge state may lag up to 2 seconds |
| Replayed webhook returns `409` | Satisfies strict rejection requirement; configurable to `200` via `WEBHOOK_REPLAY_STATUS` | Real payment providers typically prefer `200` on duplicates |

## Scaling Beyond This Build

- Partition `riders:geo` and `riders:seen` by city zone and move location ingestion to a dedicated Redis cluster.
- Horizontally scale stateless `api` and `worker` replicas (safe due to Postgres locks and unique indexes).
- Sample rider history asynchronously to cold/time-series storage instead of writing every ping.
- Swap `EtaService` travel calculation to a road-network routing adapter and add PgBouncer transaction pooling (with direct connections reserved for migrations).
