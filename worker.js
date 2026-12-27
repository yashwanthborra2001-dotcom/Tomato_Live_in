const crypto = require('crypto');
const { redis } = require('./redis');
const config = require('./config');
const { publish } = require('./orders');

async function dispatchOne(orderId) {
  const offerId = `ofr_${crypto.randomUUID()}`;
  const [result, riderId] = await redis.dispatch(orderId, offerId, Date.now(), config.offerTimeoutMs,
    config.radiusM, config.riderStaleMs, config.retryMs, config.batching ? '1' : '0',
    config.batchSlackM, config.batchDropM);
  if (result === 'OFFERED') await publish(orderId, 'offer_sent');
  return { result, riderId, offerId };
}

async function tick() {
  const now = Date.now();
  const expired = await redis.zrangebyscore('q:offers', 0, now, 'LIMIT', 0, 500);
  for (const id of expired) await redis.expireOffer(id, Date.now());

  // Jobs stay queued until the script removes them, so a crash never loses one.
  // Oldest due first: longest-waiting orders get riders first under surge.
  const due = await redis.zrangebyscore('q:dispatch', 0, Date.now(), 'LIMIT', 0, 500);
  for (const id of due) await dispatchOne(id);

  const stale = await redis.zrangebyscore('riders:seen', 0, now - config.riderStaleMs, 'LIMIT', 0, 1000);
  if (stale.length) await redis.zrem('riders:geo', ...stale);
}

function startWorker() {
  let stopped = false;
  let timer;
  const loop = async () => {
    try { await tick(); } catch (e) { console.error('worker', e.message); }
    if (!stopped) timer = setTimeout(loop, config.workerTickMs);
  };
  loop();
  return () => { stopped = true; clearTimeout(timer); };
}
module.exports = { startWorker, tick, dispatchOne };
