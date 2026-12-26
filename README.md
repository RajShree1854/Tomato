# Tomato Live

Order dispatch and live tracking backend built with Node.js 24, TypeScript, Fastify 5, PostgreSQL, Redis, and BullMQ.

- **Live API:** https://tomato-production-05104510.up.railway.app
- **Health check:** https://tomato-production-05104510.up.railway.app/health
- **OpenAPI Docs:** https://tomato-production-05104510.up.railway.app/docs
- **Architecture & trade-offs:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Verified `--eval` Load Test (Live Deployment)

300 orders over 2 minutes with 100 moving riders (capacity 2) and both SQL invariant checks returning zero rows:

```json
{
  "mode": "eval",
  "orders_total": 300,
  "orders_delivered": 300,
  "accept_conflicts_409": 0,
  "time_to_assign_p50_ms": 1925,
  "time_to_assign_p95_ms": 3145,
  "error_count": 0,
  "errors_sample": [],
  "invariants": [
    "expired_offers=0",
    "pending_offers=0",
    "ready_unassigned=0"
  ],
  "result": "PASS"
}
```

## Feature Status

| Area | Status | Notes |
| --- | --- | --- |
| M1 Auth, roles, validation, uniform errors | Done | HS256 JWT (24h), bcrypt, Zod, `{ error: { code, message, request_id } }` |
| M2 State machine & idempotency | Done | Single transition table, `409 ILLEGAL_TRANSITION`, `422 IDEMPOTENCY_KEY_REUSED` |
| M3 Rider locations & offline detection | Done | Redis GEO + Lua atomic sweeper, zero SQL writes per ping, 60s offline cutoff |
| M4 Async queue dispatch & concurrency | Done | BullMQ worker + 5s reconciler, slot reservation, 30s expiry, zero double assignments |
| M5 Live SSE tracking & ETA | Done | Subscribe-before-snapshot buffering, 15s heartbeat, live ETA updates |
| M6 Signed payment webhook | Done | Raw-body HMAC-SHA256 verification, 300s skew check, replay protection (`409` or `200`) |
| M7 AI support & delay classification | Done | Read-only tools (`get_order`, `get_order_timeline`, `get_rider_position`), 9 delay rules, `source: "rules"` fallback |
| G1 Race tests & CI | Done | `tests/integration/races.test.ts` (all 8 cases) + `.github/workflows/ci.yml` |
| G2 Load simulator | Done | `npm run simulate` and `--eval` passing live |
| Bonus: Rate limiting | Done | Redis Lua fixed-window limits (per user ID, login per IP) |
| Bonus: Surge-aware assignment | Done | 0.02-degree grid zones, radius widening, auto-batching, `/api/admin/surge` |
| Bonus: Order batching | Done | All 6 valid stop sequences for 2 un-picked-up orders, gated by `BATCHING_ENABLED` |
| Optional Leaflet ops map | Not built | Frontend is optional per brief |
| Optional delay-note classifier route | Not built | Extra outside required API contract |

## Test Logins & Getting Tokens

No static demo credentials are committed to the repository. Obtain tokens in either of two ways:

1. **Automated eval hook** (enabled on the live deployment via `ENABLE_EVAL_HOOKS=true`):
   ```bash
   curl -X POST https://tomato-production-05104510.up.railway.app/api/eval/actors \
     -H "Content-Type: application/json" \
     -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":23.67,"lng":86.15},"rider_capacity":2}'
   ```
   Returns ready-to-use `id` and `token` values for riders, restaurants, and customers.

2. **Public registration & login** (`customer`, `restaurant`, `rider`; `admin` registration is forbidden):
   - `POST /api/auth/register` (restaurants must include `lat` and `lng`; riders start with `capacity = 2`)
   - `POST /api/auth/login`
   - Admin accounts are seeded only from `ADMIN_EMAIL` and `ADMIN_PASSWORD` environment variables (never hardcoded).

3. **Payment webhook signing** on the live deployment uses the brief's test secret `whsec_aiopen_r2_test` with header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.

## AI Usage Log

- **Development assistance:** Used an AI coding assistant (Antigravity) during implementation, debugging, refactoring (`GEOPOS` optimization, 2s surge cache, deduplicated reconciler enqueueing, simulator scoping), test generation, and documentation (`README.md`, `ARCHITECTURE.md`). All generated code was typechecked, built, tested against real Postgres and Redis (including all G1 race tests), and verified against the live Railway deployment with the 300-order `--eval` simulator.
- **Runtime AI inside the product:** `POST /api/support/ask` supports any OpenAI-compatible tool-calling model via `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` using three read-only tools (`get_order`, `get_order_timeline`, `get_rider_position`). Facts (`status`, `eta_seconds`, `delay`) always come from code, contradicting replies are discarded, and without `LLM_API_KEY` the endpoint answers deterministically with `source: "rules"`.

## Architecture

- `api` (`src/api.ts`): HTTP handlers, JWT auth (HS256, 24h), rate limiting, raw-body HMAC webhook verification, SSE live tracking, AI support, OpenAPI docs at `/docs`, and `/health`.
- `worker` (`src/worker.ts`): BullMQ consumer for dispatch and 30s offer expiry, plus non-overlapping 5s reconciler and offline sweeper loops. HTTP handlers never dispatch directly; they commit to Postgres and enqueue jobs.
- PostgreSQL is the source of truth (`orders`, `offers`, `riders`, `payment_events`, `order_events`). Row locks (`order` -> `rider` -> `offer`), conditional capacity updates, `CHECK (active_count + reserved_count <= capacity)`, and the partial unique index `one_live_offer` guarantee zero double assignments and zero over-capacity riders.
- Redis stores live positions (`riders:geo`, `riders:seen`, `rider:{id}:pos`, `rider:{id}:orders`), cached order tracking metadata, rate-limit counters, BullMQ queues, and pub/sub channels (`order:{id}`).

## Modules

```text
src/
  modules/
    admin/     delay reports, zone surge, stats
    auth/      register, login, admin seeding
    dispatch/  nearest & batching rankers, surge, dispatch worker, offers
    eval/      POST /api/eval/actors (gated by ENABLE_EVAL_HOOKS=true)
    orders/    state machine table, idempotent creation, transitions
    payments/  raw-body HMAC-SHA256 webhook verification & replay protection
    riders/    Redis & in-memory LocationStore, pings, route planning
    support/   delay classifier, OpenAI-compatible tool-calling adapter, rules fallback
    tracking/  ETA calculator, shared pub/sub TrackingHub, SSE endpoint
  shared/      config, db, redis, queue, migrate, geo, auth, rateLimit, errors, timeout
migrations/    001_init.sql
scripts/       simulate.ts
tests/         unit tests + integration/races.test.ts (real Postgres + Redis)
```

## Quick Start

1. Copy `.env.example` to `.env` and populate `POSTGRES_PASSWORD`, `JWT_SECRET`, and `WEBHOOK_SECRET`.
2. Start services:

```bash
docker compose up --build
```

3. Run migrations automatically on startup or explicitly:

```bash
npm run migrate
```

4. Interactive OpenAPI docs: `http://localhost:3000/docs`
5. Health check: `http://localhost:3000/health`

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | - | PostgreSQL connection URL |
| `REDIS_URL` | Yes | - | Redis connection URL |
| `JWT_SECRET` | Yes | - | HS256 signing secret (min 16 chars) |
| `WEBHOOK_SECRET` | Yes | - | Payment webhook HMAC-SHA256 secret |
| `WEBHOOK_REPLAY_STATUS` | No | `409` | HTTP status returned on duplicate webhook event ID (`409` or `200`) |
| `ENABLE_EVAL_HOOKS` | No | `false` | Enables `POST /api/eval/actors` |
| `BATCHING_ENABLED` | No | `false` | Enables order batching globally (also activates automatically in surge zones) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | No | - | Optional bootstrap admin account seeded on API startup |
| `LLM_API_KEY` | No | - | Enables tool-calling LLM wording for `/api/support/ask` (falls back to deterministic rules otherwise) |
| `LLM_BASE_URL` | No | `https://api.openai.com/v1` | OpenAI-compatible base URL |
| `LLM_MODEL` | No | `gpt-4o-mini` | Model name for support wording |
| `CORS_ORIGIN` | No | `http://localhost:3000` | Comma-separated allowed origins |
| `OFFER_TTL_SECONDS` | No | `30` | Pending offer expiry window |
| `OFFLINE_THRESHOLD_SECONDS` | No | `60` | Rider silent cutoff for dispatch eligibility |
| `REVOKE_OFFLINE_SECONDS` | No | `120` | Silent cutoff for revoking assigned un-picked-up orders |
| `WORKER_CONCURRENCY` | No | `4` | Parallel dispatch jobs processed per worker instance |
| `RATE_LIMIT_*_PER_MIN` | No | `30/300/10/10` | Per-minute limits for location, orders, support, login |

## SSE Tracking Channel

Connect to `GET /api/orders/:id/track` with `Authorization: Bearer <token>` (or `?token=<jwt>`, redacted from logs).

The server subscribes to Redis `order:{id}` before loading the Postgres snapshot, buffers live events during the snapshot read, emits `snapshot`, flushes buffered events, streams `status`, `rider_location`, and `eta`, and emits `heartbeat` every 15 seconds.

## Key Design Decisions & Assumptions

- Postgres owns assignment truth; Redis GEO only proposes candidates.
- Rider slots are reserved at offer creation time (`reserved_count`), moved to `active_count` on accept, and freed via one shared `releaseOffer` / `revokeAssignment` path.
- `REMOVE_STALE_LUA` removes offline riders from `riders:geo` and `riders:seen` atomically while expiring `rider:{id}:pos` after 600s so the 2-minute offline revocation check still reads the exact last ping timestamp.
- Replayed webhooks default to `409` and can be switched to `200` via `WEBHOOK_REPLAY_STATUS`.
- `POST /api/orders` accepts `restaurant_id` or `restaurantId`; empty/omitted `items` default `total` to `100`.
- Public registration forbids `admin`; riders start with `capacity = 2`.
- Surge zones group coordinates into 0.02-degree grid cells; when `waiting_orders > free_slots`, search radii widen (`5, 8, 12` km) and batching activates.
- `BatchingRanker` evaluates all 6 valid stop permutations for 2 un-picked-up orders when restaurants are within 300 m, drops within 1.5 km, and added travel time is under 8 minutes.
- AI support always returns `status`, `eta_seconds`, and `delay` from code and falls back to `source: "rules"` if no key is configured, the LLM fails, or the answer contradicts the database status.

## Testing & Simulator

```bash
npm run typecheck
npm run build
npm test
```

`tests/integration/races.test.ts` runs all concurrency and end-to-end checks against real Postgres and Redis when `DATABASE_URL` and `REDIS_URL` are configured (including in `.github/workflows/ci.yml`).

Run the load simulator against a live API + worker:

```bash
WEBHOOK_SECRET=<secret> DATABASE_URL=<postgres-url> npm run simulate
WEBHOOK_SECRET=<secret> DATABASE_URL=<postgres-url> npm run simulate -- --eval --url=https://your-host
```

## SQL Invariant Queries

```sql
SELECT order_id FROM offers
WHERE status IN ('PENDING', 'ACCEPTED')
GROUP BY order_id HAVING count(*) > 1;

SELECT r.user_id FROM riders r
JOIN orders o ON o.rider_id = r.user_id
WHERE o.status IN ('READY', 'PICKED_UP')
GROUP BY r.user_id, r.capacity HAVING count(*) > r.capacity;
```
