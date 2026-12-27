// Redis runs each script atomically: nothing else executes between its reads and writes.
// That single property is what prevents double assignment and over-capacity, even with
// many app instances / workers. (Single Redis primary; not Redis Cluster.)

// ARGV: idemKey, bodyHash, orderId, createdAt, field, value, ...
const createOrder = `
local prev = redis.call('GET', ARGV[1])
if prev then
  local sep = string.find(prev, '|', 1, true)
  if string.sub(prev, 1, sep - 1) ~= ARGV[2] then return {'CONFLICT', ''} end
  return {'REPLAY', string.sub(prev, sep + 1)}
end
redis.call('SET', ARGV[1], ARGV[2] .. '|' .. ARGV[3], 'EX', 86400)
for i = 5, #ARGV, 2 do redis.call('HSET', 'order:' .. ARGV[3], ARGV[i], ARGV[i+1]) end
redis.call('ZADD', 'orders:all', ARGV[4], ARGV[3])
return {'CREATED', ARGV[3]}
`;

// ARGV: orderId, expectedStatus, newStatus, now
const transition = `
local key = 'order:' .. ARGV[1]
if redis.call('HGET', key, 'status') ~= ARGV[2] then return 'STALE' end
if ARGV[3] == 'ACCEPTED' and redis.call('HGET', key, 'paid') ~= '1' then return 'UNPAID' end
redis.call('HSET', key, 'status', ARGV[3], 'updatedAt', ARGV[4], 'at_' .. ARGV[3], ARGV[4])
if ARGV[3] == 'READY' then redis.call('ZADD', 'q:dispatch', ARGV[4], ARGV[1]) end
if ARGV[3] == 'DELIVERED' or ARGV[3] == 'CANCELLED' then
  local rider = redis.call('HGET', key, 'riderId')
  if rider and rider ~= '' then redis.call('SREM', 'rider:' .. rider .. ':orders', ARGV[1]) end
  local offer = redis.call('HGET', key, 'offerId')
  if offer and offer ~= '' then
    local ok = 'offer:' .. offer
    redis.call('SREM', 'rider:' .. redis.call('HGET', ok, 'riderId') .. ':offers', offer)
    redis.call('HSET', ok, 'status', 'cancelled')
    redis.call('ZREM', 'q:offers', offer)
    redis.call('HSET', key, 'offerId', '')
  end
  redis.call('ZREM', 'q:dispatch', ARGV[1])
  redis.call('DEL', key .. ':tried')
end
return 'OK'
`;

// Pick a rider AND reserve their capacity in one step.
// ARGV: orderId, offerId, now, ttlMs, radiusM, staleMs, retryMs, batching, slackM, dropM
const dispatch = `
local oid, now = ARGV[1], tonumber(ARGV[3])
local key = 'order:' .. oid
local o = redis.call('HMGET', key, 'status', 'riderId', 'offerId', 'pickupLat', 'pickupLng', 'restaurantId', 'dropLat', 'dropLng')
if o[1] ~= 'READY' or (o[2] and o[2] ~= '') or (o[3] and o[3] ~= '') then
  redis.call('ZREM', 'q:dispatch', oid)
  return {'DONE'}
end
local found = redis.call('GEOSEARCH', 'riders:geo', 'FROMLONLAT', o[5], o[4], 'BYRADIUS', ARGV[5], 'm', 'ASC', 'WITHDIST')

local function meters(a, b, c, d)
  local r = math.pi / 180
  local x = (d - b) * r * math.cos((a + c) / 2 * r)
  local y = (c - a) * r
  return math.sqrt(x * x + y * y) * 6371000
end

local nearest, nearestDist, batch
for _, item in ipairs(found) do
  local rid, dist = item[1], tonumber(item[2])
  if nearest and (ARGV[8] ~= '1' or dist > nearestDist + tonumber(ARGV[9])) then break end
  local seen = tonumber(redis.call('ZSCORE', 'riders:seen', rid) or '0')
  if now - seen < tonumber(ARGV[6]) and redis.call('SISMEMBER', key .. ':tried', rid) == 0 then
    local active = redis.call('SMEMBERS', 'rider:' .. rid .. ':orders')
    local load = #active + redis.call('SCARD', 'rider:' .. rid .. ':offers')
    local cap = tonumber(redis.call('HGET', 'actor:' .. rid, 'capacity') or '1')
    if load < cap then
      if not nearest then nearest, nearestDist = rid, dist end
      -- batching: rider already collecting from this restaurant for a nearby drop
      if ARGV[8] == '1' and not batch and #active > 0 then
        for _, other in ipairs(active) do
          local p = redis.call('HMGET', 'order:' .. other, 'status', 'restaurantId', 'dropLat', 'dropLng')
          if p[1] == 'READY' and p[2] == o[6] and meters(tonumber(o[7]), tonumber(o[8]), tonumber(p[3]), tonumber(p[4])) <= tonumber(ARGV[10]) then
            batch = rid
          end
        end
      end
    end
  end
end

local chosen = batch or nearest
if not chosen then
  -- nobody left: forget who was tried and retry shortly
  redis.call('DEL', key .. ':tried')
  redis.call('ZADD', 'q:dispatch', now + tonumber(ARGV[7]), oid)
  return {'NONE'}
end
local expires = now + tonumber(ARGV[4])
redis.call('HSET', 'offer:' .. ARGV[2], 'orderId', oid, 'riderId', chosen, 'status', 'pending', 'expiresAt', expires)
redis.call('EXPIRE', 'offer:' .. ARGV[2], 86400)
redis.call('SADD', 'rider:' .. chosen .. ':offers', ARGV[2])
redis.call('HSET', key, 'offerId', ARGV[2])
redis.call('ZADD', 'q:offers', expires, ARGV[2])
redis.call('ZREM', 'q:dispatch', oid)
return {'OFFERED', chosen}
`;

// ARGV: offerId, riderId, now
const accept = `
local ok = 'offer:' .. ARGV[1]
local f = redis.call('HMGET', ok, 'orderId', 'riderId', 'status', 'expiresAt')
if not f[1] or f[2] ~= ARGV[2] then return {'NOT_FOUND', ''} end
if f[3] == 'accepted' then return {'OK', f[1]} end
if f[3] ~= 'pending' or tonumber(ARGV[3]) >= tonumber(f[4]) then return {'EXPIRED', f[1]} end
local key = 'order:' .. f[1]
local o = redis.call('HMGET', key, 'status', 'offerId', 'riderId')
if o[1] ~= 'READY' or o[2] ~= ARGV[1] or (o[3] and o[3] ~= '') then return {'EXPIRED', f[1]} end
redis.call('HSET', ok, 'status', 'accepted')
redis.call('HSET', key, 'riderId', ARGV[2], 'offerId', '', 'updatedAt', ARGV[3], 'at_ASSIGNED', ARGV[3])
redis.call('SREM', 'rider:' .. ARGV[2] .. ':offers', ARGV[1])
redis.call('SADD', 'rider:' .. ARGV[2] .. ':orders', f[1])
redis.call('ZREM', 'q:offers', ARGV[1])
redis.call('DEL', key .. ':tried')
return {'OK', f[1]}
`;

// ARGV: offerId, now
const expireOffer = `
local ok = 'offer:' .. ARGV[1]
local f = redis.call('HMGET', ok, 'orderId', 'riderId', 'status', 'expiresAt')
if f[3] ~= 'pending' then redis.call('ZREM', 'q:offers', ARGV[1]) return 'NOOP' end
if tonumber(ARGV[2]) < tonumber(f[4]) then return 'EARLY' end
redis.call('HSET', ok, 'status', 'expired')
redis.call('SREM', 'rider:' .. f[2] .. ':offers', ARGV[1])
redis.call('ZREM', 'q:offers', ARGV[1])
redis.call('SADD', 'order:' .. f[1] .. ':tried', f[2])
redis.call('HSET', 'order:' .. f[1], 'offerId', '')
redis.call('ZADD', 'q:dispatch', ARGV[2], f[1])
return 'EXPIRED'
`;

// ARGV: eventId, orderId, amount, now
const pay = `
if redis.call('SISMEMBER', 'webhook:events', ARGV[1]) == 1 then return 'DUPLICATE' end
local key = 'order:' .. ARGV[2]
local f = redis.call('HMGET', key, 'status', 'total', 'paid')
if not f[1] then return 'NOT_FOUND' end
if tonumber(f[2]) ~= tonumber(ARGV[3]) then return 'AMOUNT_MISMATCH' end
redis.call('SADD', 'webhook:events', ARGV[1])
if f[3] == '1' then return 'DUPLICATE' end
redis.call('HSET', key, 'paid', '1', 'at_PAID', ARGV[4], 'updatedAt', ARGV[4])
if f[1] == 'CANCELLED' then redis.call('HSET', key, 'refundRequired', '1') end
return 'OK'
`;

module.exports = { createOrder, transition, dispatch, accept, expireOffer, pay };
