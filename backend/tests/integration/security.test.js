'use strict';

const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createLogger, createHttpLogger } = require('../../src/utils/logger');
const {
  buildHelmet,
  buildCors,
  checkJsonDepth,
  makeLimiter,
  idempotency,
  getRateLimitDegradedStats,
  resetRateLimitDegradedStats,
  onRateLimitRedisDegraded,
} = require('../../src/middleware/security');
const { errorHandler, notFoundHandler } = require('../../src/middleware/errorHandler');
const authService = require('../../src/services/auth');
const { assertSafeWebhookUrl } = require('../../src/services/notifier');
const { csvCell } = require('../../src/utils/metrics');
const { createApp } = require('../../app');

describe('integration: HTTP security stack (T-012, R-SEC-12/13/15/25, D-08, D-18)', () => {
  let redis;
  let env;
  const prefixSuffix = `${Date.now()}`;

  beforeAll(async () => {
    resetEnvCache();
    env = getEnv();
    redis = createRedisClient(env, { role: 'test-security' });
    await redis.ping();
    const staleRl = await redis.keys(`${env.DATA_MODE}:rl:login:*`);
    if (staleRl.length > 0) await redis.del(...staleRl);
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

  it('T-fix-8: fails closed (503) on login/refresh/lockout/mutations & enforces MySQL session revocation while degrading read-only rate limits with log + metric when Redis is down', async () => {
    const testEnv = { ...env, LOG_LEVEL: 'warn', COOKIE_SECURE: false };
    const sequelize = getSequelize(testEnv);
    const models = getModels(sequelize);
    const pw = 'StrongRedisDown!2026#';
    const user = await models.User.create({
      username: `rdsec_${prefixSuffix}`,
      email: `rdsec_${prefixSuffix}@example.test`,
      password_hash: await authService.hashPassword(pw),
      role: 'admin',
      display_name: 'Redis Down Security Tester',
    });

    const logLines = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          try {
            logLines.push(JSON.parse(line));
          } catch (_e) {
            // ignore non-JSON
          }
        }
      }
    });
    const captureLog = createLogger({ level: 'warn', mode: 'demo', service: 'noc-api' }, logStream);

    const observedMetrics = [];
    const unsub = onRateLimitRedisDegraded((limiter, method) => {
      observedMetrics.push({ limiter, method });
    });
    resetRateLimitDegradedStats();

    try {
      // 1. Issue two real sessions while Redis is healthy; revoke session B via logout
      const healthyApp = createApp({ env: testEnv, models, redis, log: captureLog });
      const loginA = await request(healthyApp).post('/api/auth/login').send({ email: user.email, password: pw });
      expect(loginA.status).toBe(200);
      const tokenA = loginA.body.access_token;
      const cookieA = loginA.headers['set-cookie'];

      const loginB = await request(healthyApp).post('/api/auth/login').send({ email: user.email, password: pw });
      expect(loginB.status).toBe(200);
      const tokenB = loginB.body.access_token;
      const cookieB = loginB.headers['set-cookie'];

      const logoutB = await request(healthyApp)
        .post('/api/auth/logout')
        .set('Authorization', `Bearer ${tokenB}`)
        .set('Cookie', cookieB)
        .set('X-Requested-With', 'noc');
      expect(logoutB.status).toBe(200);

      // 2. Simulate disconnected Redis (status='reconnecting', all commands hanging/unavailable)
      const downRedis = {
        status: 'reconnecting',
        options: { db: 1 },
        ping: () => new Promise(() => {}),
        call: () => new Promise(() => {}),
        get: () => new Promise(() => {}),
        incr: () => new Promise(() => {}),
        expire: () => new Promise(() => {}),
        exists: () => new Promise(() => {}),
      };
      const downApp = createApp({ env: testEnv, models, redis: downRedis, log: captureLog });

      // 2a. Login MUST fail closed (503) — both HTTP and direct service/lockout calls (no bypass!)
      const loginDown = await request(downApp).post('/api/auth/login').send({ email: user.email, password: pw });
      expect(loginDown.status).toBe(503);
      expect(loginDown.body.code).toBe('SERVICE_UNAVAILABLE');
      await expect(
        authService.login({ models, redis: downRedis, env: testEnv }, { email: user.email, password: pw })
      ).rejects.toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
      await expect(authService.getLockoutCount(downRedis, testEnv, user.email)).rejects.toMatchObject({ status: 503 });
      await expect(authService.incrementLockout(downRedis, testEnv, user.email)).rejects.toMatchObject({ status: 503 });

      // 2b. Refresh MUST fail closed (503) — both HTTP and direct service call
      const refreshDown = await request(downApp)
        .post('/api/auth/refresh')
        .set('Cookie', cookieA)
        .set('X-Requested-With', 'noc');
      expect(refreshDown.status).toBe(503);
      expect(refreshDown.body.code).toBe('SERVICE_UNAVAILABLE');
      await expect(
        authService.rotateRefresh({ models, redis: downRedis, env: testEnv }, { presentedToken: 'dummy-token' })
      ).rejects.toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });

      // 2c. Revoked session B MUST return 401 via MySQL RefreshTokens fallback (zero revocation bypass!)
      const revokedRead = await request(downApp)
        .get('/api/v1/devices?limit=5')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(revokedRead.status).toBe(401);
      expect(revokedRead.body.code).toBe('UNAUTHORIZED');

      // 2d. Mutating endpoints & sensitive allowReadDegrade=false endpoints MUST fail closed (503)
      const mutPost = await request(downApp)
        .post('/api/v1/devices')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ name: 'Should-Fail', ip_address: '10.9.9.9', device_type: 'router' });
      expect(mutPost.status).toBe(503);
      expect(mutPost.body.code).toBe('SERVICE_UNAVAILABLE');

      const pollDown = await request(downApp)
        .post('/api/v1/monitoring/poll-now')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(pollDown.status).toBe(503);

      const exportDown = await request(downApp)
        .get('/api/v1/devices/export?format=json')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(exportDown.status).toBe(503);

      // 2e. Active session A safe READ request degrades to Nginx limits (200) + emits Pino warn log + increments metric
      const beforeCount = getRateLimitDegradedStats().total;
      const activeRead = await request(downApp)
        .get('/api/v1/devices?limit=5')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(activeRead.status).toBe(200);

      const afterStats = getRateLimitDegradedStats();
      expect(afterStats.total).toBeGreaterThan(beforeCount);
      expect(observedMetrics.some((m) => m.method === 'GET' && (m.limiter === 'global' || m.limiter === 'auth-user'))).toBe(true);

      const degradedLog = logLines.find(
        (entry) => entry.event === 'rate_limit_redis_degraded' && entry.fallback === 'nginx_edge_limits' && entry.method === 'GET'
      );
      expect(degradedLog).toBeTruthy();

      const failClosedLog = logLines.find((entry) => entry.event === 'rate_limit_redis_fail_closed');
      expect(failClosedLog).toBeTruthy();

      const readyDown = await request(downApp).get('/health/ready');
      expect(readyDown.status).toBe(503);
      expect(readyDown.body.components.redis.rate_limit_degraded_total).toBeGreaterThan(0);
    } finally {
      unsub();
      await models.RefreshToken.destroy({ where: { user_id: user.id } });
      await user.destroy();
      await closeSequelize();
    }
  });

  it('T-206 (R-TEST-09): audits 4-role RBAC matrix, JWT attack vectors, SSRF blocklist, SQLi/CSV injection, and Nginx security headers', async () => {
    const testEnv = { ...env, LOG_LEVEL: 'error', COOKIE_SECURE: false };
    const sequelize = getSequelize(testEnv);
    const models = getModels(sequelize);
    const app = createApp({ env: testEnv, models, redis });

    try {
      const roles = ['admin', 'operator', 'triage', 'user'];
      /** @type {Record<string, string>} */
      const tokens = {};
      for (const r of roles) {
        const u = await models.User.findOne({ where: { role: r, is_active: true }, raw: true });
        expect(u, `missing seeded role ${r}`).toBeTruthy();
        tokens[r] = authService.signAccessToken(u, `t206-${r}-${prefixSuffix}`, testEnv);
      }

      // 1. Complete 4-role RBAC spot check + unauthenticated 401
      expect((await request(app).get('/api/v1/devices')).status).toBe(401);
      expect((await request(app).get('/api/v1/users')).status).toBe(401);

      expect((await request(app).get('/api/v1/settings/audit').set('Authorization', `Bearer ${tokens.admin}`)).status).toBe(200);
      for (const r of ['operator', 'triage', 'user']) {
        expect((await request(app).get('/api/v1/settings/audit').set('Authorization', `Bearer ${tokens[r]}`)).status).toBe(403);
        expect(
          (await request(app).post('/api/v1/users').set('Authorization', `Bearer ${tokens[r]}`).send({ username: 'x', email: 'x@y.z', display_name: 'X', password: 'StrongPassword!123' })).status
        ).toBe(403);
        expect(
          (await request(app).put('/api/v1/settings').set('Authorization', `Bearer ${tokens[r]}`).send({ 'general.theme': 'dark' })).status
        ).toBe(403);
        expect(
          (await request(app).post('/api/v1/devices').set('Authorization', `Bearer ${tokens[r]}`).send({ name: 'x', ip_address: '10.1.2.3' })).status
        ).toBe(403);
      }

      expect((await request(app).post('/api/v1/monitoring/poll-now').set('Authorization', `Bearer ${tokens.user}`)).status).toBe(403);
      expect((await request(app).get('/api/v1/logs/export?format=csv').set('Authorization', `Bearer ${tokens.user}`)).status).toBe(403);
      expect((await request(app).post('/api/v1/alerts/ack-warnings').set('Authorization', `Bearer ${tokens.user}`)).status).toBe(403);
      expect((await request(app).post('/api/v1/alerts/4019/resolve').set('Authorization', `Bearer ${tokens.triage}`).send({})).status).toBe(403);
      expect((await request(app).post('/api/v1/alerts/4019/assign').set('Authorization', `Bearer ${tokens.triage}`).send({ user_id: 1 })).status).toBe(403);
      for (const r of roles) {
        expect((await request(app).get('/api/v1/devices?limit=5').set('Authorization', `Bearer ${tokens[r]}`)).status).toBe(200);
      }

      // 2. JWT attack vectors (alg:none, wrong secret, wrong iss, wrong aud, expired, malformed) -> all 401
      const algNoneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const algNoneBody = Buffer.from(
        JSON.stringify({ sub: '1', sid: 'forged', iss: testEnv.JWT_ISSUER, aud: testEnv.JWT_AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600 })
      ).toString('base64url');
      const badTokens = [
        `${algNoneHeader}.${algNoneBody}.`,
        jwt.sign({ sid: 'x' }, 'completely-wrong-secret-0123456789abcdef', { algorithm: 'HS256', subject: '1', issuer: testEnv.JWT_ISSUER, audience: testEnv.JWT_AUDIENCE }),
        jwt.sign({ sid: 'x' }, testEnv.JWT_SECRET, { algorithm: 'HS256', subject: '1', issuer: 'evil-issuer', audience: testEnv.JWT_AUDIENCE }),
        jwt.sign({ sid: 'x' }, testEnv.JWT_SECRET, { algorithm: 'HS256', subject: '1', issuer: testEnv.JWT_ISSUER, audience: 'evil-aud' }),
        jwt.sign({ sid: 'x' }, testEnv.JWT_SECRET, { algorithm: 'HS256', subject: '1', issuer: testEnv.JWT_ISSUER, audience: testEnv.JWT_AUDIENCE, expiresIn: -10 }),
        'not.a.jwt',
      ];
      for (const bad of badTokens) {
        const r = await request(app).get('/api/v1/devices?limit=1').set('Authorization', `Bearer ${bad}`);
        expect(r.status).toBe(401);
      }

      // 3. SSRF blocklist audit (R-SEC-17: http, loopback, RFC1918, cloud IMDS, IPv6 loopback, non-allowlisted)
      const ssrfTargets = [
        'http://hooks.example.com/webhook',
        'https://127.0.0.1/admin',
        'https://localhost/secret',
        'https://169.254.169.254/latest/meta-data/',
        'https://10.0.0.1/internal',
        'https://172.16.0.5/internal',
        'https://192.168.1.1/router',
        'https://[::1]/loopback',
        'https://0.0.0.0/zero',
        'https://unlisted.attacker.invalid/hook',
      ];
      for (const badUrl of ssrfTargets) {
        await expect(
          assertSafeWebhookUrl(badUrl, { allowedHosts: ['hooks.example.com'] })
        ).rejects.toThrow();
      }

      // 4. SQLi & sort-allowlist injection audit across filter/search/sort endpoints (R-SEC-10)
      const sqli = "' OR 1=1; DROP TABLE Devices; --";
      for (const url of [
        `/api/v1/devices?q=${encodeURIComponent(sqli)}`,
        `/api/v1/logs?q=${encodeURIComponent(sqli)}`,
        `/api/v1/alerts?q=${encodeURIComponent(sqli)}`,
        `/api/v1/search?q=${encodeURIComponent(sqli)}`,
      ]) {
        const res = await request(app).get(url).set('Authorization', `Bearer ${tokens.admin}`);
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toMatch(/SQL syntax|SequelizeDatabaseError/i);
      }
      const badSort = await request(app)
        .get(`/api/v1/devices?sort=${encodeURIComponent('name; DROP TABLE Users')}`)
        .set('Authorization', `Bearer ${tokens.admin}`);
      expect(badSort.status).toBe(400);
      expect(await models.Device.count()).toBeGreaterThan(0);

      // 5. CSV formula injection neutralization (R-SEC-10)
      for (const danger of ['=CMD|" /C calc"!A0', '+1+1', '-2+3', '@SUM(A1:A5)']) {
        const safe = csvCell(danger);
        expect(safe.startsWith("'") || safe.startsWith("\"'")).toBe(true);
      }

      // 6. Nginx hardened security headers present (R-SEC-13)
      const nginxConf = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'infra', 'nginx', 'nginx.conf'), 'utf8');
      expect(nginxConf).toContain('Strict-Transport-Security');
      expect(nginxConf).toContain('Content-Security-Policy');
      expect(nginxConf).not.toContain('unsafe-eval');
      expect(nginxConf).toContain('X-Content-Type-Options "nosniff"');
      expect(nginxConf).toContain('X-Frame-Options "DENY"');
      expect(nginxConf).toContain('Referrer-Policy "strict-origin-when-cross-origin"');
      expect(nginxConf).toContain('Permissions-Policy');
      expect(nginxConf).toContain('location = /metrics');
    } finally {
      await closeSequelize();
    }
  });
});
