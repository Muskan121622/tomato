import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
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
        near: { lat: 22.5726, lng: 88.3639 },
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
});
