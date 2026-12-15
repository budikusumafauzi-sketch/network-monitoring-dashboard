'use strict';
// @ts-check

const cors = require('cors');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const { modeKey, isRedisDisconnected } = require('../config/redis');

/**
 * Helmet security headers tuned for the JSON/WebSocket API behind Nginx (R-SEC-13, R-API-08).
 */
function buildHelmet() {
  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        connectSrc: ["'self'", 'wss:'],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        fontSrc: ["'self'"],
        scriptSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
    },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    frameguard: { action: 'deny' },
  });
}

/**
 * Explicit origin allowlist CORS middleware; wildcard `*` is rejected by env.js (R-SEC-12).
 * @param {ReturnType<import('../config/env').parseEnv>} env
 */
function buildCors(env) {
  const allowed = new Set(env.corsOriginList);
  return cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (allowed.has(origin)) return callback(null, true);
      const err = Object.assign(new Error('Origin not allowed by CORS policy'), {
        status: 403,
        code: 'CORS_FORBIDDEN',
      });
      return callback(err);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'Idempotency-Key',
      'X-Request-Id',
    ],
    exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy'],
    maxAge: 600,
  });
}

/**
 * Per-request HTTP response timeout middleware (R-REL-01, R-REL-06).
 * @param {number} timeoutMs
 */
function requestTimeout(timeoutMs) {
  return (req, res, next) => {
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        res.status(504).json({
          success: false,
          code: 'REQUEST_TIMEOUT',
          message: 'Request timed out',
        });
      }
    }, timeoutMs);
    timer.unref();
    const clear = () => clearTimeout(timer);
    res.on('finish', clear);
    res.on('close', clear);
    next();
  };
}

/**
 * Compute nesting depth of a parsed JSON value, stopping early past `limit`.
 * @param {unknown} val
 * @param {number} limit
 * @param {number} [depth]
 * @returns {number}
 */
function jsonDepth(val, limit, depth = 0) {
  if (depth > limit || val === null || typeof val !== 'object') return depth;
  let max = depth;
  const children = Array.isArray(val) ? val : Object.values(val);
  for (const child of children) {
    const d = jsonDepth(child, limit, depth + 1);
    if (d > max) max = d;
    if (max > limit) return max;
  }
  return max;
}

/**
 * Reject excessively nested JSON request bodies (R-API-02).
 * @param {number} [maxDepth]
 */
function checkJsonDepth(maxDepth = 12) {
  return (req, _res, next) => {
    if (req.body && typeof req.body === 'object' && jsonDepth(req.body, maxDepth) > maxDepth) {
      return next(
        Object.assign(new Error(`JSON payload exceeds maximum nesting depth (${maxDepth})`), {
          status: 400,
          code: 'VALIDATION_ERROR',
          details: [{ path: '', message: `Maximum depth is ${maxDepth}` }],
        })
      );
    }
    return next();
  };
}

/**
 * Extract normalized IPv4/IPv6 client key using express-rate-limit's `ipKeyGenerator`.
 * @param {import('express').Request} req
 * @returns {string}
 */
function clientIpKey(req) {
  return ipKeyGenerator(req.ip || '127.0.0.1');
}

/**
 * Build a Redis-backed rate limiter with uniform 429 JSON error (SKILL P-13, R-SEC-15).
 * Passes through if Redis is temporarily unreachable so historical DB reads keep serving (R-REL-14).
 * @param {import('ioredis').Redis} redis
 * @param {'demo' | 'live'} mode
 * @param {{ name: string, windowMs: number, limit: number, keyGenerator?: (req: any) => string, skip?: (req: any) => boolean }} opts
 */
function makeLimiter(redis, mode, opts) {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    passOnStoreError: true,
    keyGenerator: opts.keyGenerator || ((req) => clientIpKey(req)),
    skip: opts.skip,
    store: new RedisStore({
      // @ts-ignore ioredis call signature matches RedisStore sendCommand
      sendCommand: (...args) => {
        if (isRedisDisconnected(redis)) {
          return Promise.reject(new Error('redis unavailable'));
        }
        return redis.call(...args);
      },
      prefix: `${mode}:rl:${opts.name}:`,
    }),
    handler: (_req, res) =>
      res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many requests',
      }),
  });
}

/**
 * Create the complete ARCH §8 layered rate-limiter suite.
 * @param {import('ioredis').Redis} redis
 * @param {ReturnType<import('../config/env').parseEnv>} env
 */
function createRateLimiters(redis, env) {
  const mode = env.DATA_MODE;
  const userOrIp = (req) => (req.user && req.user.id ? `u:${req.user.id}` : `ip:${clientIpKey(req)}`);

  return {
    global: makeLimiter(redis, mode, {
      name: 'global',
      windowMs: 60 * 1000,
      limit: env.RATE_LIMIT_GLOBAL_MAX,
      skip: (req) => req.path.startsWith('/health/'),
    }),
    authUser: makeLimiter(redis, mode, {
      name: 'auth-user',
      windowMs: 60 * 1000,
      limit: env.RATE_LIMIT_AUTH_USER_MAX,
      keyGenerator: userOrIp,
    }),
    login: makeLimiter(redis, mode, {
      name: 'login',
      windowMs: env.RATE_LIMIT_LOGIN_WINDOW_MIN * 60 * 1000,
      limit: env.RATE_LIMIT_LOGIN_MAX,
    }),
    refresh: makeLimiter(redis, mode, {
      name: 'refresh',
      windowMs: 60 * 1000,
      limit: env.RATE_LIMIT_REFRESH_MAX,
    }),
    pollNow: makeLimiter(redis, mode, {
      name: 'poll-now',
      windowMs: 60 * 1000,
      limit: env.RATE_LIMIT_POLL_MAX,
      keyGenerator: userOrIp,
    }),
    exportData: makeLimiter(redis, mode, {
      name: 'export',
      windowMs: 60 * 60 * 1000,
      limit: env.RATE_LIMIT_EXPORT_MAX,
      keyGenerator: userOrIp,
    }),
    search: makeLimiter(redis, mode, {
      name: 'search',
      windowMs: 60 * 1000,
      limit: env.RATE_LIMIT_SEARCH_MAX,
      keyGenerator: userOrIp,
    }),
    settingsWrite: makeLimiter(redis, mode, {
      name: 'settings',
      windowMs: 60 * 1000,
      limit: env.RATE_LIMIT_SETTINGS_MAX,
      keyGenerator: userOrIp,
    }),
  };
}

const IDEM_KEY_RE = /^[a-zA-Z0-9._:-]{8,128}$/;

/**
 * Redis-backed Idempotency-Key response replay for repeatable critical POST endpoints (R-API-03).
 * @param {import('ioredis').Redis} redis
 * @param {'demo' | 'live'} mode
 * @param {{ ttlSec?: number, scope?: string }} [opts]
 */
function idempotency(redis, mode, opts = {}) {
  const ttlSec = opts.ttlSec || 86400;
  const scope = opts.scope || 'post';

  return async (req, res, next) => {
    const rawKey = req.headers['idempotency-key'];
    const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
    if (!key) return next();

    if (!IDEM_KEY_RE.test(key)) {
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid Idempotency-Key header format',
        details: [{ path: 'Idempotency-Key', message: 'Must be 8-128 safe ASCII characters' }],
      });
    }

    const userPart = req.user && req.user.id ? String(req.user.id) : 'anon';
    const redisKey = modeKey(mode, 'idem', scope, userPart, key);

    if (isRedisDisconnected(redis)) {
      return next();
    }

    try {
      const cached = await redis.get(redisKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        res.setHeader('Idempotency-Replayed', 'true');
        return res.status(parsed.status).json(parsed.body);
      }
    } catch (_err) {
      return next();
    }

    const origJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        redis
          .set(redisKey, JSON.stringify({ status: res.statusCode, body }), 'EX', ttlSec)
          .catch(() => {});
      }
      return origJson(body);
    };
    return next();
  };
}

module.exports = {
  buildHelmet,
  buildCors,
  requestTimeout,
  checkJsonDepth,
  jsonDepth,
  clientIpKey,
  makeLimiter,
  createRateLimiters,
  idempotency,
};
