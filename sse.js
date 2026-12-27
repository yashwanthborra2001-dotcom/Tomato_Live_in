const { sub } = require('./redis');
const clients = new Map(); // orderId -> Set<res>

sub.on('message', (channel, message) => {
  const id = channel.slice('events:'.length);
  const data = JSON.parse(message);
  for (const res of clients.get(id) || []) {
    res.write(`event: ${data.type}\ndata: ${message}\n\n`);
    if (['DELIVERED', 'CANCELLED'].includes(data.status)) res.end();
  }
});

async function subscribe(orderId, req, res, snapshot) {
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive', 'x-accel-buffering': 'no',
  });
  if (!clients.has(orderId)) clients.set(orderId, new Set());
  clients.get(orderId).add(res);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  res.on('close', () => {
    clearInterval(beat);
    const set = clients.get(orderId);
    set?.delete(res);
    if (set && !set.size) { clients.delete(orderId); sub.unsubscribe(`events:${orderId}`); }
  });
  await sub.subscribe(`events:${orderId}`);
  const snap = await snapshot(); // read after subscribing so no change is missed
  res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
  if (['DELIVERED', 'CANCELLED'].includes(snap.status)) res.end();
}
module.exports = { subscribe };
