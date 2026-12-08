'use strict';

const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, closeRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const authService = require('../../src/services/auth');
const { decryptCredentialProfile } = require('../../src/services/inventory');
const { createApp } = require('../../app');

describe('integration: Inventory API — Devices, Subnets, Credentials, Export & query budget (T-101, D-04, D-14)', () => {
  let env;
  let sequelize;
  let redis;
  let models;
  let app;
  let adminToken;
  let operatorToken;
  let userToken;
  const tag = `t101_${Date.now()}`;
  const cleanup = { deviceIds: [], subnetIds: [], credIds: [], userIds: [] };

  beforeAll(async () => {
    resetEnvCache();
    env = { ...getEnv(), RATE_LIMIT_LOGIN_MAX: 200 };
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env);
    app = createApp({ env, models, redis });

    const hash = await authService.hashPassword('StrongT101!Pass2026');
    for (const role of ['admin', 'operator', 'user']) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@example.test`,
        password_hash: hash,
        role,
        display_name: `T101 ${role}`,
      });
      cleanup.userIds.push(u.id);
      const lr = await request(app)
        .post('/api/auth/login')
        .send({ email: u.email, password: 'StrongT101!Pass2026' });
      if (role === 'admin') adminToken = lr.body.access_token;
      if (role === 'operator') operatorToken = lr.body.access_token;
      if (role === 'user') userToken = lr.body.access_token;
    }
  });

  afterAll(async () => {
    if (cleanup.deviceIds.length) {
      await models.Device.destroy({ where: { id: cleanup.deviceIds } });
    }
    if (cleanup.subnetIds.length) {
      await models.MonitoredSubnet.destroy({ where: { id: cleanup.subnetIds } });
    }
    if (cleanup.credIds.length) {
      await models.CredentialProfile.destroy({ where: { id: cleanup.credIds } });
    }
    if (cleanup.userIds.length) {
      await models.RefreshToken.destroy({ where: { user_id: cleanup.userIds } });
      await models.User.destroy({ where: { id: cleanup.userIds } });
    }
    await closeRedis(redis);
    await closeSequelize();
    resetEnvCache();
  });

  it('creates encrypted SNMPv3 CredentialProfiles without ever returning secrets (R-SEC-08, R-API-12)', async () => {
    // Non-admin rejected
    const denied = await request(app)
      .post('/api/v1/credentials')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send({
        name: `${tag}_deny`,
        username: 'snmpuser',
        security_level: 'authPriv',
        auth_protocol: 'sha256',
        auth_key: 'SuperSecretAuthKey!123',
        priv_protocol: 'aes',
        priv_key: 'SuperSecretPrivKey!123',
      });
    expect(denied.status).toBe(403);

    // authPriv missing priv_key rejected 400
    const bad = await request(app)
      .post('/api/v1/credentials')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `${tag}_bad`,
        username: 'snmpuser',
        security_level: 'authPriv',
        auth_protocol: 'sha256',
        auth_key: 'SuperSecretAuthKey!123',
      });
    expect(bad.status).toBe(400);

    const createRes = await request(app)
      .post('/api/v1/credentials')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `${tag}_cred`,
        username: 'noc_ro',
        security_level: 'authPriv',
        auth_protocol: 'sha256',
        auth_key: 'AuthKeySecret#98765',
        priv_protocol: 'aes',
        priv_key: 'PrivKeySecret#54321',
      });
    expect(createRes.status).toBe(201);
    cleanup.credIds.push(createRes.body.credential.id);
    const bodyText = JSON.stringify(createRes.body);
    expect(bodyText).not.toContain('AuthKeySecret');
    expect(bodyText).not.toContain('PrivKeySecret');
    expect(bodyText).not.toContain('auth_key_enc');
    expect(createRes.body.credential.has_auth_key).toBe(true);
    expect(createRes.body.credential.has_priv_key).toBe(true);

    // Stored encrypted as enc:v1:<kid>:... in DB and decryptable internally
    const rawRow = await models.CredentialProfile.findByPk(createRes.body.credential.id);
    expect(rawRow.auth_key_enc).toMatch(/^enc:v1:/);
    expect(rawRow.priv_key_enc).toMatch(/^enc:v1:/);
    const dec = decryptCredentialProfile(rawRow, env);
    expect(dec.authKey).toBe('AuthKeySecret#98765');
    expect(dec.privKey).toBe('PrivKeySecret#54321');

    // AuditLogs must NOT leak plaintext SNMP keys
    const audits = await models.AuditLog.findAll({
      where: { entity_type: 'credential_profile', entity_id: String(rawRow.id) },
    });
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(audits)).not.toContain('AuthKeySecret');
    expect(JSON.stringify(audits)).not.toContain('PrivKeySecret');
  });

  it('enforces mandatory authorization and max /22 CIDR on MonitoredSubnets (R-SEC-18)', async () => {
    // Missing authorization -> 400
    const noAuth = await request(app)
      .post('/api/v1/subnets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ cidr: '10.222.1.0/24', label: 'Unauth Net' });
    expect(noAuth.status).toBe(400);

    // Over-broad /21 CIDR -> 400
    const tooWide = await request(app)
      .post('/api/v1/subnets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        cidr: '10.220.0.0/21',
        label: 'Too Wide',
        authorized: true,
        authorization_note: 'Ticket CHG-100',
      });
    expect(tooWide.status).toBe(400);

    // Valid authorized /24 -> 201 and normalized
    const ok = await request(app)
      .post('/api/v1/subnets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        cidr: '10.222.1.17/24',
        label: 'Lab Authorized',
        authorized: true,
        authorization_note: 'Approved by owner ticket CHG-101',
      });
    expect(ok.status).toBe(201);
    expect(ok.body.subnet.cidr).toBe('10.222.1.0/24');
    expect(ok.body.subnet.authorized_by).toBeTruthy();
    expect(ok.body.subnet.authorized_at).toBeTruthy();
    cleanup.subnetIds.push(ok.body.subnet.id);

    // Duplicate CIDR -> 409
    const dup = await request(app)
      .post('/api/v1/subnets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        cidr: '10.222.1.0/24',
        label: 'Dup',
        authorized: true,
        authorization_note: 'Ticket CHG-102',
      });
    expect(dup.status).toBe(409);
  });

  it('executes Devices CRUD with default unknown state, Idempotency-Key, org-wide visibility, <= 3 SQL queries, and safe CSV export', async () => {
    const idemKey = `dev-create-${tag}`;
    const payload = {
      name: `=CMD|calc_${tag}`,
      ip_address: '10.222.1.55',
      device_type: 'firewall',
      vendor: 'Fortinet',
      model: 'FortiGate 100F',
      location: 'Rack Z-9',
      subnet_id: cleanup.subnetIds[0],
      credential_profile_id: cleanup.credIds[0],
      authorization_note: 'Lab firewall approved',
    };

    // Operator cannot mutate (admin-only)
    const opRes = await request(app)
      .post('/api/v1/devices')
      .set('Authorization', `Bearer ${operatorToken}`)
      .send(payload);
    expect(opRes.status).toBe(403);

    // Admin create with Idempotency-Key -> 201 + DeviceState status='unknown'
    const c1 = await request(app)
      .post('/api/v1/devices')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', idemKey)
      .send(payload);
    expect(c1.status).toBe(201);
    const devId = c1.body.device.id;
    cleanup.deviceIds.push(devId);
    expect(c1.body.device.code).toBe(`DEV-${String(devId).padStart(3, '0')}`);
    expect(c1.body.device.state.status).toBe('unknown');

    // Replay with same Idempotency-Key -> identical 201 response (no duplicate 409)
    const c2 = await request(app)
      .post('/api/v1/devices')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', idemKey)
      .send(payload);
    expect(c2.status).toBe(201);
    expect(c2.headers['idempotency-replayed']).toBe('true');
    expect(c2.body.device.id).toBe(devId);

    // Query-count test on GET /api/v1/devices (T-101 AC: strictly <= 3 SQL queries!)
    // Warm permission cache for read-only user first (org-wide visibility D-14)
    await request(app).get('/api/v1/groups').set('Authorization', `Bearer ${userToken}`);

    let sqlCount = 0;
    const origQuery = sequelize.query.bind(sequelize);
    sequelize.query = (...args) => {
      sqlCount += 1;
      return origQuery(...args);
    };
    let listRes;
    try {
      listRes = await request(app)
        .get('/api/v1/devices?chip=servers&sort=name&order=asc&limit=50')
        .set('Authorization', `Bearer ${userToken}`);
    } finally {
      sequelize.query = origQuery;
    }
    expect(listRes.status).toBe(200);
    expect(sqlCount).toBeLessThanOrEqual(3);
    // OQ-03: firewall counted & returned inside `servers` chip
    expect(listRes.body.items.some((d) => d.id === devId)).toBe(true);
    expect(listRes.body.chips.servers).toBeGreaterThanOrEqual(listRes.body.chips.firewalls);

    // Search by domain code DEV-xxx & reject invalid sort key (SQLi guard R-SEC-10)
    const codeRes = await request(app)
      .get(`/api/v1/devices?q=${c1.body.device.code}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(codeRes.status).toBe(200);
    expect(codeRes.body.items.map((d) => d.id)).toEqual([devId]);

    const sqliSort = await request(app)
      .get('/api/v1/devices?sort=name;DROP%20TABLE%20Devices')
      .set('Authorization', `Bearer ${userToken}`);
    expect(sqliSort.status).toBe(400);

    // Summary & Detail endpoints (no credential keys leaked)
    const sumRes = await request(app)
      .get('/api/v1/devices/summary')
      .set('Authorization', `Bearer ${userToken}`);
    expect(sumRes.status).toBe(200);
    expect(sumRes.body.counts.total).toBeGreaterThanOrEqual(1);

    await models.DeviceInterface.create({
      device_id: devId,
      if_index: 1,
      if_name: 'port1',
      speed_bps: 10_000_000_000,
      admin_status: 'up',
      oper_status: 'up',
      is_uplink: true,
      poll_class: 'fast',
      counter_bits: 64,
      updated_at: new Date(),
    });

    const detRes = await request(app)
      .get(`/api/v1/devices/${devId}`)
      .set('Authorization', `Bearer ${userToken}`);
    expect(detRes.status).toBe(200);
    expect(detRes.body.interfaces).toHaveLength(1);
    expect(JSON.stringify(detRes.body)).not.toContain('AuthKeySecret');

    // CSV export: read-only user denied (403); operator allowed + neutralizes `=CMD|...` (R-SEC-26)
    const expDeny = await request(app)
      .get('/api/v1/devices/export?format=csv')
      .set('Authorization', `Bearer ${userToken}`);
    expect(expDeny.status).toBe(403);

    const expCsv = await request(app)
      .get('/api/v1/devices/export?format=csv')
      .set('Authorization', `Bearer ${operatorToken}`);
    expect(expCsv.status).toBe(200);
    expect(expCsv.headers['content-type']).toMatch(/text\/csv/);
    expect(expCsv.text).toContain(`"'=CMD|calc_${tag}"`);

    const expJson = await request(app)
      .get('/api/v1/devices/export?format=json')
      .set('Authorization', `Bearer ${operatorToken}`);
    expect(expJson.status).toBe(200);
    expect(expJson.body.items.some((d) => d.id === devId)).toBe(true);

    // Delete device cascades DeviceState & DeviceInterfaces (SCHEMA §4)
    const delRes = await request(app)
      .delete(`/api/v1/devices/${devId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);
    expect(await models.DeviceState.findByPk(devId)).toBeNull();
    expect(await models.DeviceInterface.count({ where: { device_id: devId } })).toBe(0);
    cleanup.deviceIds = cleanup.deviceIds.filter((x) => x !== devId);

    // Delete credential & subnet keep existing schema intact
    const delCred = await request(app)
      .delete(`/api/v1/credentials/${cleanup.credIds[0]}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delCred.status).toBe(200);
    cleanup.credIds = [];

    const delSub = await request(app)
      .delete(`/api/v1/subnets/${cleanup.subnetIds[0]}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delSub.status).toBe(200);
    cleanup.subnetIds = [];
  });
});

