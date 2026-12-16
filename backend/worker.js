'use strict';
// @ts-check

const os = require('os');
const { getEnv } = require('./src/config/env');

const env = getEnv();

const { createLogger } = require('./src/utils/logger');
const { getSequelize, closeSequelize } = require('./src/config/database');
const { createRedisClient, modeKey } = require('./src/config/redis');
const { getModels } = require('./src/models');
const { createQueueRegistry } = require('./src/queue/queues');
const { createWorker } = require('./src/queue/workers');
const { upsertScheduler } = require('./src/queue/schedulers');
const { createOutboxDispatcher } = require('./src/queue/outbox');
const {
  probeIcmp,
  applyIcmpResult,
  fanOutIcmpCycle,
  recordCollectorHeartbeat,
  readIcmpSettings,
  getIcmpStats,
} = require('./src/collectors/icmp');
const {
  probeCapabilities,
  discoverInterfaces,
  pollSnmpCounters,
  pollDeviceMetrics,
  fanOutSnmpCycle,
  readSnmpSettings,
  getSnmpStats,
} = require('./src/collectors/snmp');
const { handleDeviceStatusTransition, sweepSlaEscalations } = require('./src/services/alerts');
const { runRollupCycle } = require('./src/services/aggregation');
const { DEFAULT_DEMO_SEED, mulberry32 } = require('./src/utils/prng');
const { ingestSyslogBatch, loadKnownDeviceIpMap, readLogSettings } = require('./src/collectors/syslog');
const { ingestFlowBatch } = require('./src/collectors/decoders');
const { runTopologyDiscovery } = require('./src/services/topology');
const {
  sweepSubnet,
  fanOutSubnetSweeps,
  registerUnknownNeighborIfAuthorized,
  readSubnetSweepIntervalMin,
} = require('./src/services/discovery');
const { recordEventLog, installApplicationLogSink } = require('./src/services/logs');
const { runRetentionCycle, runBackupMaintenance } = require('./src/services/retention');
const { dispatchAlertNotification } = require('./src/services/notifier');
const { jobIds } = require('./src/queue/queues');
const { installShutdown } = require('./src/platform/health');
const { startMetricsServer, recordPollResult } = require('./src/platform/metrics');

async function startWorker() {
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: 'noc-worker',
    nodeEnv: env.NODE_ENV,
  });

  const instanceId = process.env.WORKER_INSTANCE_ID || `${os.hostname()}-${process.pid}`;
  const sequelize = getSequelize(env);
  const models = getModels(sequelize);

  // Mode startup guard hooked cleanly once T-018 module exists
  try {
    const { assertModeIntegrity } = require('./src/services/modeGuard');
    await assertModeIntegrity({ env, sequelize, models, log });
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') throw err;
  }

  const bullConn = createRedisClient(env, { forBullMq: true, role: 'worker-bullmq' });
  const stateRedis = createRedisClient(env, { role: 'worker-state' });
  const subRedis = createRedisClient(env, { role: 'worker-config-sub' });

  const queues = createQueueRegistry({ env, connection: bullConn });
  let currentRevision = 1;

  async function syncRevisionFromDb() {
    try {
      const row = await models.SystemSetting.findByPk('config.revision');
      if (row && Number.isFinite(Number(row.value))) {
        currentRevision = Number(row.value);
      }
    } catch (_err) {
      // Keep last known revision if DB transiently unreachable
    }
  }

  async function writeHeartbeat() {
    const hbKey = modeKey(env.DATA_MODE, 'collector', 'worker', instanceId);
    try {
      await stateRedis.hset(hbKey, {
        type: 'worker',
        instance_id: instanceId,
        mode: env.DATA_MODE,
        revision: String(currentRevision),
        updated_at: new Date().toISOString(),
      });
      await stateRedis.expire(hbKey, 30);
    } catch (err) {
      log.warn({ err: err.message }, 'Failed to publish worker heartbeat');
    }
  }

  await syncRevisionFromDb();
  await writeHeartbeat();

  // ADR-24: persist Pino warn+ records into EventLogs (`source_type='application'`) when not frozen
  const appLogSink =
    env.NODE_ENV !== 'test' && !env.DEMO_FREEZE && process.env.DEMO_FREEZE !== '1'
      ? installApplicationLogSink({ models, redis: stateRedis, env })
      : null;

  // Subscribe to settings config revision broadcasts (ST-01 SYNCED within <= 10s)
  const configChannel = modeKey(env.DATA_MODE, 'config');
  await subRedis.subscribe(configChannel);
  subRedis.on('message', async (channel, message) => {
    if (channel !== configChannel) return;
    try {
      const payload = JSON.parse(message);
      if (Number.isFinite(Number(payload.revision))) {
        currentRevision = Number(payload.revision);
        await syncSchedulers().catch((e) => log.warn({ err: e.message }, 'Scheduler resync failed'));
        await writeHeartbeat();
        log.info({ revision: currentRevision }, 'Worker applied new config revision');
      }
    } catch (_err) {
      await syncRevisionFromDb();
      await writeHeartbeat();
    }
  });

  const hbTimer = setInterval(() => {
    writeHeartbeat().catch(() => {});
  }, 5000);
  hbTimer.unref();

  // Transactional outbox dispatcher (ADR-15): fans out notifications in LIVE mode only
  const notifyQueue = queues.get('notify');
  const enqueueAlertNotifications = async (eventRow) => {
    if (env.DATA_MODE !== 'live') return;
    const p = eventRow.payload || {};
    if (!p.alert_id) return;
    const kind = eventRow.event_type.replace('alert.', '');
    const channels = await models.NotificationChannel.findAll({ where: { is_enabled: true } });
    for (const ch of channels) {
      const sevs = Array.isArray(ch.severities) ? ch.severities : [];
      if (kind === 'escalated' && !ch.is_escalation_target && !sevs.includes(p.severity)) continue;
      if (kind !== 'escalated' && p.severity && !sevs.includes(p.severity)) continue;
      const dKey = jobIds.notify(p.alert_id, ch.id, kind, eventRow.id);
      await notifyQueue.add(
        'deliver',
        { alertId: p.alert_id, channelId: ch.id, kind, deliveryKey: dKey },
        { jobId: dKey }
      );
    }
  };
  const outbox = createOutboxDispatcher({
    sequelize,
    log,
    pollMs: 1000,
    handlers: {
      'alert.created': enqueueAlertNotifications,
      'alert.escalated': enqueueAlertNotifications,
      'alert.resolved': enqueueAlertNotifications,
    },
  });
  outbox.start();

  // Real collectors & pollers stay disabled in DEMO mode (R-DATA-04); started automatically in LIVE (fixes D-03).
  /** @type {import('bullmq').Worker[]} */
  const workers = [];
  let icmpCfg = await readIcmpSettings(models);
  let snmpCfg = await readSnmpSettings(models);

  async function syncSchedulers() {
    icmpCfg = await readIcmpSettings(models);
    snmpCfg = await readSnmpSettings(models);
    if (env.DATA_MODE !== 'live') return;
    const icmpQueue = queues.get('icmp-probe');
    await upsertScheduler(
      icmpQueue,
      env.DATA_MODE,
      'icmp-fanout',
      { every: icmpCfg.intervalSec * 1000 },
      { name: 'fanout', data: { intervalSec: icmpCfg.intervalSec } }
    );
    const snmpQueue = queues.get('snmp-poll');
    await upsertScheduler(
      snmpQueue,
      env.DATA_MODE,
      'snmp-fast-fanout',
      { every: snmpCfg.fastIntervalSec * 1000 },
      { name: 'fanout', data: { pollClass: 'fast', intervalSec: snmpCfg.fastIntervalSec } }
    );
    await upsertScheduler(
      snmpQueue,
      env.DATA_MODE,
      'snmp-normal-fanout',
      { every: snmpCfg.normalIntervalSec * 1000 },
      { name: 'fanout', data: { pollClass: 'normal', intervalSec: snmpCfg.normalIntervalSec } }
    );
    await upsertScheduler(
      snmpQueue,
      env.DATA_MODE,
      'snmp-probe-fanout',
      { every: snmpCfg.probeIntervalSec * 1000 },
      { name: 'fanout', data: { pollClass: 'probe', intervalSec: snmpCfg.probeIntervalSec } }
    );
    const sweepMin = await readSubnetSweepIntervalMin(models);
    await upsertScheduler(
      queues.get('discovery'),
      env.DATA_MODE,
      'subnet-sweep-fanout',
      { every: sweepMin * 60 * 1000 },
      { name: 'subnet-sweep-fanout', data: { intervalMin: sweepMin } }
    );
  }

  if (env.DATA_MODE === 'live') {
    const icmpQueue = queues.get('icmp-probe');
    const icmpWorker = createWorker(
      'icmp-probe',
      async (job) => {
        if (job.name === 'fanout') {
          const out = await fanOutIcmpCycle({
            models,
            queue: icmpQueue,
            intervalSec: icmpCfg.intervalSec,
            probes: icmpCfg.probes,
          });
          await recordCollectorHeartbeat({
            models,
            collectorType: 'icmp',
            instanceId,
            status: 'running',
            stats: { ...getIcmpStats(), last_queued: out.queued, bucket: out.bucket },
          }).catch(() => {});
          return out;
        }
        const dev = await models.Device.findByPk(job.data.deviceId, {
          attributes: ['id', 'name', 'ip_address', 'is_monitored', 'icmp_enabled'],
          raw: true,
        });
        if (!dev || !dev.is_monitored || !dev.icmp_enabled) return { skipped: true };
        const t0 = Date.now();
        const probe = await probeIcmp(dev.ip_address, {
          probes: job.data.probes || icmpCfg.probes,
          timeoutSec: Math.max(1, Math.round(env.ICMP_TIMEOUT_MS / 1000)),
          now: job.data.bucketTs ? new Date(job.data.bucketTs) : new Date(),
        });
        recordPollResult('icmp', (Date.now() - t0) / 1000, probe.status !== 'down');
        const res = await applyIcmpResult({
          models,
          redis: stateRedis,
          env,
          device: dev,
          probe,
          sensitivity: icmpCfg.sensitivity,
          collectorId: instanceId,
          onTransition: async (tr) => {
            const alertRes = await handleDeviceStatusTransition({ models, redis: stateRedis, env }, tr);
            await recordEventLog({
              models,
              redis: stateRedis,
              env,
              deviceId: dev.id,
              sourceType: 'monitor',
              severity: tr.toStatus === 'down' ? 'critical' : tr.toStatus === 'warning' ? 'warning' : 'info',
              eventClass: 'probe',
              hostname: dev.name,
              sourceIp: dev.ip_address,
              appName: 'icmp-monitor',
              message: `Device ${dev.name} (${dev.ip_address}) transitioned ${tr.fromStatus} -> ${tr.toStatus}${tr.probe?.error_code ? ` (${tr.probe.error_code})` : ''}`,
              rawPayload: { from: tr.fromStatus, to: tr.toStatus, probe: tr.probe || null },
              alertId: alertRes?.alert?.id ?? null,
              dataSource: 'icmp',
            }).catch(() => {});
            return alertRes;
          },
        });
        await recordCollectorHeartbeat({
          models,
          collectorType: 'icmp',
          instanceId,
          status: 'running',
          lastDataAt: new Date(),
          stats: getIcmpStats(),
        }).catch(() => {});
        return res;
      },
      { env, connection: bullConn, log }
    );
    workers.push(icmpWorker);

    const snmpQueue = queues.get('snmp-poll');
    const snmpWorker = createWorker(
      'snmp-poll',
      async (job) => {
        if (!snmpCfg.enabled) return { skipped: true, reason: 'snmpv3_disabled' };
        if (job.name === 'fanout') {
          const out = await fanOutSnmpCycle({
            models,
            queue: snmpQueue,
            pollClass: job.data.pollClass || 'normal',
            intervalSec: job.data.intervalSec || snmpCfg.normalIntervalSec,
          });
          await recordCollectorHeartbeat({
            models,
            collectorType: 'snmp',
            instanceId,
            status: 'running',
            stats: { ...getSnmpStats(), last_queued: out.queued, bucket: out.bucket },
          }).catch(() => {});
          return out;
        }
        const dev = await models.Device.findByPk(job.data.deviceId, { raw: true });
        if (!dev || !dev.is_monitored || !dev.snmp_enabled || !dev.credential_profile_id) {
          return { skipped: true };
        }
        const now = job.data.bucketTs ? new Date(job.data.bucketTs) : new Date();
        const snmpStart = Date.now();
        if (job.name === 'probe' || job.data.pollClass === 'probe') {
          const res = await probeCapabilities({ models, env, device: dev, now });
          recordPollResult('snmp', (Date.now() - snmpStart) / 1000, Boolean(res.ok));
          if (res.ok) await discoverInterfaces({ models, env, device: dev, now });
          await recordCollectorHeartbeat({
            models,
            collectorType: 'snmp',
            instanceId,
            status: 'running',
            lastDataAt: res.ok ? new Date() : undefined,
            lastError: res.error || null,
            stats: getSnmpStats(),
          }).catch(() => {});
          return { ok: res.ok, snmp: res.capabilities.snmp };
        }
        const pollClass = job.data.pollClass === 'fast' ? 'fast' : 'normal';
        const ctrRes = await pollSnmpCounters({
          models,
          redis: stateRedis,
          env,
          device: dev,
          pollClass,
          now,
        });
        let metRes = null;
        if (pollClass === 'normal') {
          metRes = await pollDeviceMetrics({ models, redis: stateRedis, env, device: dev, now });
        }
        await recordCollectorHeartbeat({
          models,
          collectorType: 'snmp',
          instanceId,
          status: 'running',
          lastDataAt: new Date(),
          stats: getSnmpStats(),
        }).catch(() => {});
        return { counters: ctrRes.written, metrics: metRes ? metRes.written : 0 };
      },
      { env, connection: bullConn, log }
    );
    workers.push(snmpWorker);

    const notifyWorker = createWorker(
      'notify',
      async (job) => {
        const alert = await models.Alert.findByPk(job.data.alertId, {
          include: [{ model: models.Device, as: 'device', attributes: ['name'] }],
        });
        if (!alert) return { skipped: true };
        const plain = alert.get({ plain: true });
        return dispatchAlertNotification({
          models,
          env,
          alert: { ...plain, device_name: plain.device?.name || 'noc' },
          channelId: job.data.channelId,
          kind: job.data.kind,
          deliveryKey: job.data.deliveryKey,
        });
      },
      { env, connection: bullConn, log }
    );
    workers.push(notifyWorker);

    const alertEvalQueue = queues.get('alert-eval');
    const alertEvalWorker = createWorker(
      'alert-eval',
      async (job) => {
        if (job.name === 'sla-sweep') {
          return sweepSlaEscalations({ models, redis: stateRedis, env });
        }
        return { skipped: true };
      },
      { env, connection: bullConn, log }
    );
    workers.push(alertEvalWorker);
    await upsertScheduler(alertEvalQueue, env.DATA_MODE, 'sla-sweep', { every: 60000 }, { name: 'sla-sweep', data: {} });

    const aggregateQueue = queues.get('aggregate');
    const aggregateWorker = createWorker(
      'aggregate',
      async (job) => {
        const resolution = ['1m', '5m', '1h', '1d'].includes(job.data?.resolution) ? job.data.resolution : '1m';
        return runRollupCycle({ sequelize, models, resolution });
      },
      { env, connection: bullConn, log }
    );
    workers.push(aggregateWorker);

    // Short-lived cached allowlist + log settings so ingest workers avoid redundant SELECTs per batch (T-fix-11)
    let cachedIpMap = null;
    let cachedIpMapAt = 0;
    let cachedLogSettings = null;
    let cachedLogSettingsAt = 0;
    const getCachedIpMap = async () => {
      const nowMs = Date.now();
      if (!cachedIpMap || nowMs - cachedIpMapAt > 15000) {
        cachedIpMap = await loadKnownDeviceIpMap(models);
        cachedIpMapAt = nowMs;
      }
      return cachedIpMap;
    };
    const getCachedLogSettings = async () => {
      const nowMs = Date.now();
      if (!cachedLogSettings || nowMs - cachedLogSettingsAt > 15000) {
        cachedLogSettings = await readLogSettings(models);
        cachedLogSettingsAt = nowMs;
      }
      return cachedLogSettings;
    };

    const ingestEventsWorker = createWorker(
      'ingest-events',
      async (job) => {
        if (job.name === 'syslog-batch' && Array.isArray(job.data?.batch)) {
          const [deviceByIp, settings] = await Promise.all([getCachedIpMap(), getCachedLogSettings()]);
          return ingestSyslogBatch({ sequelize, models, redis: stateRedis, env, batch: job.data.batch, deviceByIp, settings });
        }
        return { skipped: true };
      },
      { env, connection: bullConn, log }
    );
    workers.push(ingestEventsWorker);

    const ingestFlowsWorker = createWorker(
      'ingest-flows',
      async (job) => {
        if (job.name === 'flow-batch' && Array.isArray(job.data?.batch)) {
          const deviceByIp = await getCachedIpMap();
          return ingestFlowBatch({ sequelize, models, batch: job.data.batch, deviceByIp });
        }
        return { skipped: true };
      },
      { env, connection: bullConn, log }
    );
    workers.push(ingestFlowsWorker);

    const discoveryQueue = queues.get('discovery');
    const discoveryWorker = createWorker(
      'discovery',
      async (job) => {
        if (job.name === 'topology-discovery') {
          return runTopologyDiscovery({
            models,
            redis: stateRedis,
            env,
            instanceId,
            onUnknownNeighbor: (item) =>
              registerUnknownNeighborIfAuthorized({ models, redis: stateRedis, env }, item),
          });
        }
        if (job.name === 'subnet-sweep-fanout') {
          const intervalMin = await readSubnetSweepIntervalMin(models);
          return fanOutSubnetSweeps({ models, queues, env, intervalMin });
        }
        if (job.name === 'subnet-sweep' && job.data?.subnetId) {
          return sweepSubnet({
            models,
            redis: stateRedis,
            env,
            subnetId: Number(job.data.subnetId),
            instanceId,
          });
        }
        return { skipped: true };
      },
      { env, connection: bullConn, log }
    );
    workers.push(discoveryWorker);
    const discIntRow = await models.SystemSetting.findByPk('discovery.interval_sec', { raw: true });
    const discIntMs = Math.max(30, Number(discIntRow?.value) || 60) * 1000;
    await upsertScheduler(
      discoveryQueue,
      env.DATA_MODE,
      'topology-discovery',
      { every: discIntMs },
      { name: 'topology-discovery', data: {} }
    );
    await upsertScheduler(aggregateQueue, env.DATA_MODE, 'agg-1m', { every: 60000 }, { name: 'rollup', data: { resolution: '1m' } });
    await upsertScheduler(aggregateQueue, env.DATA_MODE, 'agg-5m', { every: 300000 }, { name: 'rollup', data: { resolution: '5m' } });
    await upsertScheduler(aggregateQueue, env.DATA_MODE, 'agg-1h', { every: 900000 }, { name: 'rollup', data: { resolution: '1h' } });
    await upsertScheduler(aggregateQueue, env.DATA_MODE, 'agg-1d', { every: 3600000 }, { name: 'rollup', data: { resolution: '1d' } });

    const maintenanceQueue = queues.get('maintenance');
    const maintenanceWorker = createWorker(
      'maintenance',
      async (job) => {
        if (job.name === 'retention') {
          return runRetentionCycle({ sequelize, models, env, log });
        }
        if (job.name === 'backup') {
          return runBackupMaintenance({ env, log });
        }
        return { skipped: true };
      },
      { env, connection: bullConn, log }
    );
    workers.push(maintenanceWorker);
    await upsertScheduler(
      maintenanceQueue,
      env.DATA_MODE,
      'daily-backup',
      { pattern: '0 2 * * *' },
      { name: 'backup', data: {} }
    );
    await upsertScheduler(
      maintenanceQueue,
      env.DATA_MODE,
      'daily-retention',
      { pattern: '0 3 * * *' },
      { name: 'retention', data: {} }
    );

    await syncSchedulers();
    await recordCollectorHeartbeat({
      models,
      collectorType: 'icmp',
      instanceId,
      status: 'running',
      config: { interval_sec: icmpCfg.intervalSec, probes: icmpCfg.probes },
      stats: getIcmpStats(),
    }).catch(() => {});
    log.info({ intervalSec: icmpCfg.intervalSec, probes: icmpCfg.probes }, 'LIVE ICMP scheduler & worker started');
  }

  // Deterministic DEMO replay ticker (T-116, OQ-21): gently advances primary uplink bandwidth & heartbeat timestamps
  // strictly in DEMO mode when DEMO_FREEZE is off (zero real network packets, R-DATA-03/04).
  const activeTimers = [hbTimer];
  if (env.DATA_MODE === 'demo' && !env.DEMO_FREEZE && process.env.DEMO_FREEZE !== '1') {
    const demoTick = async () => {
      try {
        const now = new Date();
        const step = Math.floor(now.getTime() / 5000);
        // Atomic Redis step guard prevents duplicate DEMO ticks when multiple workers run in --profile scale (T-301)
        const lockKey = modeKey('demo', 'demo-tick', String(step));
        const won = await stateRedis.set(lockKey, instanceId, 'EX', 4, 'NX').catch(() => 'OK');
        if (won !== 'OK') return;
        const tickRng = mulberry32((DEFAULT_DEMO_SEED ^ step) >>> 0);
        const inBps = Math.round(1_450_000_000 + (tickRng() - 0.5) * 140_000_000);
        const outBps = Math.round(645_000_000 + (tickRng() - 0.5) * 60_000_000);

        const primaryIf = await models.DeviceInterface.findByPk(1, { raw: true });
        if (primaryIf) {
          await models.InterfaceMetric.create({
            interface_id: 1,
            in_bps: inBps,
            out_bps: outBps,
            in_pps: Math.round(inBps / 9200),
            out_pps: Math.round(outBps / 8400),
            in_errors: 0,
            out_errors: 0,
            in_discards: 0,
            out_discards: 0,
            oper_status: 'up',
            interval_ms: 5000,
            collected_at: now,
            data_source: 'seed',
          });
        }
        await models.DeviceState.update(
          { last_check_at: now, last_success_at: now, updated_at: now },
          { where: { status: 'up', data_source: 'seed' } }
        );
        await models.CollectorSource.update(
          { last_heartbeat_at: now, last_data_at: now },
          { where: { collector_type: ['icmp', 'snmp', 'syslog', 'netflow'] } }
        );
        await stateRedis
          .publish(
            modeKey('demo', 'realtime'),
            JSON.stringify({
              rooms: ['page:overview'],
              event: 'v1:bandwidth.tick',
              coalesceKey: 'demo:bw',
              payload: { ts: now.toISOString(), in_bps: inBps, out_bps: outBps, simulated: true },
            })
          )
          .catch(() => {});
      } catch (err) {
        log.warn({ err: err.message }, 'DEMO replay tick skipped');
      }
    };
    const demoTimer = setInterval(() => {
      demoTick().catch(() => {});
    }, 5000);
    demoTimer.unref();
    activeTimers.push(demoTimer);
    log.info('Deterministic DEMO replay ticker active (5s cadence; set DEMO_FREEZE=1 to freeze)');
  }

  const metricsServer = await startMetricsServer({
    port: Number(process.env.METRICS_PORT || env.METRICS_PORT || 9102),
    processName: 'worker',
    sequelize,
    queues,
    models,
    log,
  });

  installShutdown({
    workers,
    queues: queues.list(),
    onBeforeClose: [
      () => metricsServer.close(),
      () => { if (appLogSink) appLogSink.uninstall(); },
      () => outbox.stop(),
      async () => {
        await subRedis.unsubscribe(configChannel).catch(() => {});
      },
      () => queues.closeAll(),
    ],
    timers: activeTimers,
    sequelize: { close: closeSequelize },
    redisClients: [subRedis, stateRedis, bullConn],
    log,
    graceMs: 25000,
  });

  log.info(
    { instanceId, mode: env.DATA_MODE, revision: currentRevision },
    'NOC worker process started'
  );
}

startWorker().catch((err) => {
  process.stderr.write(`FATAL: Worker failed to start: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
