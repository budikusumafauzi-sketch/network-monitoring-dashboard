'use strict';
// @ts-check

const crypto = require('crypto');
const ping = require('ping');
const { Transaction } = require('sequelize');
const { modeKey } = require('../config/redis');
const { withTxRetry } = require('../config/database');
const { computeJitterMs } = require('../utils/metrics');
const { SENSITIVITY_PRESETS } = require('../services/settings');
const { jobIds, timeBucket } = require('../queue/queues');
const { formatDeviceCode } = require('../models');

const RELEASE_LOCK_LUA = `
  if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
  else
    return 0
  end
`;

const icmpMetrics = {
  probesTotal: 0,
  probesUp: 0,
  probesDown: 0,
  probesError: 0,
  transitions: 0,
  lockSkipped: 0,
  lastDurationMs: 0,
};

function getIcmpStats() {
  return { ...icmpMetrics };
}

/**
 * Execute default OS-aware ICMP echo probe via retained `ping@0.4.4` (R-GOV-05, SKILL P-04).
 * Never uses shell string concatenation (`ping` uses `child_process.spawn` with argv array).
 * @param {string} host
 * @param {number} probes
 * @param {number} timeoutSec
 */
async function defaultPinger(host, probes, timeoutSec) {
  const isWin = process.platform === 'win32';
  const extra = isWin
    ? ['-n', String(probes), '-w', String(Math.round(timeoutSec * 1000))]
    : ['-c', String(probes), '-i', '0.2', '-W', String(Math.max(1, Math.round(timeoutSec)))];

  // Hard wrapper timer so a stuck ping binary cannot hang past timeout (R-REL-01, R-REL-06)
  const hardMs = Math.max(3000, Math.round(probes * timeoutSec * 1000 + 2000));
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    return await Promise.race([
      ping.promise.probe(host, { timeout: timeoutSec, extra }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('ICMP hard timeout'), { code: 'ETIMEDOUT' })), hardMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run a single ICMP probe batch against `host` using injectable `pinger` (TEST-NET safe per TODO §6).
 * Reports reachability, RTT, jitter, and packet loss only (R-DATA-11).
 * @param {string} host
 * @param {{ probes?: number, timeoutSec?: number, pinger?: (host: string, probes: number, timeoutSec: number) => Promise<any>, now?: Date }} [opts]
 */
async function probeIcmp(host, opts = {}) {
  const probes = Math.min(5, Math.max(1, Number(opts.probes) || 3));
  const timeoutSec = Math.min(10, Math.max(1, Number(opts.timeoutSec) || 2));
  const pinger = opts.pinger || defaultPinger;
  const start = Date.now();
  const collectedAt = opts.now || new Date();

  try {
    const res = await pinger(host, probes, timeoutSec);
    const times = Array.isArray(res?.times)
      ? res.times.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
      : Number.isFinite(Number(res?.time)) && Number(res.time) >= 0 && res?.alive
        ? [Number(res.time)]
        : [];

    let lossPct = Number.parseFloat(String(res?.packetLoss ?? ''));
    if (!Number.isFinite(lossPct)) {
      lossPct = times.length > 0 ? ((probes - Math.min(probes, times.length)) / probes) * 100 : res?.alive ? 0 : 100;
    }
    lossPct = Math.max(0, Math.min(100, Number(lossPct.toFixed(2))));

    const probesLost = Math.min(probes, Math.max(0, Math.round((lossPct / 100) * probes)));
    const alive = Boolean(res?.alive) && lossPct < 100;
    const avgRtt =
      times.length > 0
        ? Number((times.reduce((a, b) => a + b, 0) / times.length).toFixed(3))
        : alive && Number.isFinite(Number(res?.avg))
          ? Number(Number(res.avg).toFixed(3))
          : null;
    const jitter = times.length > 0 ? computeJitterMs(times) : null;

    let errorCode = null;
    if (!alive) {
      const out = String(res?.output || '').toLowerCase();
      if (out.includes('unreachable') || out.includes('no route')) {
        errorCode = 'UNREACHABLE';
      } else {
        errorCode = 'ERR_TIMEOUT';
      }
    }

    icmpMetrics.lastDurationMs = Date.now() - start;
    icmpMetrics.probesTotal += 1;
    if (alive) icmpMetrics.probesUp += 1;
    else icmpMetrics.probesDown += 1;

    return {
      alive,
      status: alive ? 'up' : 'down',
      latency_ms: avgRtt,
      jitter_ms: jitter,
      packet_loss_pct: lossPct,
      probes_sent: probes,
      probes_lost: probesLost,
      error_code: errorCode,
      times,
      collected_at: collectedAt,
      duration_ms: icmpMetrics.lastDurationMs,
    };
  } catch (err) {
    icmpMetrics.lastDurationMs = Date.now() - start;
    icmpMetrics.probesTotal += 1;
    icmpMetrics.probesError += 1;
    return {
      alive: false,
      status: 'error',
      latency_ms: null,
      jitter_ms: null,
      packet_loss_pct: 100,
      probes_sent: probes,
      probes_lost: probes,
      error_code: err && err.code === 'ETIMEDOUT' ? 'ERR_TIMEOUT' : 'ERR_PROBE',
      times: [],
      collected_at: collectedAt,
      duration_ms: icmpMetrics.lastDurationMs,
    };
  }
}

/**
 * Acquire a short per-device Redis overlap guard (`SET NX PX`, ADR-23, R-REL-15).
 */
async function acquireDeviceLock(redis, mode, deviceId, ttlMs = 8000) {
  if (!redis) return async () => {};
  const key = modeKey(mode, 'lock', 'icmp', deviceId);
  const token = crypto.randomUUID();
  const ok = await redis.set(key, token, 'PX', ttlMs, 'NX');
  if (ok !== 'OK') return null;
  return async () => {
    try {
      await redis.eval(RELEASE_LOCK_LUA, 1, key, token);
    } catch (_err) {
      // TTL expires automatically if Redis momentarily hiccups
    }
  };
}

/**
 * Compute next DeviceStates status from previous state + probe + sensitivity preset (pure function).
 */
function evaluateIcmpTransition(prev, probe, sensitivity = 'balanced') {
  const preset = SENSITIVITY_PRESETS[sensitivity] || SENSITIVITY_PRESETS.balanced;
  const failThreshold = preset.consecutive_failures || 3;
  const lossWarnPct = preset.packet_loss_warn_pct ?? 2;
  const prevStatus = prev?.status || 'unknown';
  const prevFails = Number(prev?.consecutive_failures || 0);

  if (probe.alive) {
    const nextStatus = probe.packet_loss_pct >= lossWarnPct ? 'warning' : 'up';
    return {
      nextStatus,
      consecutiveFailures: 0,
      errorCode: nextStatus === 'warning' ? 'PARTIAL_LOSS' : null,
      transitioned: prevStatus !== nextStatus,
      recovered: prevStatus === 'down' && (nextStatus === 'up' || nextStatus === 'warning'),
      wentDown: false,
    };
  }

  const consecutiveFailures = prevFails + 1;
  const nextStatus = consecutiveFailures >= failThreshold ? 'down' : prevStatus === 'unknown' ? 'unknown' : prevStatus;
  return {
    nextStatus,
    consecutiveFailures,
    errorCode: probe.error_code || 'ERR_TIMEOUT',
    transitioned: prevStatus !== nextStatus,
    recovered: false,
    wentDown: prevStatus !== 'down' && nextStatus === 'down',
  };
}

/**
 * Persist an ICMP probe result idempotently to `MonitoringChecks` and update `DeviceStates`
 * inside a short READ COMMITTED transaction guarded by a per-device Redis lock (R-REL-03/15, R-DB-06).
 */
async function applyIcmpResult({
  models,
  redis,
  env,
  device,
  probe,
  sensitivity = 'balanced',
  collectorId = 'worker',
  onTransition,
  onPublish,
}) {
  const release = await acquireDeviceLock(redis, env.DATA_MODE, device.id, 8000);
  if (!release) {
    icmpMetrics.lockSkipped += 1;
    return { skipped: true, reason: 'locked' };
  }

  const now = new Date();
  const collectedAt = probe.collected_at instanceof Date ? probe.collected_at : new Date(probe.collected_at || now);

  try {
    const txOut = await withTxRetry(
      async (t) => {
        // Idempotent MonitoringChecks write using unique (device_id, check_type, collected_at) (R-DATA-14)
        await models.sequelize.query(
          `INSERT IGNORE INTO \`MonitoringChecks\`
            (device_id, check_type, status, latency_ms, jitter_ms, packet_loss_pct,
             probes_sent, probes_lost, error_code, collected_at, ingested_at, collector_id, data_source)
           VALUES
            (:device_id, 'icmp', :status, :latency_ms, :jitter_ms, :packet_loss_pct,
             :probes_sent, :probes_lost, :error_code, :collected_at, :ingested_at, :collector_id, 'icmp')`,
          {
            replacements: {
              device_id: device.id,
              status: probe.status,
              latency_ms: probe.latency_ms,
              jitter_ms: probe.jitter_ms,
              packet_loss_pct: probe.packet_loss_pct,
              probes_sent: probe.probes_sent,
              probes_lost: probe.probes_lost,
              error_code: probe.error_code,
              collected_at: collectedAt,
              ingested_at: now,
              collector_id: collectorId,
            },
            transaction: t,
          }
        );

        let state = await models.DeviceState.findByPk(device.id, {
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!state) {
          state = await models.DeviceState.create(
            {
              device_id: device.id,
              status: 'unknown',
              status_since: now,
              consecutive_failures: 0,
              data_source: 'icmp',
              updated_at: now,
            },
            { transaction: t }
          );
        }

        const prevStatus = state.status;
        const evalRes = evaluateIcmpTransition(state, probe, sensitivity);
        const caps = {
          ...(state.capabilities && typeof state.capabilities === 'object' ? state.capabilities : {}),
          icmp: probe.status === 'error' ? 'error' : 'ok',
          icmp_checked_at: now.toISOString(),
        };

        await state.update(
          {
            status: evalRes.nextStatus,
            status_since: evalRes.transitioned ? now : state.status_since,
            last_check_at: collectedAt,
            last_success_at: probe.alive ? collectedAt : state.last_success_at,
            last_rtt_ms: probe.alive ? probe.latency_ms : null,
            last_jitter_ms: probe.alive ? probe.jitter_ms : null,
            last_loss_pct: probe.packet_loss_pct,
            consecutive_failures: evalRes.consecutiveFailures,
            error_code: evalRes.errorCode,
            capabilities: caps,
            data_source: 'icmp',
            updated_at: now,
          },
          { transaction: t }
        );

        if (probe.alive) {
          await models.Device.update({ last_seen_at: collectedAt }, { where: { id: device.id }, transaction: t });
        }

        return {
          prevStatus,
          ...evalRes,
          state: {
            device_id: device.id,
            code: formatDeviceCode(device.id),
            name: device.name,
            ip_address: device.ip_address,
            status: evalRes.nextStatus,
            previous_status: prevStatus,
            last_rtt_ms: probe.alive ? probe.latency_ms : null,
            last_jitter_ms: probe.alive ? probe.jitter_ms : null,
            last_loss_pct: probe.packet_loss_pct,
            consecutive_failures: evalRes.consecutiveFailures,
            error_code: evalRes.errorCode,
            last_check_at: collectedAt.toISOString(),
            data_source: 'icmp',
          },
        };
      },
      { sequelize: models.sequelize, isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }
    );

    if (txOut.transitioned) {
      icmpMetrics.transitions += 1;
      if (typeof onTransition === 'function') {
        await onTransition({ device, probe, ...txOut });
      }
    }

    // Publish real-time `v1:device.state` delta over Redis pub/sub (or direct callback)
    const rtMessage = {
      rooms: ['page:overview', 'page:devices', 'page:topology', `device:${device.id}`],
      event: 'v1:device.state',
      coalesceKey: `dev-state:${device.id}`,
      payload: txOut.state,
    };
    if (typeof onPublish === 'function') {
      await onPublish(rtMessage);
    } else if (redis) {
      await redis.publish(modeKey(env.DATA_MODE, 'realtime'), JSON.stringify(rtMessage)).catch(() => {});
    }

    return { skipped: false, ...txOut };
  } finally {
    await release();
  }
}

/**
 * Fan out one BullMQ `icmp-probe` job per monitored device with deterministic per-bucket `jobId` (R-REL-05).
 */
async function fanOutIcmpCycle({ models, queue, intervalSec = 5, nowMs = Date.now(), probes = 3 }) {
  const bucket = timeBucket(intervalSec, nowMs);
  const devices = await models.Device.findAll({
    where: { is_monitored: true, icmp_enabled: true },
    attributes: ['id', 'name', 'ip_address', 'polling_interval_sec'],
    raw: true,
  });

  if (devices.length === 0) return { bucket, queued: 0 };

  const jobs = devices.map((d) => ({
    name: 'probe',
    data: {
      deviceId: d.id,
      ip: d.ip_address,
      name: d.name,
      probes,
      bucketTs: bucket * intervalSec * 1000,
    },
    opts: {
      jobId: jobIds.icmp(d.id, bucket),
    },
  }));

  await queue.addBulk(jobs);
  return { bucket, queued: jobs.length };
}

/**
 * Upsert collector heartbeat & stats into `CollectorSources` (R-DATA-07, R-REL-13).
 */
async function recordCollectorHeartbeat({
  models,
  collectorType,
  instanceId,
  status = 'running',
  config = null,
  stats = null,
  lastDataAt = null,
  lastError = null,
}) {
  const now = new Date();
  await models.sequelize.query(
    `INSERT INTO \`CollectorSources\`
      (collector_type, instance_id, is_enabled, config, status, last_heartbeat_at, last_data_at, last_error, stats, updated_at)
     VALUES
      (:collector_type, :instance_id, 1, CAST(:config AS JSON), :status, :now, :last_data_at, :last_error, CAST(:stats AS JSON), :now)
     ON DUPLICATE KEY UPDATE
      status = VALUES(status),
      last_heartbeat_at = VALUES(last_heartbeat_at),
      last_data_at = COALESCE(VALUES(last_data_at), last_data_at),
      last_error = VALUES(last_error),
      stats = COALESCE(VALUES(stats), stats),
      updated_at = VALUES(updated_at)`,
    {
      replacements: {
        collector_type: collectorType,
        instance_id: String(instanceId).slice(0, 64),
        config: config ? JSON.stringify(config) : null,
        status,
        now,
        last_data_at: lastDataAt,
        last_error: lastError ? String(lastError).slice(0, 255) : null,
        stats: stats ? JSON.stringify(stats) : null,
      },
    }
  );
}

/**
 * Read active ICMP settings (`polling.interval_sec`, `polling.icmp_probes`, `alerting.sensitivity`).
 */
async function readIcmpSettings(models) {
  const rows = await models.SystemSetting.findAll({
    where: {
      setting_key: ['polling.interval_sec', 'polling.icmp_probes', 'alerting.sensitivity'],
    },
    raw: true,
  });
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.value]));
  return {
    intervalSec: Math.max(5, Number(map['polling.interval_sec']) || 5),
    probes: Math.min(5, Math.max(1, Number(map['polling.icmp_probes']) || 3)),
    sensitivity:
      typeof map['alerting.sensitivity'] === 'string' && SENSITIVITY_PRESETS[map['alerting.sensitivity']]
        ? map['alerting.sensitivity']
        : 'balanced',
  };
}

module.exports = {
  probeIcmp,
  defaultPinger,
  acquireDeviceLock,
  evaluateIcmpTransition,
  applyIcmpResult,
  fanOutIcmpCycle,
  recordCollectorHeartbeat,
  readIcmpSettings,
  getIcmpStats,
};
