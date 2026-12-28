'use strict';

const { createClient } = require('redis');

const memBuckets = new Map();
let redisClient = null;
let redisReady = false;
let redisAttempted = false;

const getRedisClient = async () => {
  if (process.env.NODE_ENV === 'test' || !process.env.REDIS_URL) {
    return null;
  }
  if (redisReady && redisClient) return redisClient;
  if (redisAttempted && !redisReady) return null;

  redisAttempted = true;
  try {
    redisClient = createClient({ url: process.env.REDIS_URL });
    redisClient.on('error', (err) => {
      redisReady = false;
      console.warn('RateLimiter Redis warning:', err.message);
    });
    redisClient.on('ready', () => {
      redisReady = true;
    });
    await redisClient.connect();
    redisReady = true;
    return redisClient;
  } catch (err) {
    redisReady = false;
    console.warn('RateLimiter using in-memory fallback:', err.message);
    return null;
  }
};

// Periodic cleanup of expired in-memory rate limit buckets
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
    await client.pExpire(key, windowMs);
  }
  let ttlMs = await client.pTTL(key);
  if (ttlMs < 0) {
    await client.pExpire(key, windowMs);
    ttlMs = windowMs;
  }
  return { count, resetAt: Date.now() + ttlMs };
};

const defaultIpKey = (req) =>
  String(req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
    .split(',')[0]
    .trim();

/**
 * Create a tiered rate-limiting middleware backed by Redis with automatic in-memory fallback.
 */
const createRateLimiter = ({
  prefix = 'rl:cpanel',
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

      const rawKey = String(keyGenerator(req) || defaultIpKey(req));
      const fullKey = `${prefix}:${rawKey}`;

      let result;
      const client = await getRedisClient();
      if (client) {
        try {
          result = await hitRedisBucket(client, fullKey, windowMs);
        } catch (_) {
          result = hitMemoryBucket(fullKey, windowMs);
        }
      } else {
        result = hitMemoryBucket(fullKey, windowMs);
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
    } catch (err) {
      // Fail open on unexpected limiter error so auth traffic is never blocked
      return next();
    }
  };
};

const getEmailOrIp = (req) => {
  const ip = defaultIpKey(req);
  const email = (req.body?.email || req.body?.primary_email || req.body?.username || '').toString().trim().toLowerCase();
  return email ? `${ip}:${email}` : ip;
};

// Strict limiter for browser sign-in & 2FA challenge verification (15 attempts / 15m per IP+identifier)
const authStrictLimiter = createRateLimiter({
  prefix: 'rl:cpanel:auth',
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.AUTH_RATE_LIMIT_MAX || '15', 10),
  message: 'Too many sign-in or verification attempts. Please wait a few minutes and try again.',
  keyGenerator: getEmailOrIp,
});

// Strict limiter for OTP, password reset, and recovery email endpoints (6 attempts / 15m)
const otpLimiter = createRateLimiter({
  prefix: 'rl:cpanel:otp',
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.OTP_RATE_LIMIT_MAX || '6', 10),
  message: 'Too many verification or recovery requests. Please wait before requesting another code.',
  keyGenerator: (req) => {
    const apiKey = req.params?.apiKey ? `${req.params.apiKey}:` : '';
    return `${apiKey}${getEmailOrIp(req)}`;
  },
});

// Public SDK limiter keyed by (apiKey + end-user email/IP) so developer backends are not throttled as one IP
const publicSdkLimiter = createRateLimiter({
  prefix: 'rl:cpanel:sdk',
  windowMs: 60 * 1000,
  max: parseInt(process.env.SDK_RATE_LIMIT_MAX_PER_MIN || '300', 10),
  message: 'API rate limit exceeded for this application/client.',
  keyGenerator: (req) => `${req.params?.apiKey || 'global'}:${getEmailOrIp(req)}`,
});

// General CPanel developer dashboard API limiter (300 requests / 15m per developer or IP)
const cpanelApiLimiter = createRateLimiter({
  prefix: 'rl:cpanel:dev',
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.CPANEL_API_RATE_LIMIT_MAX || '300', 10),
  message: 'Too many requests to CPanel API. Please slow down.',
  keyGenerator: (req) => (req.user?.developerId ? `dev:${req.user.developerId}` : defaultIpKey(req)),
  skip: (req) => req.path === '/health',
});

module.exports = {
  createRateLimiter,
  authStrictLimiter,
  otpLimiter,
  publicSdkLimiter,
  cpanelApiLimiter,
  _memBuckets: memBuckets,
};
