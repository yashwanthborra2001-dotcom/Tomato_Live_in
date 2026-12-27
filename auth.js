const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const config = require('./config');
const { redis } = require('./redis');
const { AppError, wrap } = require('./errors');

const sign = (id, role) => jwt.sign({ sub: id, role }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '24h' });

function auth(...roles) {
  return (req, _res, next) => {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7)
      : (req.path.endsWith('/track') ? req.query.token : null); // EventSource can't set headers
    if (!token) return next(new AppError(401, 'UNAUTHENTICATED', 'Missing bearer token'));
    try {
      req.user = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    } catch {
      return next(new AppError(401, 'UNAUTHENTICATED', 'Invalid or expired token'));
    }
    if (roles.length && !roles.includes(req.user.role)) {
      return next(new AppError(403, 'FORBIDDEN', 'Your role cannot do this'));
    }
    next();
  };
}

function rateLimit(name, max) {
  return wrap(async (req, res, next) => {
    const who = req.user?.sub || req.ip;
    const key = `rl:${name}:${who}:${Math.floor(Date.now() / 60000)}`;
    const [[, count]] = await redis.multi().incr(key).expire(key, 70).exec();
    if (count > max) {
      res.set('Retry-After', String(60 - Math.floor((Date.now() / 1000) % 60)));
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests');
    }
    next();
  });
}

const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) =>
  `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
const verify = (pw, stored) => {
  const expected = hash(pw, stored.split(':')[0]);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(stored));
};

module.exports = { sign, auth, rateLimit, hash, verify };
