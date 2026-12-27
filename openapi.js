const S = (type = 'string') => ({ type });
const obj = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required });
const point = obj({ lat: S('number'), lng: S('number') });

function op(tag, summary, { body, secured = true, headers = [], path = '' } = {}) {
  const params = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ in: 'path', name: m[1], required: true, schema: S() }));
  return {
    tags: [tag], summary,
    ...(secured ? { security: [{ bearer: [] }] } : {}),
    parameters: [...params, ...headers.map((name) => ({ in: 'header', name, required: true, schema: S() }))],
    ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
    responses: {
      200: { description: 'OK' },
      default: { description: 'Error', content: { 'application/json': { schema: obj({ error: obj({ code: S(), message: S() }) }) } } },
    },
  };
}

const routes = [
  ['post', '/api/auth/register', 'Auth', 'Register customer, restaurant (lat,lng) or rider', { secured: false, body: obj({ email: S(), password: S(), role: S(), lat: S('number'), lng: S('number') }, ['email', 'password', 'role']) }],
  ['post', '/api/auth/login', 'Auth', 'Login', { secured: false, body: obj({ email: S(), password: S() }) }],
  ['post', '/api/orders', 'Orders', 'Create order (customer)', { headers: ['Idempotency-Key'], body: obj({ restaurant_id: S(), items: { type: 'array', items: obj({ name: S(), qty: S('integer'), price: S('number') }) }, delivery: point }, ['restaurant_id']) }],
  ['get', '/api/orders/{id}', 'Orders', 'Get order'],
  ['post', '/api/orders/{id}/status', 'Orders', 'Change status', { body: obj({ status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] } }) }],
  ['get', '/api/orders/{id}/track', 'Orders', 'SSE stream (Bearer header or ?token=)'],
  ['post', '/api/riders/{id}/location', 'Riders', 'Location ping (every 5s)', { body: point }],
  ['get', '/api/riders/{id}/offers', 'Riders', 'Pending offers'],
  ['post', '/api/riders/{id}/offers/{offerId}/accept', 'Riders', 'Accept offer'],
  ['post', '/api/payments/webhook', 'Payments', 'Signed payment webhook', { secured: false, headers: ['X-Signature'], body: obj({ id: S(), type: S(), data: obj({ order_id: S(), amount: S('number') }) }) }],
  ['post', '/api/support/ask', 'Support', 'Ask about an order (customer)', { body: obj({ question: S(), order_id: S() }, ['question']) }],
  ['get', '/api/admin/delays', 'Ops', 'Delay classification (admin)'],
  ['post', '/api/eval/actors', 'Eval', 'Create test actors (EVAL_ENABLED=true)', { secured: false, body: obj({ riders: S('integer'), restaurants: S('integer'), customers: S('integer'), near: point, rider_capacity: S('integer') }) }],
];

const paths = {};
for (const [method, path, tag, summary, opts] of routes) {
  (paths[path] ||= {})[method] = op(tag, summary, { ...opts, path });
}
module.exports = {
  openapi: '3.0.3', info: { title: 'Tomato Live API', version: '1.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  paths,
};
