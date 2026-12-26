import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/http-exception.filter';

describe('Level 1 & 4: Auth, Registration & RBAC (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  }, 30_000);

  afterAll(async () => {
    if (app) await app.close();
  });

  it('registers customer, restaurant, and rider; rejects duplicate/malformed; enforces JWT & RBAC', async () => {
    const suffix = Date.now();
    const custEmail = `cust.${suffix}@test.com`;
    const restEmail = `rest.${suffix}@test.com`;
    const riderEmail = `rider.${suffix}@test.com`;

    // 1. Register customer
    const custReg = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        name: 'Test Customer',
        email: custEmail,
        password: 'Password123!',
        role: 'customer',
      })
      .expect(201);
    expect(custReg.body.access_token).toBeDefined();
    expect(custReg.body.user.role).toBe('customer');

    // 2. Register restaurant
    const restReg = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        name: 'Test Rest Owner',
        email: restEmail,
        password: 'Password123!',
        role: 'restaurant',
        restaurant_name: 'Spice Villa',
        lat: 28.6139,
        lng: 77.209,
      })
      .expect(201);
    expect(restReg.body.user.restaurant_id).toBeDefined();

    // 3. Register rider
    const riderReg = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        name: 'Test Rider',
        email: riderEmail,
        password: 'Password123!',
        role: 'rider',
        rider_capacity: 2,
      })
      .expect(201);
    expect(riderReg.body.user.rider_id).toBeDefined();

    // 4. Duplicate email -> 409
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        name: 'Dup',
        email: custEmail,
        password: 'Password123!',
        role: 'customer',
      })
      .expect(409);

    // 5. Malformed email / short password -> 400
    await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ name: 'Bad', email: 'not-an-email', password: '12', role: 'customer' })
      .expect(400);

    // 6. Login valid & invalid password
    const loginOk = await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: custEmail, password: 'Password123!' })
      .expect(201);
    expect(loginOk.body.access_token).toBeDefined();

    await request(app.getHttpServer())
      .post('/api/auth/login')
      .send({ email: custEmail, password: 'WrongPassword!' })
      .expect(401);

    // 7. Missing & malformed JWT -> 401
    await request(app.getHttpServer()).get('/api/auth/me').expect(401);
    await request(app.getHttpServer())
      .get('/api/auth/me')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .expect(401);

    // 8. Cross-role RBAC: customer cannot update rider location -> 403
    await request(app.getHttpServer())
      .post(`/api/riders/${riderReg.body.user.rider_id}/location`)
      .set('Authorization', `Bearer ${custReg.body.access_token}`)
      .send({ lat: 28.6139, lng: 77.209 })
      .expect(403);
  });
});
