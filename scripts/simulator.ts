import { createHmac } from 'crypto';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number(process.env.SIM_RIDERS || '100');
const NUM_ORDERS = Number(process.env.SIM_ORDERS || '300');
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS || '5');
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS || '50');
const RIDER_CAPACITY = Number(process.env.SIM_CAPACITY || '2');

const CENTER_LAT = 22.5726;
const CENTER_LNG = 88.3639;

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

async function api<T = any>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; latencyMs: number }> {
  const start = performance.now();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers || {}),
  };

  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const latencyMs = performance.now() - start;
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, data, latencyMs };
}

function signWebhook(body: object) {
  const raw = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET)
    .update(`${t}.${raw}`)
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return Math.round(sorted[idx]);
}

async function run() {
  console.log(
    `Starting Tomato Live Simulator -> ${BASE_URL} | Riders: ${NUM_RIDERS}, Orders: ${NUM_ORDERS}, Capacity: ${RIDER_CAPACITY}`,
  );

  // 1. Seed actors via /api/eval/actors
  const actorsRes = await api<{
    riders: Actor[];
    restaurants: Actor[];
    customers: Actor[];
  }>('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: { lat: CENTER_LAT, lng: CENTER_LNG },
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 200) {
    throw new Error(
      `Failed to create actors (${actorsRes.status}): ${JSON.stringify(actorsRes.data)}`,
    );
  }

  const { riders, restaurants, customers } = actorsRes.data;
  console.log(
    `Seeded ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers.`,
  );

  const apiLatencies: number[] = [];
  const orderIds: string[] = [];
  const orderRestaurantMap = new Map<string, Actor>();
  let running = true;
  let assignedCount = 0;
  let deliveredCount = 0;
  let rejectedCount = 0;

  // 2. Start Rider location & offer-handling loops
  const riderState = riders.map((r) => ({
    ...r,
    lat: CENTER_LAT + (Math.random() - 0.5) * 0.02,
    lng: CENTER_LNG + (Math.random() - 0.5) * 0.02,
  }));

  const riderLoop = async () => {
    while (running) {
      await Promise.all(
        riderState.map(async (r) => {
          // Move rider slightly
          r.lat += (Math.random() - 0.5) * 0.001;
          r.lng += (Math.random() - 0.5) * 0.001;
          const locRes = await api(`/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: { lat: r.lat, lng: r.lng },
          });
          apiLatencies.push(locRes.latencyMs);

          // Poll offers
          const offersRes = await api<{
            offers: Array<{ offer_id: string; order_id: string }>;
          }>(`/api/riders/${r.id}/offers`, {
            token: r.token,
          });
          if (offersRes.status === 200 && offersRes.data.offers?.length > 0) {
            for (const offer of offersRes.data.offers) {
              // 10% random rejection to exercise fallback dispatch
              if (Math.random() < 0.1) {
                await api(
                  `/api/riders/${r.id}/offers/${offer.offer_id}/reject`,
                  { method: 'POST', token: r.token },
                );
                rejectedCount++;
                continue;
              }

              const acc = await api(
                `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
                { method: 'POST', token: r.token },
              );
              if (acc.status === 200) {
                assignedCount++;
                // Simulate fast pickup & delivery so rider capacity frees up for 300 orders
                setTimeout(async () => {
                  await api(`/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: r.token,
                    body: { status: 'PICKED_UP' },
                  });
                  setTimeout(async () => {
                    const del = await api(
                      `/api/orders/${offer.order_id}/status`,
                      {
                        method: 'POST',
                        token: r.token,
                        body: { status: 'DELIVERED' },
                      },
                    );
                    if (del.status === 201 || del.status === 200) {
                      deliveredCount++;
                    }
                  }, 1500);
                }, 800);
              }
            }
          }
        }),
      );
      await new Promise((res) => setTimeout(res, 1500));
    }
  };

  const riderTask = riderLoop();

  // 3. Burst create orders -> payment webhook -> ACCEPTED -> READY
  const simStart = performance.now();
  const batchSize = 20;

  for (let i = 0; i < NUM_ORDERS; i += batchSize) {
    const batch = Array.from(
      { length: Math.min(batchSize, NUM_ORDERS - i) },
      async (_, idx) => {
        const ordIdx = i + idx;
        const cust = customers[ordIdx % customers.length];
        const rest = restaurants[ordIdx % restaurants.length];
        const total = 250 + (ordIdx % 4) * 50;

        const createRes = await api<{ id: string; total: number }>(
          '/api/orders',
          {
            method: 'POST',
            token: cust.token,
            headers: { 'Idempotency-Key': `sim-${simStart}-${ordIdx}` },
            body: {
              restaurant_id: rest.id,
              items: [{ name: 'Sim Meal', price: total, quantity: 1 }],
            },
          },
        );
        apiLatencies.push(createRes.latencyMs);
        if (createRes.status !== 201) return;

        const orderId = createRes.data.id;
        orderIds.push(orderId);
        orderRestaurantMap.set(orderId, rest);

        const webhookBody = {
          id: `sim_evt_${simStart}_${ordIdx}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: createRes.data.total },
        };
        await api('/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': signWebhook(webhookBody) },
          body: webhookBody,
        });

        await api(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: rest.token,
          body: { status: 'ACCEPTED' },
        });
        await api(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: rest.token,
          body: { status: 'READY' },
        });
      },
    );

    await Promise.all(batch);
    await new Promise((res) => setTimeout(res, 400));
  }

  // Wait up to 25s for remaining deliveries to complete
  const waitDeadline = Date.now() + 25_000;
  while (deliveredCount < orderIds.length && Date.now() < waitDeadline) {
    await new Promise((res) => setTimeout(res, 1000));
  }

  running = false;
  await riderTask;

  const totalSec = ((performance.now() - simStart) / 1000).toFixed(1);
  apiLatencies.sort((a, b) => a - b);

  console.log('\n=== Tomato Live Simulator Report ===');
  console.log(`Elapsed time:       ${totalSec}s`);
  console.log(`Orders created:     ${orderIds.length}/${NUM_ORDERS}`);
  console.log(`Offers accepted:    ${assignedCount}`);
  console.log(`Offers rejected:    ${rejectedCount}`);
  console.log(`Orders delivered:   ${deliveredCount}`);
  console.log(
    `API latency (ms):   p50=${percentile(apiLatencies, 50)}ms | p95=${percentile(apiLatencies, 95)}ms | p99=${percentile(apiLatencies, 99)}ms`,
  );
}

run().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
