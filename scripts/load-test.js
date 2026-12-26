import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3100';

export const options = {
  scenarios: {
    order_creation: {
      executor: 'constant-arrival-rate',
      rate: 10,
      timeUnit: '1s',
      duration: '1m',
      preAllocatedVUs: 20,
      maxVUs: 100,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<1000'],
  },
};

export function setup() {
  const res = http.post(
    `${BASE_URL}/api/eval/actors`,
    JSON.stringify({
      riders: 5,
      restaurants: 2,
      customers: 10,
      near: { lat: 22.5726, lng: 88.3639 },
      rider_capacity: 2,
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  check(res, { 'setup eval actors ok': (r) => r.status === 200 });
  return res.json();
}

export default function (data) {
  const customer = data.customers[__VU % data.customers.length];
  const restaurant = data.restaurants[__VU % data.restaurants.length];

  const payload = JSON.stringify({
    restaurant_id: restaurant.id,
    items: [{ name: 'k6 Load Pizza', price: 250, quantity: 1 }],
  });

  const res = http.post(`${BASE_URL}/api/orders`, payload, {
    headers: {
      Authorization: `Bearer ${customer.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': `k6-${__VU}-${__ITER}`,
    },
  });

  check(res, {
    'order created (201)': (r) => r.status === 201,
  });

  sleep(0.5);
}
