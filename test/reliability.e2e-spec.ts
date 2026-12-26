import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/http-exception.filter';
import { DatabaseService } from '../src/database/database.service';
import { OutboxService } from '../src/outbox/outbox.service';

describe('Level 6: Reliability, Reconciliation, Metrics & DB Invariants (e2e)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  let outbox: OutboxService;

  beforeAll(async () => {
    process.env.ENABLE_EVAL_ENDPOINTS = 'true';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    db = app.get(DatabaseService);
    outbox = app.get(OutboxService);
  }, 30_000);

  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 500));
    if (app) await app.close();
  });

  it('exposes /health, /metrics gauges, and reconciles expired offers after simulated worker crash', async () => {
    // 1. /health
    const health = await request(app.getHttpServer()).get('/health').expect(200);
    expect(health.body.postgres).toBe('up');
    expect(health.body.redis).toBe('up');

    // 2. /metrics
    const metrics = await request(app.getHttpServer()).get('/metrics').expect(200);
    expect(metrics.text).toContain('tomato_orders_total');
    expect(metrics.text).toContain('tomato_dispatch_queue_jobs');
    expect(metrics.text).toContain('tomato_db_pool_connections');
    expect(metrics.text).toContain('tomato_sse_active_connections');
    expect(metrics.text).toContain('http_request_duration_ms_bucket');

    // 3. Reconciliation sweep recovers an expired PENDING offer left by a crashed worker
    const actors = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 17.385, lng: 78.4867 },
        rider_capacity: 2,
      })
      .expect(200);

    const cust = actors.body.customers[0];
    const rest = actors.body.restaurants[0];
    const rider = actors.body.riders[0];

    const ord = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ restaurant_id: rest.id, items: [{ name: 'Biryani', price: 300, quantity: 1 }] })
      .expect(201);

    await db.query(
      `UPDATE orders SET status = 'READY', payment_status = 'SUCCEEDED' WHERE id = $1`,
      [ord.body.id],
    );

    const crashedOfferId = randomUUID();
    await db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt, expires_at)
       VALUES ($1, $2, $3, 'PENDING', 1, NOW() - INTERVAL '5 seconds')`,
      [crashedOfferId, ord.body.id, rider.id],
    );

    await outbox.reconcileExpiredOffers();

    const check = await db.query<{ status: string }>(
      'SELECT status FROM dispatch_offers WHERE id = $1',
      [crashedOfferId],
    );
    expect(check.rows[0].status).toBe('EXPIRED');

    // 4. Final DB invariant check
    const inv = await db.query<{
      double_assignments: string;
      capacity_violations: string;
      duplicate_pending_offers: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM (SELECT order_id FROM assignments WHERE status='ACTIVE' GROUP BY order_id HAVING COUNT(*) > 1) t)::text AS double_assignments,
        (SELECT COUNT(*) FROM riders WHERE active_orders > capacity OR active_orders < 0)::text AS capacity_violations,
        (SELECT COUNT(*) FROM (SELECT order_id FROM dispatch_offers WHERE status='PENDING' GROUP BY order_id HAVING COUNT(*) > 1) p)::text AS duplicate_pending_offers
    `);
    expect(Number(inv.rows[0].double_assignments)).toBe(0);
    expect(Number(inv.rows[0].capacity_violations)).toBe(0);
    expect(Number(inv.rows[0].duplicate_pending_offers)).toBe(0);
  });
});
