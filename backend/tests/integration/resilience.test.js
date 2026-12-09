'use strict';

const request = require('supertest');
const { Sequelize } = require('sequelize');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { buildSequelizeOptions } = require('../../src/config/database');
const { getRedis, closeRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { hashPassword } = require('../../src/services/auth');
const { seedInitial } = require('../../seeders/initial');
const { createApp } = require('../../app');

describe('integration: T-117 Data-quality states end to end in LIVE mode (R-DATA-07, R-BAN-19, DESIGN §8.8)', () => {
  let liveEnv;
  let liveSeq;
  let liveModels;
  let redis;
  let app;
  let token;

  beforeAll(async () => {
    resetEnvCache();
    const baseEnv = getEnv();
    liveEnv = { ...baseEnv, DATA_MODE: 'live', activeDbName: baseEnv.DB_NAME, RATE_LIMIT_LOGIN_MAX: 300 };
    const cfg = buildSequelizeOptions(liveEnv, { modeOverride: 'live' });
    liveSeq = new Sequelize(cfg.database, cfg.username, cfg.password, {
      host: cfg.host,
      port: cfg.port,
      dialect: 'mysql',
      timezone: '+00:00',
      logging: false,
    });
    liveModels = getModels(liveSeq);
    redis = getRedis(liveEnv);

    // Ensure clean LIVE database with initial settings/rules + 1 LIVE bootstrap admin
    await liveModels.AlertEvent.destroy({ where: {} });
    await liveModels.EventLog.destroy({ where: {} });
    await liveModels.Alert.destroy({ where: {} });
    await liveModels.TrafficFlow.destroy({ where: {} });
    await liveModels.NetworkLink.destroy({ where: {} });
    await liveModels.InterfaceMetric.destroy({ where: {} });
    await liveModels.DeviceMetric.destroy({ where: {} });
    await liveModels.MonitoringCheck.destroy({ where: {} });
    await liveModels.MetricRollup.destroy({ where: {} });
    await liveModels.DeviceInterface.destroy({ where: {} });
    await liveModels.DeviceState.destroy({ where: {} });
    await liveModels.CollectorSource.destroy({ where: {} });
    await liveModels.Device.destroy({ where: {} });
    await liveModels.User.destroy({ where: {} });
    await seedInitial({ env: liveEnv, sequelize: liveSeq, models: liveModels });

    const pass = 'LiveAdmin#2026!Pass';
    await liveModels.User.create({
      username: 'live.admin',
      email: 'ops.admin@enterprise.corp',
      password_hash: await hashPassword(pass),
      role: 'admin',
      display_name: 'Live Ops Admin',
      is_active: true,
    });

    app = createApp({ env: liveEnv, models: liveModels, redis });
    const login = await request(app).post('/api/auth/login').send({ email: 'ops.admin@enterprise.corp', password: pass });
    expect(login.status).toBe(200);
    token = login.body.access_token;
  });

  afterAll(async () => {
    await liveModels.CollectorSource.destroy({ where: {} }).catch(() => {});
    await liveModels.Device.destroy({ where: {} }).catch(() => {});
    await liveModels.User.destroy({ where: { email: 'ops.admin@enterprise.corp' } }).catch(() => {});
    await redis.del('live:cache:overview:1h').catch(() => {});
    await liveSeq.close();
    await closeRedis();
    resetEnvCache();
  });

  it('returns honest empty states (null + no_data/not_configured, zero fake 0s) in LIVE with no sources', async () => {
    await redis.del('live:cache:overview:1h');
    const [ov, dv, tp, lg, al, bw, fl, col] = await Promise.all([
      request(app).get('/api/v1/overview').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/devices/summary').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/topology').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/logs/stats').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/alerts/summary').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/monitoring/bandwidth').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/monitoring/flows').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/monitoring/collectors').set('Authorization', `Bearer ${token}`),
    ]);

    // Never disguise missing telemetry as 0 (R-BAN-19)
    expect(ov.body.health.value).toBeNull();
    expect(ov.body.health.state).toBe('no_data');
    expect(ov.body.header.packet_loss_pct).toBeNull();
    expect(ov.body.header.bgp_up).toBeNull();
    expect(ov.body.header.bgp_state).toBe('not_configured');
    expect(ov.body.bandwidth.dl_now).toBeNull();
    expect(ov.body.bandwidth.state).toBe('not_configured');
    expect(ov.body.strip.rtt_ms).toBeNull();
    expect(ov.body.strip.tcp_retrans_pct).toBeNull();
    expect(ov.body.strip.threat_anomalies_24h).toBeNull();
    expect(ov.body.strip.threat_state).toBe('not_configured');

    expect(dv.body.meta.freshness).toBe('no_data');
    expect(dv.body.health.value).toBeNull();
    expect(dv.body.cards.psu.state).toBe('not_configured');

    expect(tp.body.meta.freshness).toBe('no_data');
    expect(lg.body.meta.freshness).toBe('not_configured');
    expect(lg.body.raw_ingest_rate_per_sec).toBeNull();
    expect(al.body.meta.freshness).toBe('no_data');
    expect(al.body.mttr.current_24h_sec).toBeNull();
    expect(bw.body.meta.freshness).toBe('not_configured');
    expect(fl.body.meta.freshness).toBe('not_configured');
    expect(col.body.meta.freshness).toBe('not_configured');
  });

  it('propagates collector_disconnected across every dependent aggregate when each collector heartbeat stops (> 3x TTL)', async () => {
    const now = new Date();
    const dev = await liveModels.Device.create({
      name: 'Live-Edge-01',
      ip_address: '10.199.0.1',
      device_type: 'router',
      is_monitored: true,
      icmp_enabled: true,
      snmp_enabled: true,
      discovery_source: 'manual',
    });
    await liveModels.DeviceState.create({
      device_id: dev.id,
      status: 'up',
      status_since: now,
      last_check_at: now,
      last_rtt_ms: 2.1,
      updated_at: now,
    });

    const types = ['icmp', 'snmp', 'syslog', 'netflow', 'topology'];
    for (const ct of types) {
      await liveModels.CollectorSource.create({
        collector_type: ct,
        instance_id: `live-${ct}-1`,
        is_enabled: true,
        status: 'running',
        last_heartbeat_at: now,
        last_data_at: now,
      });
    }

    // 1. Fresh heartbeats -> all running
    await redis.del('live:cache:overview:1h');
    const freshOv = await request(app).get('/api/v1/overview').set('Authorization', `Bearer ${token}`);
    expect(freshOv.body.health.state).toBe('fresh');

    // 2. Age all 5 collectors past 3 * 30s = 90s (simulate stopped worker & collector processes)
    const staleHb = new Date(now.getTime() - 130 * 1000);
    await liveModels.CollectorSource.update({ last_heartbeat_at: staleHb }, { where: {} });
    await redis.del('live:cache:overview:1h');

    const [ov, dv, tp, lg, fl, col] = await Promise.all([
      request(app).get('/api/v1/overview').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/devices/summary').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/topology').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/logs/stats').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/monitoring/flows').set('Authorization', `Bearer ${token}`),
      request(app).get('/api/v1/monitoring/collectors').set('Authorization', `Bearer ${token}`),
    ]);

    expect(col.body.meta.freshness).toBe('collector_disconnected');
    expect(ov.body.health.state).toBe('collector_disconnected');
    expect(ov.body.bandwidth.state).toBe('collector_disconnected');
    expect(ov.body.header.bgp_state).toBe('collector_disconnected');
    expect(ov.body.strip.tcp_state).toBe('collector_disconnected');
    expect(dv.body.meta.freshness).toBe('collector_disconnected');
    expect(dv.body.cards.psu.state).toBe('collector_disconnected');
    expect(tp.body.meta.freshness).toBe('collector_disconnected');
    expect(tp.body.bar.collector_state).toBe('collector_disconnected');
    expect(lg.body.meta.freshness).toBe('collector_disconnected');
    expect(lg.body.collector_status).toBe('disconnected');
    expect(fl.body.meta.freshness).toBe('collector_disconnected');
  });
});
