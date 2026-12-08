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
const {
  floorBucketUtc,
  percentile,
  healthCaption,
  computeAuthoritativeHealth,
  computeCurrentNetworkHealth,
  rollupBucket,
  runRollupCycle,
  recomputeBucketIndependent,
  decimatePoints,
} = require('../../src/services/aggregation');
const { readSnmpSettings } = require('../../src/collectors/snmp');

describe('T-105 Aggregation, MetricRollups, and Network Health', () => {
  let env;
  let sequelize;
  let models;
  let redis;
  let app;
  let adminToken;
  let testUserId;
  let testDeviceId;
  let testIfId;
  const bucketBase = new Date('2026-12-08T05:10:00.000Z');

  beforeAll(async () => {
    env = getEnv({ ...process.env, DATA_MODE: 'demo', RATE_LIMIT_LOGIN_MAX: 200 });
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env, { role: 'test-agg' });
    app = createApp({ env, models, redis });

    const hash = await authService.hashPassword('StrongT105!Pass2026');
    const u = await models.User.create({
      username: `t105_admin_${Date.now()}`,
      email: `t105_admin_${Date.now()}@noc.test`,
      display_name: 'T105 Admin',
      password_hash: hash,
      role: 'admin',
      is_active: true,
    });
    testUserId = u.id;
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: u.email, password: 'StrongT105!Pass2026' });
    expect(loginRes.status).toBe(200);
    adminToken = loginRes.body.accessToken || loginRes.body.access_token;

    const dev = await models.Device.create({
      name: `t105-agg-rtr-${Date.now()}`,
      ip_address: '10.250.105.1',
      device_type: 'router',
      is_monitored: true,
      icmp_enabled: true,
      snmp_enabled: true,
      discovery_source: 'manual',
    });
    testDeviceId = dev.id;
    await models.DeviceState.create({
      device_id: dev.id,
      status: 'up',
      status_since: bucketBase,
      last_check_at: bucketBase,
      last_rtt_ms: 4.5,
      last_jitter_ms: 0.4,
      last_loss_pct: 0,
      updated_at: bucketBase,
    });

    const iface = await models.DeviceInterface.create({
      device_id: dev.id,
      if_index: 1,
      if_name: 'HundredGigE0/0/0/0',
      if_alias: 'T-105 Test Uplink',
      speed_bps: 100_000_000_000,
      admin_status: 'up',
      oper_status: 'up',
      is_uplink: true,
      poll_class: 'fast',
      counter_bits: 64,
      updated_at: bucketBase,
    });
    testIfId = iface.id;

    // Seed raw checks & interface traffic samples across 2 consecutive 1m buckets
    await models.MonitoringCheck.bulkCreate([
      {
        device_id: dev.id,
        check_type: 'icmp',
        status: 'up',
        latency_ms: 4.0,
        jitter_ms: 0.3,
        packet_loss_pct: 0,
        probes_sent: 3,
        probes_lost: 0,
        collected_at: new Date('2026-12-08T05:10:05.000Z'),
        ingested_at: new Date('2026-12-08T05:10:05.100Z'),
        collector_id: 'test',
        data_source: 'icmp',
      },
      {
        device_id: dev.id,
        check_type: 'icmp',
        status: 'up',
        latency_ms: 6.0,
        jitter_ms: 0.5,
        packet_loss_pct: 0,
        probes_sent: 3,
        probes_lost: 0,
        collected_at: new Date('2026-12-08T05:10:35.000Z'),
        ingested_at: new Date('2026-12-08T05:10:35.100Z'),
        collector_id: 'test',
        data_source: 'icmp',
      },
      {
        device_id: dev.id,
        check_type: 'icmp',
        status: 'down',
        latency_ms: null,
        jitter_ms: null,
        packet_loss_pct: 100,
        probes_sent: 3,
        probes_lost: 3,
        error_code: 'ERR_TIMEOUT',
        collected_at: new Date('2026-12-08T05:11:05.000Z'),
        ingested_at: new Date('2026-12-08T05:11:05.100Z'),
        collector_id: 'test',
        data_source: 'icmp',
      },
    ]);

    await models.InterfaceMetric.bulkCreate([
      {
        interface_id: iface.id,
        in_bps: 1_200_000_000,
        out_bps: 600_000_000,
        in_pps: 120_000,
        out_pps: 60_000,
        in_errors: 0,
        out_errors: 0,
        in_discards: 0,
        out_discards: 0,
        oper_status: 'up',
        interval_ms: 5000,
        collected_at: new Date('2026-12-08T05:10:10.000Z'),
        data_source: 'snmp',
      },
      {
        interface_id: iface.id,
        in_bps: 1_800_000_000,
        out_bps: 900_000_000,
        in_pps: 180_000,
        out_pps: 90_000,
        in_errors: 0,
        out_errors: 0,
        in_discards: 0,
        out_discards: 0,
        oper_status: 'up',
        interval_ms: 5000,
        collected_at: new Date('2026-12-08T05:10:40.000Z'),
        data_source: 'snmp',
      },
    ]);
  });

  afterAll(async () => {
    await models.MetricRollup.destroy({
      where: {
        bucket_start: [
          new Date('2026-12-08T05:10:00.000Z'),
          new Date('2026-12-08T05:11:00.000Z'),
          new Date('2026-12-08T05:00:00.000Z'),
        ],
      },
    });
    if (testDeviceId) await models.Device.destroy({ where: { id: testDeviceId } });
    if (testUserId) await models.User.destroy({ where: { id: testUserId } });
    if (redis) await redis.quit();
    await closeSequelize();
  });

  it('verifies Network Health formula edge cases (empty, all-down, ideal, DEMO 56/58 target) and helpers', () => {
    // Empty -> null (never disguised as 0, R-BAN-19)
    expect(computeAuthoritativeHealth({ devicesUp: 0, devicesMonitored: 0 })).toBeNull();
    expect(healthCaption(null)).toBe('No telemetry data');

    // All down, worst quality -> 0.0
    expect(
      computeAuthoritativeHealth({
        devicesUp: 0,
        devicesMonitored: 10,
        linksUp: 0,
        linksTotal: 10,
        p95RttMs: 250,
        lossPct: 100,
      })
    ).toBe(0);
    expect(healthCaption(72.5)).toBe('Major degradation');
    expect(healthCaption(88.0)).toBe('Partial degradation');

    // Ideal -> 100.0
    expect(
      computeAuthoritativeHealth({
        devicesUp: 58,
        devicesMonitored: 58,
        linksUp: 74,
        linksTotal: 74,
        p95RttMs: 0,
        lossPct: 0,
      })
    ).toBe(100);

    // Expected DEMO target (DESIGN §8.1: A=56/58, L=72/74, p95 RTT 4ms, loss 0.02% -> ~97.0 +/- 0.5)
    const demoH = computeAuthoritativeHealth({
      devicesUp: 56,
      devicesMonitored: 58,
      linksUp: 72,
      linksTotal: 74,
      p95RttMs: 4,
      lossPct: 0.02,
    });
    expect(demoH).toBeGreaterThanOrEqual(96.5);
    expect(demoH).toBeLessThanOrEqual(97.5);
    expect(healthCaption(demoH)).toBe('All systems operational');

    // Omitting links term re-normalizes remaining weights cleanly
    expect(computeAuthoritativeHealth({ devicesUp: 10, devicesMonitored: 10, p95RttMs: 0, lossPct: 0 })).toBe(100);

    // Bucket flooring, percentile & decimation
    expect(floorBucketUtc(new Date('2026-12-08T12:34:56.789Z'), '1m').toISOString()).toBe('2026-12-08T12:34:00.000Z');
    expect(floorBucketUtc(new Date('2026-12-08T12:34:56.789Z'), '5m').toISOString()).toBe('2026-12-08T12:30:00.000Z');
    expect(floorBucketUtc(new Date('2026-12-08T12:34:56.789Z'), '1h').toISOString()).toBe('2026-12-08T12:00:00.000Z');
    expect(floorBucketUtc(new Date('2026-12-08T12:34:56.789Z'), '1d').toISOString()).toBe('2026-12-08T00:00:00.000Z');
    expect(percentile([10, 20, 30, 40, 100], 95)).toBe(100);
    expect(percentile([], 95)).toBeNull();
    expect(decimatePoints(Array.from({ length: 1200 }, (_, i) => i), 600)).toHaveLength(600);
  });

  it('executes idempotent rollups across 2 buckets, aggregates traffic, and matches independent SQL', async () => {
    // Also verify readSnmpSettings fix against real SystemSettings.setting_key
    const snmpCfg = await readSnmpSettings(models);
    expect(snmpCfg.fastIntervalSec).toBeGreaterThanOrEqual(5);
    expect(snmpCfg.normalIntervalSec).toBeGreaterThanOrEqual(30);

    const run1 = await runRollupCycle({
      sequelize,
      models,
      resolution: '1m',
      now: new Date('2026-12-08T05:11:30.000Z'),
    });
    expect(run1.totalUpserted).toBeGreaterThan(0);

    const countAfter1 = await models.MetricRollup.count({
      where: {
        resolution: '1m',
        bucket_start: [new Date('2026-12-08T05:10:00.000Z'), new Date('2026-12-08T05:11:00.000Z')],
      },
    });

    // Second run must be strictly idempotent (same row count, no duplicates)
    await runRollupCycle({
      sequelize,
      models,
      resolution: '1m',
      now: new Date('2026-12-08T05:11:30.000Z'),
    });
    const countAfter2 = await models.MetricRollup.count({
      where: {
        resolution: '1m',
        bucket_start: [new Date('2026-12-08T05:10:00.000Z'), new Date('2026-12-08T05:11:00.000Z')],
      },
    });
    expect(countAfter2).toBe(countAfter1);

    // Check aggregated traffic stats for bucket 05:10 (avg=1.5 Gbps, max=1.8 Gbps)
    const inRollup = await models.MetricRollup.findOne({
      where: {
        scope: 'interface',
        scope_id: testIfId,
        metric: 'interface.in_bps',
        resolution: '1m',
        bucket_start: new Date('2026-12-08T05:10:00.000Z'),
      },
      raw: true,
    });
    expect(inRollup).toBeTruthy();
    expect(Math.round(Number(inRollup.avg))).toBe(1_500_000_000);
    expect(Math.round(Number(inRollup.max))).toBe(1_800_000_000);
    expect(Number(inRollup.count)).toBe(2);

    // Also run 1h rollup and verify independent SQL recomputation matches within tolerance
    await rollupBucket({
      sequelize,
      models,
      resolution: '1h',
      bucketStart: new Date('2026-12-08T05:00:00.000Z'),
    });
    const check1m = await recomputeBucketIndependent({
      sequelize,
      resolution: '1m',
      bucketStart: new Date('2026-12-08T05:10:00.000Z'),
    });
    expect(check1m.availability.diff).toBeLessThanOrEqual(0.01);
    expect(check1m.interface_in_bps.diff).toBeLessThanOrEqual(1);
  });

  it('serves /api/v1/monitoring/bandwidth and /api/v1/monitoring/health-metrics with validation', async () => {
    const snap = await computeCurrentNetworkHealth({ sequelize, models, env });
    expect(snap.components.devices_total).toBeGreaterThan(0);

    const bwRes = await request(app)
      .get(`/api/v1/monitoring/bandwidth?range=24h&interface_id=${testIfId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(bwRes.status).toBe(200);
    expect(bwRes.body.interface.id).toBe(testIfId);
    expect(bwRes.body.range).toBe('24h');
    expect(bwRes.body.resolution).toBe('5m');

    const badRange = await request(app)
      .get('/api/v1/monitoring/bandwidth?range=invalid')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badRange.status).toBe(400);

    const hRes = await request(app)
      .get('/api/v1/monitoring/health-metrics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(hRes.status).toBe(200);
    expect(hRes.body.meta.data_mode).toBe('demo');
    expect(typeof hRes.body.caption).toBe('string');
  });
});
