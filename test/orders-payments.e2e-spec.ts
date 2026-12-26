import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/http-exception.filter';
import { DatabaseService } from '../src/database/database.service';

describe('Level 1 & 4: Orders, Idempotency, State Machine & Webhook Security (e2e)', () => {
  let app: INestApplication;
  let db: DatabaseService;
  const secret = 'whsec_aiopen_r2_test';

  beforeAll(async () => {
    process.env.ENABLE_EVAL_ENDPOINTS = 'true';
    process.env.ENABLE_EVAL_INLINE_PRICING = 'true';
    process.env.PAYMENT_WEBHOOK_SECRET = secret;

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
    if (app) await app.close();
  });

  function sign(body: object, customSecret = secret, customTs?: number) {
    const raw = JSON.stringify(body);
    const t = customTs ?? Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', customSecret).update(`${t}.${raw}`).digest('hex');
    return `t=${t},v1=${v1}`;
  }

  it('enforces idempotency conflict (409), state machine bounds, and HMAC webhook security', async () => {
    const actors = await request(app.getHttpServer())
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      })
      .expect(200);

    const cust = actors.body.customers[0];
    const rest = actors.body.restaurants[0];
    const idemKey = `ord-idem-${Date.now()}`;

    // 1. Create order + idempotent retry + payload mismatch 409
    const o1 = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', idemKey)
      .send({ restaurant_id: rest.id, items: [{ name: 'Dosa', price: 120, quantity: 2 }] })
      .expect(201);
    expect(o1.body.total).toBe(240);

    const o2 = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', idemKey)
      .send({ restaurant_id: rest.id, items: [{ name: 'Dosa', price: 120, quantity: 2 }] })
      .expect(201);
    expect(o2.body.id).toBe(o1.body.id);

    await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', idemKey)
      .send({ restaurant_id: rest.id, items: [{ name: 'Dosa', price: 120, quantity: 3 }] })
      .expect(409);

    // 2. Illegal jump PLACED -> DELIVERED rejected
    await request(app.getHttpServer())
      .post(`/api/orders/${o1.body.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'DELIVERED' })
      .expect(403);

    // 3. Webhook security: missing, forged, expired, wrong amount, valid, duplicate
    const evt = {
      id: `evt_sec_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: o1.body.id, amount: 240 },
    };

    await request(app.getHttpServer()).post('/api/payments/webhook').send(evt).expect(401);
    await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', sign(evt, 'wrong_secret'))
      .send(evt)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', sign(evt, secret, Math.floor(Date.now() / 1000) - 600))
      .send(evt)
      .expect(401);

    const wrongAmt = { ...evt, id: `evt_amt_${Date.now()}`, data: { order_id: o1.body.id, amount: 999 } };
    await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', sign(wrongAmt))
      .send(wrongAmt)
      .expect(400);

    await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', sign(evt))
      .send(evt)
      .expect(200);

    const dup = await request(app.getHttpServer())
      .post('/api/payments/webhook')
      .set('X-Signature', sign(evt))
      .send(evt)
      .expect(200);
    expect(dup.body.duplicate).toBe(true);

    // 4. 20-way concurrent same-key idempotency race -> exactly 1 order row
    const raceKey = `race-idem-${Date.now()}`;
    const concurrentReqs = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app.getHttpServer())
          .post('/api/orders')
          .set('Authorization', `Bearer ${cust.token}`)
          .set('Idempotency-Key', raceKey)
          .send({ restaurant_id: rest.id, items: [{ name: 'Idli', price: 80, quantity: 1 }] }),
      ),
    );
    const ids = new Set(concurrentReqs.map((r) => r.body.id));
    expect(concurrentReqs.every((r) => r.status === 201)).toBe(true);
    expect(ids.size).toBe(1);

    const dbCount = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM orders WHERE id = $1`,
      [[...ids][0]],
    );
    expect(Number(dbCount.rows[0].cnt)).toBe(1);

    // 5. Normal registered customer cannot submit client-controlled price -> 400
    const normalCust = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        name: 'Real Customer',
        email: `real.cust.${Date.now()}@gmail.com`,
        password: 'Password123!',
        role: 'customer',
      })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${normalCust.body.access_token}`)
      .send({ restaurant_id: rest.id, items: [{ name: 'Hack', price: 1, quantity: 1 }] })
      .expect(400);

    // Normal customer using real DB menu_item_id gets authoritative DB price (250 * 2 = 500)
    const menuRes = await db.query<{ id: string }>(
      `SELECT id FROM menu_items WHERE restaurant_id = $1 LIMIT 1`,
      [rest.id],
    );
    const realOrd = await request(app.getHttpServer())
      .post('/api/orders')
      .set('Authorization', `Bearer ${normalCust.body.access_token}`)
      .send({
        restaurant_id: rest.id,
        items: [{ item_id: menuRes.rows[0].id, price: 1, quantity: 2 }],
      })
      .expect(201);
    expect(realOrd.body.total).toBe(500);
  });
});
