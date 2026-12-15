'use strict';
// @ts-check

const crypto = require('crypto');
const IORedis = require('ioredis');
const { getEnv } = require('./env');
const { logger } = require('../utils/logger');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/**
 * Build a mode-prefixed Redis key per ARCHITECTURE §6.1 (e.g. `demo:cache:overview`).
 * We avoid ioredis's global `keyPrefix` so one client pattern stays compatible with
 * BullMQ (which forbids `keyPrefix`) and `rate-limit-redis`.
 * @param {'demo' | 'live'} mode
 * @param {...(string | number)} parts
 * @returns {string}
 */
function modeKey(mode, ...parts) {
  return [mode, ...parts.map((p) => String(p))].join(':');
}

/**
 * Compute jittered exponential reconnect delay capped at 10 s (R-REL-02, R-REL-16).
 * @param {number} times
 * @param {number} [baseMs]
 * @param {number} [capMs]
 * @returns {number}
 */
function reconnectDelay(times, baseMs = 100, capMs = 10000) {
  const exp = Math.min(capMs, baseMs * 2 ** Math.min(times - 1, 10));
  return Math.max(50, Math.round(exp * (0.5 + Math.random())));
}

/**
 * Build ioredis options bound to the mode's isolated DB index (0=live, 1=demo, R-DATA-02).
 * @param {ReturnType<import('./env').parseEnv>} env
 * @param {{ forBullMq?: boolean, lazyConnect?: boolean }} [opts]
 * @returns {import('ioredis').RedisOptions}
 */
function buildRedisOptions(env, opts = {}) {
  const url = new URL(env.REDIS_URL);
  /** @type {import('ioredis').RedisOptions} */
  const cfg = {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    db: env.activeRedisDb,
    connectTimeout: 10000,
    enableReadyCheck: true,
    maxRetriesPerRequest: opts.forBullMq ? null : 3,
    lazyConnect: Boolean(opts.lazyConnect),
    retryStrategy: (times) => reconnectDelay(times),
  };
  if (url.username) cfg.username = decodeURIComponent(url.username);
  if (url.password) cfg.password = decodeURIComponent(url.password);
  if (url.protocol === 'rediss:') cfg.tls = { rejectUnauthorized: true };
  return cfg;
}

/**
 * Create a new dedicated ioredis client (e.g. for pub/sub or BullMQ workers).
 * Caller is responsible for closing it on shutdown (R-REL-06).
 * @param {ReturnType<import('./env').parseEnv>} [envOverride]
 * @param {{ forBullMq?: boolean, lazyConnect?: boolean, role?: string }} [opts]
 * @returns {import('ioredis').Redis}
 */
function createRedisClient(envOverride, opts = {}) {
  const env = envOverride || getEnv();
  const client = new IORedis(buildRedisOptions(env, opts));
  const role = opts.role || 'client';
  client.on('error', (err) => {
    logger.warn({ err: err.message, redisRole: role }, 'Redis client error');
  });
  client.on('reconnecting', (delay) => {
    logger.info({ delay, redisRole: role }, 'Redis client reconnecting');
  });
  return client;
}

/** @type {import('ioredis').Redis | null} */
let singleton = null;

/**
 * Return the process-wide shared ioredis client.
 * @param {ReturnType<import('./env').parseEnv>} [envOverride]
 * @returns {import('ioredis').Redis}
 */
function getRedis(envOverride) {
  if (singleton) return singleton;
  singleton = createRedisClient(envOverride, { role: 'default' });
  return singleton;
}

/**
 * Gracefully close a Redis client (quit with disconnect fallback).
 * @param {import('ioredis').Redis | null} client
 */
async function safeCloseRedis(client) {
  if (!client) return;
  try {
    await Promise.race([
      client.quit(),
      sleep(3000).then(() => {
        client.disconnect();
      }),
    ]);
  } catch (_err) {
    client.disconnect();
  }
}

async function closeRedis() {
  if (!singleton) return;
  const inst = singleton;
  singleton = null;
  await safeCloseRedis(inst);
}

/**
 * Return true when an ioredis client has lost its connection and is reconnecting/closed,
 * so read-through caches, rate limiters, and readiness checks fail fast instead of stalling
 * in the offline queue (R-REL-13, R-REL-14, R-TEST-10).
 * @param {any} client
 */
function isRedisDisconnected(client) {
  return Boolean(!client || client.status === 'reconnecting' || client.status === 'close' || client.status === 'end');
}

/**
 * Ping Redis and report latency + status (R-REL-13).
 * @param {import('ioredis').Redis} [client]
 */
async function pingRedis(client) {
  const c = client || getRedis();
  const start = Date.now();
  if (isRedisDisconnected(c)) {
    return {
      ok: false,
      latency_ms: 0,
      db: (c && c.options && c.options.db) ?? 0,
      error: `redis ${c ? c.status : 'unavailable'}`,
    };
  }
  try {
    let timer;
    const pong = await Promise.race([
      c.ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('redis ping timeout')), 2000);
        timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    return {
      ok: pong === 'PONG',
      latency_ms: Date.now() - start,
      db: c.options.db ?? 0,
    };
  } catch (err) {
    return {
      ok: false,
      latency_ms: Date.now() - start,
      db: c.options.db ?? 0,
      error: err instanceof Error ? err.message : 'redis ping failed',
    };
  }
}

/**
 * Read Redis memory usage (`INFO memory`) for platform Telemetry Buffer metric (R-OBS-05).
 * @param {import('ioredis').Redis} [client]
 */
async function getRedisMemory(client) {
  const c = client || getRedis();
  const raw = await c.info('memory');
  const parseField = (name) => {
    const m = raw.match(new RegExp(`^${name}:(\\d+)`, 'm'));
    return m ? Number(m[1]) : 0;
  };
  return {
    used_bytes: parseField('used_memory'),
    max_bytes: parseField('maxmemory'),
    total_system_bytes: parseField('total_system_memory'),
  };
}

/**
 * Stampede-protected JSON cache backed by Redis `SET ... NX EX` (SKILL P-12, ARCH §6.1).
 * Degrades gracefully by calling `loader()` directly if Redis is unavailable (R-REL-14).
 * @template T
 * @param {import('ioredis').Redis} redis
 * @param {string} key
 * @param {number} ttlSec
 * @param {() => Promise<T>} loader
 * @param {{ lockTtlSec?: number, maxWaitMs?: number, pollMs?: number }} [opts]
 * @returns {Promise<T>}
 */
async function cached(redis, key, ttlSec, loader, opts = {}) {
  if (isRedisDisconnected(redis)) {
    return loader();
  }
  const lockTtlSec = opts.lockTtlSec || 10;
  const maxWaitMs = opts.maxWaitMs || 1500;
  const pollMs = opts.pollMs || 25;

  let hit = null;
  try {
    hit = await redis.get(key);
  } catch (_err) {
    // Graceful degradation when Redis is down (R-REL-14)
    return loader();
  }
  if (hit !== null) {
    return JSON.parse(hit);
  }

  const lockKey = `${key}:lock`;
  const token = crypto.randomBytes(12).toString('hex');
  let gotLock = null;
  try {
    gotLock = await redis.set(lockKey, token, 'EX', lockTtlSec, 'NX');
  } catch (_err) {
    return loader();
  }

  if (!gotLock) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      try {
        const waited = await redis.get(key);
        if (waited !== null) return JSON.parse(waited);
      } catch (_err) {
        return loader();
      }
    }
  }

  try {
    const value = await loader();
    try {
      await redis.set(key, JSON.stringify(value), 'EX', ttlSec);
    } catch (_err) {
      // Ignore write error so caller still gets loaded data
    }
    return value;
  } finally {
    if (gotLock) {
      try {
        await redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
      } catch (_err) {
        // Lock will expire via EX TTL
      }
    }
  }
}

module.exports = {
  modeKey,
  reconnectDelay,
  buildRedisOptions,
  createRedisClient,
  getRedis,
  safeCloseRedis,
  closeRedis,
  isRedisDisconnected,
  pingRedis,
  getRedisMemory,
  cached,
};
