'use strict';

const { Sequelize } = require('sequelize');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize, buildSequelizeOptions } = require('../../src/config/database');
const { getModels } = require('../../src/models');
const { mulberry32, anchorTime, DEFAULT_DEMO_SEED } = require('../../src/utils/prng');
const { assertModeIntegrity } = require('../../src/services/modeGuard');
const { seedInitial } = require('../../seeders/initial');
const { seedDemo } = require('../../seeders/demo');

describe('integration: deterministic PRNG, DEMO seeder idempotency & mode guards (T-018, R-DATA-01..04)', () => {
  let demoEnv;
  let demoSeq;
  let demoModels;
  let liveEnv;
  let liveSeq;
  let liveModels;

  beforeAll(() => {
    resetEnvCache();
    demoEnv = getEnv();
    demoSeq = getSequelize(demoEnv);
    demoModels = getModels(demoSeq);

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
    await closeSequelize();
    resetEnvCache();
  });

  it('produces identical mulberry32 draws over 1,000 samples and floors anchorTime to 5 min', () => {
    const r1 = mulberry32(DEFAULT_DEMO_SEED);
    const r2 = mulberry32(DEFAULT_DEMO_SEED);
    const seq1 = Array.from({ length: 1000 }, () => r1());
    const seq2 = Array.from({ length: 1000 }, () => r2());
    expect(seq1).toEqual(seq2);
    for (const v of seq1) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    expect(anchorTime(Date.parse('2026-12-08T14:28:45.789Z'))).toBe(
      Date.parse('2026-12-08T14:25:00.000Z')
    );
  });

  it('refuses to run seedDemo when DATA_MODE !== demo (R-DATA-04)', async () => {
    await expect(
      seedDemo({ env: liveEnv, sequelize: liveSeq, models: liveModels })
    ).rejects.toThrow(/DATA_MODE="live"/);
  });

  it('seeds DEMO skeleton idempotently (identical counts and serials across two runs)', async () => {
    const fixedNow = Date.parse('2026-12-08T14:28:45.000Z');
    const r1 = await seedDemo({ env: demoEnv, sequelize: demoSeq, models: demoModels, nowMs: fixedNow });
    const serials1 = (
      await demoModels.Device.findAll({ where: { discovery_source: 'seed' }, order: [['id', 'ASC']] })
    ).map((d) => `${d.id}:${d.serial_number}`);

    const r2 = await seedDemo({ env: demoEnv, sequelize: demoSeq, models: demoModels, nowMs: fixedNow });
    const serials2 = (
      await demoModels.Device.findAll({ where: { discovery_source: 'seed' }, order: [['id', 'ASC']] })
    ).map((d) => `${d.id}:${d.serial_number}`);

    expect(r1).toEqual(r2);
    expect(serials1).toEqual(serials2);
    expect(await demoModels.Device.count({ where: { discovery_source: 'seed' } })).toBe(9);
    expect(await demoModels.DeviceGroup.count()).toBe(4);
    expect(await demoModels.MonitoredSubnet.count()).toBe(5);
    expect(await demoModels.NotificationChannel.count()).toBe(4);
    expect(await demoModels.User.count({ where: { email: 'alex.rivera@noc.demo' } })).toBe(1);

    // Demo mode guard passes when marker is 'demo'
    const guardOk = await assertModeIntegrity({ env: demoEnv, sequelize: demoSeq, models: demoModels });
    expect(guardOk).toEqual({ ok: true, mode: 'demo' });

    // Demo mode guard fails when marker is missing
    await demoModels.SystemSetting.destroy({ where: { setting_key: 'meta.data_mode' } });
    await expect(
      assertModeIntegrity({ env: demoEnv, sequelize: demoSeq, models: demoModels })
    ).rejects.toThrow(/FATAL MODE GUARD/);

    // Restore marker
    await seedDemo({ env: demoEnv, sequelize: demoSeq, models: demoModels, nowMs: fixedNow });
  });

  it('rejects LIVE startup if DB contains @noc.demo user, seed device, or demo marker (R-DATA-04)', async () => {
    // Clean live DB passes
    await liveModels.Device.destroy({ where: {} });
    await liveModels.MonitoredSubnet.destroy({ where: {} });
    await liveModels.User.destroy({ where: {} });
    await liveModels.SystemSetting.destroy({ where: {} });
    // Clean any leftover rows from a previously interrupted test run
    await liveModels.Device.destroy({ where: { ip_address: '10.250.0.1', discovery_source: 'seed' } });
    await liveModels.User.destroy({ where: { email: 'leak@noc.demo' } });

    await seedInitial({ env: liveEnv, sequelize: liveSeq, models: liveModels });

    expect(await assertModeIntegrity({ env: liveEnv, sequelize: liveSeq, models: liveModels })).toEqual({
      ok: true,
      mode: 'live',
    });

    // Inject @noc.demo user -> LIVE guard MUST throw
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

    // Inject discovery_source='seed' device -> LIVE guard MUST throw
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

    // Cross-pointing LIVE process at DEMO database -> MUST throw
    await expect(
      assertModeIntegrity({ env: liveEnv, sequelize: demoSeq, models: demoModels })
    ).rejects.toThrow(/FATAL MODE GUARD/);
  }, 45000);
});
