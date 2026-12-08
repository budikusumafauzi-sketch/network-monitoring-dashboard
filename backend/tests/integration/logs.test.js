'use strict';

const path = require('path');
const { Writable } = require('stream');
const request = require('supertest');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const { getEnv } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createApp } = require('../../app');
const authService = require('../../src/services/auth');
const { createLogger } = require('../../src/utils/logger');
const {
  recordEventLog,
  installApplicationLogSink,
  parseSearchTokens,
} = require('../../src/services/logs');

describe('T-107 Logs API, anonymization, ReDoS guard, cursor stability & Pino sink', () => {
  let env;
  let sequelize;
  let models;
  let redis;
  let app;
  let adminToken;
  let triageToken;
  let userToken;
  let testDev;
  let origAnon;
  const createdUserIds = [];
  const createdAlertIds = [];
  const createdEventIds = [];
  const tag = `t107_${Date.now()}`;

  beforeAll(async () => {
    env = { ...getEnv(), DATA_MODE: 'demo', RATE_LIMIT_LOGIN_MAX: 200 };
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env, { role: 'test-logs' });
    app = createApp({ env, models, redis });

    const origSetting = await models.SystemSetting.findByPk('logs.anonymize', { raw: true });
    origAnon = origSetting ? origSetting.value : true;

    const hash = await authService.hashPassword('StrongT107!Pass2026');
    const tokens = {};
    for (const role of ['admin', 'triage', 'user']) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@noc.test`,
        display_name: `T107 ${role}`,
        password_hash: hash,
        role,
        is_active: true,
      });
      createdUserIds.push(u.id);
      const r = await request(app).post('/api/auth/login').send({ email: u.email, password: 'StrongT107!Pass2026' });
      expect(r.status).toBe(200);
      tokens[role] = r.body.accessToken || r.body.access_token;
    }
    adminToken = tokens.admin;
    triageToken = tokens.triage;
    userToken = tokens.user;

    await models.Device.destroy({ where: { ip_address: '10.250.107.10' } });
    testDev = await models.Device.create({
      name: `${tag}-rtr`,
      hostname: `${tag}-rtr.internal`,
      ip_address: '10.250.107.10',
      device_type: 'router',
      is_monitored: true,
      discovery_source: 'manual',
    });

    // Seed 7 deterministic sequential events
    const baseMs = Date.parse('2026-12-08T10:00:00.000Z');
    for (let i = 0; i < 7; i += 1) {
      const row = await recordEventLog({
        models,
        env,
        deviceId: testDev.id,
        sourceType: i === 6 ? 'monitor' : 'syslog',
        severity: i === 0 ? 'critical' : i < 3 ? 'warning' : 'info',
        eventClass: i === 0 ? 'bgp' : 'interface',
        hostname: testDev.hostname,
        sourceIp: '198.51.100.42',
        appName: i === 0 ? 'bgpd' : 'ifmgr',
        message: `${tag} seq-${i} neighbor 198.51.100.42 state event`,
        rawPayload: { seq: i, src_ip: '198.51.100.42', note: 'peer 198.51.100.42 reset' },
        occurredAt: new Date(baseMs + i * 1000),
      });
      createdEventIds.push(Number(row.id));
    }
  });

  afterAll(async () => {
    await models.SystemSetting.update({ value: origAnon }, { where: { setting_key: 'logs.anonymize' } });
    if (createdEventIds.length) await models.EventLog.destroy({ where: { id: createdEventIds } });
    await models.EventLog.destroy({ where: { app_name: `sink-${tag}` } });
    if (createdAlertIds.length) await models.Alert.destroy({ where: { id: createdAlertIds } });
    if (testDev) {
      await models.EventLog.destroy({ where: { device_id: testDev.id } });
      await models.Alert.destroy({ where: { device_id: testDev.id } });
      await models.Device.destroy({ where: { id: testDev.id } });
    }
    if (createdUserIds.length) await models.User.destroy({ where: { id: createdUserIds } });
    if (redis) await redis.quit();
    await closeSequelize();
  });

  it('maintains stable cursor pagination under concurrent newer inserts and supports token filters', async () => {
    expect(parseSearchTokens('source:application class:bgp hello world')).toEqual({
      source: 'application',
      eventClass: 'bgp',
      host: null,
      severity: null,
      text: 'hello world',
    });

    const p1 = await request(app)
      .get(`/api/v1/logs?device_id=${testDev.id}&limit=3`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(p1.status).toBe(200);
    expect(p1.body.items).toHaveLength(3);
    expect(p1.body.has_more).toBe(true);
    expect(p1.body.next_cursor).toBeTruthy();

    // Insert 2 NEWER rows while user is paging (must NOT shift or duplicate items on page 2!)
    const extra1 = await recordEventLog({
      models,
      env,
      deviceId: testDev.id,
      sourceType: 'syslog',
      severity: 'info',
      eventClass: 'system',
      message: `${tag} concurrent-new-1`,
      occurredAt: new Date('2026-12-08T10:05:00.000Z'),
    });
    const extra2 = await recordEventLog({
      models,
      env,
      deviceId: testDev.id,
      sourceType: 'syslog',
      severity: 'info',
      eventClass: 'system',
      message: `${tag} concurrent-new-2`,
      occurredAt: new Date('2026-12-08T10:06:00.000Z'),
    });
    createdEventIds.push(Number(extra1.id), Number(extra2.id));

    const p2 = await request(app)
      .get(`/api/v1/logs?device_id=${testDev.id}&limit=3&cursor=${encodeURIComponent(p1.body.next_cursor)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(p2.status).toBe(200);
    expect(p2.body.items).toHaveLength(3);

    const p3 = await request(app)
      .get(`/api/v1/logs?device_id=${testDev.id}&limit=3&cursor=${encodeURIComponent(p2.body.next_cursor)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(p3.status).toBe(200);
    expect(p3.body.items).toHaveLength(1);
    expect(p3.body.has_more).toBe(false);

    const seen = [...p1.body.items, ...p2.body.items, ...p3.body.items].map((x) => x.id);
    expect(new Set(seen).size).toBe(7);
    expect(seen).not.toContain(Number(extra1.id));
    expect(seen).not.toContain(Number(extra2.id));

    // Inline token search (`class:bgp`)
    const tok = await request(app)
      .get(`/api/v1/logs?device_id=${testDev.id}&q=${encodeURIComponent(`class:bgp ${tag}`)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(tok.status).toBe(200);
    expect(tok.body.items).toHaveLength(1);
    expect(tok.body.items[0].event_class).toBe('bgp');
  });

  it('blocks SQL injection, ReDoS regex patterns, overly long regex, and unbounded regex windows (R-SEC-11)', async () => {
    const sqli = await request(app)
      .get(`/api/v1/logs?q=${encodeURIComponent("' OR '1'='1'; DROP TABLE EventLogs; --")}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sqli.status).toBe(200);
    expect(Array.isArray(sqli.body.items)).toBe(true);

    // Bad cursor
    const badCur = await request(app)
      .get('/api/v1/logs?cursor=not-a-valid-cursor!!')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badCur.status).toBe(400);

    // ReDoS nested quantifier
    const from = '2026-12-08T09:00:00.000Z';
    const to = '2026-12-08T11:00:00.000Z';
    const redos = await request(app)
      .get(`/api/v1/logs?regex=true&from=${from}&to=${to}&q=${encodeURIComponent('(a+)+$')}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(redos.status).toBe(400);
    expect(redos.body.code).toBe('UNSAFE_REGEX');

    // Length > 200
    const tooLong = await request(app)
      .get(`/api/v1/logs?regex=true&from=${from}&to=${to}&q=${encodeURIComponent('a'.repeat(205))}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(tooLong.status).toBe(400);

    // Missing from/to window
    const noWin = await request(app)
      .get(`/api/v1/logs?regex=true&q=${encodeURIComponent('seq-[0-2]')}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(noWin.status).toBe(400);
    expect(noWin.body.code).toBe('REGEX_WINDOW_REQUIRED');

    // Valid bounded regex
    const goodRx = await request(app)
      .get(`/api/v1/logs?device_id=${testDev.id}&regex=true&from=${from}&to=${to}&q=${encodeURIComponent('seq-[0-1]\\b')}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(goodRx.status).toBe(200);
    expect(goodRx.body.items).toHaveLength(2);
  });

  it('honors logs.anonymize toggle on list/detail/export without mutating stored DB rows (R-SEC-21)', async () => {
    const targetId = createdEventIds[0];

    await models.SystemSetting.update({ value: true }, { where: { setting_key: 'logs.anonymize' } });
    const detMasked = await request(app)
      .get(`/api/v1/logs/${targetId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detMasked.status).toBe(200);
    expect(detMasked.body.item.anonymized).toBe(true);
    expect(detMasked.body.item.source_ip).toMatch(/^anon-[0-9a-f]{8}$/);
    expect(detMasked.body.item.message).not.toContain('198.51.100.42');
    expect(detMasked.body.item.raw_payload.src_ip).toMatch(/^anon-[0-9a-f]{8}$/);

    const expMasked = await request(app)
      .get(`/api/v1/logs/export?format=csv&device_id=${testDev.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(expMasked.status).toBe(200);
    expect(expMasked.headers['x-log-anonymized']).toBe('true');
    expect(expMasked.text).not.toContain('198.51.100.42');

    // DB stays intact!
    const rawRow = await models.EventLog.findByPk(targetId, { raw: true });
    expect(rawRow.source_ip).toBe('198.51.100.42');

    await models.SystemSetting.update({ value: false }, { where: { setting_key: 'logs.anonymize' } });
    const detPlain = await request(app)
      .get(`/api/v1/logs/${targetId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detPlain.status).toBe(200);
    expect(detPlain.body.item.anonymized).toBe(false);
    expect(detPlain.body.item.source_ip).toBe('198.51.100.42');
    expect(detPlain.body.item.message).toContain('198.51.100.42');
  });

  it('persists Pino warn+ records via ADR-24 sink, serves /stats, and escalates via Inspector RBAC', async () => {
    const sink = installApplicationLogSink({ models, env, maxQueue: 50, flushMs: 60000 });
    const devNull = new Writable({ write(_c, _e, cb) { cb(); } });
    try {
      const log = createLogger({ level: 'info', mode: 'demo', service: `sink-${tag}`, nodeEnv: 'production' }, devNull);
      log.info(`${tag} ignored info message`);
      log.warn({ detail: 'pool-high' }, `${tag} warning persisted`);
      log.error(`${tag} critical error persisted`);
      const flushed = await sink.flushNow();
      expect(flushed).toBe(2);
    } finally {
      sink.uninstall();
    }

    const appLogs = await request(app)
      .get(`/api/v1/logs?q=${encodeURIComponent(`source:application ${tag}`)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(appLogs.status).toBe(200);
    expect(appLogs.body.items).toHaveLength(2);
    expect(appLogs.body.items.map((x) => x.severity).sort()).toEqual(['critical', 'warning']);

    const statsRes = await request(app)
      .get('/api/v1/logs/stats?hours=24')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.counts.total).toBeGreaterThanOrEqual(2);
    expect(Array.isArray(statsRes.body.velocity)).toBe(true);

    // RBAC: read-only `user` cannot escalate or export
    const targetId = createdEventIds[0];
    const denyEsc = await request(app)
      .post(`/api/v1/logs/${targetId}/escalate`)
      .set('Authorization', `Bearer ${userToken}`)
      .send({ note: 'nope' });
    expect(denyEsc.status).toBe(403);

    const denyExp = await request(app)
      .get('/api/v1/logs/export?format=json')
      .set('Authorization', `Bearer ${userToken}`);
    expect(denyExp.status).toBe(403);

    // `triage` CAN escalate from Logs Inspector (creates & links incident alert!)
    const okEsc = await request(app)
      .post(`/api/v1/logs/${targetId}/escalate`)
      .set('Authorization', `Bearer ${triageToken}`)
      .send({ note: 'L3 check needed' });
    expect(okEsc.status).toBe(200);
    expect(okEsc.body.alert_id).toBeGreaterThan(0);
    expect(okEsc.body.alert.escalated).toBe(true);
    createdAlertIds.push(okEsc.body.alert_id);
  });
});
