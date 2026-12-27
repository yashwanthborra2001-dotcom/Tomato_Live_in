# Tomato Live: order dispatch and live tracking

Node 22, Express, Redis. One deployable: API + dispatch worker + SSE gateway. API docs at `/docs`.

## Run
    docker compose up --build            # or: redis-server & npm ci && EVAL_ENABLED=true npm start
    npm test                             # needs local Redis; uses and FLUSHES db 15
    BASE_URL=http://localhost:3000 npm run simulate   # 200 orders, 100 moving riders

## Architecture
    HTTP API --> Redis (orders, GEO, queues) <-- dispatch worker (polls every 200ms)
    rider pings --> GEOADD --> pub/sub --> SSE --> customer

- `q:dispatch` (sorted set, score = due time): READY adds a job; HTTP requests never dispatch.
- `q:offers` (sorted set, score = expiry): offers time out after 30s.
- Jobs are removed only inside the script that handles them, so a worker crash loses nothing.

## Flow
PLACED -> (payment webhook) -> restaurant ACCEPTED -> READY -> worker offers -> rider accepts -> PICKED_UP -> DELIVERED

Cancel: customer while PLACED; restaurant while PLACED/ACCEPTED; admin any time before PICKED_UP.

## Realtime channel (SSE)
`GET /api/orders/:id/track` with `Authorization: Bearer` or `?token=`.
Events: `snapshot`, `payment`, `status`, `offer_sent`, `rider_assigned`, `location`. Data includes `status`, `rider_location`, `eta`. The stream closes on DELIVERED or CANCELLED.

## Walkthrough answers
**Double assignment.** Choosing a rider, checking capacity and reserving it happen in one Redis Lua script, which runs atomically. A pending offer counts toward capacity. An order can hold only one live offer. Accept is a second script that re-checks offer owner, status, expiry and order state. Safe with several workers or instances.

**Accept after timeout.** The accept script compares `now >= expiresAt`, so it returns 409 `OFFER_EXPIRED` even if the worker has not swept the offer yet. The sweep frees capacity, marks the rider as tried and requeues the order. If every nearby rider has been tried, the list resets and retries.

**Location writes.** One pipelined round trip per ping (GEOADD + ZADD), O(log N), latest position only. 100k riders at 5s = 20k pings/s; to go further, split GEO keys by city or zone, batch pings, and add app instances. Riders silent for 60s are filtered out of dispatch and swept from the index.

## Bonus
- **Batching:** a rider already collecting from the same restaurant, with a drop within 2 km, is preferred if at most 500 m farther than the nearest rider.
- **Rate limiting:** fixed window per user/IP on auth, orders and support; returns 429 with Retry-After.

## AI support
`POST /api/support/ask`. The server checks ownership, then Claude calls a no-argument `get_order_status` tool. Delay reasons are computed by rules (`GET /api/admin/delays` for ops). Without `ANTHROPIC_API_KEY`, or on any API error, a template built from the same data answers.

## Trade-offs and limits
- Redis is the only datastore, chosen for atomicity and speed. Use AOF persistence; production would archive orders to Postgres.
- Scripts build key names dynamically, so this targets a single Redis primary, not Redis Cluster.
- No menu service: item prices come from the client. A real system must price on the server.
- ETA is distance based (18 km/h, 1.3 road factor, 10 min prep), with no live traffic.
