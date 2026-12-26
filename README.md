# Tomato Live — Real-Time Order Dispatch & Live Tracking Backend

> Production-grade food-delivery order management, high-concurrency async rider dispatch, live SSE tracking, signed payment webhooks, and tool-grounded AI support built with **NestJS**, **PostgreSQL**, **Redis**, and **BullMQ**.

* **Live Deployment:** https://tomato-live-api-8d8h.onrender.com
* **Interactive Live Ops & Canvas UI:** https://tomato-live-api-8d8h.onrender.com/
* **OpenAPI (Swagger) Docs:** https://tomato-live-api-8d8h.onrender.com/docs
* **Health Check:** https://tomato-live-api-8d8h.onrender.com/health
* **Prometheus Metrics:** https://tomato-live-api-8d8h.onrender.com/metrics
* **Deep-Dive Architecture:** [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## 1. Verified Benchmarks & Test Evidence

All core invariants are enforced by PostgreSQL constraints/indexes and verified against real PostgreSQL 16 + Redis 7 (not mocks):

| Verification | Scope | Verified Result | Evidence |
| :--- | :--- | :--- | :--- |
| **Unit Tests (`npm test`)** | Payments HMAC, Orders State Machine, Riders, ETA, AI Delay Classifier | **5 suites, 16/16 passed** | `src/**/*.spec.ts` |
| **E2E: Auth & RBAC** | Role registration, duplicate/malformed rejections, JWT + cross-role `403` | **PASS (1/1)** | [auth-rbac.result.txt](./docs/test-evidence/auth-rbac.result.txt) |
| **E2E: Orders & Payments** | Scoped `Idempotency-Key`, `409` mismatch, HMAC tampering/replay/amount checks | **PASS (1/1)** | [orders-payments.result.txt](./docs/test-evidence/orders-payments.result.txt) |
| **E2E: Dispatch Concurrency** | 5-way parallel offer-accept race, expired offer `409`, cross-customer `403`, late payment `REFUND_REQUIRED` | **PASS (2/2)** | [dispatch-race.result.txt](./docs/test-evidence/dispatch-race.result.txt) |
| **E2E: Location & AI Support** | GPS bounds, stale timestamp rejection, Redis TTL, grounded AI tools & prompt-injection `403` | **PASS (1/1)** | [tracking-support.result.txt](./docs/test-evidence/tracking-support.result.txt) |
| **E2E: Reliability & Recovery** | `/health`, `/metrics`, crashed-worker expired-offer reconciliation (`reconcileExpiredOffers`) | **PASS (1/1)** | [reliability.result.txt](./docs/test-evidence/reliability.result.txt) |
| **Local 300-Order Simulator** | 100 moving riders, 300 orders burst, 10% random rejections (`npm run simulate`) | **300/300 created, 25.5s, p95=395ms** | [simulator.ts](./scripts/simulator.ts) |
| **Live Cloud Smoke Simulator** | 15 riders, 30 orders against Render (`https://tomato-live-api-8d8h.onrender.com`) | **30/30 delivered in 32.2s** | [simulator.ts](./scripts/simulator.ts) |
| **DB Invariant Audit** | Duplicate active assignments, capacity violations, duplicate pending offers, accounting drift | **0 violations across all checks** | [db-invariants.txt](./docs/test-evidence/db-invariants.txt) |

---

## 2. Feature Status

| Area | Status | Implementation Highlights |
| :--- | :--- | :--- |
| **M1** Auth, RBAC, Validation, Errors, `/docs` | Implemented | JWT (`customer`, `restaurant`, `rider`, `admin`), `ValidationPipe`, uniform `AllExceptionsFilter`, Swagger `/docs` |
| **M2** Order State Machine & Idempotency | Implemented | `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + `CANCELLED`; scoped `Idempotency-Key` + SHA-256 payload check |
| **M3** Rider Location Ingestion & Offline Detection | Implemented | Redis `GEOADD` + 60s TTL heartbeat + 15s offline sweep + 20s-throttled Postgres sync |
| **M4** Async Dispatch Engine | Implemented | Transactional Outbox (`FOR UPDATE SKIP LOCKED`) -> BullMQ (`concurrency: 10`), `FOR UPDATE OF r SKIP LOCKED`, 30s server-clock expiry + 10s DB reconciliation sweep |
| **M5** Live Tracking (SSE) & Dynamic ETA | Implemented | `GET /api/orders/:id/track` via shared Redis Pub/Sub + Haversine/road-factor ETA + 15s keepalives |
| **M6** Signed Payment Webhook | Implemented | Raw-body HMAC `X-Signature: t=...,v1=...`, 300s replay tolerance, `timingSafeEqual`, `provider_event_id` dedup |
| **M7** Grounded AI Support & Delay Classification | Implemented | `POST /api/support/ask` executing 5 real DB/Redis tools + deterministic delay classifier + optional Gemini synthesis |
| **G1** Dispatch Race Integration Tests | Implemented | Modular E2E suites in `test/*.e2e-spec.ts` |
| **G2** 100-Rider / 300-Order Simulator | Implemented | `npm run simulate` (`scripts/simulator.ts`) + `k6` script (`scripts/load-test.js`) |
| **Bonus** Rate Limiting | Implemented | `@nestjs/throttler` (`30/min` on auth & AI support; `@SkipThrottle()` on high-frequency location pings) |
| **Bonus** 2-Order Route Batching | Implemented | `EXISTS` subquery prioritizes riders already carrying an active order from the same restaurant |
| **Bonus** Surge-Aware Assignment | Implemented | Widens search radius (`3km -> 6km`), shortens TTL (`30s -> 20s`), and prefers higher-capacity riders when demand/supply >= 1.5 |
| **Observability** | Implemented | Prometheus `/metrics` (orders, riders, BullMQ queues, `pg.Pool`, HTTP, SSE), OpenTelemetry + Jaeger trace propagation, structured JSON logs |

---

## 3. API Contract Overview

| Method & Path | Role | Purpose |
| :--- | :--- | :--- |
| `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` | Public / Auth | Registration (`customer`, `restaurant`, `rider`) and JWT issuance |
| `POST /api/orders` | `customer` | Create order idempotently (`Idempotency-Key` header), server-side total |
| `GET /api/orders/:id` | Owner / Assigned / `admin` | Retrieve order & active assignment |
| `POST /api/orders/:id/status` | Role-gated | Legal state transitions (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`) |
| `GET /api/orders/:id/track` | Owner / `admin` | SSE stream (`snapshot`, `rider.location`, `order.status`, `order.assigned`, `heartbeat`) |
| `POST /api/riders/:id/location` | `rider` | Ingest GPS coordinates into Redis `GEO` & Pub/Sub |
| `GET /api/riders/:id/offers` | `rider` | List active non-expired `PENDING` offers (`{"offers": [{"offer_id", "order_id"}]}`) |
| `POST /api/riders/:id/offers/:offerId/accept`, `.../reject` | `rider` | Atomic offer acceptance (global lock order `orders -> riders`) or rejection |
| `POST /api/payments/webhook` | Payment Provider | HMAC-SHA256 signed webhook (`whsec_aiopen_r2_test`) |
| `POST /api/support/ask` | `customer` / Ops | Tool-grounded order status, ETA, and delay classification |
| `POST /api/eval/actors` | Eval (`ENABLE_EVAL_ENDPOINTS=true`) | Bulk-create test riders, restaurants, and customers with JWTs |
| `GET /health`, `GET /metrics`, `GET /docs` | Public / Ops | Health readiness, Prometheus metrics, OpenAPI Swagger UI |

---

## 4. Local Setup

### Prerequisites
* Node.js 22+
* Docker & Docker Compose

### Steps
```bash
# 1. Copy environment variables
cp .env.example .env

# 2. Install dependencies
npm install

# 3. Start PostgreSQL 16 and Redis 7
docker compose up -d

# 4. Run database migrations
npm run db:migrate

# 5. Start the API + Dispatch Worker
npm run start:dev
```

* Live Ops & Canvas UI: `http://localhost:3000/`
* Swagger OpenAPI UI: `http://localhost:3000/docs`
* Optional local Prometheus (`:9090`), Grafana (`:3001`), and Jaeger (`:16686`):
  ```bash
  docker compose --profile monitoring up -d
  ```

---

## 5. Environment Variables (`.env.example`)

| Variable | Description | Default / Example |
| :--- | :--- | :--- |
| `PORT` | HTTP server port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://tomato:tomato_dev_pass@localhost:55432/tomato_live` |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `JWT_SECRET` | Secret for signing JWT tokens | *(set strong random secret)* |
| `JWT_EXPIRES_IN` | JWT token expiry | `7d` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC secret for `/api/payments/webhook` | `whsec_aiopen_r2_test` |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Replay protection window | `300` |
| `ENABLE_EVAL_ENDPOINTS` | Enables `POST /api/eval/actors` & `sign-webhook` | `true` |
| `DISPATCH_OFFER_TTL_SECONDS` | Rider offer acceptance window | `30` |
| `RIDER_OFFLINE_TTL_SECONDS` | Silence threshold before rider goes offline | `60` |
| `GEMINI_API_KEY` | Optional Gemini key for AI support phrasing | *(optional; deterministic fallback built-in)* |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional OTLP HTTP endpoint for Jaeger traces | *(optional, e.g. `http://localhost:4318/v1/traces`)* |

---

## 6. Test Logins & Running Tests

With `ENABLE_EVAL_ENDPOINTS=true`, generate fresh test actors + JWTs in one call:
```bash
curl -X POST https://tomato-live-api-8d8h.onrender.com/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":5,"restaurants":1,"customers":1,"near":{"lat":22.5726,"lng":88.3639},"rider_capacity":2}'
```
Or register directly via `POST /api/auth/register` (`role`: `customer`, `restaurant`, or `rider`).

```bash
# Unit tests (16/16 passing)
npm test

# All 5 E2E suites (requires Postgres + Redis)
npm run test:e2e

# 100-rider / 300-order simulator (works against local or live BASE_URL)
BASE_URL=http://localhost:3000 npm run simulate
```

---

## 7. AI Usage Log

| Date | Tool / Assistant | What It Was Used For | Verification |
| :--- | :--- | :--- | :--- |
| 2026-12-22 | Antigravity AI Assistant | Architecture design, PostgreSQL schema & partial unique index design, NestJS modules (`M1`–`M7`), unit & race tests, simulator, `ARCHITECTURE.md`, Canvas+GSAP console | Reviewed every file, verified `npm run build` and `16/16` unit tests |
| 2026-12-23 | Antigravity AI Assistant | Rate-limit tuning from live 300-order simulator run, surge-aware dispatch, Prometheus `/metrics` + Grafana compose profile | Verified `300/300` orders delivered in `25.5s` with `0` DB invariant violations |
| 2026-12-24 | Antigravity AI Assistant | OpenTelemetry + Jaeger tracing across BullMQ, structured JSON logging, `EXISTS` query optimization, `k6` load script | Verified `16/16` unit tests, live DB accounting-drift audit (`0` rows) |
| 2026-12-26 | Antigravity AI Assistant | Global `orders -> riders` lock ordering fix, DB expired-offer reconciliation sweep, 5 modular E2E test suites + evidence logs, Render live deployment | Verified `5/5` E2E suites (`6/6` tests) + `30/30` live cloud simulator run on Render |
