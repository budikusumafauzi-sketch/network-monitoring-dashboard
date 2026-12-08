'use strict';

const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const authService = require('../../src/services/auth');
const { createAuthRouter } = require('../../src/routes/auth');
const { errorHandler } = require('../../src/middleware/errorHandler');

describe('integration: authentication, lockout, refresh rotation & reuse (T-010, R-SEC-01/04/06/20)', () => {
  let env;
  let seq;
  let models;
  let redis;
  let app;
  const tag = `t${Date.now()}`;
  const createdEmails = [];

  beforeAll(async () => {
    resetEnvCache();
    env = { ...getEnv(), COOKIE_SECURE: false };
    seq = getSequelize(env);
    models = getModels(seq);
    redis = createRedisClient(env, { role: 'test-auth' });
    await redis.ping();

    const simpleAuth = async (req, _res, next) => {
      try {
        const hdr = req.headers.authorization || '';
        if (!hdr.startsWith('Bearer ')) {
          throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
        }
        const claims = authService.verifyAccessToken(hdr.slice(7), env);
        if (await authService.isSessionRevoked(redis, env, claims.sid)) {
          throw Object.assign(new Error('Revoked'), { status: 401, code: 'UNAUTHORIZED' });
        }
        const u = await models.User.findByPk(Number(claims.sub));
        if (!u || !u.is_active) {
          throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
        }
        req.user = u;
        req.authSid = claims.sid;
        next();
      } catch (err) {
        next(Object.assign(err, { status: 401, code: 'UNAUTHORIZED' }));
      }
    };

    app = express();
    app.use(express.json({ limit: '256kb' }));
    app.use(cookieParser());
    app.use('/api/auth', createAuthRouter({ models, redis, env, authenticate: simpleAuth }));
    app.use(errorHandler);
  });

  afterAll(async () => {
    if (createdEmails.length > 0) {
      await models.User.destroy({ where: { email: createdEmails } });
    }
    await models.SystemSetting.destroy({ where: { setting_key: 'security.allow_public_registration' } });
    const rlKeys = await redis.keys('demo:rl:lockout:*');
    const sessKeys = await redis.keys('demo:sess:revoked:*');
    if (rlKeys.length + sessKeys.length > 0) await redis.del(...rlKeys, ...sessKeys);
    await safeCloseRedis(redis);
    await closeSequelize();
    resetEnvCache();
  });

  it('rejects public registration by default and forces role=user when enabled (ignores forged admin, D-06)', async () => {
    const email = `reg_${tag}@example.test`;
    createdEmails.push(email);

    await models.SystemSetting.destroy({ where: { setting_key: 'security.allow_public_registration' } });
    const closed = await request(app).post('/api/auth/register').send({
      username: `reg_${tag}`,
      email,
      password: 'ValidStrong!Password99',
      role: 'admin',
    });
    expect(closed.status).toBe(403);
    expect(closed.body.code).toBe('REGISTRATION_DISABLED');

    // Enable public registration temporarily
    await models.SystemSetting.upsert({
      setting_key: 'security.allow_public_registration',
      value: true,
      schema_version: 1,
      updated_at: new Date(),
    });

    // Weak password rejected
    const weak = await request(app).post('/api/auth/register').send({
      username: `reg_${tag}`,
      email,
      password: 'alllowercasepassword',
    });
    expect(weak.status).toBe(400);

    // Attempt to forge role:"admin" -> ignored, assigned role:"user"
    const res = await request(app).post('/api/auth/register').send({
      username: `reg_${tag}`,
      email,
      password: 'ValidStrong!Password99',
      role: 'admin',
    });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe('user');
    expect(res.body.user.password_hash).toBeUndefined();

    // Verify bcrypt cost 12 in DB
    const dbUser = await models.User.findOne({ where: { email } });
    expect(dbUser.password_hash.startsWith('$2b$12$')).toBe(true);
    expect(dbUser.role).toBe('user');
  });

  it('issues HS256 JWT without role claim, enforces CSRF header, rotates refresh cookie, and revokes family on reuse', async () => {
    const email = `rot_${tag}@example.test`;
    const password = 'RotateStrong!Password42';
    createdEmails.push(email);
    await models.User.create({
      username: `rot_${tag}`,
      email,
      password_hash: await authService.hashPassword(password),
      role: 'operator',
      display_name: 'Rot User',
    });

    const loginRes = await request(app).post('/api/auth/login').send({ email, password });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.access_token).toBeTruthy();
    expect(loginRes.body.user.role).toBe('operator');

    // Decode JWT claims: must NOT carry role, must carry sub/sid/jti/iss/aud, HS256, exp <= 15m
    const decoded = jwt.decode(loginRes.body.access_token, { complete: true });
    expect(decoded.header.alg).toBe('HS256');
    expect(decoded.payload.role).toBeUndefined();
    expect(decoded.payload.sub).toBeTruthy();
    expect(decoded.payload.sid).toBeTruthy();
    expect(decoded.payload.jti).toBeTruthy();
    expect(decoded.payload.iss).toBe(env.JWT_ISSUER);
    expect(decoded.payload.aud).toBe(env.JWT_AUDIENCE);
    expect(decoded.payload.exp - decoded.payload.iat).toBeLessThanOrEqual(15 * 60);

    const setCookie1 = loginRes.headers['set-cookie'][0];
    expect(setCookie1).toMatch(/^rt=/);
    expect(setCookie1).toMatch(/HttpOnly/i);
    expect(setCookie1).toMatch(/SameSite=Strict/i);
    expect(setCookie1).toMatch(/Path=\/api\/auth/i);
    const cookie1 = setCookie1.split(';')[0];

    // /me works with access token
    const meRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.access_token}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe(email);

    // Refresh without X-Requested-With rejected (CSRF)
    const noCsrf = await request(app).post('/api/auth/refresh').set('Cookie', cookie1);
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.code).toBe('CSRF_REQUIRED');

    // Valid refresh rotates cookie
    const ref1 = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'noc')
      .set('Cookie', cookie1);
    expect(ref1.status).toBe(200);
    const cookie2 = ref1.headers['set-cookie'][0].split(';')[0];
    expect(cookie2).not.toBe(cookie1);

    // Reuse of OLD rotated cookie1 MUST fail 401 and revoke entire family (including cookie2 + sid!)
    const reuse = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'noc')
      .set('Cookie', cookie1);
    expect(reuse.status).toBe(401);

    const afterReuse = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'noc')
      .set('Cookie', cookie2);
    expect(afterReuse.status).toBe(401);

    // Active access token from that revoked family is also rejected immediately via Redis
    const meRevoked = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${ref1.body.access_token}`);
    expect(meRevoked.status).toBe(401);
  });

  it('locks account for 15 min after 5 consecutive failed logins with generic error (R-SEC-06)', async () => {
    const email = `lock_${tag}@example.test`;
    const password = 'LockoutStrong!Password77';
    createdEmails.push(email);
    await models.User.create({
      username: `lock_${tag}`,
      email,
      password_hash: await authService.hashPassword(password),
      role: 'triage',
      display_name: 'Lock User',
    });

    for (let i = 0; i < 5; i += 1) {
      const r = await request(app).post('/api/auth/login').send({ email, password: 'WrongPassword!123' });
      expect(r.status).toBe(401);
      expect(r.body.message).toBe('Invalid credentials');
    }

    // 6th attempt with the CORRECT password is STILL blocked with the same generic error
    const locked = await request(app).post('/api/auth/login').send({ email, password });
    expect(locked.status).toBe(401);
    expect(locked.body.message).toBe('Invalid credentials');

    // Unknown user returns identical generic error
    const unknown = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.test', password: 'WrongPassword!123' });
    expect(unknown.status).toBe(401);
    expect(unknown.body.message).toBe('Invalid credentials');
  });

  it('rejects alg:none JWT tokens, revokes session on logout, and enforces one-time admin bootstrap', async () => {
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const unsignedBody = Buffer.from(
      JSON.stringify({ sub: '1', sid: 's1', iss: env.JWT_ISSUER, aud: env.JWT_AUDIENCE })
    ).toString('base64url');
    const algNoneToken = `${unsignedHeader}.${unsignedBody}.`;
    expect(() => authService.verifyAccessToken(algNoneToken, env)).toThrow();

    // One-time admin bootstrap (temporarily demote pre-existing admins if DB is already seeded)
    const preAdmins = await models.User.findAll({ where: { role: 'admin' }, attributes: ['id'] });
    const preAdminIds = preAdmins.map((u) => u.id);
    if (preAdminIds.length > 0) {
      await models.User.update({ role: 'operator' }, { where: { id: preAdminIds } });
    }
    const adminEmail = `boot_${tag}@example.test`;
    createdEmails.push(adminEmail);
    try {
      const createdAdmin = await authService.bootstrapAdmin(
        { models },
        { email: adminEmail, password: 'AdminBootstrap!Pass99', username: `boot_${tag}` }
      );
      expect(createdAdmin.role).toBe('admin');

      // Second bootstrap attempt MUST fail 409 ADMIN_EXISTS
      await expect(
        authService.bootstrapAdmin(
          { models },
          { email: `boot2_${tag}@example.test`, password: 'AdminBootstrap!Pass99' }
        )
      ).rejects.toMatchObject({ code: 'ADMIN_EXISTS' });
    } finally {
      if (preAdminIds.length > 0) {
        await models.User.update({ role: 'admin' }, { where: { id: preAdminIds } });
      }
    }

    // Login & logout revokes session
    const lr = await request(app)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: 'AdminBootstrap!Pass99' });
    const cookie = lr.headers['set-cookie'][0].split(';')[0];
    const lo = await request(app)
      .post('/api/auth/logout')
      .set('X-Requested-With', 'noc')
      .set('Cookie', cookie)
      .set('Authorization', `Bearer ${lr.body.access_token}`);
    expect(lo.status).toBe(200);

    const refAfterLogout = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'noc')
      .set('Cookie', cookie);
    expect(refAfterLogout.status).toBe(401);

    // AuditLogs recorded without leaking plaintext passwords
    const audits = await models.AuditLog.findAll({ where: { action: 'auth.admin_bootstrap' } });
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(audits)).not.toContain('AdminBootstrap!Pass99');
  });
});
