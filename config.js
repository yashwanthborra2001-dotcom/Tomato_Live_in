const n = (k, d) => Number(process.env[k] ?? d);

module.exports = {
  port: n('PORT', 3000),
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-me',
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalEnabled: process.env.EVAL_ENABLED === 'true',
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  offerTimeoutMs: n('OFFER_TIMEOUT_MS', 30000),
  riderStaleMs: n('RIDER_STALE_MS', 60000),
  radiusM: n('DISPATCH_RADIUS_M', 5000),
  retryMs: n('DISPATCH_RETRY_MS', 2000),
  workerTickMs: n('WORKER_TICK_MS', 200),
  runWorker: process.env.WORKER !== 'false',
  batching: process.env.BATCHING !== 'false',
  batchSlackM: n('BATCH_SLACK_M', 500),
  batchDropM: n('BATCH_DROP_M', 2000),
  rateLimit: {
    orders: n('RATE_ORDERS_PER_MIN', 600),
    auth: n('RATE_AUTH_PER_MIN', 60),
    support: n('RATE_SUPPORT_PER_MIN', 30),
  },
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  supportModel: process.env.SUPPORT_MODEL || 'claude-haiku-5-5',
};
