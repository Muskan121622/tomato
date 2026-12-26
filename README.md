# Tomato Live — Order Dispatch & Live Tracking Backend

A production-grade, high-concurrency food delivery dispatch, rider location ingestion, live SSE tracking, signed payment webhook, and grounded AI support backend built with **NestJS**, **PostgreSQL**, **Redis**, and **BullMQ**.

**Live Deployment:** https://tomato-live-api-8d8h.onrender.com  
**OpenAPI (Swagger) Docs:** https://tomato-live-api-8d8h.onrender.com/docs  
**Health Check:** https://tomato-live-api-8d8h.onrender.com/health  
**Prometheus Metrics:** https://tomato-live-api-8d8h.onrender.com/metrics

---

## 1. Feature Status

| Area | Status | Notes |
| :--- | :--- | :--- |
| **M1** Auth, RBAC, Validation, Error Format, `/docs` | Implemented | JWT (`customer`, `restaurant`, `rider`, `admin`), uniform error envelope |
| **M2** Order State Machine & Idempotency | Implemented | `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + `CANCELLED`; scoped `Idempotency-Key` |
| **M3** Rider Location Ingestion & Offline Detection | Implemented | Redis `GEOADD` + 60s TTL heartbeat + 15s offline sweep + throttled Postgres sync |
| **M4** Async Dispatch Engine | Implemented | Transactional Outbox -> BullMQ worker, `FOR UPDATE SKIP LOCKED`, 30s server-side expiry |
| **M5** Live Tracking (SSE) & Dynamic ETA | Implemented | `GET /api/orders/:id/track` via Redis Pub/Sub + Haversine/road-factor ETA |
| **M6** Signed Payment Webhook | Implemented | Raw-body HMAC `X-Signature: t=...,v1=...`, 300s replay tolerance, `provider_event_id` dedup |
| **M7** Grounded AI Support & Delay Classification | Implemented | `POST /api/support/ask` with 5 real DB/Redis tools + deterministic delay classifier |
| **G1** Dispatch Race Integration Tests | Implemented | `test/dispatch-race.e2e-spec.ts` (parallel accept, idempotency, payment gate) |
| **G2** 100-Rider / 300-Order Simulator | Implemented | `npm run simulate` (`scripts/simulator.ts`) |
| **Bonus** Rate Limiting | Implemented | `@nestjs/throttler` (`@SkipThrottle()` on high-frequency location/eval routes) |
| **Bonus** 2-Order Route Batching | Implemented | Dispatch worker prefers riders already carrying an order from the same restaurant |
| **Bonus** Surge-Aware Assignment | Implemented | Widens search radius, shortens offer TTL, and prioritizes higher-capacity riders when demand/supply >= 1.5 |

---

## 2. Local Setup

### Prerequisites
- Node.js 22+
- Docker & Docker Compose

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

Swagger UI will be available at `http://localhost:3000/docs`.

---

## 3. Environment Variables (`.env.example`)

| Variable | Description | Default / Example |
| :--- | :--- | :--- |
| `PORT` | HTTP server port | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://tomato:tomato_dev_pass@localhost:5432/tomato_live` |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `JWT_SECRET` | Secret for signing JWT tokens | *(set strong random secret)* |
| `JWT_EXPIRES_IN` | JWT token expiry | `7d` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC secret for `/api/payments/webhook` | `whsec_aiopen_r2_test` |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Replay protection window | `300` |
| `ENABLE_EVAL_ENDPOINTS` | Enables `POST /api/eval/actors` | `true` |
| `DISPATCH_OFFER_TTL_SECONDS` | Rider offer acceptance window | `30` |
| `RIDER_OFFLINE_TTL_SECONDS` | Silence threshold before rider goes offline | `60` |
| `GEMINI_API_KEY` | Optional Gemini key for AI support phrasing | *(optional; deterministic fallback built-in)* |

---

## 4. Test Logins & Eval Hook

With `ENABLE_EVAL_ENDPOINTS=true`, create test riders, restaurants, and customers with valid JWTs in one call:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 5,
    "restaurants": 1,
    "customers": 1,
    "near": { "lat": 22.5726, "lng": 88.3639 },
    "rider_capacity": 2
  }'
```

Or register directly via `POST /api/auth/register` (`role`: `customer`, `restaurant`, or `rider`).

---

## 5. Running Tests & Load Simulator

```bash
# Unit tests
npm test

# Integration / concurrency race tests (requires Postgres + Redis)
npm run test:e2e

# 100-rider / 300-order simulator (works against local or live BASE_URL)
BASE_URL=http://localhost:3000 npm run simulate
```

---

## 6. AI Usage Log

| Date | Tool / Assistant | What It Was Used For | Verification |
| :--- | :--- | :--- | :--- |
| 2026-12-22 | Antigravity AI Assistant | System architecture review, PostgreSQL schema & partial unique index design, NestJS module scaffolding (`M1`–`M7`), unit & E2E race test authoring, simulator script, `ARCHITECTURE.md` | Reviewed every file, verified `npm run build` and `13/13` unit tests passing |
