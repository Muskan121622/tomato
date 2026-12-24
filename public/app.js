const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
const CENTER = { lat: 22.5726, lng: 88.3639 };

const state = {
  riders: [],
  restaurant: null,
  customer: null,
  order: null,
  idempotencyKey: null,
  assignedRider: null,
  pendingOffer: null,
  eventSource: null,
  riderPositions: new Map(),
  heartbeatTimer: null,
};

const el = (id) => document.getElementById(id);
const logEl = el('event-log');

function log(msg, data) {
  const ts = new Date().toLocaleTimeString();
  const line = data ? `[${ts}] ${msg} ${JSON.stringify(data)}` : `[${ts}] ${msg}`;
  logEl.textContent = `${line}\n${logEl.textContent}`.slice(0, 8000);
}

async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`${res.status}: ${data?.error?.message || JSON.stringify(data)}`);
  }
  return data;
}

async function hmacSignature(rawBody) {
  const t = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `t=${t},v1=${hex}`;
}

// Health check
async function checkHealth() {
  const pill = el('health-pill');
  try {
    const h = await api('/health');
    pill.textContent = `System OK · PG:${h.postgres} Redis:${h.redis}`;
    pill.className = 'pill pill-ok';
  } catch (err) {
    pill.textContent = 'DB/Redis Offline';
    pill.className = 'pill pill-warn';
    log('Health check failed:', err.message);
  }
}

// Canvas Radar Map
const canvas = el('city-canvas');
const ctx = canvas.getContext('2d');

function toCanvasXY(lat, lng) {
  const scale = 12000;
  const x = canvas.width / 2 + (lng - CENTER.lng) * scale;
  const y = canvas.height / 2 - (lat - CENTER.lat) * scale;
  return { x, y };
}

function drawMap() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Grid lines
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth = 1;
  for (let x = 0; x < canvas.width; x += 40) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
  }
  for (let y = 0; y < canvas.height; y += 40) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
  }

  // Radar rings around restaurant
  const restXY = toCanvasXY(CENTER.lat, CENTER.lng);
  [70, 140, 210].forEach((r) => {
    ctx.beginPath();
    ctx.arc(restXY.x, restXY.y, r, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255, 122, 69, 0.14)';
    ctx.stroke();
  });

  // Customer pin
  if (state.order) {
    const custXY = toCanvasXY(
      state.order.delivery_lat ?? CENTER.lat + 0.01,
      state.order.delivery_lng ?? CENTER.lng + 0.01,
    );
    ctx.beginPath();
    ctx.arc(custXY.x, custXY.y, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#56d364';
    ctx.fill();
    ctx.fillStyle = '#e6edf3';
    ctx.font = '11px Inter';
    ctx.fillText('Customer', custXY.x + 10, custXY.y + 4);
  }

  // Restaurant pin
  if (state.restaurant) {
    ctx.beginPath();
    ctx.arc(restXY.x, restXY.y, 8, 0, Math.PI * 2);
    ctx.fillStyle = '#ff7a45';
    ctx.fill();
    ctx.fillStyle = '#e6edf3';
    ctx.font = '11px Inter';
    ctx.fillText('Restaurant', restXY.x + 10, restXY.y + 4);
  }

  // Riders
  state.riders.forEach((r, idx) => {
    const pos = state.riderPositions.get(r.id);
    if (!pos) return;
    const xy = toCanvasXY(pos.lat, pos.lng);
    const isAssigned = state.assignedRider?.id === r.id;

    if (isAssigned && state.order) {
      const target =
        state.order.status === 'PICKED_UP'
          ? toCanvasXY(state.order.delivery_lat ?? CENTER.lat + 0.01, state.order.delivery_lng ?? CENTER.lng + 0.01)
          : restXY;
      ctx.beginPath();
      ctx.setLineDash([4, 4]);
      ctx.moveTo(xy.x, xy.y);
      ctx.lineTo(target.x, target.y);
      ctx.strokeStyle = 'rgba(255, 77, 79, 0.7)';
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.beginPath();
    ctx.arc(xy.x, xy.y, isAssigned ? 7 : 5, 0, Math.PI * 2);
    ctx.fillStyle = isAssigned ? '#ff4d4f' : '#388bfd';
    ctx.fill();
    ctx.fillStyle = '#8b949e';
    ctx.font = '10px JetBrains Mono';
    ctx.fillText(`R${idx + 1}`, xy.x + 8, xy.y + 3);
  });

  requestAnimationFrame(drawMap);
}

// Button handlers
el('btn-seed').onclick = async () => {
  try {
    const res = await api('/api/eval/actors', {
      method: 'POST',
      body: { riders: 5, restaurants: 1, customers: 1, near: CENTER, rider_capacity: 2 },
    });
    state.riders = res.riders;
    state.restaurant = res.restaurants[0];
    state.customer = res.customers[0];

    for (const r of state.riders) {
      const lat = CENTER.lat + (Math.random() - 0.5) * 0.015;
      const lng = CENTER.lng + (Math.random() - 0.5) * 0.015;
      state.riderPositions.set(r.id, { lat, lng });
      await api(`/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: { lat, lng },
      });
    }

    el('btn-order').disabled = false;
    log('Seeded 5 riders, 1 restaurant, 1 customer.');

    // Keep demo riders' 60s heartbeats alive while testing in the UI
    if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = setInterval(async () => {
      for (const r of state.riders) {
        const pos = state.riderPositions.get(r.id);
        if (!pos) continue;
        await api(`/api/riders/${r.id}/location`, {
          method: 'POST',
          token: r.token,
          body: pos,
        }).catch(() => {});
      }
    }, 15_000);
  } catch (err) {
    log('Seed error:', err.message);
  }
};

async function createOrder(retry = false) {
  if (!retry) state.idempotencyKey = `ui-${Date.now()}`;
  const order = await api('/api/orders', {
    method: 'POST',
    token: state.customer.token,
    headers: { 'Idempotency-Key': state.idempotencyKey },
    body: {
      restaurant_id: state.restaurant.id,
      items: [{ name: 'Margherita Pizza', price: 250, quantity: 2 }],
      delivery_lat: CENTER.lat + 0.009,
      delivery_lng: CENTER.lng + 0.009,
    },
  });
  state.order = order;
  el('m-status').textContent = order.status;
  el('m-payment').textContent = order.payment_status;
  el('btn-order-retry').disabled = false;
  el('btn-pay').disabled = false;
  el('btn-ask-ai').disabled = false;
  connectSSE(order.id);
  log(retry ? 'Idempotent retry returned same order:' : 'Created order:', { id: order.id, total: order.total });
}

el('btn-order').onclick = () => createOrder(false).catch((e) => log('Order error:', e.message));
el('btn-order-retry').onclick = () => createOrder(true).catch((e) => log('Retry error:', e.message));

el('btn-pay').onclick = async () => {
  try {
    const payload = {
      id: `evt_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: state.order.id, amount: state.order.total },
    };
    const sig = await hmacSignature(JSON.stringify(payload));
    const res = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': sig },
      body: payload,
    });
    el('m-payment').textContent = res.status;
    el('btn-accept-rest').disabled = false;
    log('Payment webhook verified:', res);
  } catch (err) {
    log('Webhook error:', err.message);
  }
};

el('btn-accept-rest').onclick = async () => {
  try {
    const res = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      token: state.restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    state.order = res;
    el('m-status').textContent = res.status;
    el('btn-accept-rest').disabled = true;
    el('btn-ready').disabled = false;
    log('Restaurant accepted order.');
  } catch (err) {
    log('Accept error:', err.message);
  }
};

el('btn-ready').onclick = async () => {
  try {
    const res = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      token: state.restaurant.token,
      body: { status: 'READY' },
    });
    state.order = res;
    el('m-status').textContent = res.status;
    el('btn-ready').disabled = true;
    log('Order marked READY -> Outbox -> BullMQ dispatching...');
    pollForOffer();
  } catch (err) {
    log('Ready error:', err.message);
  }
};

async function pollForOffer() {
  for (let i = 0; i < 20; i++) {
    for (const r of state.riders) {
      const res = await api(`/api/riders/${r.id}/offers`, { token: r.token });
      const found = res.offers.find((o) => o.order_id === state.order.id);
      if (found) {
        state.pendingOffer = { rider: r, offerId: found.offer_id };
        el('btn-rider-accept').disabled = false;
        log(`Offer ${found.offer_id.slice(0, 8)} received by rider ${r.id.slice(0, 8)}!`);
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  log('No offer found yet.');
}

el('btn-rider-accept').onclick = async () => {
  try {
    const { rider, offerId } = state.pendingOffer;
    const res = await api(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
      method: 'POST',
      token: rider.token,
    });
    state.assignedRider = rider;
    el('m-rider').textContent = rider.id.slice(0, 8);
    el('btn-move-rider').disabled = false;
    el('btn-pickup').disabled = false;
    log('Rider accepted offer:', res);
  } catch (err) {
    log('Rider accept error:', err.message);
  }
};

el('btn-move-rider').onclick = async () => {
  try {
    const r = state.assignedRider;
    const cur = state.riderPositions.get(r.id);
    const targetLat = state.order.status === 'PICKED_UP' ? state.order.delivery_lat : CENTER.lat;
    const targetLng = state.order.status === 'PICKED_UP' ? state.order.delivery_lng : CENTER.lng;
    const next = {
      lat: cur.lat + (targetLat - cur.lat) * 0.35,
      lng: cur.lng + (targetLng - cur.lng) * 0.35,
    };
    state.riderPositions.set(r.id, next);
    await api(`/api/riders/${r.id}/location`, {
      method: 'POST',
      token: r.token,
      body: next,
    });
  } catch (err) {
    log('Move error:', err.message);
  }
};

el('btn-pickup').onclick = async () => {
  try {
    const res = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      token: state.assignedRider.token,
      body: { status: 'PICKED_UP' },
    });
    state.order = res;
    el('m-status').textContent = res.status;
    el('btn-deliver').disabled = false;
  } catch (err) {
    log('Pickup error:', err.message);
  }
};

el('btn-deliver').onclick = async () => {
  try {
    const res = await api(`/api/orders/${state.order.id}/status`, {
      method: 'POST',
      token: state.assignedRider.token,
      body: { status: 'DELIVERED' },
    });
    state.order = res;
    el('m-status').textContent = res.status;
    el('m-eta').textContent = 'Delivered';
  } catch (err) {
    log('Deliver error:', err.message);
  }
};

function connectSSE(orderId) {
  if (state.eventSource) state.eventSource.close();
  const es = new EventSource(`/api/orders/${orderId}/track?token=${encodeURIComponent(state.customer.token)}`);
  state.eventSource = es;

  es.onopen = () => {
    el('sse-pill').textContent = 'SSE Connected';
    el('sse-pill').className = 'pill pill-ok';
  };
  es.addEventListener('snapshot', (e) => {
    const d = JSON.parse(e.data);
    if (d.eta) el('m-eta').textContent = `${d.eta.eta_minutes} min (${d.eta.distance_km} km)`;
    log('SSE snapshot:', d);
  });
  es.addEventListener('rider.location', (e) => {
    const d = JSON.parse(e.data);
    if (d.eta) el('m-eta').textContent = `${d.eta.eta_minutes} min (${d.eta.distance_km} km)`;
    log('SSE rider.location:', { lat: d.lat.toFixed(4), lng: d.lng.toFixed(4), eta: d.eta?.eta_minutes });
  });
  es.addEventListener('order.status', (e) => {
    const d = JSON.parse(e.data);
    el('m-status').textContent = d.status;
    log('SSE order.status:', d);
  });
  es.addEventListener('order.assigned', (e) => {
    const d = JSON.parse(e.data);
    el('m-rider').textContent = d.rider_id.slice(0, 8);
    log('SSE order.assigned:', d);
  });
}

document.querySelectorAll('.prompt-btn').forEach((btn) => {
  btn.onclick = () => {
    el('ai-question').value = btn.dataset.q;
  };
});

el('btn-ask-ai').onclick = async () => {
  try {
    const q = el('ai-question').value.trim();
    const res = await api('/api/support/ask', {
      method: 'POST',
      token: state.customer.token,
      body: { order_id: state.order.id, question: q },
    });
    el('ai-response').innerHTML = `
      <div><strong>Answer:</strong> ${res.answer}</div>
      <div style="margin-top:8px"><strong>Delay Reason:</strong> <code>${res.delay_reason}</code></div>
      <div class="ai-tools"><strong>Grounded Tool Calls:</strong><br/>${res.tool_calls.map((t) => `• ${t.tool}`).join('<br/>')}</div>
    `;
  } catch (err) {
    el('ai-response').textContent = err.message;
  }
};

el('btn-reset').onclick = () => location.reload();

// GSAP entrance animation
if (window.gsap) {
  gsap.from('.panel', { y: 18, opacity: 0, duration: 0.5, stagger: 0.08, ease: 'power2.out' });
}

checkHealth();
drawMap();
