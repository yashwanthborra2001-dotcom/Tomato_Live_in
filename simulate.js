// Usage: BASE_URL=http://localhost:3000 node scripts/simulate.js   (needs EVAL_ENABLED=true)
const crypto = require('crypto');
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const ORDERS = Number(process.env.ORDERS || 200);
const RIDERS = Number(process.env.RIDERS || 100);
const near = { lat: 13.6288, lng: 79.4192 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: json };
}

(async () => {
  const made = await api('POST', '/api/eval/actors', null,
    { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: 2 });
  if (!made.ok) throw new Error(`eval actors failed: ${made.status}`);
  const { riders, restaurants, customers } = made.body;
  const owners = new Map();   // orderId -> riderId that accepted
  const held = new Map();     // riderId -> Set(orderId)
  let delivered = 0, violations = 0, maxLoad = 0;
  const started = Date.now();

  const riderLoop = async (r) => {
    const pos = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
    const mine = new Set();
    held.set(r.id, mine);
    let lastPing = 0;
    while (delivered < ORDERS && Date.now() - started < 300000) {
      if (Date.now() - lastPing >= 5000) {
        pos.lat += (Math.random() - 0.5) * 0.001;
        pos.lng += (Math.random() - 0.5) * 0.001;
        await api('POST', `/api/riders/${r.id}/location`, r.token, pos);
        lastPing = Date.now();
      }
      const res = await api('GET', `/api/riders/${r.id}/offers`, r.token);
      for (const o of res.body.offers || []) {
        const a = await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
        if (!a.ok) continue;
        if (owners.has(o.order_id) && owners.get(o.order_id) !== r.id) violations++;
        owners.set(o.order_id, r.id);
        mine.add(o.order_id);
        maxLoad = Math.max(maxLoad, mine.size);
        if (mine.size > r.capacity) violations++;
      }
      for (const id of [...mine]) {
        await sleep(1000 + Math.random() * 2000);
        await api('POST', `/api/orders/${id}/status`, r.token, { status: 'PICKED_UP' });
        const d = await api('POST', `/api/orders/${id}/status`, r.token, { status: 'DELIVERED' });
        if (d.ok) { mine.delete(id); delivered++; }
      }
      await sleep(500 + Math.random() * 500);
    }
  };

  const placeOrder = async (i) => {
    const c = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const o = await api('POST', '/api/orders', c.token,
      { restaurant_id: rest.id, items: [{ name: 'meal', qty: 1, price: 150 }] }, { 'idempotency-key': crypto.randomUUID() });
    if (!o.ok) return console.error('create failed', o.status, o.body);
    const raw = JSON.stringify({ id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.body.id, amount: o.body.total } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
    await api('POST', '/api/payments/webhook', null, raw, { 'x-signature': `t=${t},v1=${v1}` });
    await api('POST', `/api/orders/${o.body.id}/status`, rest.token, { status: 'ACCEPTED' });
    await api('POST', `/api/orders/${o.body.id}/status`, rest.token, { status: 'READY' });
  };

  const loops = riders.map(riderLoop);
  const placing = [];
  for (let i = 0; i < ORDERS; i++) { placing.push(placeOrder(i)); await sleep(Number(process.env.GAP_MS || 100)); }
  await Promise.all(placing);
  await Promise.all(loops);
  console.log({ orders: ORDERS, delivered, assigned: owners.size, maxLoad, violations, seconds: (Date.now() - started) / 1000 });
  process.exit(violations || delivered < ORDERS ? 1 : 0);
})();
