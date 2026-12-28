'use strict';

const { getRedis } = require('../config/redisClient');

const memBuckets = new Map();

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memBuckets.entries()) {
    if (entry.resetAt <= now) {
      memBuckets.delete(key);
    }
  }
}, 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

const hitMemoryBucket = (key, windowMs) => {
  const now = Date.now();
  let entry = memBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 1, resetAt: now + windowMs };
    memBuckets.set(key, entry);
    return entry;
  }
  entry.count += 1;
  return entry;
};

const hitRedisBucket = async (client, key, windowMs) => {
  const count = await client.incr(key);
  if (count === 1) {
    if (typeof client.pExpire === 'function') {
      await client.pExpire(key, windowMs);
    } else if (typeof client.expire === 'function') {
      await client.expire(key, Math.ceil(windowMs / 1000));
    }
  }
  let ttlMs = typeof client.pTTL === 'function' ? await client.pTTL(key) : windowMs;
  if (ttlMs < 0) ttlMs = windowMs;
  return { count, resetAt: Date.now() + ttlMs };
};

const defaultIpKey = (req) =>
  String(req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
    .split(',')[0]
    .trim();

const createRateLimiter = ({
  prefix = 'rl:devweb',
  windowMs = 15 * 60 * 1000,
  max = 100,
  message = 'Too many requests, please try again later.',
  keyGenerator = defaultIpKey,
  skip = null,
} = {}) => {
  return async (req, res, next) => {
    try {
      if (process.env.DISABLE_RATE_LIMIT === 'true') return next();
      if (typeof skip === 'function' && skip(req)) return next();

      const fullKey = `${prefix}:${String(keyGenerator(req) || defaultIpKey(req))}`;

      let result;
      if (process.env.NODE_ENV === 'test' || !process.env.REDIS_URL) {
        result = hitMemoryBucket(fullKey, windowMs);
      } else {
        try {
          const client = await getRedisClientSafely();
          result = client && typeof client.incr === 'function'
            ? await hitRedisBucket(client, fullKey, windowMs)
            : hitMemoryBucket(fullKey, windowMs);
        } catch (_) {
          result = hitMemoryBucket(fullKey, windowMs);
        }
      }

      const remaining = Math.max(0, max - result.count);
      const resetSeconds = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));

      res.setHeader('RateLimit-Limit', String(max));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader('RateLimit-Reset', String(resetSeconds));

      if (result.count > max) {
        res.setHeader('Retry-After', String(resetSeconds));
        return res.status(429).json({
          success: false,
          error: 'RATE_LIMIT_EXCEEDED',
          message,
          retryAfter: resetSeconds,
        });
      }

      return next();
    } catch (_) {
      return next();
    }
  };
};

async function getRedisClientSafely() {
  try {
    return await getRedis();
  } catch (_) {
    return null;
  }
}

const getEmailOrIp = (req) => {
  const ip = defaultIpKey(req);
  const email = (req.body?.email || req.body?.username || '').toString().trim().toLowerCase();
  return email ? `${ip}:${email}` : ip;
};

const devAuthLimiter = createRateLimiter({
  prefix: 'rl:devweb:auth',
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.DEV_AUTH_RATE_LIMIT_MAX || '15', 10),
  message: 'Too many authentication attempts. Please wait a few minutes and try again.',
  keyGenerator: getEmailOrIp,
});

const devOtpLimiter = createRateLimiter({
  prefix: 'rl:devweb:otp',
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.DEV_OTP_RATE_LIMIT_MAX || '6', 10),
  message: 'Too many verification or password reset requests. Please try again later.',
  keyGenerator: getEmailOrIp,
});

const devApiLimiter = createRateLimiter({
  prefix: 'rl:devweb:api',
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.DEV_API_RATE_LIMIT_MAX || '300', 10),
  message: 'Too many API requests. Please slow down.',
  keyGenerator: (req) => (req.user?.userId ? `dev:${req.user.userId}` : defaultIpKey(req)),
  skip: (req) => req.path === '/health' || req.originalUrl.startsWith('/api/razorpay/webhook'),
});

module.exports = {
  createRateLimiter,
  devAuthLimiter,
  devOtpLimiter,
  devApiLimiter,
  _memBuckets: memBuckets,
};
