'use strict';

const request = require('supertest');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, closeRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createQueueRegistry } = require('../../src/queue/queues');
const authService = require('../../src/services/auth');
const {
  probeIcmp,
  applyIcmpResult,
  fanOutIcmpCycle,
  recordCollectorHeartbeat,
  evaluateIcmpTransition,
} = require('../../src/collectors/icmp');
const { createApp } = require('../../app');

describe('integration: ICMP collector, status engine, lock race & poll-now (T-102, D-03, D-13)', () => {
  let env;
  let sequelize;
  let redis;
  let bullConn;
  let queues;
  let models;
  let app;
  let operatorToken;
  let triageToken;
  const tag = `t102_${Date.now()}`;
  const cleanup = { deviceIds: [], userIds: [], collectorIds: [] };

  beforeAll(async () => {
    resetEnvCache();
    env = { ...getEnv(), RATE_LIMIT_LOGIN_MAX: 200 };
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env);
    bullConn = createRedisClient(env, { forBullMq: true, role: 't102-bull' });
    queues = createQueueRegistry({ env, connection: bullConn, prefixOverride: `bull-test-${tag}` });
    app = createApp({ env, models, redis, queues });

    const hash = await authService.hashPassword('StrongT102!Pass2026');
    for (const role of ['operator', 'triage']) {
      const u = await models.User.create({
        username: `${tag}_${role}`,
        email: `${tag}_${role}@example.test`,
        password_hash: hash,
        role,
        display_name: `T102 ${role}`,
      });
      cleanup.userIds.push(u.id);
      const lr = await request(app)
        .post('/api/auth/login')
        .send({ email: u.email, password: 'StrongT102!Pass2026' });
      if (role === 'operator') operatorToken = lr.body.access_token;
      if (role === 'triage') triageToken = lr.body.access_token;
    }
  });

  afterAll(async () => {
    if (cleanup.deviceIds.length) {
      await models.Device.destroy({ where: { id: cleanup.deviceIds } });
    }
    await models.CollectorSource.destroy({ where: { instance_id: `inst-${tag}` } });
    if (cleanup.userIds.length) {
      await models.RefreshToken.destroy({ where: { user_id: cleanup.userIds } });
      await models.User.destroy({ where: { id: cleanup.userIds } });
    }
    const q = queues.get('icmp-probe');
    await q.obliterate({ force: true }).catch(() => {});
    await queues.closeAll();
    await closeRedis(bullConn);
    await closeRedis(redis);
    await closeSequelize();
    resetEnvCache();
  });

  it('probes real loopback 127.0.0.1 as up with RTT, jitter, and 0% loss', async () => {
    const res = await probeIcmp('127.0.0.1', { probes: 2, timeoutSec: 2 });
    expect(res.alive).toBe(true);
    expect(res.status).toBe('up');
    expect(res.packet_loss_pct).toBe(0);
    expect(res.error_code).toBeNull();
    expect(res.latency_ms).toBeGreaterThanOrEqual(0);
    expect(res.jitter_ms).toBeGreaterThanOrEqual(0);
  });

  it('transitions to down after N consecutive failures with ERR_TIMEOUT and recovers on reply (injectable fake pinger)', async () => {
    const dev = await models.Device.create({
      name: `Loop_${tag}`,
      ip_address: '10.233.1.10',
      device_type: 'router',
      discovery_source: 'manual',
    });
    cleanup.deviceIds.push(dev.id);
    const baseMs = Date.now();
    await models.DeviceState.create({
      device_id: dev.id,
      status: 'up',
      status_since: new Date(baseMs - 60000),
      consecutive_failures: 0,
      data_source: 'icmp',
      updated_at: new Date(baseMs - 60000),
    });

    const downPinger = async () => ({ alive: false, packetLoss: '100', times: [], output: 'Request timed out.' });
    const unreachPinger = async () => ({ alive: false, packetLoss: '100', times: [], output: 'Destination host unreachable.' });
    const upPinger = async () => ({ alive: true, packetLoss: '0', times: [1.5, 2.5, 2.0], output: '' });

    const published = [];
    const transitions = [];

    // Failures 1 & 2 (balanced preset threshold = 3) -> remain 'up'
    for (let i = 1; i <= 2; i += 1) {
      const p = await probeIcmp(dev.ip_address, { probes: 3, pinger: downPinger, now: new Date(baseMs + i * 5000) });
      const r = await applyIcmpResult({
        models,
        redis,
        env,
        device: dev,
        probe: p,
        sensitivity: 'balanced',
        collectorId: `inst-${tag}`,
        onTransition: (t) => transitions.push(t),
        onPublish: (m) => published.push(m),
      });
      expect(r.skipped).toBe(false);
      expect(r.nextStatus).toBe('up');
      expect(r.consecutiveFailures).toBe(i);
      expect(r.transitioned).toBe(false);
    }

    // Failure 3 -> transitions to 'down' with ERR_TIMEOUT
    const p3 = await probeIcmp(dev.ip_address, { probes: 3, pinger: downPinger, now: new Date(baseMs + 15000) });
    const r3 = await applyIcmpResult({
      models,
      redis,
      env,
      device: dev,
      probe: p3,
      sensitivity: 'balanced',
      collectorId: `inst-${tag}`,
      onTransition: (t) => transitions.push(t),
      onPublish: (m) => published.push(m),
    });
    expect(r3.nextStatus).toBe('down');
    expect(r3.wentDown).toBe(true);
    expect(r3.errorCode).toBe('ERR_TIMEOUT');
    expect(published.at(-1).event).toBe('v1:device.state');

    // Duplicate probe timestamp -> idempotent MonitoringChecks (no duplicate row, R-DATA-14)
    const countBefore = await models.MonitoringCheck.count({ where: { device_id: dev.id } });
    await applyIcmpResult({ models, redis, env, device: dev, probe: p3, sensitivity: 'balanced', onPublish: () => {} });
    const countAfter = await models.MonitoringCheck.count({ where: { device_id: dev.id } });
    expect(countAfter).toBe(countBefore);

    // Unreachable classification check
    const pu = await probeIcmp(dev.ip_address, { probes: 3, pinger: unreachPinger });
    expect(pu.error_code).toBe('UNREACHABLE');

    // Recovery -> immediate transition back to 'up'
    const pRec = await probeIcmp(dev.ip_address, { probes: 3, pinger: upPinger, now: new Date(baseMs + 20000) });
    const rRec = await applyIcmpResult({
      models,
      redis,
      env,
      device: dev,
      probe: pRec,
      sensitivity: 'balanced',
      onTransition: (t) => transitions.push(t),
      onPublish: () => {},
    });
    expect(rRec.nextStatus).toBe('up');
    expect(rRec.recovered).toBe(true);
    expect(rRec.consecutiveFailures).toBe(0);
    expect(transitions).toHaveLength(2); // 1 down + 1 recovery

    // Partial packet loss -> warning
    const warnEval = evaluateIcmpTransition(
      { status: 'up', consecutive_failures: 0 },
      { alive: true, packet_loss_pct: 33.3, error_code: null },
      'balanced'
    );
    expect(warnEval.nextStatus).toBe('warning');
  });

  it('prevents double transition when two workers race on the same device (R-REL-15) and fans out 58 devices well under 4s', async () => {
    const dev = await models.Device.create({
      name: `Race_${tag}`,
      ip_address: '10.233.1.11',
      device_type: 'switch',
      discovery_source: 'manual',
    });
    cleanup.deviceIds.push(dev.id);
    await models.DeviceState.create({
      device_id: dev.id,
      status: 'up',
      status_since: new Date(),
      consecutive_failures: 1, // aggressive preset threshold = 2 -> next failure flips down
      data_source: 'icmp',
      updated_at: new Date(),
    });

    const probe = {
      alive: false,
      status: 'down',
      latency_ms: null,
      jitter_ms: null,
      packet_loss_pct: 100,
      probes_sent: 3,
      probes_lost: 3,
      error_code: 'ERR_TIMEOUT',
      collected_at: new Date(),
    };

    const transitions = [];
    const results = await Promise.all([
      applyIcmpResult({ models, redis, env, device: dev, probe, sensitivity: 'aggressive', onTransition: (t) => transitions.push(t), onPublish: () => {} }),
      applyIcmpResult({ models, redis, env, device: dev, probe, sensitivity: 'aggressive', onTransition: (t) => transitions.push(t), onPublish: () => {} }),
    ]);

    expect(results.filter((r) => r.skipped).length).toBe(1);
    expect(transitions).toHaveLength(1);

    // 58-device simulated concurrency-20 probe cycle well under 80% of 5s (4000ms)
    const fastPinger = async () => ({ alive: true, packetLoss: '0', times: [1.2, 1.4, 1.3], output: '' });
    const t0 = Date.now();
    const hosts = Array.from({ length: 58 }, (_, i) => `10.0.1.${i + 1}`);
    const queueCopy = [...hosts];
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        while (queueCopy.length) {
          const h = queueCopy.shift();
          await probeIcmp(h, { probes: 3, pinger: fastPinger });
        }
      })
    );
    expect(Date.now() - t0).toBeLessThan(4000);

    // Fan-out idempotency with same bucket + collector heartbeat
    const q = queues.get('icmp-probe');
    const nowMs = Date.now();
    const f1 = await fanOutIcmpCycle({ models, queue: q, intervalSec: 5, nowMs });
    const f2 = await fanOutIcmpCycle({ models, queue: q, intervalSec: 5, nowMs });
    expect(f1.bucket).toBe(f2.bucket);
    const waiting = await q.getWaitingCount();
    expect(waiting).toBe(f1.queued); // BullMQ deduplicated identical jobIds

    await recordCollectorHeartbeat({
      models,
      collectorType: 'icmp',
      instanceId: `inst-${tag}`,
      status: 'running',
      lastDataAt: new Date(),
      stats: { probesTotal: 10 },
    });
    const cs = await models.CollectorSource.findOne({ where: { instance_id: `inst-${tag}` } });
    expect(cs.status).toBe('running');
  });

  it('enforces RBAC, Idempotency-Key, and DEMO no-live-ping guard on POST /api/v1/monitoring/poll-now', async () => {
    const denied = await request(app)
      .post('/api/v1/monitoring/poll-now')
      .set('Authorization', `Bearer ${triageToken}`)
      .send({});
    expect(denied.status).toBe(403);

    const idem = `poll-now-${tag}`;
    const r1 = await request(app)
      .post('/api/v1/monitoring/poll-now')
      .set('Authorization', `Bearer ${operatorToken}`)
      .set('Idempotency-Key', idem)
      .send({});
    expect(r1.status).toBe(202);
    expect(r1.body.mode).toBe('demo');
    expect(r1.body.simulated).toBe(true);
    expect(r1.body.queued).toBe(0);

    const r2 = await request(app)
      .post('/api/v1/monitoring/poll-now')
      .set('Authorization', `Bearer ${operatorToken}`)
      .set('Idempotency-Key', idem)
      .send({});
    expect(r2.status).toBe(202);
    expect(r2.headers['idempotency-replayed']).toBe('true');

    const colRes = await request(app)
      .get('/api/v1/monitoring/collectors')
      .set('Authorization', `Bearer ${triageToken}`);
    expect(colRes.status).toBe(200);
    expect(Array.isArray(colRes.body.items)).toBe(true);
  });
});
