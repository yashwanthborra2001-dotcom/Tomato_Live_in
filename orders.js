const { redis } = require('./redis');
const config = require('./config');
const { meters } = require('./geo');
const { AppError } = require('./errors');

const NEXT = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
const SPEED_MPS = 5;      // ~18 km/h city average
const ROAD_FACTOR = 1.3;  // straight line -> road distance
const PREP_MS = 10 * 60000;

async function load(id) {
  const o = await redis.hgetall(`order:${id}`);
  if (!o.id) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  return o;
}

async function riderPosition(riderId) {
  const [[, pos], [, seen]] = await redis.pipeline()
    .geopos('riders:geo', riderId).zscore('riders:seen', riderId).exec();
  if (!pos || !pos[0] || Date.now() - Number(seen) >= config.riderStaleMs) return null;
  return { lat: Number(pos[0][1]), lng: Number(pos[0][0]), at: new Date(Number(seen)).toISOString() };
}

const travel = (a, b) => (meters(a, b) * ROAD_FACTOR) / SPEED_MPS;

function eta(o, rider) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return null;
  const pickup = { lat: +o.pickupLat, lng: +o.pickupLng };
  const drop = { lat: +o.dropLat, lng: +o.dropLng };
  const prep = ['PLACED', 'ACCEPTED'].includes(o.status)
    ? Math.max(120, (+(o.at_ACCEPTED || Date.now()) + PREP_MS - Date.now()) / 1000) : 0;
  let seconds;
  if (o.status === 'PICKED_UP') seconds = travel(rider || pickup, drop);
  else {
    const toPickup = rider && o.riderId ? travel(rider, pickup) : 300;
    seconds = Math.max(prep, toPickup) + travel(pickup, drop);
  }
  seconds = Math.round(seconds + 60);
  return { seconds, at: new Date(Date.now() + seconds * 1000).toISOString() };
}

const iso = (ms) => (ms ? new Date(+ms).toISOString() : null);

async function view(o) {
  const rider = o.riderId ? await riderPosition(o.riderId) : null;
  return {
    id: o.id, status: o.status, total: Number(o.total),
    paid: o.paid === '1', payment_status: o.paid === '1' ? 'PAID' : 'PENDING',
    customer_id: o.customerId, restaurant_id: o.restaurantId, rider_id: o.riderId || null,
    items: JSON.parse(o.items || '[]'),
    pickup: { lat: +o.pickupLat, lng: +o.pickupLng },
    delivery: { lat: +o.dropLat, lng: +o.dropLng },
    rider_location: rider, eta: eta(o, rider),
    created_at: iso(o.createdAt), updated_at: iso(o.updatedAt),
    timeline: ['PLACED', 'PAID', 'ACCEPTED', 'READY', 'ASSIGNED', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
      .filter((s) => o[`at_${s}`]).map((s) => ({ event: s, at: iso(o[`at_${s}`]) })),
  };
}

function canView(user, o) {
  return user.role === 'admin' ||
    (user.role === 'customer' && o.customerId === user.sub) ||
    (user.role === 'restaurant' && o.restaurantId === user.sub) ||
    (user.role === 'rider' && o.riderId === user.sub);
}

async function publish(orderId, type, extra = {}) {
  const v = await view(await load(orderId));
  await redis.publish(`events:${orderId}`, JSON.stringify({
    type, order_id: orderId, status: v.status, rider_id: v.rider_id,
    rider_location: v.rider_location, eta: v.eta, ...extra,
  }));
}

module.exports = { NEXT, load, view, canView, publish, riderPosition };
