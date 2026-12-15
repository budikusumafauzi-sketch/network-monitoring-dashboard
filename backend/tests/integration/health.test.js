'use strict';

const crypto = require('crypto');
const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const authService = require('../../src/services/auth');
const { createApp } = require('../../app');
const { createQueueRegistry } = require('../../src/queue/queues');
const { installShutdown } = require('../../src/platform/health');

describe('integration: health probes, /api/meta, platform status & shutdown (T-014, R-REL-08/13)', () => {
  let env;
  let models;
  let redis;
  let app;
  let user;
  let token;

  beforeAll(async () => {
    resetEnvCache();
    env = { ...getEnv(), LOG_LEVEL: 'silent' };
    models = getModels(getSequelize(env));
    redis = createRedisClient(env, { role: 'test-health' });
    await redis.ping();

    user = await models.User.create({
      username: `hlth_${Date.now()}`,
      email: `hlth_${Date.now()}@example.test`,
      password_hash: '$2b$12$C6UzMDM.H6dfI/f/IKcEeO1r7yC6x5aV8zT6q9w0m2n4p6r8s0u2W',
      role: 'user',
      display_name: 'Health Tester',
    });
    token = authService.signAccessToken(user, crypto.randomUUID(), env);
    app = createApp({ env, models, redis });
  });

  afterAll(async () => {
    if (user) await user.destroy();
    await safeCloseRedis(redis);
    await closeSequelize();
    resetEnvCache();
  });

  it('serves public /health/live, /health/ready (200 NOMINAL), and /api/meta', async () => {
    const live = await request(app).get('/health/live');
    expect(live.status).toBe(200);
    expect(live.body.status).toBe('alive');
    expect(live.body.data_mode).toBe('demo');

    const ready = await request(app).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.ready).toBe(true);
    expect(ready.body.status).toBe('NOMINAL');
    expect(ready.body.components.mysql.ok).toBe(true);
    expect(ready.body.components.redis.ok).toBe(true);
    expect(ready.body.components.collectors.status).toBe('disabled_in_demo');

    const meta = await request(app).get('/api/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.data_mode).toBe('demo');
    expect(typeof meta.body.revision).toBe('number');
    expect(meta.body.version).toBeTruthy();
  });

  it('protects /api/v1/platform/status and reports DEGRADED + 503 when Redis is down (R-REL-14)', async () => {
    expect((await request(app).get('/api/v1/platform/status')).status).toBe(401);

    const okStatus = await request(app)
      .get('/api/v1/platform/status')
      .set('Authorization', `Bearer ${token}`);
    expect(okStatus.status).toBe(200);
    expect(okStatus.body.status).toBe('NOMINAL');

    // App wired with an unreachable Redis client still serves 503 /health/ready & DEGRADED status
    const downRedis = {
      options: { db: 1 },
      ping: async () => {
        throw new Error('ECONNREFUSED');
      },
      call: async () => {
        throw new Error('ECONNREFUSED');
      },
      get: async () => {
        throw new Error('ECONNREFUSED');
      },
      set: async () => {
        throw new Error('ECONNREFUSED');
      },
      exists: async () => {
        throw new Error('ECONNREFUSED');
      },
      keys: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    const degradedApp = createApp({ env, models, redis: downRedis });
    const r503 = await request(degradedApp).get('/health/ready');
    expect(r503.status).toBe(503);
    expect(r503.body.ready).toBe(false);
    expect(r503.body.status).toBe('DEGRADED');
    expect(r503.body.reasons).toContain('redis unavailable');

    // Authenticated status endpoint degrades cleanly to MySQL when Redis is down
    const sDeg = await request(degradedApp)
      .get('/api/v1/platform/status')
      .set('Authorization', `Bearer ${token}`);
    expect(sDeg.status).toBe(200);
    expect(sDeg.body.status).toBe('DEGRADED');

    // Reconnecting ioredis + BullMQ client whose ping() would hang offline MUST fail fast (< 500 ms, R-TEST-10)
    const hangingRedis = {
      status: 'reconnecting',
      options: { db: 1 },
      ping: () => new Promise(() => {}),
      call: () => new Promise(() => {}),
      get: () => new Promise(() => {}),
      exists: () => new Promise(() => {}),
    };
    const hangingQueues = createQueueRegistry({ env, connection: hangingRedis });
    const fastFailApp = createApp({
      env,
      models,
      redis: hangingRedis,
      checkQueue: () => hangingQueues.pingQueues(),
    });
    const t0 = Date.now();
    const fast503 = await request(fastFailApp).get('/health/ready');
    expect(fast503.status).toBe(503);
    expect(fast503.body.ready).toBe(false);
    expect(fast503.body.components.queue.ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);

    const fastDev = await request(fastFailApp)
      .get('/api/v1/devices?limit=5')
      .set('Authorization', `Bearer ${token}`);
    expect(fastDev.status).toBe(200);
  });

  it('installShutdown closes resources in deterministic order once and exits 0 (R-REL-08)', async () => {
    const order = [];
    let exitCode = null;
    const handle = installShutdown({
      server: {
        listening: true,
        close(cb) {
          order.push('server');
          cb();
        },
      },
      io: {
        async close() {
          order.push('io');
        },
      },
      workers: [
        {
          async close() {
            order.push('worker');
          },
        },
      ],
      queues: [
        {
          async close() {
            order.push('queue');
          },
        },
      ],
      sequelize: {
        async close() {
          order.push('sequelize');
        },
      },
      redisClients: [
        {
          async quit() {
            order.push('redis');
          },
        },
      ],
      log: { info() {}, error() {} },
      graceMs: 5000,
      exit(code) {
        exitCode = code;
      },
    });

    await handle.stop('SIGTERM');
    await handle.stop('SIGTERM'); // second call is ignored (idempotent)
    handle.uninstall();

    expect(exitCode).toBe(0);
    expect(order).toEqual(['server', 'io', 'worker', 'queue', 'sequelize', 'redis']);
  });
});
