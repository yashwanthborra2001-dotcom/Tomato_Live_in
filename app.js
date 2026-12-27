const express = require('express');
const crypto = require('crypto');
const swaggerUi = require('swagger-ui-express');
const { z } = require('zod');
const config = require('./config');
const { redis } = require('./redis');
const { AppError, wrap, errorHandler } = require('./errors');
const { sign, auth, rateLimit, hash, verify } = require('./auth');
const orders = require('./orders');
const sse = require('./sse');
const support = require('./support');
const spec = require('./openapi');

const id = (p) => `${p}_${crypto.randomUUID()}`;
const lat = z.coerce.number().min(-85).max(85); // Redis GEO latitude limit
const lng = z.coerce.number().min(-180).max(180);
const point = z.object({ lat, lng: lng.optional(), lon: lng.optional() })
  .transform((p) => ({ lat: p.lat, lng: p.lng ?? p.lon }))
  .refine((p) => p.lng !== undefined, 'lng required');

const app = express();
app.set('trust proxy', 1);

// ---- Payment webhook (needs the raw body, so it comes before express.json) ----
app.post('/api/payments/webhook', express.raw({ type: () => true, limit: '64kb' }), wrap(async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(req.get('x-signature') || '');
  const bad = (msg) => new AppError(401, 'INVALID_SIGNATURE', msg);
  if (!m) throw bad('Missing or malformed X-Signature');
  const expected = crypto.createHmac('sha256', config.webhookSecret).update(`${m[1]}.`).update(raw).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(m[2], 'hex'))) throw bad('Signature mismatch');
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > 300) throw bad('Timestamp outside tolerance');

  let json;
  try { json = JSON.parse(raw.toString('utf8')); } catch { throw new AppError(400, 'INVALID_JSON', 'Malformed JSON'); }
  const event = z.object({
    id: z.string().min(1).max(200), type: z.literal('payment.succeeded'),
    data: z.object({ order_id: z.string().min(1), amount: z.number() }),
  }).parse(json);

  const result = await redis.pay(event.id, event.data.order_id, event.data.amount, Date.now());
  if (result === 'NOT_FOUND') throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  if (result === 'AMOUNT_MISMATCH') throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
  if (result === 'OK') await orders.publish(event.data.order_id, 'payment');
  res.json({ received: true, duplicate: result === 'DUPLICATE' });
}));

app.use(express.json({ limit: '64kb' }));
app.get('/', (_req, res) => res.redirect('/docs'));
app.get('/health', wrap(async (_req, res) => { await redis.ping(); res.json({ ok: true }); }));
app.get('/openapi.json', (_req, res) => res.json(spec));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec));

// ---- Auth ----
app.post('/api/auth/register', rateLimit('auth', config.rateLimit.auth), wrap(async (req, res) => {
  const b = z.object({
    email: z.string().email().toLowerCase(), password: z.string().min(8).max(100),
    role: z.enum(['customer', 'restaurant', 'rider']),
    lat: lat.optional(), lng: lng.optional(), capacity: z.number().int().min(1).max(5).default(2),
  }).parse(req.body);
  if (b.role === 'restaurant' && (b.lat === undefined || b.lng === undefined)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants need lat and lng');
  }
  const uid = id({ customer: 'cus', restaurant: 'rst', rider: 'rdr' }[b.role]);
  if (!(await redis.set(`email:${b.email}`, uid, 'NX'))) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
  const actor = { role: b.role, password: hash(b.password), capacity: b.capacity };
  if (b.lat !== undefined) Object.assign(actor, { lat: b.lat, lng: b.lng });
  await redis.hset(`actor:${uid}`, actor);
  res.status(201).json({ id: uid, role: b.role, token: sign(uid, b.role) });
}));

app.post('/api/auth/login', rateLimit('auth', config.rateLimit.auth), wrap(async (req, res) => {
  const b = z.object({ email: z.string().email().toLowerCase(), password: z.string().max(100) }).parse(req.body);
  if (config.adminEmail && b.email === config.adminEmail.toLowerCase() && b.password === config.adminPassword) {
    return res.json({ id: 'admin', role: 'admin', token: sign('admin', 'admin') });
  }
  const uid = await redis.get(`email:${b.email}`);
  const actor = uid ? await redis.hgetall(`actor:${uid}`) : null;
  if (!actor?.password || !verify(b.password, actor.password)) {
    throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  }
  res.json({ id: uid, role: actor.role, token: sign(uid, actor.role) });
}));

// ---- Orders ----
const item = z.object({
  name: z.string().max(200).optional(),
  qty: z.number().int().positive().max(100).optional(),
  quantity: z.number().int().positive().max(100).optional(),
  price: z.number().nonnegative().max(100000).optional(),
}).passthrough();
const orderBody = z.object({
  restaurant_id: z.string().optional(), restaurantId: z.string().optional(),
  items: z.array(item).min(1).max(50).optional(),
  total: z.number().positive().optional(), amount: z.number().positive().optional(),
  delivery: point.optional(), dropoff: point.optional(), drop: point.optional(),
  location: point.optional(), delivery_location: point.optional(),
});

app.post('/api/orders', auth('customer'), rateLimit('orders', config.rateLimit.orders), wrap(async (req, res) => {
  const idem = req.get('idempotency-key');
  if (!idem || idem.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
  const b = orderBody.parse(req.body);
  const restaurantId = b.restaurant_id || b.restaurantId;
  if (!restaurantId) throw new AppError(400, 'VALIDATION_ERROR', 'restaurant_id required');
  const restaurant = await redis.hgetall(`actor:${restaurantId}`);
  if (restaurant.role !== 'restaurant') throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  const customer = await redis.hgetall(`actor:${req.user.sub}`);
  const drop = b.delivery || b.dropoff || b.drop || b.location || b.delivery_location ||
    { lat: +(customer.lat ?? restaurant.lat), lng: +(customer.lng ?? restaurant.lng) };

  const items = b.items || [];
  const priced = items.reduce((s, i) => s + (i.price || 0) * (i.qty || i.quantity || 1), 0);
  const total = Math.round((priced || b.total || b.amount || 100) * 100) / 100;

  const orderId = id('ord');
  const now = Date.now();
  const fields = {
    id: orderId, status: 'PLACED', total, paid: 0, customerId: req.user.sub, restaurantId,
    items: JSON.stringify(items), pickupLat: restaurant.lat, pickupLng: restaurant.lng,
    dropLat: drop.lat, dropLng: drop.lng, createdAt: now, updatedAt: now, at_PLACED: now,
  };
  const bodyHash = crypto.createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
  const [result, existing] = await redis.createOrder(`idem:${req.user.sub}:${idem}`, bodyHash, orderId, now,
    ...Object.entries(fields).flat());
  if (result === 'CONFLICT') throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Key already used with a different body');
  if (result === 'CREATED') await redis.lpush(`customer:${req.user.sub}:orders`, orderId);
  else res.set('Idempotent-Replayed', 'true');
  res.status(201).json(await orders.view(await orders.load(existing)));
}));

async function visibleOrder(req) {
  const o = await orders.load(req.params.id);
  if (!orders.canView(req.user, o)) throw new AppError(403, 'FORBIDDEN', 'Not your order');
  return o;
}

app.get('/api/orders/:id', auth(), wrap(async (req, res) => res.json(await orders.view(await visibleOrder(req)))));

app.get('/api/orders/:id/track', auth(), wrap(async (req, res) => {
  await visibleOrder(req);
  await sse.subscribe(req.params.id, req, res, async () => orders.view(await orders.load(req.params.id)));
}));

app.post('/api/orders/:id/status', auth(), wrap(async (req, res) => {
  const { status } = z.object({ status: z.enum(Object.keys(orders.NEXT)) }).parse(req.body);
  const o = await visibleOrder(req);
  if (!orders.NEXT[o.status].includes(status)) {
    throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${status}`);
  }
  const { role } = req.user;
  const allowed = role === 'admin' ||
    (role === 'restaurant' && (['ACCEPTED', 'READY'].includes(status) || (status === 'CANCELLED' && o.status !== 'READY'))) ||
    (role === 'rider' && ['PICKED_UP', 'DELIVERED'].includes(status)) ||
    (role === 'customer' && status === 'CANCELLED' && o.status === 'PLACED');
  if (!allowed) throw new AppError(403, 'FORBIDDEN', `A ${role} cannot set ${status} now`);
  if (status === 'PICKED_UP' && !o.riderId) throw new AppError(409, 'NO_RIDER', 'No rider assigned');

  const result = await redis.transition(o.id, o.status, status, Date.now());
  if (result === 'UNPAID') throw new AppError(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
  if (result === 'STALE') throw new AppError(409, 'ILLEGAL_TRANSITION', 'Order changed, retry');
  if (status === 'CANCELLED' && o.paid === '1') await redis.hset(`order:${o.id}`, 'refundRequired', 1);
  await orders.publish(o.id, 'status');
  res.json(await orders.view(await orders.load(o.id)));
}));

// ---- Riders ----
const self = (req) => {
  if (req.user.sub !== req.params.id) throw new AppError(403, 'FORBIDDEN', 'Not your rider account');
};

app.post('/api/riders/:id/location', auth('rider'), wrap(async (req, res) => {
  self(req);
  const p = point.parse(req.body);
  const rid = req.params.id;
  // One round trip, O(log N), latest position only (no history rows).
  const out = await redis.pipeline()
    .geoadd('riders:geo', p.lng, p.lat, rid)
    .zadd('riders:seen', Date.now(), rid)
    .smembers(`rider:${rid}:orders`).exec();
  for (const orderId of out[2][1]) await orders.publish(orderId, 'location');
  res.json({ ok: true });
}));

app.get('/api/riders/:id/offers', auth('rider', 'admin'), wrap(async (req, res) => {
  if (req.user.role === 'rider') self(req);
  const ids = await redis.smembers(`rider:${req.params.id}:offers`);
  const offers = [];
  for (const offerId of ids) {
    const o = await redis.hgetall(`offer:${offerId}`);
    if (o.status === 'pending' && +o.expiresAt > Date.now()) {
      offers.push({ offer_id: offerId, order_id: o.orderId, expires_at: new Date(+o.expiresAt).toISOString() });
    }
  }
  res.json({ offers });
}));

app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), wrap(async (req, res) => {
  self(req);
  const [result, orderId] = await redis.accept(req.params.offerId, req.params.id, Date.now());
  if (result === 'NOT_FOUND') throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
  if (result === 'EXPIRED') throw new AppError(409, 'OFFER_EXPIRED', 'Offer expired or no longer available');
  await orders.publish(orderId, 'rider_assigned');
  res.json({ offer_id: req.params.offerId, order_id: orderId, rider_id: req.params.id, accepted: true });
}));

// ---- AI support and ops ----
app.post('/api/support/ask', auth('customer', 'admin'), rateLimit('support', config.rateLimit.support), wrap(async (req, res) => {
  const b = z.object({ question: z.string().min(1).max(500), order_id: z.string().optional() }).parse(req.body);
  res.json(await support.ask(req.user, b.question, b.order_id));
}));
app.get('/api/admin/delays', auth('admin'), wrap(async (_req, res) => res.json(await support.delayReport())));

// ---- Eval hook ----
if (config.evalEnabled) {
  app.post('/api/eval/actors', wrap(async (req, res) => {
    const count = z.number().int().min(0).max(1000).default(0);
    const b = z.object({
      riders: count, restaurants: count, customers: count, near: point,
      rider_capacity: z.number().int().min(1).max(10).default(2),
    }).parse(req.body);
    const out = { riders: [], restaurants: [], customers: [] };
    const pipe = redis.pipeline();
    const jitter = (m) => ({
      lat: b.near.lat + ((Math.random() - 0.5) * 2 * m) / 111000,
      lng: b.near.lng + ((Math.random() - 0.5) * 2 * m) / (111000 * Math.cos((b.near.lat * Math.PI) / 180)),
    });
    const make = (role, prefix, spread, extra = {}) => {
      const uid = id(prefix);
      const pos = jitter(spread);
      pipe.hset(`actor:${uid}`, { role, ...pos, ...extra });
      return { uid, pos, out: { id: uid, token: sign(uid, role) } };
    };
    for (let i = 0; i < b.riders; i++) {
      const r = make('rider', 'rdr', 1500, { capacity: b.rider_capacity });
      pipe.geoadd('riders:geo', r.pos.lng, r.pos.lat, r.uid).zadd('riders:seen', Date.now(), r.uid);
      out.riders.push({ ...r.out, capacity: b.rider_capacity });
    }
    for (let i = 0; i < b.restaurants; i++) out.restaurants.push(make('restaurant', 'rst', 500).out);
    for (let i = 0; i < b.customers; i++) out.customers.push(make('customer', 'cus', 2000).out);
    await pipe.exec();
    res.status(201).json(out);
  }));
}

app.use((_req, _res, next) => next(new AppError(404, 'NOT_FOUND', 'Route not found')));
app.use(errorHandler);
module.exports = app;
