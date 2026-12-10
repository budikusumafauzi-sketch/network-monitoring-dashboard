'use strict';
// @ts-check

const { QueryTypes } = require('sequelize');
const { computeNetworkHealth, evaluateCollectorFreshness, resolveQueryNow } = require('../utils/metrics');

const RESOLUTION_SEC = Object.freeze({
  '1m': 60,
  '5m': 300,
  '1h': 3600,
  '1d': 86400,
});

const RANGE_SPEC = Object.freeze({
  '1h': { windowSec: 3600, resolution: '1m' },
  '6h': { windowSec: 6 * 3600, resolution: '5m' },
  '24h': { windowSec: 24 * 3600, resolution: '5m' },
  '7d': { windowSec: 7 * 86400, resolution: '1h' },
  '30d': { windowSec: 30 * 86400, resolution: '1d' },
});

const SEVERITY_CODE = Object.freeze({
  critical: 1,
  warning: 2,
  info: 3,
});

const MAX_SERIES_POINTS = 600;

/**
 * Floor a UTC timestamp to the start of a rollup bucket (`1m`/`5m`/`1h`/`1d`).
 * @param {Date | number} input
 * @param {'1m'|'5m'|'1h'|'1d'} resolution
 * @returns {Date}
 */
function floorBucketUtc(input, resolution) {
  const sec = RESOLUTION_SEC[resolution];
  if (!sec) throw new Error(`Unsupported resolution: ${resolution}`);
  const ms = input instanceof Date ? input.getTime() : Number(input);
  const stepMs = sec * 1000;
  return new Date(Math.floor(ms / stepMs) * stepMs);
}

/**
 * Format Date as MySQL DATETIME UTC string (`YYYY-MM-DD HH:MM:SS` or `.mmm`).
 * @param {Date} d
 * @param {boolean} [ms]
 * @returns {string}
 */
function toMysqlUtc(d, ms = false) {
  const iso = d.toISOString();
  return ms ? `${iso.slice(0, 10)} ${iso.slice(11, 23)}` : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

/**
 * Compute nearest-rank percentile on a numeric array (null if empty).
 * @param {number[]} values
 * @param {number} p  0..100
 * @returns {number | null}
 */
function percentile(values, p) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  if (nums.length === 1) return nums[0];
  const idx = Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1));
  return nums[idx];
}

/**
 * Derive authoritative Network Health caption (DESIGN §8.1).
 * @param {number | null} health
 * @returns {string}
 */
function healthCaption(health) {
  if (health === null || health === undefined || !Number.isFinite(health)) return 'No telemetry data';
  if (health >= 95) return 'All systems operational';
  if (health >= 80) return 'Partial degradation';
  return 'Major degradation';
}

/**
 * Compute authoritative 1-decimal Network Health percentage (DESIGN §8.1).
 * @param {{
 *   devicesUp: number,
 *   devicesMonitored: number,
 *   linksUp?: number | null,
 *   linksTotal?: number | null,
 *   p95RttMs?: number | null,
 *   lossPct?: number | null,
 *   weights?: { availability?: number, links?: number, quality?: number },
 *   rttCritMs?: number,
 *   lossCritPct?: number,
 * }} input
 * @returns {number | null}
 */
function computeAuthoritativeHealth(input) {
  const raw = computeNetworkHealth({
    devicesUp: input.devicesUp,
    devicesTotal: input.devicesMonitored,
    linksUp: input.linksUp ?? null,
    linksTotal: input.linksTotal ?? null,
    meanRttMs: input.p95RttMs ?? null,
    meanLossPct: input.lossPct ?? null,
    weights: input.weights || {},
    rttCritMs: input.rttCritMs ?? 100,
    lossCritPct: input.lossCritPct ?? 5,
  });
  return raw === null ? null : Number(raw.toFixed(1));
}

/**
 * Batch idempotent upsert into `MetricRollups` (`INSERT ... ON DUPLICATE KEY UPDATE`).
 * @param {import('sequelize').Sequelize} sequelize
 * @param {Array<{
 *   scope: 'network'|'device'|'interface'|'link'|'events'|'alerts',
 *   scope_id: number,
 *   metric: string,
 *   resolution: '1m'|'5m'|'1h'|'1d',
 *   bucket_start: Date,
 *   avg: number,
 *   min: number,
 *   max: number,
 *   p95?: number | null,
 *   sum: number,
 *   count: number,
 * }>} rows
 * @param {Date} [now]
 * @returns {Promise<number>}
 */
async function upsertRollups(sequelize, rows, now = new Date()) {
  if (!rows || rows.length === 0) return 0;
  const nowStr = toMysqlUtc(now, true);
  let total = 0;

  // Chunk at 200 rows to stay well below MySQL max_allowed_packet & placeholder limits
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const placeholders = [];
    const replacements = [];
    for (const r of chunk) {
      placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      replacements.push(
        r.scope,
        Math.max(0, Math.trunc(Number(r.scope_id) || 0)),
        r.metric,
        r.resolution,
        toMysqlUtc(r.bucket_start, false),
        Number(r.avg),
        Number(r.min),
        Number(r.max),
        r.p95 === null || r.p95 === undefined ? null : Number(r.p95),
        Number(r.sum),
        Math.max(0, Math.trunc(Number(r.count) || 0)),
        nowStr
      );
    }
    await sequelize.query(
      `INSERT INTO MetricRollups
        (scope, scope_id, metric, resolution, bucket_start, avg, min, max, p95, \`sum\`, \`count\`, updated_at)
       VALUES ${placeholders.join(', ')}
       ON DUPLICATE KEY UPDATE
        avg = VALUES(avg),
        min = VALUES(min),
        max = VALUES(max),
        p95 = VALUES(p95),
        \`sum\` = VALUES(\`sum\`),
        \`count\` = VALUES(\`count\`),
        updated_at = VALUES(updated_at)`,
      { replacements, type: QueryTypes.INSERT }
    );
    total += chunk.length;
  }
  return total;
}

/**
 * Safely check whether an optional P1 table (`NetworkLinks`, `EventLogs`) exists yet.
 * @param {import('sequelize').Sequelize} sequelize
 * @param {string} tableName
 * @returns {Promise<boolean>}
 */
async function hasTable(sequelize, tableName) {
  const rows = await sequelize.query(
    'SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER(?) LIMIT 1',
    { replacements: [tableName], type: QueryTypes.SELECT }
  );
  return rows.length > 0;
}

/**
 * Read health weights & SLA thresholds from `SystemSettings`.
 * @param {any} models
 */
async function readHealthSettings(models) {
  const keys = [
    'health.weights',
    'health.rtt_crit_ms',
    'health.loss_crit_pct',
    'sla.target_availability_pct',
    'polling.interval_sec',
  ];
  const rows = await models.SystemSetting.findAll({ where: { setting_key: keys }, raw: true });
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.value]));
  const w = map['health.weights'] || {};
  return {
    weights: {
      availability: Number.isFinite(Number(w.availability)) ? Number(w.availability) : 0.7,
      links: Number.isFinite(Number(w.links)) ? Number(w.links) : 0.15,
      quality: Number.isFinite(Number(w.quality)) ? Number(w.quality) : 0.15,
    },
    rttCritMs: Number.isFinite(Number(map['health.rtt_crit_ms'])) ? Number(map['health.rtt_crit_ms']) : 100,
    lossCritPct: Number.isFinite(Number(map['health.loss_crit_pct'])) ? Number(map['health.loss_crit_pct']) : 5,
    slaTargetPct: Number.isFinite(Number(map['sla.target_availability_pct']))
      ? Number(map['sla.target_availability_pct'])
      : 99.9,
    pollingIntervalSec: Math.max(5, Number(map['polling.interval_sec']) || 5),
  };
}

/**
 * Compute authoritative live/current Network Health & 30d availability snapshot (DESIGN §8.1 & §8.3).
 * Used identically across PG-1 Overview and PG-2 Devices (`R-DATA-09`).
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, now?: Date, env?: any }} ctx
 */
async function computeCurrentNetworkHealth({ sequelize, models, now: explicitNow, env }) {
  const now = await resolveQueryNow({ models, env, now: explicitNow });
  const cfg = await readHealthSettings(models);
  const win5m = new Date(now.getTime() - 5 * 60 * 1000);
  const win30d = new Date(now.getTime() - 30 * 86400 * 1000);

  // Device status snapshot (exclude status='unknown' from A denominator per DESIGN §8.1)
  const devRows = await sequelize.query(
    `SELECT ds.status, COUNT(*) AS cnt, MAX(ds.last_check_at) AS latest_check
     FROM Devices d
     INNER JOIN DeviceStates ds ON ds.device_id = d.id
     WHERE d.is_monitored = 1
     GROUP BY ds.status`,
    { type: QueryTypes.SELECT }
  );

  let up = 0;
  let warning = 0;
  let down = 0;
  let unknown = 0;
  /** @type {Date | null} */
  let latestCheck = null;
  for (const r of /** @type {any[]} */ (devRows)) {
    const c = Number(r.cnt) || 0;
    if (r.status === 'up') up += c;
    else if (r.status === 'warning') warning += c;
    else if (r.status === 'down') down += c;
    else unknown += c;
    if (r.latest_check) {
      const dt = new Date(r.latest_check);
      if (!latestCheck || dt > latestCheck) latestCheck = dt;
    }
  }
  // Warning devices are reachable (up with elevated latency/partial loss)
  const devicesUp = up + warning;
  const devicesMonitored = devicesUp + down;
  const totalDevices = devicesMonitored + unknown;

  // Topology links (omit L term if NetworkLinks absent or empty)
  let linksUp = null;
  let linksTotal = null;
  if (await hasTable(sequelize, 'NetworkLinks')) {
    const lr = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status IN ('up','degraded') THEN 1 ELSE 0 END) AS up_cnt
         FROM NetworkLinks`,
        { type: QueryTypes.SELECT }
      )
    );
    const lt = Number(lr[0]?.total || 0);
    if (lt > 0) {
      linksTotal = lt;
      linksUp = Number(lr[0]?.up_cnt || 0);
    }
  }

  // 5-min quality metrics over UP/WARNING devices (DESIGN §8.3; offline devices already penalized in A)
  const devRtts = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT mc.device_id,
              AVG(mc.latency_ms) AS avg_rtt,
              AVG(mc.jitter_ms) AS avg_jitter,
              SUM(mc.probes_sent) AS sent,
              SUM(mc.probes_lost) AS lost
       FROM MonitoringChecks mc
       INNER JOIN Devices d ON d.id = mc.device_id
       LEFT JOIN DeviceStates ds ON ds.device_id = d.id
       WHERE d.is_monitored = 1
         AND mc.check_type = 'icmp'
         AND (ds.status IS NULL OR ds.status IN ('up', 'warning'))
         AND mc.status = 'up'
         AND mc.collected_at >= ?
         AND mc.collected_at <= ?
       GROUP BY mc.device_id`,
      { replacements: [toMysqlUtc(win5m, true), toMysqlUtc(now, true)], type: QueryTypes.SELECT }
    )
  );

  let meanRttMs = null;
  let p95RttMs = null;
  let meanJitterMs = null;
  let lossPct = null;

  if (devRtts.length > 0) {
    const rttVals = devRtts.map((r) => (r.avg_rtt === null ? null : Number(r.avg_rtt))).filter((v) => v !== null && Number.isFinite(v));
    const jitVals = devRtts.map((r) => (r.avg_jitter === null ? null : Number(r.avg_jitter))).filter((v) => v !== null && Number.isFinite(v));
    const totalSent = devRtts.reduce((a, r) => a + (Number(r.sent) || 0), 0);
    const totalLost = devRtts.reduce((a, r) => a + (Number(r.lost) || 0), 0);
    if (rttVals.length > 0) {
      meanRttMs = Number((rttVals.reduce((a, b) => a + b, 0) / rttVals.length).toFixed(2));
      p95RttMs = Number((percentile(rttVals, 95) ?? meanRttMs).toFixed(2));
    }
    if (jitVals.length > 0) {
      meanJitterMs = Number((jitVals.reduce((a, b) => a + b, 0) / jitVals.length).toFixed(2));
    }
    if (totalSent > 0) {
      lossPct = Number(((totalLost / totalSent) * 100).toFixed(3));
    }
  } else if (devicesMonitored > 0) {
    const stateRtts = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT ds.last_rtt_ms, ds.last_jitter_ms, ds.last_loss_pct
         FROM Devices d
         INNER JOIN DeviceStates ds ON ds.device_id = d.id
         WHERE d.is_monitored = 1 AND ds.status IN ('up','warning')`,
        { type: QueryTypes.SELECT }
      )
    );
    const rttVals = stateRtts.map((r) => (r.last_rtt_ms === null ? null : Number(r.last_rtt_ms))).filter((v) => v !== null && Number.isFinite(v));
    const jitVals = stateRtts.map((r) => (r.last_jitter_ms === null ? null : Number(r.last_jitter_ms))).filter((v) => v !== null && Number.isFinite(v));
    const lossVals = stateRtts.map((r) => (r.last_loss_pct === null ? null : Number(r.last_loss_pct))).filter((v) => v !== null && Number.isFinite(v));
    if (rttVals.length > 0) {
      meanRttMs = Number((rttVals.reduce((a, b) => a + b, 0) / rttVals.length).toFixed(2));
      p95RttMs = Number((percentile(rttVals, 95) ?? meanRttMs).toFixed(2));
    }
    if (jitVals.length > 0) {
      meanJitterMs = Number((jitVals.reduce((a, b) => a + b, 0) / jitVals.length).toFixed(2));
    }
    if (lossVals.length > 0) {
      lossPct = Number((lossVals.reduce((a, b) => a + b, 0) / lossVals.length).toFixed(3));
    }
  }

  // 30d network availability: prefer MetricRollups if populated, else raw MonitoringChecks
  let availability30d = null;
  const avRows = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT SUM(\`sum\`) AS up_sum, SUM(\`count\`) AS tot_cnt
       FROM MetricRollups
       WHERE scope = 'network' AND scope_id = 0 AND metric = 'network.availability'
         AND resolution = '1h' AND bucket_start >= ? AND bucket_start <= ?`,
      { replacements: [toMysqlUtc(win30d, false), toMysqlUtc(now, false)], type: QueryTypes.SELECT }
    )
  );
  if (Number(avRows[0]?.tot_cnt || 0) > 0) {
    availability30d = Number((Number(avRows[0].up_sum) / Number(avRows[0].tot_cnt)).toFixed(3));
  } else {
    const rawAv = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT COUNT(*) AS tot,
                SUM(CASE WHEN status = 'up' THEN 1 ELSE 0 END) AS up_cnt
         FROM MonitoringChecks mc
         INNER JOIN Devices d ON d.id = mc.device_id
         WHERE d.is_monitored = 1 AND mc.check_type = 'icmp'
           AND mc.collected_at >= ? AND mc.collected_at <= ?`,
        { replacements: [toMysqlUtc(win30d, true), toMysqlUtc(now, true)], type: QueryTypes.SELECT }
      )
    );
    const tot = Number(rawAv[0]?.tot || 0);
    if (tot > 0) {
      availability30d = Number(((Number(rawAv[0].up_cnt) / tot) * 100).toFixed(3));
    } else if (devicesMonitored > 0) {
      availability30d = Number(((devicesUp / devicesMonitored) * 100).toFixed(3));
    }
  }

  const health = computeAuthoritativeHealth({
    devicesUp,
    devicesMonitored,
    linksUp,
    linksTotal,
    p95RttMs,
    lossPct,
    weights: cfg.weights,
    rttCritMs: cfg.rttCritMs,
    lossCritPct: cfg.lossCritPct,
  });

  const staleThresholdMs = cfg.pollingIntervalSec * 3 * 1000;
  let freshness = 'no_data';
  if (models?.CollectorSource) {
    const icmpCols = await models.CollectorSource.findAll({ where: { collector_type: 'icmp' }, raw: true });
    if (icmpCols.length > 0) {
      const icmpState = evaluateCollectorFreshness(icmpCols, { nowMs: now.getTime(), mode: env?.DATA_MODE });
      if (icmpState === 'collector_disconnected') {
        freshness = 'collector_disconnected';
      }
    }
  }
  if (freshness !== 'collector_disconnected' && health !== null) {
    if (env?.DATA_MODE === 'demo') freshness = 'fresh';
    else if (latestCheck && now.getTime() - latestCheck.getTime() <= staleThresholdMs) freshness = 'fresh';
    else freshness = 'stale';
  }

  return {
    health,
    caption: healthCaption(health),
    availability_30d_pct: availability30d,
    sla_target_pct: cfg.slaTargetPct,
    sla_compliant: availability30d === null ? null : availability30d >= cfg.slaTargetPct,
    components: {
      devices_up: devicesUp,
      devices_up_healthy: up,
      devices_warning: warning,
      devices_down: down,
      devices_unknown: unknown,
      devices_monitored: devicesMonitored,
      devices_total: totalDevices,
      links_up: linksUp,
      links_total: linksTotal,
      mean_rtt_ms: meanRttMs,
      p95_rtt_ms: p95RttMs,
      mean_jitter_ms: meanJitterMs,
      loss_pct: lossPct,
      weights: cfg.weights,
    },
    as_of: (latestCheck || now).toISOString(),
    freshness,
  };
}

/**
 * Compute and idempotently upsert all rollup metrics for a single `(resolution, bucketStart)` window.
 * Covers: `device.rtt_ms`, `device.availability`, `interface.in_bps`, `interface.out_bps`,
 * `network.*` (health, availability, rtt_ms, jitter_ms, loss_pct, devices_up, devices_down, links_up),
 * `alerts.opened`, `alerts.mttr_s`, and `events.rate`.
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, resolution: '1m'|'5m'|'1h'|'1d', bucketStart: Date, now?: Date }} ctx
 */
async function rollupBucket({ sequelize, models, resolution, bucketStart, now = new Date() }) {
  const sec = RESOLUTION_SEC[resolution];
  if (!sec) throw new Error(`Unsupported resolution: ${resolution}`);
  const start = floorBucketUtc(bucketStart, resolution);
  const end = new Date(start.getTime() + sec * 1000);
  const startStr = toMysqlUtc(start, true);
  const endStr = toMysqlUtc(end, true);
  const cfg = await readHealthSettings(models);

  /** @type {any[]} */
  const rollups = [];

  // 1. Device checks (device.rtt_ms, device.availability)
  const devChecks = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT mc.device_id,
              COUNT(*) AS tot,
              SUM(CASE WHEN mc.status = 'up' THEN 1 ELSE 0 END) AS up_cnt,
              AVG(CASE WHEN mc.status = 'up' THEN mc.latency_ms END) AS avg_rtt,
              MIN(CASE WHEN mc.status = 'up' THEN mc.latency_ms END) AS min_rtt,
              MAX(CASE WHEN mc.status = 'up' THEN mc.latency_ms END) AS max_rtt,
              SUM(CASE WHEN mc.status = 'up' AND mc.latency_ms IS NOT NULL THEN mc.latency_ms ELSE 0 END) AS sum_rtt,
              SUM(CASE WHEN mc.status = 'up' AND mc.latency_ms IS NOT NULL THEN 1 ELSE 0 END) AS rtt_cnt,
              AVG(CASE WHEN mc.status = 'up' THEN mc.jitter_ms END) AS avg_jitter,
              MIN(CASE WHEN mc.status = 'up' THEN mc.jitter_ms END) AS min_jitter,
              MAX(CASE WHEN mc.status = 'up' THEN mc.jitter_ms END) AS max_jitter,
              SUM(mc.probes_sent) AS sent,
              SUM(mc.probes_lost) AS lost
       FROM MonitoringChecks mc
       INNER JOIN Devices d ON d.id = mc.device_id
       WHERE d.is_monitored = 1 AND mc.check_type = 'icmp'
         AND mc.collected_at >= ? AND mc.collected_at < ?
       GROUP BY mc.device_id`,
      { replacements: [startStr, endStr], type: QueryTypes.SELECT }
    )
  );

  let netUpChecks = 0;
  let netTotChecks = 0;
  let netSent = 0;
  let netLost = 0;
  const upDevRtts = [];
  const upDevJitters = [];
  let bucketDevicesUp = 0;
  let bucketDevicesDown = 0;

  for (const r of devChecks) {
    const tot = Number(r.tot) || 0;
    const upCnt = Number(r.up_cnt) || 0;
    netTotChecks += tot;
    netUpChecks += upCnt;
    netSent += Number(r.sent) || 0;
    netLost += Number(r.lost) || 0;
    if (upCnt > 0) bucketDevicesUp += 1;
    else bucketDevicesDown += 1;

    const avPct = tot > 0 ? (upCnt / tot) * 100 : 0;
    rollups.push({
      scope: 'device',
      scope_id: Number(r.device_id),
      metric: 'device.availability',
      resolution,
      bucket_start: start,
      avg: avPct,
      min: upCnt === tot ? 100 : 0,
      max: upCnt > 0 ? 100 : 0,
      p95: null,
      sum: upCnt * 100,
      count: tot,
    });

    const rttCnt = Number(r.rtt_cnt) || 0;
    if (rttCnt > 0 && r.avg_rtt !== null) {
      const avgRtt = Number(r.avg_rtt);
      upDevRtts.push(avgRtt);
      rollups.push({
        scope: 'device',
        scope_id: Number(r.device_id),
        metric: 'device.rtt_ms',
        resolution,
        bucket_start: start,
        avg: avgRtt,
        min: Number(r.min_rtt),
        max: Number(r.max_rtt),
        p95: null,
        sum: Number(r.sum_rtt),
        count: rttCnt,
      });
    }
    if (r.avg_jitter !== null) upDevJitters.push(Number(r.avg_jitter));
  }

  // 2. Network-level aggregates
  let linksUp = null;
  let linksTotal = null;
  if (await hasTable(sequelize, 'NetworkLinks')) {
    const lr = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status IN ('up','degraded') THEN 1 ELSE 0 END) AS up_cnt
         FROM NetworkLinks`,
        { type: QueryTypes.SELECT }
      )
    );
    const lt = Number(lr[0]?.total || 0);
    if (lt > 0) {
      linksTotal = lt;
      linksUp = Number(lr[0]?.up_cnt || 0);
      rollups.push({
        scope: 'network',
        scope_id: 0,
        metric: 'network.links_up',
        resolution,
        bucket_start: start,
        avg: linksUp,
        min: linksUp,
        max: linksUp,
        p95: null,
        sum: linksUp,
        count: 1,
      });
    }
  }

  if (netTotChecks > 0) {
    const netAv = (netUpChecks / netTotChecks) * 100;
    rollups.push(
      {
        scope: 'network',
        scope_id: 0,
        metric: 'network.availability',
        resolution,
        bucket_start: start,
        avg: netAv,
        min: netAv,
        max: netAv,
        p95: null,
        sum: netUpChecks * 100,
        count: netTotChecks,
      },
      {
        scope: 'network',
        scope_id: 0,
        metric: 'network.devices_up',
        resolution,
        bucket_start: start,
        avg: bucketDevicesUp,
        min: bucketDevicesUp,
        max: bucketDevicesUp,
        p95: null,
        sum: bucketDevicesUp,
        count: 1,
      },
      {
        scope: 'network',
        scope_id: 0,
        metric: 'network.devices_down',
        resolution,
        bucket_start: start,
        avg: bucketDevicesDown,
        min: bucketDevicesDown,
        max: bucketDevicesDown,
        p95: null,
        sum: bucketDevicesDown,
        count: 1,
      }
    );

    const p95Rtt = upDevRtts.length > 0 ? percentile(upDevRtts, 95) : null;
    if (upDevRtts.length > 0) {
      const sumR = upDevRtts.reduce((a, b) => a + b, 0);
      rollups.push({
        scope: 'network',
        scope_id: 0,
        metric: 'network.rtt_ms',
        resolution,
        bucket_start: start,
        avg: sumR / upDevRtts.length,
        min: Math.min(...upDevRtts),
        max: Math.max(...upDevRtts),
        p95: p95Rtt,
        sum: sumR,
        count: upDevRtts.length,
      });
    }

    if (upDevJitters.length > 0) {
      const sumJ = upDevJitters.reduce((a, b) => a + b, 0);
      rollups.push({
        scope: 'network',
        scope_id: 0,
        metric: 'network.jitter_ms',
        resolution,
        bucket_start: start,
        avg: sumJ / upDevJitters.length,
        min: Math.min(...upDevJitters),
        max: Math.max(...upDevJitters),
        p95: percentile(upDevJitters, 95),
        sum: sumJ,
        count: upDevJitters.length,
      });
    }

    const lossPct = netSent > 0 ? (netLost / netSent) * 100 : null;
    if (lossPct !== null) {
      rollups.push({
        scope: 'network',
        scope_id: 0,
        metric: 'network.loss_pct',
        resolution,
        bucket_start: start,
        avg: lossPct,
        min: lossPct,
        max: lossPct,
        p95: null,
        sum: netLost,
        count: netSent,
      });
    }

    const h = computeAuthoritativeHealth({
      devicesUp: bucketDevicesUp,
      devicesMonitored: bucketDevicesUp + bucketDevicesDown,
      linksUp,
      linksTotal,
      p95RttMs: p95Rtt,
      lossPct,
      weights: cfg.weights,
      rttCritMs: cfg.rttCritMs,
      lossCritPct: cfg.lossCritPct,
    });
    if (h !== null) {
      rollups.push({
        scope: 'network',
        scope_id: 0,
        metric: 'network.health',
        resolution,
        bucket_start: start,
        avg: h,
        min: h,
        max: h,
        p95: null,
        sum: h,
        count: 1,
      });
    }
  }

  // 3. Interface traffic aggregation (interface.in_bps, interface.out_bps)
  const ifRows = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT interface_id,
              COUNT(*) AS cnt,
              AVG(in_bps) AS avg_in, MIN(in_bps) AS min_in, MAX(in_bps) AS max_in, SUM(in_bps) AS sum_in,
              AVG(out_bps) AS avg_out, MIN(out_bps) AS min_out, MAX(out_bps) AS max_out, SUM(out_bps) AS sum_out
       FROM InterfaceMetrics
       WHERE collected_at >= ? AND collected_at < ?
       GROUP BY interface_id`,
      { replacements: [startStr, endStr], type: QueryTypes.SELECT }
    )
  );
  for (const r of ifRows) {
    const cnt = Number(r.cnt) || 0;
    if (cnt === 0) continue;
    rollups.push(
      {
        scope: 'interface',
        scope_id: Number(r.interface_id),
        metric: 'interface.in_bps',
        resolution,
        bucket_start: start,
        avg: Number(r.avg_in),
        min: Number(r.min_in),
        max: Number(r.max_in),
        p95: null,
        sum: Number(r.sum_in),
        count: cnt,
      },
      {
        scope: 'interface',
        scope_id: Number(r.interface_id),
        metric: 'interface.out_bps',
        resolution,
        bucket_start: start,
        avg: Number(r.avg_out),
        min: Number(r.min_out),
        max: Number(r.max_out),
        p95: null,
        sum: Number(r.sum_out),
        count: cnt,
      }
    );
  }

  // 4. Alerts opened & MTTR
  const alertOpened = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT severity, COUNT(*) AS cnt
       FROM Alerts
       WHERE triggered_at >= ? AND triggered_at < ?
       GROUP BY severity`,
      { replacements: [startStr, endStr], type: QueryTypes.SELECT }
    )
  );
  for (const r of alertOpened) {
    const code = SEVERITY_CODE[r.severity];
    if (!code) continue;
    const cnt = Number(r.cnt) || 0;
    rollups.push({
      scope: 'alerts',
      scope_id: code,
      metric: 'alerts.opened',
      resolution,
      bucket_start: start,
      avg: cnt,
      min: cnt,
      max: cnt,
      p95: null,
      sum: cnt,
      count: cnt,
    });
  }

  const alertMttr = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT COUNT(*) AS cnt,
              AVG(TIMESTAMPDIFF(MICROSECOND, triggered_at, resolved_at) / 1000000.0) AS avg_s,
              MIN(TIMESTAMPDIFF(MICROSECOND, triggered_at, resolved_at) / 1000000.0) AS min_s,
              MAX(TIMESTAMPDIFF(MICROSECOND, triggered_at, resolved_at) / 1000000.0) AS max_s,
              SUM(TIMESTAMPDIFF(MICROSECOND, triggered_at, resolved_at) / 1000000.0) AS sum_s
       FROM Alerts
       WHERE status = 'resolved' AND resolved_at >= ? AND resolved_at < ? AND resolved_at >= triggered_at`,
      { replacements: [startStr, endStr], type: QueryTypes.SELECT }
    )
  );
  if (Number(alertMttr[0]?.cnt || 0) > 0) {
    rollups.push({
      scope: 'alerts',
      scope_id: 0,
      metric: 'alerts.mttr_s',
      resolution,
      bucket_start: start,
      avg: Number(alertMttr[0].avg_s),
      min: Number(alertMttr[0].min_s),
      max: Number(alertMttr[0].max_s),
      p95: null,
      sum: Number(alertMttr[0].sum_s),
      count: Number(alertMttr[0].cnt),
    });
  }

  // 5. EventLogs rate per severity (when T-106 table exists)
  if (await hasTable(sequelize, 'EventLogs')) {
    const evRows = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT severity, SUM(occurrence_count) AS total_occ
         FROM EventLogs
         WHERE occurred_at >= ? AND occurred_at < ?
         GROUP BY severity`,
        { replacements: [startStr, endStr], type: QueryTypes.SELECT }
      )
    );
    for (const r of evRows) {
      const code = SEVERITY_CODE[r.severity];
      if (!code) continue;
      const tot = Number(r.total_occ) || 0;
      const rate = tot / sec;
      rollups.push({
        scope: 'events',
        scope_id: code,
        metric: 'events.rate',
        resolution,
        bucket_start: start,
        avg: rate,
        min: rate,
        max: rate,
        p95: null,
        sum: tot,
        count: 1,
      });
    }
  }

  const upserted = await upsertRollups(sequelize, rollups, now);
  return { resolution, bucket_start: start.toISOString(), upserted };
}

/**
 * Recompute the last 2 buckets (current + previous) for late-arriving samples (TASK T-105).
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, resolution: '1m'|'5m'|'1h'|'1d', now?: Date }} ctx
 */
async function runRollupCycle({ sequelize, models, resolution, now = new Date() }) {
  const sec = RESOLUTION_SEC[resolution];
  const curr = floorBucketUtc(now, resolution);
  const prev = new Date(curr.getTime() - sec * 1000);
  const rPrev = await rollupBucket({ sequelize, models, resolution, bucketStart: prev, now });
  const rCurr = await rollupBucket({ sequelize, models, resolution, bucketStart: curr, now });
  return { resolution, buckets: [rPrev, rCurr], totalUpserted: rPrev.upserted + rCurr.upserted };
}

/**
 * Decimate a time-series array cleanly to at most `maxPoints` while preserving min/max endpoints.
 * @template T
 * @param {T[]} points
 * @param {number} [maxPoints]
 * @returns {T[]}
 */
function decimatePoints(points, maxPoints = MAX_SERIES_POINTS) {
  if (points.length <= maxPoints) return points;
  const step = points.length / maxPoints;
  const out = [];
  for (let i = 0; i < maxPoints; i += 1) {
    out.push(points[Math.min(points.length - 1, Math.floor(i * step))]);
  }
  return out;
}

/**
 * Query bandwidth time-series for the selected uplink (or default primary uplink), decimated <= 600 points.
 * Falls back to raw `InterfaceMetrics` if no `MetricRollups` rows exist for that range yet.
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, env: any, interfaceId?: number | null, range?: string, now?: Date }} ctx
 */
async function getBandwidthSeries({ sequelize, models, env, interfaceId, range = '1h', now: explicitNow }) {
  const now = await resolveQueryNow({ models, env, now: explicitNow });
  const spec = RANGE_SPEC[range] || RANGE_SPEC['1h'];
  const effectiveRange = Object.prototype.hasOwnProperty.call(RANGE_SPEC, range) ? range : '1h';
  const start = new Date(now.getTime() - spec.windowSec * 1000);
  let snmpColState = 'not_configured';
  if (models?.CollectorSource) {
    const snmpCols = await models.CollectorSource.findAll({ where: { collector_type: 'snmp' }, raw: true });
    snmpColState = evaluateCollectorFreshness(snmpCols, { nowMs: now.getTime(), mode: env?.DATA_MODE });
  }

  const uplinks = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT di.id, di.device_id, d.name AS device_name, di.if_index, di.if_name, di.if_alias,
              di.speed_bps, di.oper_status, di.is_uplink
       FROM DeviceInterfaces di
       INNER JOIN Devices d ON d.id = di.device_id
       WHERE di.is_uplink = 1
       ORDER BY di.speed_bps DESC, di.id ASC
       LIMIT 20`,
      { type: QueryTypes.SELECT }
    )
  );

  let selected = null;
  if (interfaceId) {
    selected = uplinks.find((u) => Number(u.id) === Number(interfaceId)) || null;
    if (!selected) {
      const exact = /** @type {any[]} */ (
        await sequelize.query(
          `SELECT di.id, di.device_id, d.name AS device_name, di.if_index, di.if_name, di.if_alias,
                  di.speed_bps, di.oper_status, di.is_uplink
           FROM DeviceInterfaces di
           INNER JOIN Devices d ON d.id = di.device_id
           WHERE di.id = ? LIMIT 1`,
          { replacements: [interfaceId], type: QueryTypes.SELECT }
        )
      );
      selected = exact[0] || null;
    }
  } else {
    selected = uplinks[0] || null;
  }

  if (!selected) {
    return {
      meta: {
        data_mode: env.DATA_MODE,
        as_of: now.toISOString(),
        freshness: snmpColState === 'collector_disconnected' ? 'collector_disconnected' : 'not_configured',
        source: 'mysql',
      },
      range: effectiveRange,
      resolution: spec.resolution,
      interface: null,
      uplinks: [],
      dl_peak_bps: null,
      ul_peak_bps: null,
      dl_avg_bps: null,
      ul_avg_bps: null,
      current_in_bps: null,
      current_out_bps: null,
      current_in_pps: null,
      current_out_pps: null,
      points: [],
    };
  }

  const rollupRows = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT bucket_start, metric, avg, max
       FROM MetricRollups
       WHERE scope = 'interface' AND scope_id = ?
         AND metric IN ('interface.in_bps','interface.out_bps')
         AND resolution = ?
         AND bucket_start >= ? AND bucket_start <= ?
       ORDER BY bucket_start ASC`,
      {
        replacements: [selected.id, spec.resolution, toMysqlUtc(start, false), toMysqlUtc(now, false)],
        type: QueryTypes.SELECT,
      }
    )
  );

  /** @type {Array<{ ts: string, in_bps: number, out_bps: number }>} */
  let points = [];
  if (rollupRows.length > 0) {
    const byTs = new Map();
    for (const r of rollupRows) {
      const iso = new Date(r.bucket_start).toISOString();
      if (!byTs.has(iso)) byTs.set(iso, { ts: iso, in_bps: 0, out_bps: 0, max_in: 0, max_out: 0 });
      const pt = byTs.get(iso);
      if (r.metric === 'interface.in_bps') {
        pt.in_bps = Math.round(Number(r.avg));
        pt.max_in = Math.round(Number(r.max));
      } else {
        pt.out_bps = Math.round(Number(r.avg));
        pt.max_out = Math.round(Number(r.max));
      }
    }
    points = Array.from(byTs.values());
  } else {
    const rawRows = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT collected_at, in_bps, out_bps
         FROM InterfaceMetrics
         WHERE interface_id = ? AND collected_at >= ? AND collected_at <= ?
         ORDER BY collected_at ASC`,
        {
          replacements: [selected.id, toMysqlUtc(start, true), toMysqlUtc(now, true)],
          type: QueryTypes.SELECT,
        }
      )
    );
    points = rawRows.map((r) => ({
      ts: new Date(r.collected_at).toISOString(),
      in_bps: Math.round(Number(r.in_bps)),
      out_bps: Math.round(Number(r.out_bps)),
    }));
  }

  const latestRaw = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT in_bps, out_bps, in_pps, out_pps, collected_at
       FROM InterfaceMetrics
       WHERE interface_id = ?
       ORDER BY collected_at DESC LIMIT 1`,
      { replacements: [selected.id], type: QueryTypes.SELECT }
    )
  );
  const lat = latestRaw[0] || null;
  const lastPt = points[points.length - 1] || null;

  const dlPeak = points.length ? Math.max(...points.map((p) => Number(p.max_in ?? p.in_bps))) : null;
  const ulPeak = points.length ? Math.max(...points.map((p) => Number(p.max_out ?? p.out_bps))) : null;
  const dlAvg = points.length ? Math.round(points.reduce((a, p) => a + p.in_bps, 0) / points.length) : null;
  const ulAvg = points.length ? Math.round(points.reduce((a, p) => a + p.out_bps, 0) / points.length) : null;
  const decimated = decimatePoints(points).map((p) => ({ ts: p.ts, in_bps: p.in_bps, out_bps: p.out_bps }));

  const asOf = lat ? new Date(lat.collected_at) : lastPt ? new Date(lastPt.ts) : now;
  const freshness =
    snmpColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : decimated.length === 0
        ? 'no_data'
        : env.DATA_MODE === 'demo' || now.getTime() - asOf.getTime() <= 5 * 60 * 1000
          ? 'fresh'
          : 'stale';

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: asOf.toISOString(),
      freshness,
      source: rollupRows.length > 0 ? 'metric_rollups' : 'interface_metrics',
    },
    range: effectiveRange,
    resolution: spec.resolution,
    interface: {
      id: Number(selected.id),
      device_id: Number(selected.device_id),
      device_name: selected.device_name,
      if_index: Number(selected.if_index),
      if_name: selected.if_name,
      if_alias: selected.if_alias ?? null,
      speed_bps: selected.speed_bps !== null ? Number(selected.speed_bps) : null,
      oper_status: selected.oper_status,
      is_uplink: Boolean(selected.is_uplink),
    },
    uplinks: uplinks.map((u) => ({
      id: Number(u.id),
      device_id: Number(u.device_id),
      device_name: u.device_name,
      if_name: u.if_name,
      if_alias: u.if_alias ?? null,
      speed_bps: u.speed_bps !== null ? Number(u.speed_bps) : null,
      oper_status: u.oper_status,
    })),
    dl_peak_bps: dlPeak,
    ul_peak_bps: ulPeak,
    dl_avg_bps: dlAvg,
    ul_avg_bps: ulAvg,
    current_in_bps: lat ? Number(lat.in_bps) : lastPt ? lastPt.in_bps : null,
    current_out_bps: lat ? Number(lat.out_bps) : lastPt ? lastPt.out_bps : null,
    current_in_pps: lat && lat.in_pps !== null ? Number(lat.in_pps) : null,
    current_out_pps: lat && lat.out_pps !== null ? Number(lat.out_pps) : null,
    points: decimated,
  };
}

/**
 * Independent raw-SQL integrity recomputation helper (SCHEMA §14, TASK T-105).
 * Compares stored `MetricRollups` values against direct SQL queries on raw tables.
 * @param {{ sequelize: import('sequelize').Sequelize, resolution: '1m'|'5m'|'1h'|'1d', bucketStart: Date }} ctx
 */
async function recomputeBucketIndependent({ sequelize, resolution, bucketStart }) {
  const sec = RESOLUTION_SEC[resolution];
  const start = floorBucketUtc(bucketStart, resolution);
  const end = new Date(start.getTime() + sec * 1000);

  const [rawIf] = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT AVG(in_bps) AS avg_in, MAX(in_bps) AS max_in, COUNT(*) AS cnt
       FROM InterfaceMetrics WHERE collected_at >= ? AND collected_at < ?`,
      { replacements: [toMysqlUtc(start, true), toMysqlUtc(end, true)], type: QueryTypes.SELECT }
    )
  );
  const [rawChk] = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT COUNT(*) AS tot,
              SUM(CASE WHEN mc.status = 'up' THEN 1 ELSE 0 END) AS up_cnt
       FROM MonitoringChecks mc
       INNER JOIN Devices d ON d.id = mc.device_id
       WHERE d.is_monitored = 1 AND mc.check_type = 'icmp'
         AND mc.collected_at >= ? AND mc.collected_at < ?`,
      { replacements: [toMysqlUtc(start, true), toMysqlUtc(end, true)], type: QueryTypes.SELECT }
    )
  );
  const [storedAv] = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT avg, \`count\` FROM MetricRollups
       WHERE scope = 'network' AND scope_id = 0 AND metric = 'network.availability'
         AND resolution = ? AND bucket_start = ? LIMIT 1`,
      { replacements: [resolution, toMysqlUtc(start, false)], type: QueryTypes.SELECT }
    )
  );
  const [storedIf] = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT SUM(\`sum\`) / NULLIF(SUM(\`count\`), 0) AS avg_in, MAX(max) AS max_in, SUM(\`count\`) AS cnt
       FROM MetricRollups
       WHERE scope = 'interface' AND metric = 'interface.in_bps'
         AND resolution = ? AND bucket_start = ?`,
      { replacements: [resolution, toMysqlUtc(start, false)], type: QueryTypes.SELECT }
    )
  );

  const rawAvail = Number(rawChk?.tot || 0) > 0 ? (Number(rawChk.up_cnt) / Number(rawChk.tot)) * 100 : null;
  const rollupAvail = storedAv ? Number(storedAv.avg) : null;
  const rawIfAvg = Number(rawIf?.cnt || 0) > 0 ? Number(rawIf.avg_in) : null;
  const rollupIfAvg = Number(storedIf?.cnt || 0) > 0 ? Number(storedIf.avg_in) : null;

  return {
    availability: {
      raw: rawAvail,
      rollup: rollupAvail,
      diff: rawAvail !== null && rollupAvail !== null ? Math.abs(rawAvail - rollupAvail) : 0,
    },
    interface_in_bps: {
      raw: rawIfAvg,
      rollup: rollupIfAvg,
      diff: rawIfAvg !== null && rollupIfAvg !== null ? Math.abs(rawIfAvg - rollupIfAvg) : 0,
    },
  };
}

module.exports = {
  RESOLUTION_SEC,
  RANGE_SPEC,
  SEVERITY_CODE,
  floorBucketUtc,
  toMysqlUtc,
  percentile,
  healthCaption,
  computeAuthoritativeHealth,
  upsertRollups,
  readHealthSettings,
  computeCurrentNetworkHealth,
  rollupBucket,
  runRollupCycle,
  decimatePoints,
  getBandwidthSeries,
  recomputeBucketIndependent,
};
