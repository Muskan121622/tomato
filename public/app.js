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
  autoMoveTimer: null,
  map: null,
  markers: {
    restaurant: null,
    customer: null,
    riders: new Map(),
    routeLine: null,
  },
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

async function signWebhookServerSide(payload) {
  const res = await api('/api/eval/sign-webhook', {
    method: 'POST',
    body: payload,
  });
  return res.signature;
}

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

function makeIcon(cls, label) {
  return L.divIcon({
    className: '',
    html: `<div style="display:flex;align-items:center;gap:4px;"><div class="map-pin ${cls}"></div>${label ? `<span style="color:#e6edf3;font-size:11px;font-weight:600;text-shadow:0 1px 4px #000">${label}</span>` : ''}</div>`,
    iconSize: [20, 20],
    iconAnchor: [8, 8],
  });
}

function initMap() {
  state.map = L.map('city-map', { zoomControl: true }).setView([CENTER.lat, CENTER.lng], 14);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  }).addTo(state.map);
}

function updateMapMarkers() {
  if (!state.map) return;

  if (state.restaurant && !state.markers.restaurant) {
    state.markers.restaurant = L.marker([CENTER.lat, CENTER.lng], {
      icon: makeIcon('map-pin-rest', 'Restaurant'),
    }).addTo(state.map);
  }

  if (state.order) {
    const dLat = state.order.delivery_lat ?? CENTER.lat + 0.009;
    const dLng = state.order.delivery_lng ?? CENTER.lng + 0.009;
    if (!state.markers.customer) {
      state.markers.customer = L.marker([dLat, dLng], {
        icon: makeIcon('map-pin-cust', 'Customer'),
      }).addTo(state.map);
    }
  }

  state.riders.forEach((r, idx) => {
    const pos = state.riderPositions.get(r.id);
    if (!pos) return;
    const isAssigned = state.assignedRider?.id === r.id;
    const cls = isAssigned ? 'map-pin-active' : 'map-pin-rider';
    const label = `R${idx + 1}`;
    const existing = state.markers.riders.get(r.id);
    if (existing) {
      existing.setLatLng([pos.lat, pos.lng]);
      existing.setIcon(makeIcon(cls, label));
    } else {
      const m = L.marker([pos.lat, pos.lng], { icon: makeIcon(cls, label) }).addTo(state.map);
      state.markers.riders.set(r.id, m);
    }
  });

  if (state.assignedRider && state.order) {
    const pos = state.riderPositions.get(state.assignedRider.id);
    if (pos) {
      const targetLat =
        state.order.status === 'PICKED_UP'
          ? state.order.delivery_lat ?? CENTER.lat + 0.009
          : CENTER.lat;
      const targetLng =
        state.order.status === 'PICKED_UP'
          ? state.order.delivery_lng ?? CENTER.lng + 0.009
          : CENTER.lng;

      const latlngs = [
        [pos.lat, pos.lng],
        [targetLat, targetLng],
      ];
      if (state.markers.routeLine) {
        state.markers.routeLine.setLatLngs(latlngs);
      } else {
        state.markers.routeLine = L.polyline(latlngs, {
          color: '#ff4d4f',
          weight: 3,
          dashArray: '6, 6',
        }).addTo(state.map);
      }
    }
  }
}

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

    updateMapMarkers();
    el('btn-order').disabled = false;
    log('Seeded 5 riders, 1 restaurant, 1 customer.');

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
  updateMapMarkers();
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
    const sig = await signWebhookServerSide(payload);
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

async function moveAssignedRiderStep() {
  if (!state.assignedRider || !state.order || state.order.status === 'DELIVERED') return;
  const r = state.assignedRider;
  const cur = state.riderPositions.get(r.id);
  const isPickedUp = state.order.status === 'PICKED_UP';
  const targetLat = isPickedUp ? state.order.delivery_lat : CENTER.lat;
  const targetLng = isPickedUp ? state.order.delivery_lng : CENTER.lng;

  const dLat = targetLat - cur.lat;
  const dLng = targetLng - cur.lng;
  const dist = Math.hypot(dLat, dLng);

  // Arrived within ~50m of target: auto-advance Zomato/Swiggy lifecycle
  if (dist < 0.0006) {
    if (!isPickedUp && state.order.status === 'READY') {
      const res = await api(`/api/orders/${state.order.id}/status`, {
        method: 'POST',
        token: r.token,
        body: { status: 'PICKED_UP' },
      });
      state.order = res;
      el('m-status').textContent = res.status;
      el('btn-pickup').disabled = true;
      el('btn-deliver').disabled = false;
      updateMapMarkers();
      log('Rider arrived at restaurant -> Auto-marked PICKED_UP!');
      return;
    }
    if (isPickedUp) {
      const res = await api(`/api/orders/${state.order.id}/status`, {
        method: 'POST',
        token: r.token,
        body: { status: 'DELIVERED' },
      });
      state.order = res;
      setAutoMove(false);
      el('btn-auto-move').disabled = true;
      el('btn-move-rider').disabled = true;
      el('btn-deliver').disabled = true;
      el('m-status').textContent = res.status;
      el('m-eta').textContent = 'Delivered';
      log('Rider arrived at customer -> Auto-marked DELIVERED!');
      return;
    }
  }

  const next = {
    lat: cur.lat + dLat * 0.3,
    lng: cur.lng + dLng * 0.3,
  };
  await api(`/api/riders/${r.id}/location`, {
    method: 'POST',
    token: r.token,
    body: next,
  });
}

function setAutoMove(enabled) {
  if (state.autoMoveTimer) {
    clearInterval(state.autoMoveTimer);
    state.autoMoveTimer = null;
  }
  const btn = el('btn-auto-move');
  if (enabled) {
    btn.textContent = 'Auto-Move: ON';
    btn.className = 'btn btn-primary';
    state.autoMoveTimer = setInterval(() => {
      moveAssignedRiderStep().catch((err) => log('Auto-move error:', err.message));
    }, 2000);
  } else {
    btn.textContent = 'Auto-Move: OFF';
    btn.className = 'btn btn-ghost';
  }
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
    el('btn-rider-accept').disabled = true;
    el('btn-auto-move').disabled = false;
    el('btn-move-rider').disabled = false;
    el('btn-pickup').disabled = false;
    updateMapMarkers();
    setAutoMove(true);
    log('Rider accepted offer (Auto-Move started):', res);
  } catch (err) {
    log('Rider accept error:', err.message);
  }
};

el('btn-auto-move').onclick = () => {
  setAutoMove(!state.autoMoveTimer);
};

el('btn-move-rider').onclick = () => {
  moveAssignedRiderStep().catch((err) => log('Move error:', err.message));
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
    el('btn-pickup').disabled = true;
    el('btn-deliver').disabled = false;
    updateMapMarkers();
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
    setAutoMove(false);
    el('btn-auto-move').disabled = true;
    el('btn-move-rider').disabled = true;
    el('btn-deliver').disabled = true;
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
    if (d.rider_id && d.location) {
      state.riderPositions.set(d.rider_id, { lat: d.location.lat, lng: d.location.lng });
      updateMapMarkers();
    }
    if (d.eta) el('m-eta').textContent = `${d.eta.eta_minutes} min (${d.eta.distance_km} km)`;
    log('SSE snapshot:', d);
  });
  es.addEventListener('rider.location', (e) => {
    const d = JSON.parse(e.data);
    if (d.rider_id) {
      state.riderPositions.set(d.rider_id, { lat: d.lat, lng: d.lng });
      updateMapMarkers();
    }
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

if (window.gsap) {
  gsap.from('.panel', { y: 18, opacity: 0, duration: 0.5, stagger: 0.08, ease: 'power2.out' });
}

checkHealth();
initMap();
