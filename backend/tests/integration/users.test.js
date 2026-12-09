'use strict';

const request = require('supertest');
const { getEnv } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { getRedis, closeRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { hashPassword } = require('../../src/services/auth');
const { createApp } = require('../../app');

describe('T-115 Users CRUD API, RBAC, password policy, perm cache eviction & last-admin guard', () => {
  let env;
  let sequelize;
  let redis;
  let models;
  let app;
  let adminToken;
  let createdIds = [];

  beforeAll(async () => {
    env = { ...getEnv(), DATA_MODE: 'demo', RATE_LIMIT_LOGIN_MAX: 300 };
    sequelize = getSequelize(env);
    redis = getRedis(env);
    models = getModels(sequelize);
    app = createApp({ env, models, redis });

    const suffix = Date.now();
    const adminPass = 'AdminStrong#2026!';
    const admin = await models.User.create({
      username: `u_adm_${suffix}`,
      email: `u_adm_${suffix}@noc.test`,
      password_hash: await hashPassword(adminPass),
      role: 'admin',
      display_name: 'Test Admin',
      is_active: true,
    });
    createdIds.push(admin.id);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: admin.email, password: adminPass });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.access_token;
  });

  afterAll(async () => {
    if (createdIds.length > 0) {
      await models.User.destroy({ where: { id: createdIds } }).catch(() => {});
    }
    await closeRedis();
    await closeSequelize();
  });

  it('enforces R-SEC-06 password policy, strips password_hash, evicts Redis perm cache on role demotion, and blocks self-delete', async () => {
    const suffix = Date.now();

    // Weak password rejected with 400 WEAK_PASSWORD
    const weakRes = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: `weak_${suffix}`,
        email: `weak_${suffix}@noc.test`,
        display_name: 'Weak User',
        role: 'operator',
        password: 'short',
      });
    expect(weakRes.status).toBe(400);

    // Valid operator creation
    const opPass = 'OperStrong#2026!';
    const createRes = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: `op_${suffix}`,
        email: `op_${suffix}@noc.test`,
        display_name: 'New Operator',
        job_title: 'NOC Engineer',
        role: 'operator',
        password: opPass,
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.user.password_hash).toBeUndefined();
    const opId = createRes.body.user.id;
    createdIds.push(opId);

    // Login as operator -> warm Redis perm cache -> confirm 403 on users:write
    const opLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: `op_${suffix}@noc.test`, password: opPass });
    expect(opLogin.status).toBe(200);
    const opToken = opLogin.body.access_token;

    const listRes = await request(app)
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${opToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.items.every((u) => u.password_hash === undefined)).toBe(true);

    const forbidCreate = await request(app)
      .post('/api/v1/users')
      .set('Authorization', `Bearer ${opToken}`)
      .send({
        username: `x_${suffix}`,
        email: `x_${suffix}@noc.test`,
        display_name: 'Blocked',
        role: 'user',
        password: 'UserStrong#2026!',
      });
    expect(forbidCreate.status).toBe(403);

    // Demote operator -> user: perm cache must be evicted immediately so export:read is denied right away
    const demoteRes = await request(app)
      .patch(`/api/v1/users/${opId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: 'user' });
    expect(demoteRes.status).toBe(200);
    expect(demoteRes.body.user.role).toBe('user');

    const exportAfterDemote = await request(app)
      .get('/api/v1/logs/export?format=json')
      .set('Authorization', `Bearer ${opToken}`);
    expect(exportAfterDemote.status).toBe(403);

    // Self-delete blocked with 409
    const selfDel = await request(app)
      .delete(`/api/v1/users/${createdIds[0]}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(selfDel.status).toBe(409);

    // Delete demoted user succeeds and preserves inventory
    const delRes = await request(app)
      .delete(`/api/v1/users/${opId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);
    createdIds = createdIds.filter((id) => id !== opId);
  });
});
