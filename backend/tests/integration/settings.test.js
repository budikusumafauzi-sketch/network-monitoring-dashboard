'use strict';

const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, safeCloseRedis, modeKey } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const authService = require('../../src/services/auth');
const { seedInitial } = require('../../seeders/initial');
const { settingsCacheKey } = require('../../src/services/settings');
const { createApp } = require('../../app');

describe('integration: settings service, HMAC integrity, audit & 2-process worker sync (T-017)', () => {
  let env;
  let seq;
  let models;
  let redis;
  let app;
  let admin;
  let operator;
  let adminToken;
  let opToken;
  const tag = `set_${Date.now()}`;

  beforeAll(async () => {
    resetEnvCache();
    env = { ...getEnv(), LOG_LEVEL: 'silent' };
    seq = getSequelize(env);
    models = getModels(seq);
    redis = createRedisClient(env, { role: 'test-settings' });
    await redis.ping();

    await models.SystemSetting.destroy({ where: {} });
    await redis.del(settingsCacheKey(env.DATA_MODE));

    const pwHash = '$2b$12$C6UzMDM.H6dfI/f/IKcEeO1r7yC6x5aV8zT6q9w0m2n4p6r8s0u2W';
    admin = await models.User.create({
      username: `${tag}_adm`,
      email: `${tag}_adm@example.test`,
      password_hash: pwHash,
      role: 'admin',
      display_name: 'Settings Admin',
    });
    operator = await models.User.create({
      username: `${tag}_op`,
      email: `${tag}_op@example.test`,
      password_hash: pwHash,
      role: 'operator',
      display_name: 'Settings Operator',
    });
    adminToken = authService.signAccessToken(admin, crypto.randomUUID(), env);
    opToken = authService.signAccessToken(operator, crypto.randomUUID(), env);
    app = createApp({ env, models, redis });
  });

  afterAll(async () => {
    if (admin) await admin.destroy();
    if (operator) await operator.destroy();
    await redis.del(settingsCacheKey(env.DATA_MODE));
    const hbKeys = await redis.keys(modeKey(env.DATA_MODE, 'collector', 'worker', `test-${tag}*`));
    if (hbKeys.length > 0) await redis.del(...hbKeys);
    await safeCloseRedis(redis);
    await closeSequelize();
    resetEnvCache();
  });

  it('seeds initial defaults idempotently and verifies HMAC-SHA256 policy checksum', async () => {
    const first = await seedInitial({ env, sequelize: seq, models });
    expect(first.mode).toBe('demo');
    expect(first.revision).toBe(1);
    expect(first.settings_inserted).toBeGreaterThan(30);

    const second = await seedInitial({ env, sequelize: seq, models });
    expect(second.settings_inserted).toBe(0);

    const res = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${opToken}`);
    expect(res.status).toBe(200);
    expect(res.body.revision).toBe(1);
    expect(res.body.integrity.verified).toBe(true);
    expect(res.body.integrity.algorithm).toBe('HMAC-SHA256');
    expect(res.body.settings['polling.interval_sec']).toBe(5);
    expect(res.body.settings['general.cluster_name']).toBe('NODE-EAST-CLUSTER');
  });

  it('rejects invalid payloads, read-only keys, non-admin writes, and auto-remediation without webhook channel', async () => {
    // Non-admin cannot write or read audit
    expect(
      (
        await request(app)
          .put('/api/v1/settings')
          .set('Authorization', `Bearer ${opToken}`)
          .send({ 'polling.interval_sec': 10 })
      ).status
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/settings/audit').set('Authorization', `Bearer ${opToken}`)).status
    ).toBe(403);

    // Invalid polling interval
    const badPoll = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ 'polling.interval_sec': 7 });
    expect(badPoll.status).toBe(400);
    expect(badPoll.body.code).toBe('VALIDATION_ERROR');

    // Read-only key rejected
    const badMeta = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ 'meta.data_mode': 'live' });
    expect(badMeta.status).toBe(400);

    // Weights not summing to 1 rejected
    const badWeights = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ 'health.weights': { availability: 0.5, links: 0.1, quality: 0.1 } });
    expect(badWeights.status).toBe(400);

    // Auto-remediation without webhook channel rejected (R-SEC-19)
    const badRem = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ 'alerting.auto_remediation_enabled': true });
    expect(badRem.status).toBe(400);
  });

  it('saves atomically, increments revision once, writes audit, detects DB tampering, and syncs live worker process <= 10s', async () => {
    const instanceId = `test-${tag}`;
    const workerPath = path.resolve(__dirname, '../../worker.js');
    const child = spawn(process.execPath, [workerPath], {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, WORKER_INSTANCE_ID: instanceId, LOG_LEVEL: 'error' },
      stdio: 'ignore',
    });

    try {
      const hbKey = modeKey(env.DATA_MODE, 'collector', 'worker', instanceId);
      // Wait for worker initial heartbeat
      let ready = false;
      for (let i = 0; i < 60; i += 1) {
        if ((await redis.exists(hbKey)) === 1) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(ready).toBe(true);

      const startMs = Date.now();
      const saveRes = await request(app)
        .put('/api/v1/settings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          'polling.interval_sec': 10,
          'realtime.flush_ms': 600,
          'alerting.sensitivity': 'aggressive',
        });
      expect(saveRes.status).toBe(200);
      expect(saveRes.body.revision).toBe(2);
      expect(saveRes.body.integrity.verified).toBe(true);
      expect(saveRes.body.settings['polling.interval_sec']).toBe(10);

      // Worker observes revision 2 well within 10 seconds
      let observedRev = 0;
      for (let i = 0; i < 80; i += 1) {
        observedRev = Number(await redis.hget(hbKey, 'revision'));
        if (observedRev === 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(observedRev).toBe(2);
      expect(Date.now() - startMs).toBeLessThan(10000);

      // Audit listing returns settings.update
      const auditRes = await request(app)
        .get('/api/v1/settings/audit?action=settings.update&limit=5')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(auditRes.status).toBe(200);
      expect(auditRes.body.items[0].entity_id).toBe('rev:2');
      expect(auditRes.body.items[0].after_json['polling.interval_sec']).toBe(10);

      // Simulate out-of-band DB tampering -> HMAC checksum mismatch detected
      await seq.query(
        "UPDATE `SystemSettings` SET `value` = '300' WHERE `setting_key` = 'polling.interval_sec'"
      );
      await redis.del(settingsCacheKey(env.DATA_MODE));
      const tampered = await request(app)
        .get('/api/v1/settings')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(tampered.body.integrity.verified).toBe(false);
      expect(tampered.body.integrity.label).toBe('Checksum mismatch');

      // Reset restores verified defaults and bumps revision to 3
      const resetRes = await request(app)
        .post('/api/v1/settings/reset')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(resetRes.status).toBe(200);
      expect(resetRes.body.revision).toBe(3);
      expect(resetRes.body.integrity.verified).toBe(true);
      expect(resetRes.body.settings['polling.interval_sec']).toBe(5);
    } finally {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  });
});
