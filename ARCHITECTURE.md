# Tomato Live — Architecture, Tech Stack & Detailed Engineering Guide

This document explains **how every component of Tomato Live is built**, **why each technology and pattern was chosen**, **how the codebase maps to files**, and **how the system behaves under concurrency and failure**.

---

## 1. Tech Stack & Why Each Tool Was Chosen

| Layer | Technology | Why This Choice (and Not Alternatives) |
| :--- | :--- | :--- |
| **Runtime & Framework** | **Node.js 22 + TypeScript + NestJS** | Strong typing, dependency injection, modular boundaries (`Auth`, `Orders`, `Payments`, `Riders`, `Dispatch`, `Tracking`, `Support`), built-in `ValidationPipe`, Guards, and Swagger (`/docs`). Deployed as **one modular monolith** (API + BullMQ worker) to keep 5-day velocity high and hosting reliable. |
| **Primary Database** | **PostgreSQL 16 (`pg` driver)** | Authoritative source of truth for orders, payments, riders, offers, and assignments. Using `pg` directly (instead of a heavy ORM) gives full control over **pessimistic locking (`FOR UPDATE` / `SKIP LOCKED`)**, **partial unique indexes**, and **atomic conditional `UPDATE`s**. |
| **In-Memory Store & Queue** | **Redis 7 (`ioredis`) + BullMQ** | Handles high-frequency ephemeral state: **Redis `GEO`** for nearest-rider queries, **TTL heartbeat keys** for 60s offline detection, **Pub/Sub** for live SSE fan-out, and **BullMQ** for durable async dispatch jobs & 30s delayed offer-expiry jobs. Avoids Kafka operational overhead while keeping durable retries. |
| **Realtime Tracking** | **Server-Sent Events (SSE)** | Order tracking is server-to-client. SSE works over standard HTTP, auto-reconnects, supports `?token=` + `Authorization` headers, and needs no WebSocket upgrade handshake. |
| **AI Support** | **Tool-Grounded TypeScript Layer + Optional Gemini 2.0 Flash** | Never lets an LLM guess status or ETA. Five deterministic tools query PostgreSQL + Redis first; an optional Gemini call formats the verified JSON facts (with a zero-dependency deterministic fallback). |
| **Containerization** | **Docker + Docker Compose** | Reproducible local Postgres + Redis (`docker-compose.yml`) and multi-stage production `Dockerfile` that runs migrations on boot. |

---

## 2. High-Level System Architecture

```mermaid
flowchart LR
  Clients["Customers / Restaurants / Riders / Eval Harness"] -->|"REST + JWT + SSE"| API["NestJS Modular Monolith"]

  subgraph API["NestJS Application"]
    Auth["Auth & RBAC (M1)"]
    Orders["Orders & Outbox (M2)"]
    Payments["Payment Webhook HMAC (M6)"]
    Riders["Location & Offers (M3/M4)"]
    Tracking["SSE Tracking & ETA (M5)"]
    Support["Grounded AI Support (M7)"]
    Outbox["Outbox Poller (500ms)"]
    Worker["BullMQ Dispatch Worker"]
  end

  Orders -->|"Transactions + Outbox"| PG[("PostgreSQL 16")]
  Payments -->|"Idempotent Tx"| PG
  Outbox -->|"FOR UPDATE SKIP LOCKED"| PG
  Outbox -->|"Enqueue dispatch-order"| Redis[("Redis 7")]
  Worker -->|"GEOSEARCH + Heartbeat + Soft Lock"| Redis
  Worker -->|"FOR UPDATE SKIP LOCKED + Offers"| PG
  Riders -->|"GEOADD + 60s TTL + Pub/Sub"| Redis
  Riders -->|"FOR UPDATE Accept"| PG
  Tracking -->|"Subscribe order:track:id"| Redis
```

---

## 3. Codebase Map (File-by-File)

### Core Infrastructure
- `src/main.ts` — Bootstraps NestJS with `rawBody: true` (essential for HMAC webhook verification), global `ValidationPipe`, `AllExceptionsFilter`, and Swagger OpenAPI at `/docs`.
- `src/app.module.ts` — Wires `ConfigModule`, `ThrottlerModule` (rate limiting), `BullModule`, and all domain modules.
- `src/database/migrations/001_initial_schema.sql` — Full PostgreSQL schema, `CHECK` constraints, and partial unique indexes.
- `src/database/migrate.ts` — Idempotent SQL migration runner (`npm run db:migrate`).
- `src/database/database.service.ts` — `pg.Pool` wrapper with `withTransaction()` helper (`BEGIN` / `COMMIT` / `ROLLBACK`).
- `src/redis/redis.service.ts` — Manages primary `ioredis` command client and dedicated subscriber client.
- `src/health/health.controller.ts` — `GET /health` checking live Postgres + Redis connectivity.

### M1: Auth, RBAC, Error Format & Eval Hook
- `src/common/filters/http-exception.filter.ts` — Uniform JSON error envelope `{ error: { code, message, details }, timestamp, path }`.
- `src/common/guards/jwt-auth.guard.ts` & `src/common/guards/roles.guard.ts` — Enforces JWT auth and `@Roles(...)` RBAC.
- `src/auth/jwt.strategy.ts` — Extracts JWT from `Authorization: Bearer` header or `?token=` query param (for browser SSE).
- `src/auth/auth.service.ts` & `src/auth/auth.controller.ts` — `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`.
- `src/eval/eval.controller.ts` & `src/eval/eval.service.ts` — `POST /api/eval/actors` (gated by `ENABLE_EVAL_ENDPOINTS=true`), creates test riders (seeded in Redis `GEO`), restaurants, and customers with JWTs.

### M2 & M6: Orders, State Machine, Payments & Outbox
- `src/orders/orders.controller.ts` & `src/orders/orders.service.ts`:
  - `POST /api/orders`: Scoped `Idempotency-Key` (`(customer_id, route, key)`) + SHA-256 request hash check (`409` on payload mismatch) + server-side total calculation.
  - `GET /api/orders/:id`: Role-scoped visibility.
  - `POST /api/orders/:id/status`: Legal transitions (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, plus role-gated `CANCELLED`). Blocks `ACCEPTED` unless `payment_status === 'SUCCEEDED'`. Inserts `ORDER_READY` into `outbox_events` in the **same DB transaction**.
- `src/payments/payments.controller.ts` & `src/payments/payments.service.ts`:
  - `POST /api/payments/webhook`: Verifies `X-Signature: t=<unix>,v1=<hex>` against `HMAC_SHA256(secret, "<t>.<rawBody>")` using `timingSafeEqual`, rejects timestamps older than 300s, deduplicates via `payments.provider_event_id`, and checks `amount === order.total`.
- `src/outbox/outbox.service.ts` — Polls `outbox_events WHERE published_at IS NULL` using `FOR UPDATE SKIP LOCKED` and enqueues to BullMQ `dispatch` queue with deterministic `jobId`s.

### M3 & M4: Rider Locations & Async Dispatch Engine
- `src/riders/riders.controller.ts` & `src/riders/riders.service.ts`:
  - `POST /api/riders/:id/location`: Writes to Redis `GEO` (`GEOADD`), sets `rider:heartbeat:{id}` (`EX 60`), throttles Postgres `riders` sync to once every 20s, and publishes live coordinates to `order:track:{orderId}`.
  - `GET /api/riders/:id/offers`: Returns `{ offers: [{ offer_id, order_id }] }` filtered by `status = 'PENDING' AND expires_at > NOW()`.
  - `POST /api/riders/:id/offers/:offerId/accept`: Pessimistically locks `riders` (`FOR UPDATE`), checks `active_orders < capacity`, atomically updates `dispatch_offers` (`expires_at > NOW()`), locks `orders`, creates `assignments` row, and increments `active_orders`.
  - `POST /api/riders/:id/offers/:offerId/reject`: Marks `REJECTED` and immediately enqueues next dispatch attempt.
- `src/dispatch/dispatch.processor.ts` — BullMQ worker (`concurrency: 10`):
  - `dispatch-order`: Runs Redis `GEOSEARCH` with expanding radius (`3km -> 6km -> 12km -> 25km`), filters out expired heartbeats (lazily `ZREM`ing them) and busy riders, locks nearest available rider in Postgres with `FOR UPDATE SKIP LOCKED`, creates `PENDING` offer, and schedules a 30s delayed `expire-offer` job.
  - `expire-offer`: Atomically expires `PENDING` offer (`WHERE expires_at <= NOW()`) and enqueues `dispatch-order` for the next candidate.

### M5 & M7: Live Tracking & Grounded AI Support
- `src/tracking/eta.util.ts` — Haversine distance × `1.3` road-tortuosity factor ÷ `22 km/h` city speed (+3 min pickup buffer before `PICKED_UP`).
- `src/tracking/tracking.controller.ts` & `src/tracking/tracking.service.ts` — `GET /api/orders/:id/track` SSE stream emitting initial `snapshot`, live `rider.location` + `eta` updates via shared Redis Pub/Sub, and 15s `heartbeat` keepalives.
- `src/support/support.controller.ts` & `src/support/support.service.ts` — `POST /api/support/ask` executing 5 real tools (`getOrderStatus`, `getAssignedRider`, `getLatestRiderLocation`, `calculateETA`, `classifyOrderDelay`) and returning grounded answers + `delay_reason`.

### Testing & Packaging
- `test/dispatch-race.e2e-spec.ts` — Integration test for idempotency, payment gate, duplicate webhook, and 5-way parallel offer accept race.
- `scripts/simulator.ts` (`npm run simulate`) — Load simulator with 100 moving riders and 300 orders burst.
- `Dockerfile` — Multi-stage production container running migrations + server.

---

## 4. Database Invariants (Why Double Assignment Is Impossible)

Even if Redis fails or 10 dispatch workers race at the same millisecond, PostgreSQL enforces:

1. **At most 1 active assignment per order:**
   ```sql
   CREATE UNIQUE INDEX uq_active_assignment_per_order
     ON assignments (order_id) WHERE status = 'ACTIVE';
   ```
2. **At most 1 pending offer per order:**
   ```sql
   CREATE UNIQUE INDEX uq_pending_offer_per_order
     ON dispatch_offers (order_id) WHERE status = 'PENDING';
   ```
3. **Rider capacity never exceeded:**
   ```sql
   active_orders INTEGER NOT NULL DEFAULT 0 CHECK (active_orders >= 0 AND active_orders <= capacity)
   ```
   Combined with `SELECT ... FROM riders WHERE id = $1 FOR UPDATE` on acceptance.
4. **Server-clock offer expiry:**
   `UPDATE dispatch_offers SET status = 'ACCEPTED' WHERE id = $1 AND status = 'PENDING' AND expires_at > NOW()` — never relies on a background cron to reject a late click.

---

## 5. Key Trade-Offs & Walkthrough Talking Points

1. **Why Modular Monolith + BullMQ instead of 7 Microservices + Kafka?**
   Clear module boundaries give clean separation of concerns while avoiding distributed deployment overhead in a 5-day window. BullMQ on Redis gives durable retries, delayed jobs (30s offer expiry), and worker concurrency without operating ZooKeeper/Kafka.
2. **Why both Redis and PostgreSQL?**
   Redis handles high-throughput ephemeral state (200+ location pings/sec via `GEOADD`, 60s TTL heartbeats, Pub/Sub fan-out). PostgreSQL is the transactional source of truth for money, order state, and rider capacity invariants.
3. **Why Transactional Outbox instead of calling `queue.add()` after `COMMIT`?**
   If the process crashes between `COMMIT` and `queue.add()`, an order becomes `READY` with no dispatch job. Writing to `outbox_events` in the same DB transaction guarantees at-least-once dispatch delivery.
4. **How do location writes scale?**
   5-second pings write only to Redis (`GEOADD` + `SET EX 60` in one pipeline). PostgreSQL `riders` updates are throttled to once every 20s per rider, cutting DB write load by 4x–6x.
