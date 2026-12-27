Object.assign(process.env, {
  EVAL_ENABLED: 'true', OFFER_TIMEOUT_MS: '600', DISPATCH_RETRY_MS: '200',
  REDIS_URL: process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379/15',
});
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const app = require('./app');
const { redis, sub } = require('./redis');
const { tick } = require('./worker');

let server, base;
before(async () => {
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => redis.flushdb()); // test DB 15 only
after(() => { server.closeAllConnections(); server.close(); redis.disconnect(); sub.disconnect(); });

const near = { lat: 13.6288, lng: 79.4192 };
async function api(method, path, { token, body, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json() };
}
const actors = async (riders, capacity = 2) =>
  (await api('POST', '/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity } })).body;

const create = (a, key = crypto.randomUUID(), price = 100) => api('POST', '/api/orders', {
  token: a.customers[0].token, headers: { 'idempotency-key': key },
  body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'biryani', qty: 2, price }] },
});
function webhook(orderId, amount, { eventId = crypto.randomUUID(), secret = 'whsec_aiopen_r2_test', t = Math.floor(Date.now() / 1000) } = {}) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return api('POST', '/api/payments/webhook', { body: raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });
}
const status = (id, s, token) => api('POST', `/api/orders/${id}/status`, { token, body: { status: s } });
async function readyOrder(a) {
  const o = (await create(a)).body;
  await webhook(o.id, o.total);
  await status(o.id, 'ACCEPTED', a.restaurants[0].token);
  await status(o.id, 'READY', a.restaurants[0].token);
  return o;
}
const offers = async (r) => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r, offerId) => api('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });

test('idempotent creation, payment gate, full lifecycle', async () => {
  const a = await actors(1);
  const [x, y] = await Promise.all([create(a, 'k1'), create(a, 'k1')]);
  assert.equal(x.body.id, y.body.id);
  assert.equal((await create(a, 'k1', 5)).status, 422);
  const { id, total } = x.body;
  assert.equal((await status(id, 'ACCEPTED', a.restaurants[0].token)).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await status(id, 'DELIVERED', a.restaurants[0].token)).body.error.code, 'ILLEGAL_TRANSITION');
  await webhook(id, total);
  await status(id, 'ACCEPTED', a.restaurants[0].token);
  await status(id, 'READY', a.restaurants[0].token);
  await tick();
  const r = a.riders[0];
  const [offer] = await offers(r);
  assert.equal((await accept(r, offer.offer_id)).status, 200);
  assert.equal((await status(id, 'PICKED_UP', r.token)).status, 200);
  assert.equal((await status(id, 'DELIVERED', r.token)).body.status, 'DELIVERED');
  const help = await api('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'where is my order?' } });
  assert.equal(help.body.status, 'DELIVERED');
});

test('webhook: forged, stale, wrong amount rejected; replay is a no-op', async () => {
  const a = await actors(0);
  const { id, total } = (await create(a)).body;
  assert.equal((await webhook(id, total, { secret: 'nope' })).status, 401);
  assert.equal((await webhook(id, total, { t: 1000 })).status, 401);
  assert.equal((await webhook(id, total + 1)).status, 422);
  assert.equal((await webhook(id, total, { eventId: 'e1' })).body.duplicate, false);
  assert.equal((await webhook(id, total, { eventId: 'e1' })).body.duplicate, true);
});

test('race: parallel dispatchers never double assign or exceed capacity', async () => {
  const a = await actors(5, 2);
  const list = [];
  for (let i = 0; i < 20; i++) list.push(await readyOrder(a));
  await Promise.all([tick(), tick(), tick(), tick()]);
  let accepted = 0;
  for (const r of a.riders) {
    const mine = await offers(r);
    assert.ok(mine.length <= 2);
    const results = await Promise.all(mine.flatMap((o) => [accept(r, o.offer_id), accept(r, o.offer_id)]));
    assert.ok(results.every((x) => x.status === 200));
    assert.ok((await redis.scard(`rider:${r.id}:orders`)) <= 2);
    accepted += mine.length;
  }
  assert.equal(accepted, 10);
  const assigned = await Promise.all(list.map((o) => redis.hget(`order:${o.id}`, 'riderId')));
  assert.equal(assigned.filter(Boolean).length, 10);
});

test('late accept is refused and the order moves to the next rider', async () => {
  const a = await actors(2, 1);
  await readyOrder(a);
  await tick();
  const [first, second] = (await offers(a.riders[0])).length ? a.riders : [...a.riders].reverse();
  const [offer] = await offers(first);
  await new Promise((r) => setTimeout(r, 700));
  assert.equal((await accept(first, offer.offer_id)).body.error.code, 'OFFER_EXPIRED');
  await tick();
  assert.equal((await offers(second)).length, 1);
});

test('silent riders get no offers; auth and errors are consistent', async () => {
  const a = await actors(1);
  await redis.zadd('riders:seen', Date.now() - 61000, a.riders[0].id);
  await readyOrder(a);
  await tick();
  assert.equal((await offers(a.riders[0])).length, 0);
  assert.equal((await api('GET', '/api/orders/x')).body.error.code, 'UNAUTHENTICATED');
});
