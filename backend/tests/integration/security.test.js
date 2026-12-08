'use strict';

const express = require('express');
const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { createLogger, createHttpLogger } = require('../../src/utils/logger');
const {
  buildHelmet,
  buildCors,
  checkJsonDepth,
  makeLimiter,
  idempotency,
} = require('../../src/middleware/security');
const { errorHandler, notFoundHandler } = require('../../src/middleware/errorHandler');

describe('integration: HTTP security stack (T-012, R-SEC-12/13/15/25, D-08, D-18)', () => {
  let redis;
  let env;
  const prefixSuffix = `${Date.now()}`;

  beforeAll(async () => {
    resetEnvCache();
    env = getEnv();
    redis = createRedisClient(env, { role: 'test-security' });
    await redis.ping();
  });

  afterAll(async () => {
    const keys = await redis.keys(`demo:rl:test-${prefixSuffix}*`);
    const idemKeys = await redis.keys(`demo:idem:test-${prefixSuffix}*`);
    if (keys.length + idemKeys.length > 0) {
      await redis.del(...keys, ...idemKeys);
    }
    await safeCloseRedis(redis);
    resetEnvCache();
  });

  function makeApp(rateMax = 3) {
    const app = express();
    const log = createLogger({ level: 'silent', mode: 'demo', service: 'noc-api' });
    app.set('trust proxy', 1);
    app.use(createHttpLogger(log));
    app.use(buildHelmet());
    app.use(buildCors({ ...env, corsOriginList: ['https://localhost'] }));
    app.use(express.json({ limit: '256kb' }));
    app.use(checkJsonDepth(6));

    const lim = makeLimiter(redis, 'demo', {
      name: `test-${prefixSuffix}`,
      windowMs: 60_000,
      limit: rateMax,
    });

    let counter = 0;
    app.get('/ok', lim, (_req, res) => res.json({ ok: true }));
    app.post('/echo', (req, res) => res.json({ keys: Object.keys(req.body || {}) }));
    app.post('/idem', idempotency(redis, 'demo', { scope: `test-${prefixSuffix}` }), (_req, res) => {
      counter += 1;
      res.status(201).json({ created: counter });
    });
    app.get('/boom', () => {
      throw new Error('SENSITIVE_INTERNAL_SQL_STATE_PASSWORD_LEAK');
    });
    app.use(notFoundHandler);
    app.use(errorHandler);
    return app;
  }

  it('sets Helmet headers, X-Request-Id, and strict CORS allowlist (no wildcard)', async () => {
    const app = makeApp(50);
    const allowed = await request(app).get('/ok').set('Origin', 'https://localhost');
    expect(allowed.status).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://localhost');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    expect(allowed.headers['x-content-type-options']).toBe('nosniff');
    expect(allowed.headers['x-frame-options']).toBe('DENY');
    expect(allowed.headers['strict-transport-security']).toContain('max-age=31536000');
    expect(allowed.headers['content-security-policy']).toContain("default-src 'self'");
    expect(allowed.headers['x-request-id']).toBeTruthy();

    const denied = await request(app).get('/ok').set('Origin', 'https://evil.example');
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('CORS_FORBIDDEN');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('enforces 256kb body size, malformed JSON, and depth limits', async () => {
    const app = makeApp(50);
    const big = { data: 'a'.repeat(300 * 1024) };
    const rBig = await request(app).post('/echo').send(big);
    expect(rBig.status).toBe(413);
    expect(rBig.body.code).toBe('PAYLOAD_TOO_LARGE');

    const rBad = await request(app)
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{"broken": ');
    expect(rBad.status).toBe(400);
    expect(rBad.body.code).toBe('INVALID_JSON');

    let deep = { leaf: 1 };
    for (let i = 0; i < 10; i += 1) deep = { nested: deep };
    const rDeep = await request(app).post('/echo').send(deep);
    expect(rDeep.status).toBe(400);
    expect(rDeep.body.code).toBe('VALIDATION_ERROR');
  });

  it('returns generic 500 JSON without stack or raw internal error message (D-18)', async () => {
    const app = makeApp(50);
    const res = await request(app).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    expect(JSON.stringify(res.body)).not.toContain('SENSITIVE_INTERNAL');
    expect(res.body.stack).toBeUndefined();
  });

  it('returns 429 from Redis-backed rate limiter and survives app re-creation', async () => {
    const app1 = express();
    app1.use(
      makeLimiter(redis, 'demo', {
        name: `test-${prefixSuffix}-rl`,
        windowMs: 60_000,
        limit: 3,
      })
    );
    app1.get('/r', (_req, res) => res.json({ ok: true }));

    expect((await request(app1).get('/r')).status).toBe(200);
    expect((await request(app1).get('/r')).status).toBe(200);

    // Simulate API restart: brand-new app & limiter backed by same Redis prefix
    const app2 = express();
    app2.use(
      makeLimiter(redis, 'demo', {
        name: `test-${prefixSuffix}-rl`,
        windowMs: 60_000,
        limit: 3,
      })
    );
    app2.get('/r', (_req, res) => res.json({ ok: true }));

    expect((await request(app2).get('/r')).status).toBe(200);
    const blocked = await request(app2).get('/r');
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(blocked.headers.ratelimit).toBeTruthy();
  });

  it('replays cached responses for duplicate Idempotency-Key headers (R-API-03)', async () => {
    const app = makeApp(50);
    const key = `idem-key-${prefixSuffix}`;
    const first = await request(app).post('/idem').set('Idempotency-Key', key);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ created: 1 });

    const second = await request(app).post('/idem').set('Idempotency-Key', key);
    expect(second.status).toBe(201);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(second.body).toEqual({ created: 1 });

    const bad = await request(app).post('/idem').set('Idempotency-Key', 'x');
    expect(bad.status).toBe(400);
  });
});
