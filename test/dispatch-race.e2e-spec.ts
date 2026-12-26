import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac, randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/http-exception.filter';
import { DatabaseService } from '../src/database/database.service';

describe('Tomato Live Concurrency & Dispatch Races (e2e)', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    process.env.ENABLE_EVAL_ENDPOINTS = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
    process.env.DISPATCH_OFFER_TTL_SECONDS = '30';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    db = app.get(DatabaseService);
  }, 30_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  function signWebhook(body: object, secret = 'whsec_aiopen_r2_test') {
    const raw = JSON.stringify(body);
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    return { raw, header: `t=${t},v1=${v1}` };
  }

  it('enforces idempotency, payment gate, and zero double-assignment under parallel accept', async () => {
    const actorsRes = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 19.076, lng: 72.8777 },
        rider_capacity: 1,
      })
      .expect(200);

    const customer = actorsRes.body.customers[0];
    const restaurant = actorsRes.body.restaurants[0];
    const rider1 = actorsRes.body.riders[0];

    // 1. Idempotent order creation
    const idemKey = `e2e-idem-${Date.now()}`;
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Pizza', price: 300, quantity: 1 }],
    };

    const ord1 = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload)
      .expect(201);

    const ord2 = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', idemKey)
      .send(orderPayload)
      .expect(201);

    expect(ord1.body.id).toBe(ord2.body.id);
    const orderId = ord1.body.id;

    // 2. Restaurant cannot accept before payment succeeds
    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(409);

    // 3. Payment webhook (with duplicate replay)
    const webhookBody = {
      id: `evt_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 300 },
    };
    const { header } = signWebhook(webhookBody);

    await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', header)
      .send(webhookBody)
      .expect(200);

    const dup = await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', header)
      .send(webhookBody)
      .expect(200);
    expect(dup.body.duplicate).toBe(true);

    // 4. Restaurant accepts and marks READY -> triggers async dispatch
    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' })
      .expect(201);

    // Wait briefly for outbox -> BullMQ worker to create an offer
    let offer: { offer_id: string; order_id: string } | undefined;
    let targetRider = rider1;
    for (let attempt = 0; attempt < 20; attempt++) {
      for (const r of actorsRes.body.riders) {
        const res = await request(app.getHttpServer())
          .get(`/api/riders/${r.id}/offers`)
          .set('Authorization', `Bearer ${r.token}`)
          .expect(200);
        const found = res.body.offers.find((o: any) => o.order_id === orderId);
        if (found) {
          offer = found;
          targetRider = r;
          break;
        }
      }
      if (offer) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    expect(offer).toBeDefined();

    // 5. Race: fire 5 parallel accept requests for the exact same offer
    const raceResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app.getHttpServer())
          .post(`/api/riders/${targetRider.id}/offers/${offer!.offer_id}/accept`)
          .set('Authorization', `Bearer ${targetRider.token}`),
      ),
    );

    const successes = raceResults.filter((r) => r.status === 200);
    const conflicts = raceResults.filter((r) => r.status === 409);

    expect(successes.length).toBe(1);
    expect(conflicts.length).toBe(4);

    // 6. Verify DB invariants directly
    const assignCount = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM assignments WHERE order_id = $1 AND status = 'ACTIVE'`,
      [orderId],
    );
    expect(Number(assignCount.rows[0].cnt)).toBe(1);

    const riderRow = await db.query<{ active_orders: number; capacity: number }>(
      `SELECT active_orders, capacity FROM riders WHERE id = $1`,
      [targetRider.id],
    );
    expect(riderRow.rows[0].active_orders).toBeLessThanOrEqual(
      riderRow.rows[0].capacity,
    );
  }, 30_000);

  it('rejects late offer acceptance after expiry, blocks cross-customer access, and handles payment after cancel', async () => {
    const actorsRes = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 22.5726, lng: 88.3639 },
        rider_capacity: 1,
      })
      .expect(200);

    const cust1 = actorsRes.body.customers[0];
    const cust2 = actorsRes.body.customers[1];
    const rest = actorsRes.body.restaurants[0];
    const rider = actorsRes.body.riders[0];

    // Create order as cust1
    const ordRes = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ restaurant_id: rest.id, items: [{ name: 'Burger', price: 200, quantity: 1 }] })
      .expect(201);
    const orderId = ordRes.body.id;

    // Cross-customer authorization check (Case 19)
    await request(app.getHttpServer())
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${cust2.token}`)
      .expect(403);

    // Cancel order, then send late payment webhook (Case 9)
    await request(app.getHttpServer())
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ status: 'CANCELLED' })
      .expect(201);

    const lateWebhook = {
      id: `evt_late_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 200 },
    };
    const { header } = signWebhook(lateWebhook);
    const payRes = await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', header)
      .send(lateWebhook)
      .expect(200);
    expect(payRes.body.status).toBe('REFUND_REQUIRED');

    const cancelledOrder = await request(app.getHttpServer())
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${cust1.token}`)
      .expect(200);
    expect(cancelledOrder.body.status).toBe('CANCELLED');

    // Late offer acceptance test (Case 3): insert an already-expired offer and try accepting
    const ord2Res = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ restaurant_id: rest.id, items: [{ name: 'Fries', price: 150, quantity: 1 }] })
      .expect(201);
    const ord2Id = ord2Res.body.id;
    await db.query(
      `UPDATE orders SET status = 'READY', payment_status = 'SUCCEEDED' WHERE id = $1`,
      [ord2Id],
    );
    const expiredOfferId = randomUUID();
    await db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt, expires_at)
       VALUES ($1, $2, $3, 'PENDING', 1, NOW() - INTERVAL '10 seconds')
       ON CONFLICT DO NOTHING`,
      [expiredOfferId, ord2Id, rider.id],
    );

    await request(app.getHttpServer())
      .post(`/api/riders/${rider.id}/offers/${expiredOfferId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`)
      .expect(409);

    // Two different orders competing for 1 rider's final capacity slot (Case 2)
    const capActors = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 26.9124, lng: 75.7873 },
        rider_capacity: 2,
      })
      .expect(200);
    const capCust = capActors.body.customers[0];
    const capRest = capActors.body.restaurants[0];
    const capRider = capActors.body.riders[0];

    // Pre-seed rider with 1 active order (1 slot remaining)
    await db.query(`UPDATE riders SET active_orders = 1 WHERE id = $1`, [capRider.id]);

    const [ordA, ordB] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/orders')
        .set('Authorization', `Bearer ${capCust.token}`)
        .send({ restaurant_id: capRest.id, items: [{ name: 'A', price: 100, quantity: 1 }] }),
      request(app.getHttpServer())
        .post('/api/orders')
        .set('Authorization', `Bearer ${capCust.token}`)
        .send({ restaurant_id: capRest.id, items: [{ name: 'B', price: 100, quantity: 1 }] }),
    ]);

    await db.query(
      `UPDATE orders SET status = 'READY', payment_status = 'SUCCEEDED' WHERE id = ANY($1::uuid[])`,
      [[ordA.body.id, ordB.body.id]],
    );

    const offerA = randomUUID();
    const offerB = randomUUID();
    await db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt, expires_at)
       VALUES ($1, $2, $5, 'PENDING', 1, NOW() + INTERVAL '30 seconds'),
              ($3, $4, $5, 'PENDING', 1, NOW() + INTERVAL '30 seconds')`,
      [offerA, ordA.body.id, offerB, ordB.body.id, capRider.id],
    );

    const [accA, accB] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/riders/${capRider.id}/offers/${offerA}/accept`)
        .set('Authorization', `Bearer ${capRider.token}`),
      request(app.getHttpServer())
        .post(`/api/riders/${capRider.id}/offers/${offerB}/accept`)
        .set('Authorization', `Bearer ${capRider.token}`),
    ]);

    const okCount = [accA.status, accB.status].filter((s) => s === 200).length;
    const failCount = [accA.status, accB.status].filter((s) => s === 409).length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(1);

    const finalCap = await db.query<{ active_orders: number; capacity: number }>(
      `SELECT active_orders, capacity FROM riders WHERE id = $1`,
      [capRider.id],
    );
    expect(finalCap.rows[0].active_orders).toBe(2);
    expect(finalCap.rows[0].active_orders).toBeLessThanOrEqual(
      finalCap.rows[0].capacity,
    );
  }, 30_000);
});
