'use strict';

const path = require('path');
const request = require('supertest');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const { getEnv } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createApp } = require('../../app');
const authService = require('../../src/services/auth');

describe('T-110 Overview API, 3s cache, snapshot report & global search', () => {
  let env;
  let sequelize;
  let models;
  let redis;
  let app;
  let adminToken;
  let userToken;
  const userIds = [];
  const tag = `t110_${Date.now()}`;

  beforeAll(async () => {
    env = { ...getEnv(), DATA_MODE: 'demo', RATE_LIMIT_LOGIN_MAX: 200 };
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env, { role: 'test-overview' });
    app = createApp({ env, models, redis });

    const hash = await authService.hashPassword('StrongT110!Pass2026');
    for (const role of ['admin', 'user']) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@noc.test`,
        display_name: `T110 ${role}`,
        password_hash: hash,
        role,
        is_active: true,
      });
      userIds.push(u.id);
      const r = await request(app).post('/api/auth/login').send({ email: u.email, password: 'StrongT110!Pass2026' });
      if (role === 'admin') adminToken = r.body.accessToken || r.body.access_token;
      else userToken = r.body.accessToken || r.body.access_token;
    }
  });

  afterAll(async () => {
    if (userIds.length) await models.User.destroy({ where: { id: userIds } });
    if (redis) await redis.quit();
    await closeSequelize();
  });

  it('returns consistent Overview payload matching /alerts/summary & /devices, with 3s Redis caching', async () => {
    const r1 = await request(app).get('/api/v1/overview?nocache=1').set('Authorization', `Bearer ${adminToken}`);
    expect(r1.status).toBe(200);
    expect(r1.headers['x-cache']).toBe('MISS');
    expect(r1.body.meta.data_mode).toBe('demo');
    expect(r1.body.platform.cpu_cores).toBeGreaterThanOrEqual(1);
    expect(r1.body.platform.redis_used_bytes).toBeGreaterThan(0);

    // Second request hits 3s Redis cache
    const r2 = await request(app).get('/api/v1/overview').set('Authorization', `Bearer ${adminToken}`);
    expect(r2.status).toBe(200);
    expect(r2.headers['x-cache']).toBe('HIT');

    // Alert counts MUST match PG-5 /api/v1/alerts/summary (I-02, R-DATA-09)
    const alertSum = await request(app).get('/api/v1/alerts/summary').set('Authorization', `Bearer ${adminToken}`);
    expect(alertSum.status).toBe(200);
    expect(r1.body.alerts.critical).toBe(alertSum.body.counts.critical);
    expect(r1.body.alerts.warning).toBe(alertSum.body.counts.warning);
    expect(r1.body.alerts.info).toBe(alertSum.body.counts.info);

    // Snapshot report (OV-29, RBAC export:read)
    const denySnap = await request(app).get('/api/v1/reports/snapshot').set('Authorization', `Bearer ${userToken}`);
    expect(denySnap.status).toBe(403);

    const okSnap = await request(app).get('/api/v1/reports/snapshot?download=0').set('Authorization', `Bearer ${adminToken}`);
    expect(okSnap.status).toBe(200);
    expect(okSnap.body.report_type).toBe('noc_global_operations_snapshot');

    // Global search (SH-3)
    const sr = await request(app).get('/api/v1/search?q=Core').set('Authorization', `Bearer ${userToken}`);
    expect(sr.status).toBe(200);
    expect(Array.isArray(sr.body.devices)).toBe(true);
    expect(Array.isArray(sr.body.metrics)).toBe(true);
  });
});
