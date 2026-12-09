'use strict';

const request = require('supertest');
const { Sequelize } = require('sequelize');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize, buildSequelizeOptions } = require('../../src/config/database');
const { getRedis, closeRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { mulberry32, anchorTime, DEFAULT_DEMO_SEED } = require('../../src/utils/prng');
const { assertModeIntegrity } = require('../../src/services/modeGuard');
const { seedInitial } = require('../../seeders/initial');
const { seedDemo } = require('../../seeders/demo');
const { createApp } = require('../../app');

describe('integration: T-116 complete 58-device DEMO dataset, idempotency, mode guards & R-DATA-09 cross-page consistency', () => {
  let demoEnv;
  let demoSeq;
  let demoModels;
  let redis;
  let liveEnv;
  let liveSeq;
  let liveModels;

  beforeAll(() => {
    resetEnvCache();
    demoEnv = { ...getEnv(), DATA_MODE: 'demo', RATE_LIMIT_LOGIN_MAX: 300 };
    demoSeq = getSequelize(demoEnv);
    demoModels = getModels(demoSeq);
    redis = getRedis(demoEnv);

    liveEnv = { ...demoEnv, DATA_MODE: 'live', activeDbName: demoEnv.DB_NAME };
    const liveCfg = buildSequelizeOptions(liveEnv, { modeOverride: 'live' });
    liveSeq = new Sequelize(liveCfg.database, liveCfg.username, liveCfg.password, {
      host: liveCfg.host,
      port: liveCfg.port,
      dialect: 'mysql',
      timezone: '+00:00',
      logging: false,
    });
    liveModels = getModels(liveSeq);
  });

  afterAll(async () => {
    await liveSeq.close();
    await closeRedis();
    await closeSequelize();
    resetEnvCache();
  });

  it('produces identical mulberry32 draws over 1,000 samples and floors anchorTime to 5 min', () => {
    const r1 = mulberry32(DEFAULT_DEMO_SEED);
    const r2 = mulberry32(DEFAULT_DEMO_SEED);
    const seq1 = Array.from({ length: 1000 }, () => r1());
    const seq2 = Array.from({ length: 1000 }, () => r2());
    expect(seq1).toEqual(seq2);
    expect(anchorTime(Date.parse('2026-12-08T14:28:45.789Z'))).toBe(
      Date.parse('2026-12-08T14:25:00.000Z')
    );
  });

  it('refuses to run seedDemo when DATA_MODE !== demo (R-DATA-04)', async () => {
    await expect(
      seedDemo({ env: liveEnv, sequelize: liveSeq, models: liveModels })
    ).rejects.toThrow(/DATA_MODE="live"/);
  });

  it('seeds full 58-device DEMO dataset idempotently ×2 and satisfies all SCHEMA §10 & R-DATA-09 cross-endpoint invariants', async () => {
    const fixedNow = Date.now();
    const r1 = await seedDemo({ env: demoEnv, sequelize: demoSeq, models: demoModels, nowMs: fixedNow });
    const serials1 = (
      await demoModels.Device.findAll({ where: { discovery_source: 'seed' }, order: [['id', 'ASC']] })
    ).map((d) => `${d.id}:${d.serial_number}`);

    // Second run with identical anchor must produce bit-identical serials and summary counts
    const r2 = await seedDemo({ env: demoEnv, sequelize: demoSeq, models: demoModels, nowMs: fixedNow });
    const serials2 = (
      await demoModels.Device.findAll({ where: { discovery_source: 'seed' }, order: [['id', 'ASC']] })
    ).map((d) => `${d.id}:${d.serial_number}`);

    expect(r1).toEqual(r2);
    expect(serials1).toEqual(serials2);
    expect(r1.devices).toBe(58);
    expect(r1.links).toBe(74);
    expect(r1.open_alerts).toBe(29);
    expect(r1.events_24h).toBe(630);
    expect(r1.subnets).toBe(5);
    expect(r1.groups).toBe(4);
    expect(await demoModels.Device.count({ where: { is_key_device: true } })).toBe(4);

    // Clear 3s overview cache so API reads fresh seeded snapshot
    await redis.del('demo:cache:overview').catch(() => {});

    // Authenticate as demo admin and compare PG-1, PG-2, PG-3, PG-4, PG-5 endpoints (R-DATA-09)
    const app = createApp({ env: demoEnv, models: demoModels, redis });
    const demoPass = demoEnv.DEMO_DEFAULT_PASSWORD || 'DemoNoc!2026#Pass';
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alex.rivera@noc.demo', password: demoPass });
    expect(login.status).toBe(200);
    const tok = login.body.access_token;

    const [ovRes, dvRes, tpRes, lgRes, alRes] = await Promise.all([
      request(app).get('/api/v1/overview').set('Authorization', `Bearer ${tok}`),
      request(app).get('/api/v1/devices/summary').set('Authorization', `Bearer ${tok}`),
      request(app).get('/api/v1/topology').set('Authorization', `Bearer ${tok}`),
      request(app).get('/api/v1/logs/stats?range=24h').set('Authorization', `Bearer ${tok}`),
      request(app).get('/api/v1/alerts/summary').set('Authorization', `Bearer ${tok}`),
    ]);

    expect(ovRes.status).toBe(200);
    expect(dvRes.status).toBe(200);
    expect(tpRes.status).toBe(200);
    expect(lgRes.status).toBe(200);
    expect(alRes.status).toBe(200);

    // 1. Devices: 58 total, 56 up, 2 down; chips 8/24/18/8; 4 critical devices (I-03)
    expect(dvRes.body.counts.total).toBe(58);
    expect(dvRes.body.counts.up).toBe(56);
    expect(dvRes.body.counts.down).toBe(2);
    expect(dvRes.body.counts.routers).toBe(8);
    expect(dvRes.body.counts.switches).toBe(24);
    expect(dvRes.body.counts.servers).toBe(18);
    expect(dvRes.body.counts.access_points).toBe(8);
    expect(dvRes.body.counts.critical).toBe(4);

    // 2. Links: 74 total, 72 active/up
    expect(tpRes.body.bar.total_links).toBe(74);
    expect(tpRes.body.bar.active_links).toBe(72);

    // 3. Open Alerts: 29 (4 critical, 14 warning, 11 info); MTTR 24h = 765s, baseline = 930s
    expect(alRes.body.counts.total).toBe(29);
    expect(alRes.body.counts.critical).toBe(4);
    expect(alRes.body.counts.warning).toBe(14);
    expect(alRes.body.counts.info).toBe(11);
    expect(alRes.body.mttr.current_24h_sec).toBe(765);
    expect(alRes.body.mttr.baseline_30d_sec).toBe(930);

    // 4. Events 24h: 630 (4 critical, 18 warning, 608 info)
    expect(lgRes.body.counts.total).toBe(630);
    expect(lgRes.body.counts.critical).toBe(4);
    expect(lgRes.body.counts.warning).toBe(18);
    expect(lgRes.body.counts.info).toBe(608);

    // 5. BGP 14/14 & computed Network Health ~97.0 +/- 0.5% (DESIGN §8.1, not hardcoded)
    expect(ovRes.body.header.bgp_up).toBe(14);
    expect(ovRes.body.header.bgp_total).toBe(14);
    expect(ovRes.body.health.value).toBeGreaterThanOrEqual(96.5);
    expect(ovRes.body.health.value).toBeLessThanOrEqual(97.5);
    expect(ovRes.body.bandwidth.dl_peak).toBe(1_800_000_000);

    // 6. R-DATA-09 Cross-page consistency: Overview === Devices === Topology === Alerts
    expect(ovRes.body.health.value).toBe(dvRes.body.health.value);
    expect(ovRes.body.devices.total).toBe(dvRes.body.counts.total);
    expect(ovRes.body.devices.up).toBe(dvRes.body.counts.up);
    expect(ovRes.body.devices.down).toBe(dvRes.body.counts.down);
    expect(tpRes.body.matrix.counts.total).toBe(dvRes.body.counts.total);
    expect(tpRes.body.matrix.counts.up).toBe(dvRes.body.counts.up);
    expect(tpRes.body.matrix.counts.down).toBe(dvRes.body.counts.down);
    expect(ovRes.body.alerts.critical).toBe(alRes.body.counts.critical);
    expect(ovRes.body.alerts.warning).toBe(alRes.body.counts.warning);
    expect(ovRes.body.alerts.info).toBe(alRes.body.counts.info);
  }, 45000);

  it('rejects LIVE startup if DB contains @noc.demo user, seed device, or demo marker (R-DATA-04)', async () => {
    await liveModels.Device.destroy({ where: {} });
    await liveModels.MonitoredSubnet.destroy({ where: {} });
    await liveModels.User.destroy({ where: {} });
    await liveModels.SystemSetting.destroy({ where: {} });
    await seedInitial({ env: liveEnv, sequelize: liveSeq, models: liveModels });

    expect(await assertModeIntegrity({ env: liveEnv, sequelize: liveSeq, models: liveModels })).toEqual({
      ok: true,
      mode: 'live',
    });

    const badUser = await liveModels.User.create({
      username: 'leak_demo',
      email: 'leak@noc.demo',
      password_hash: '$2b$12$C6UzMDM.H6dfI/f/IKcEeO1r7yC6x5aV8zT6q9w0m2n4p6r8s0u2W',
      role: 'user',
      display_name: 'Leak Demo',
    });
    try {
      await expect(
        assertModeIntegrity({ env: liveEnv, sequelize: liveSeq, models: liveModels })
      ).rejects.toThrow(/@noc\.demo/);
    } finally {
      await badUser.destroy();
    }

    const badDev = await liveModels.Device.create({
      name: 'Seeded-Leak',
      ip_address: '10.250.0.1',
      device_type: 'router',
      discovery_source: 'seed',
    });
    try {
      await expect(
        assertModeIntegrity({ env: liveEnv, sequelize: liveSeq, models: liveModels })
      ).rejects.toThrow(/discovery_source='seed'/);
    } finally {
      await badDev.destroy();
    }

    await expect(
      assertModeIntegrity({ env: liveEnv, sequelize: demoSeq, models: demoModels })
    ).rejects.toThrow(/FATAL MODE GUARD/);
  }, 45000);
});
