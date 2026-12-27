const Redis = require('ioredis');
const config = require('./config');
const lua = require('./lua');

const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
const sub = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
redis.on('error', (e) => console.error('redis', e.message));
sub.on('error', (e) => console.error('redis-sub', e.message));

for (const [name, script] of Object.entries(lua)) {
  redis.defineCommand(name, { numberOfKeys: 0, lua: script });
}
module.exports = { redis, sub };
