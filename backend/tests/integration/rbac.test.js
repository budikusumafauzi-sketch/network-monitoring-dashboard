'use strict';

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { ROLES, PERMISSIONS, hasPermission, canJoinRoom } = require('../../src/config/permissions');
const { getModels } = require('../../src/models');
const authService = require('../../src/services/auth');
const { authenticate, authorize, invalidateUserPermCache } = require('../../src/middleware/auth');
const { errorHandler } = require('../../src/middleware/errorHandler');

describe('integration: RBAC permission matrix & auth middleware (T-011, D-05, D-07, R-SEC-02/03)', () => {
  let env;
  let models;
  let redis;
  let app;
  const tag = `rbac_${Date.now()}`;
  const usersByRole = {};
  const tokensByRole = {};

  // Representative endpoint table covering every permission in ARCHITECTURE §7
  const routeTable = [
    { method: 'get', path: '/api/v1/overview', perm: 'view' },
    { method: 'get', path: '/api/v1/devices', perm: 'view' },
    { method: 'post', path: '/api/v1/devices', perm: 'devices:write' },
    { method: 'delete', path: '/api/v1/devices/1', perm: 'devices:write' },
    { method: 'get', path: '/api/v1/topology', perm: 'view' },
    { method: 'post', path: '/api/v1/topology/links', perm: 'topology:write' },
    { method: 'get', path: '/api/v1/logs', perm: 'view' },
    { method: 'get', path: '/api/v1/logs/export', perm: 'export:read' },
    { method: 'get', path: '/api/v1/alerts', perm: 'view' },
    { method: 'post', path: '/api/v1/alerts/1/ack', perm: 'alerts:ack' },
    { method: 'post', path: '/api/v1/alerts/1/escalate', perm: 'alerts:escalate' },
    { method: 'post', path: '/api/v1/alerts/1/assign', perm: 'alerts:assign' },
    { method: 'post', path: '/api/v1/alerts/1/resolve', perm: 'alerts:resolve' },
    { method: 'post', path: '/api/v1/alerts/ack-warnings', perm: 'alerts:ack_warnings' },
    { method: 'get', path: '/api/v1/alert-rules', perm: 'alert_rules:read' },
    { method: 'put', path: '/api/v1/alert-rules/1', perm: 'alert_rules:write' },
    { method: 'post', path: '/api/v1/monitoring/poll-now', perm: 'monitoring:poll' },
    { method: 'get', path: '/api/v1/settings', perm: 'view' },
    { method: 'put', path: '/api/v1/settings', perm: 'settings:write' },
    { method: 'get', path: '/api/v1/settings/audit', perm: 'audit:read' },
    { method: 'post', path: '/api/v1/subnets', perm: 'subnets:write' },
    { method: 'post', path: '/api/v1/credentials', perm: 'credentials:write' },
    { method: 'post', path: '/api/v1/channels', perm: 'channels:write' },
    { method: 'post', path: '/api/v1/users', perm: 'users:write' },
    { method: 'post', path: '/api/v1/discovery/run', perm: 'discovery:run' },
  ];

  beforeAll(async () => {
    resetEnvCache();
    env = getEnv();
    models = getModels(getSequelize(env));
    redis = createRedisClient(env, { role: 'test-rbac' });
    await redis.ping();

    const pwHash = await authService.hashPassword('RbacStrong!Pass1234');
    for (const role of ROLES) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@example.test`,
        password_hash: pwHash,
        role,
        display_name: `Test ${role}`,
      });
      usersByRole[role] = u;
      tokensByRole[role] = authService.signAccessToken(u, crypto.randomUUID(), env);
    }

    app = express();
    const authMw = authenticate({ models, redis, env });
    for (const r of routeTable) {
      app[r.method](r.path, authMw, authorize(r.perm), (_req, res) => res.json({ ok: true }));
    }
    app.use(errorHandler);
  });

  afterAll(async () => {
    const ids = Object.values(usersByRole).map((u) => u.id);
    if (ids.length > 0) await models.User.destroy({ where: { id: ids } });
    const permKeys = await redis.keys('demo:perm:user:*');
    if (permKeys.length > 0) await redis.del(...permKeys);
    await safeCloseRedis(redis);
    await closeSequelize();
    resetEnvCache();
  });

  it('rejects unauthenticated requests (401) and ignores query-string tokens (R-SEC-02, R-SEC-05, D-05)', async () => {
    for (const r of routeTable) {
      const res = await request(app)[r.method](r.path);
      expect(res.status, `unauth ${r.method} ${r.path}`).toBe(401);
    }
    // Query-string token MUST NOT authenticate
    const qsRes = await request(app).get(`/api/v1/devices?token=${tokensByRole.admin}`);
    expect(qsRes.status).toBe(401);
  });

  it('enforces exact ARCH §7 allowed/denied matrix across all 4 roles and every permission', async () => {
    // Ensure route table covers 100% of defined permissions
    const testedPerms = new Set(routeTable.map((r) => r.perm));
    expect(testedPerms).toEqual(new Set(Object.keys(PERMISSIONS)));

    for (const r of routeTable) {
      for (const role of ROLES) {
        const expected = hasPermission(role, r.perm) ? 200 : 403;
        const req = request(app)[r.method](r.path);
        const res = await req.set('Authorization', `Bearer ${tokensByRole[role]}`);
        expect(res.status, `${role} -> ${r.method.toUpperCase()} ${r.path} (${r.perm})`).toBe(expected);
      }
    }

    // Spot-check key role invariants from ARCH §7
    expect(hasPermission('user', 'view')).toBe(true);
    expect(hasPermission('user', 'alerts:ack')).toBe(false);
    expect(hasPermission('triage', 'alerts:ack')).toBe(true);
    expect(hasPermission('triage', 'alerts:escalate')).toBe(true);
    expect(hasPermission('triage', 'alerts:resolve')).toBe(false);
    expect(hasPermission('triage', 'monitoring:poll')).toBe(false);
    expect(hasPermission('operator', 'alerts:resolve')).toBe(true);
    expect(hasPermission('operator', 'monitoring:poll')).toBe(true);
    expect(hasPermission('operator', 'settings:write')).toBe(false);
    expect(hasPermission('admin', 'settings:write')).toBe(true);
  });

  it('loads role dynamically from DB/cache (not JWT) and handles deleted/inactive users safely (D-07)', async () => {
    const temp = await models.User.create({
      username: `${tag}_dyn`,
      email: `${tag}_dyn@example.test`,
      password_hash: '$2b$12$C6UzMDM.H6dfI/f/IKcEeO1r7yC6x5aV8zT6q9w0m2n4p6r8s0u2W',
      role: 'user',
      display_name: 'Dynamic User',
    });
    const token = authService.signAccessToken(temp, crypto.randomUUID(), env);

    // Initially user -> denied poll-now
    expect(
      (await request(app).post('/api/v1/monitoring/poll-now').set('Authorization', `Bearer ${token}`)).status
    ).toBe(403);

    // Promote to operator in DB and invalidate cache -> SAME token now succeeds
    await temp.update({ role: 'operator' });
    await invalidateUserPermCache(redis, env.DATA_MODE, temp.id);
    expect(
      (await request(app).post('/api/v1/monitoring/poll-now').set('Authorization', `Bearer ${token}`)).status
    ).toBe(200);

    // Deactivate user -> 401
    await temp.update({ is_active: false });
    await invalidateUserPermCache(redis, env.DATA_MODE, temp.id);
    expect(
      (await request(app).get('/api/v1/devices').set('Authorization', `Bearer ${token}`)).status
    ).toBe(401);

    // Delete user -> 401 (no null-user crash, closes D-07)
    await temp.destroy();
    await invalidateUserPermCache(redis, env.DATA_MODE, temp.id);
    expect(
      (await request(app).get('/api/v1/devices').set('Authorization', `Bearer ${token}`)).status
    ).toBe(401);
  });

  it('throws on unknown permission names and authorizes Socket.IO rooms strictly', () => {
    expect(() => authorize('nonexistent:perm')).toThrow(/Unknown RBAC permission/);
    expect(canJoinRoom('user', 'page:overview')).toBe(true);
    expect(canJoinRoom('user', 'device:42')).toBe(true);
    expect(canJoinRoom('user', 'device:0')).toBe(false);
    expect(canJoinRoom('admin', 'secret:internal')).toBe(false);
  });
});
