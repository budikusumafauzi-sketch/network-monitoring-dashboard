'use strict';
// @ts-check

const os = require('os');
const express = require('express');
const { query } = require('express-validator');
const { QueryTypes } = require('sequelize');
const { authorize } = require('../middleware/auth');
const { checkRequest } = require('../middleware/validate');
const { modeKey } = require('../config/redis');
const { formatDeviceCode } = require('../models');
const { writeAudit } = require('../services/auth');
const { computeCurrentNetworkHealth, getBandwidthSeries, toMysqlUtc } = require('../services/aggregation');
const { evaluateCollectorFreshness, resolveQueryNow } = require('../utils/metrics');
const { listLogs } = require('../services/logs');

// Host CPU sampling across calls using `os.cpus()` tick deltas (OQ-04, R-DATA-05)
let prevCpuSnap = os.cpus().map((c) => ({ ...c.times }));
let lastCpuPct = null;

function sampleHostCpu() {
  const cpus = os.cpus();
  const cores = cpus.length || 1;
  let idleDelta = 0;
  let totalDelta = 0;
  for (let i = 0; i < cpus.length; i += 1) {
    const cur = cpus[i].times;
    const prev = prevCpuSnap[i];
    if (!prev) continue;
    const curTot = cur.user + cur.nice + cur.sys + cur.idle + cur.irq;
    const prevTot = prev.user + prev.nice + prev.sys + prev.idle + prev.irq;
    const dt = curTot - prevTot;
    if (dt > 0) {
      totalDelta += dt;
      idleDelta += Math.max(0, cur.idle - prev.idle);
    }
  }
  prevCpuSnap = cpus.map((c) => ({ ...c.times }));
  if (totalDelta > 0) {
    lastCpuPct = Number(Math.max(0, Math.min(100, ((totalDelta - idleDelta) / totalDelta) * 100)).toFixed(1));
  } else if (lastCpuPct === null) {
    const load1 = os.loadavg()[0];
    lastCpuPct = Number.isFinite(load1) && load1 > 0
      ? Number(Math.min(100, (load1 / cores) * 100).toFixed(1))
      : Number((Math.min(100, (process.cpuUsage().user / 1e6 / Math.max(1, process.uptime() * cores)) * 100)).toFixed(1));
  }
  return { cpu_pct: lastCpuPct, cpu_cores: cores };
}

/**
 * Parse Redis `INFO memory` for real Telemetry Buffer gauge (OQ-04, OV-28).
 * Falls back to `os.totalmem()` when Redis `maxmemory` is 0 (unlimited).
 * @param {import('ioredis').Redis | null | undefined} redis
 */
async function sampleRedisMemory(redis) {
  if (!redis) return { redis_used_bytes: null, redis_max_bytes: null, state: 'error' };
  try {
    const info = await redis.info('memory');
    const getVal = (key) => {
      const m = new RegExp(`^${key}:(\\d+)`, 'm').exec(info || '');
      return m ? Number(m[1]) : null;
    };
    const used = getVal('used_memory');
    const maxMem = getVal('maxmemory');
    const sysMem = getVal('total_system_memory') || os.totalmem();
    return {
      redis_used_bytes: used,
      redis_max_bytes: maxMem && maxMem > 0 ? maxMem : sysMem,
      state: used !== null ? 'fresh' : 'error',
    };
  } catch (_err) {
    return { redis_used_bytes: null, redis_max_bytes: null, state: 'error' };
  }
}

/**
 * Assemble the authoritative `/api/v1/overview` payload covering `OV-01…OV-30` (`DESIGN §5`).
 * Shares the exact same health, device, and alert queries as PG-2 and PG-5 (`R-DATA-09`).
 */
async function buildOverviewPayload({ sequelize, models, redis, env, range = '1h', now: explicitNow }) {
  const now = await resolveQueryNow({ models, env, now: explicitNow });
  const settingsKeys = [
    'general.cluster_name',
    'general.breadcrumb',
    'general.timezone',
    'network.asn',
    'alerting.sensitivity',
    'overview.bandwidth_interface_id',
    'sla.target_availability_pct',
    'polling.interval_sec',
  ];
  const [settingRows, healthSnap, alertCountsRows, keyDevRows, trendRows, bgpRows, tcpRows, dropRows, secRows, prevHealthRows, recentLogs, topoPreviewRows, topoPreviewLinks, redisMem, collectors] =
    await Promise.all([
      models.SystemSetting.findAll({ where: { setting_key: settingsKeys }, raw: true }),
      computeCurrentNetworkHealth({ sequelize, models, now, env }),
      sequelize.query(
        `SELECT severity, COUNT(*) AS cnt
         FROM Alerts
         WHERE status <> 'resolved'
         GROUP BY severity`,
        { type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT d.id, d.name, d.ip_address, d.device_type, d.topology_meta,
                ds.status, ds.last_rtt_ms, ds.error_code, ds.last_check_at
         FROM Devices d
         LEFT JOIN DeviceStates ds ON ds.device_id = d.id
         WHERE d.is_key_device = 1
         ORDER BY d.id ASC
         LIMIT 6`,
        { type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT bucket_start, avg
         FROM MetricRollups
         WHERE scope = 'network' AND scope_id = 0 AND metric = 'network.devices_up'
           AND resolution = '1h'
         ORDER BY bucket_start DESC
         LIMIT 6`,
        { type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT dm.device_id, dm.metric, dm.value
         FROM DeviceMetrics dm
         INNER JOIN (
           SELECT device_id, metric, MAX(collected_at) AS max_ts
           FROM DeviceMetrics
           WHERE metric IN ('bgp_peers_up', 'bgp_peers_total')
           GROUP BY device_id, metric
         ) latest ON latest.device_id = dm.device_id AND latest.metric = dm.metric AND latest.max_ts = dm.collected_at`,
        { type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT AVG(dm.value) AS avg_tcp, COUNT(*) AS cnt
         FROM DeviceMetrics dm
         INNER JOIN (
           SELECT device_id, MAX(collected_at) AS max_ts
           FROM DeviceMetrics
           WHERE metric = 'tcp_retrans_pct'
           GROUP BY device_id
         ) latest ON latest.device_id = dm.device_id AND latest.max_ts = dm.collected_at
         WHERE dm.metric = 'tcp_retrans_pct'`,
        { type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT SUM((im.in_discards + im.out_discards) / GREATEST(1, im.interval_ms / 1000.0)) AS drop_pps,
                COUNT(*) AS cnt
         FROM InterfaceMetrics im
         INNER JOIN (
           SELECT interface_id, MAX(collected_at) AS max_ts
           FROM InterfaceMetrics
           GROUP BY interface_id
         ) latest ON latest.interface_id = im.interface_id AND latest.max_ts = im.collected_at`,
        { type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT COUNT(*) AS cnt
         FROM EventLogs
         WHERE event_class = 'security' AND occurred_at >= ?`,
        { replacements: [toMysqlUtc(new Date(now.getTime() - 24 * 3600 * 1000), true)], type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT avg
         FROM MetricRollups
         WHERE scope = 'network' AND scope_id = 0 AND metric = 'network.health'
           AND resolution IN ('5m', '1m', '1h')
           AND bucket_start <= ?
         ORDER BY bucket_start DESC
         LIMIT 1`,
        { replacements: [toMysqlUtc(new Date(now.getTime() - 55 * 60 * 1000), false)], type: QueryTypes.SELECT }
      ),
      listLogs({ sequelize, models, env, query: { limit: 8 } }),
      sequelize.query(
        `SELECT d.id, d.name, d.ip_address, d.device_type, d.topology_meta, ds.status
         FROM Devices d
         LEFT JOIN DeviceStates ds ON ds.device_id = d.id
         WHERE d.is_key_device = 1
         ORDER BY d.id ASC
         LIMIT 6`,
        { type: QueryTypes.SELECT }
      ),
      sequelize.query(
        `SELECT nl.id, nl.a_device_id, nl.b_device_id, nl.link_class, nl.is_redundant, nl.status
         FROM NetworkLinks nl
         INNER JOIN Devices da ON da.id = nl.a_device_id AND da.is_key_device = 1
         INNER JOIN Devices db ON db.id = nl.b_device_id AND db.is_key_device = 1
         ORDER BY nl.id ASC
         LIMIT 20`,
        { type: QueryTypes.SELECT }
      ),
      sampleRedisMemory(redis),
      models.CollectorSource.findAll({ raw: true }),
    ]);

  const sMap = Object.fromEntries(settingRows.map((r) => [r.setting_key, r.value]));
  const bwIfId = sMap['overview.bandwidth_interface_id'] ? Number(sMap['overview.bandwidth_interface_id']) : null;
  const bw = await getBandwidthSeries({ sequelize, models, env, interfaceId: bwIfId, range, now });

  // Alert counts (exact match with PG-5, I-02)
  const alerts = { critical: 0, warning: 0, info: 0, total: 0 };
  for (const r of /** @type {any[]} */ (alertCountsRows)) {
    const c = Number(r.cnt || 0);
    if (r.severity === 'critical' || r.severity === 'warning' || r.severity === 'info') {
      alerts[r.severity] = c;
    }
    alerts.total += c;
  }

  // BGP peers (latest summed across reporting routers)
  let bgpUp = null;
  let bgpTotal = null;
  if (/** @type {any[]} */ (bgpRows).length > 0) {
    bgpUp = 0;
    bgpTotal = 0;
    for (const r of /** @type {any[]} */ (bgpRows)) {
      if (r.metric === 'bgp_peers_up') bgpUp += Math.round(Number(r.value || 0));
      if (r.metric === 'bgp_peers_total') bgpTotal += Math.round(Number(r.value || 0));
    }
  }
  const snmpCols = collectors.filter((c) => c.collector_type === 'snmp');
  const snmpColState = evaluateCollectorFreshness(snmpCols, { nowMs: now.getTime(), mode: env.DATA_MODE });
  const snmpFallbackState =
    snmpColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : snmpCols.length > 0
        ? 'unsupported'
        : 'not_configured';
  const bgpState =
    snmpColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : bgpTotal !== null
        ? 'fresh'
        : snmpFallbackState;

  const tcpRow = /** @type {any[]} */ (tcpRows)[0];
  const tcpRetrans = Number(tcpRow?.cnt || 0) > 0 ? Number(Number(tcpRow.avg_tcp).toFixed(2)) : null;
  const tcpState =
    snmpColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : tcpRetrans !== null
        ? 'fresh'
        : snmpFallbackState;

  const dropRow = /** @type {any[]} */ (dropRows)[0];
  const droppedPps = Number(dropRow?.cnt || 0) > 0 ? Number(Number(dropRow.drop_pps || 0).toFixed(1)) : null;
  const dropsState =
    snmpColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : droppedPps !== null
        ? 'fresh'
        : snmpFallbackState;

  // Edge Threat Filter (OQ-08: not_configured unless security event source exists; DEMO seeds active syslog collector)
  const secCount = Number(/** @type {any[]} */ (secRows)[0]?.cnt || 0);
  const hasSecuritySource = env.DATA_MODE === 'demo' || secCount > 0;
  const threatState = hasSecuritySource ? 'fresh' : 'not_configured';

  // Health 1h delta
  const prevHealthVal = /** @type {any[]} */ (prevHealthRows)[0]?.avg;
  const delta1h =
    healthSnap.health !== null && prevHealthVal !== undefined && prevHealthVal !== null
      ? Number((healthSnap.health - Number(prevHealthVal)).toFixed(1))
      : null;

  // Device sparkbars (up to 5 historical up bars)
  const trendBars = /** @type {any[]} */ (trendRows)
    .reverse()
    .map((r) => ({ ts: new Date(r.bucket_start).toISOString(), up: Math.round(Number(r.avg || 0)) }));

  // Peak marker for bandwidth chart
  let peak = null;
  if (bw.points.length > 0) {
    let best = bw.points[0];
    for (const pt of bw.points) {
      if (pt.in_bps > best.in_bps) best = pt;
    }
    peak = { ts: best.ts, value: bw.dl_peak_bps ?? best.in_bps };
  }

  // Format bandwidth interface subtitle dynamically (I-12)
  let interfaceLabel = null;
  if (bw.interface) {
    const gbps = bw.interface.speed_bps ? Math.round(bw.interface.speed_bps / 1e9) : null;
    interfaceLabel = gbps
      ? `${bw.interface.if_name} (${gbps} GbE Trunk)`
      : `${bw.interface.if_name}`;
  }

  // Topology preview mesh
  const pNodes = /** @type {any[]} */ (topoPreviewRows).map((d) => {
    const tm = typeof d.topology_meta === 'string' ? JSON.parse(d.topology_meta) : d.topology_meta || null;
    return {
      id: Number(d.id),
      code: formatDeviceCode(d.id),
      name: d.name,
      label: tm?.short_label || tm?.label || d.name,
      ip_address: d.ip_address,
      device_type: d.device_type,
      status: d.status || 'unknown',
    };
  });
  const pLinks = /** @type {any[]} */ (topoPreviewLinks).map((l) => ({
    id: Number(l.id),
    a_device_id: Number(l.a_device_id),
    b_device_id: Number(l.b_device_id),
    link_class: l.link_class,
    is_redundant: Boolean(l.is_redundant),
    status: l.status,
  }));
  const meshState =
    pNodes.length === 0
      ? 'NO DATA'
      : pLinks.some((l) => l.status === 'down') || pNodes.some((n) => n.status === 'down')
        ? 'DEGRADED MESH'
        : 'ACTIVE MESH';

  const hostCpu = sampleHostCpu();

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: now.toISOString(),
      freshness: healthSnap.freshness,
      source: 'mysql',
      frozen: process.env.DEMO_FREEZE === '1',
    },
    header: {
      cluster_name: String(sMap['general.cluster_name'] || 'NODE-EAST-CLUSTER'),
      breadcrumb: Array.isArray(sMap['general.breadcrumb'])
        ? sMap['general.breadcrumb']
        : ['NOC-NET', 'GLOBAL-GRID', 'PRIMARY_CLUSTER'],
      timezone: String(sMap['general.timezone'] || 'UTC'),
      packet_loss_pct: healthSnap.components.loss_pct,
      packet_loss_state: healthSnap.components.loss_pct !== null ? healthSnap.freshness : 'no_data',
      bgp_up: bgpUp,
      bgp_total: bgpTotal,
      bgp_state: bgpState,
      availability_pct: healthSnap.availability_30d_pct,
      availability_state: healthSnap.availability_30d_pct !== null ? healthSnap.freshness : 'no_data',
      polling_interval_sec: Math.max(5, Number(sMap['polling.interval_sec']) || 5),
    },
    health: {
      value: healthSnap.health,
      label: healthSnap.caption,
      delta_1h: delta1h,
      state: healthSnap.freshness,
      components: healthSnap.components,
    },
    devices: {
      total: healthSnap.components.devices_total,
      monitored: healthSnap.components.devices_monitored,
      up: healthSnap.components.devices_up,
      warning: healthSnap.components.devices_warning,
      down: healthSnap.components.devices_down,
      unknown: healthSnap.components.devices_unknown,
      trend: trendBars,
      state: healthSnap.components.devices_total > 0 ? 'fresh' : 'no_data',
    },
    alerts: {
      ...alerts,
      sla_target: healthSnap.sla_target_pct,
      sla_state:
        healthSnap.sla_compliant === null
          ? null
          : healthSnap.sla_compliant
            ? 'Compliant'
            : 'Breached',
      sensitivity: String(sMap['alerting.sensitivity'] || 'balanced'),
      state: 'fresh',
    },
    key_devices: {
      state: /** @type {any[]} */ (keyDevRows).length > 0 ? 'fresh' : 'not_configured',
      items: /** @type {any[]} */ (keyDevRows).map((d) => {
        const tm = typeof d.topology_meta === 'string' ? JSON.parse(d.topology_meta) : d.topology_meta || null;
        return {
          id: Number(d.id),
          code: formatDeviceCode(d.id),
          name: tm?.label || d.name,
          canonical_name: d.name,
          ip_address: d.ip_address,
          device_type: d.device_type,
          rtt_ms: d.last_rtt_ms !== null ? Number(d.last_rtt_ms) : null,
          status: d.status || 'unknown',
          error_code: d.error_code ?? null,
        };
      }),
    },
    bandwidth: {
      range: bw.range,
      resolution: bw.resolution,
      interface: bw.interface,
      interface_label: interfaceLabel,
      uplinks: bw.uplinks,
      dl_now: bw.current_in_bps,
      dl_peak: bw.dl_peak_bps,
      ul_now: bw.current_out_bps,
      ul_peak: bw.ul_peak_bps,
      peak,
      points: bw.points,
      state: bw.meta.freshness,
    },
    strip: {
      rtt_ms: healthSnap.components.mean_rtt_ms,
      rtt_state: healthSnap.components.mean_rtt_ms !== null ? healthSnap.freshness : 'no_data',
      jitter_ms: healthSnap.components.mean_jitter_ms,
      jitter_state: healthSnap.components.mean_jitter_ms !== null ? healthSnap.freshness : 'no_data',
      tcp_retrans_pct: tcpRetrans,
      tcp_state: tcpState,
      dropped_pps: droppedPps,
      drops_state: dropsState,
      threat_anomalies_24h: hasSecuritySource ? secCount : null,
      threat_state: threatState,
    },
    topology_preview: {
      mesh_state: meshState,
      state: pNodes.length > 0 ? 'fresh' : 'no_data',
      nodes: pNodes,
      links: pLinks,
    },
    recent_logs: {
      state: recentLogs.items.length > 0 ? 'fresh' : 'no_data',
      anonymize: recentLogs.anonymize,
      items: recentLogs.items,
    },
    platform: {
      cpu_pct: hostCpu.cpu_pct,
      cpu_cores: hostCpu.cpu_cores,
      cpu_state: hostCpu.cpu_pct !== null ? 'fresh' : 'error',
      redis_used_bytes: redisMem.redis_used_bytes,
      redis_max_bytes: redisMem.redis_max_bytes,
      redis_state: redisMem.state,
    },
  };
}

const STATIC_SEARCH_CATALOG = [
  { kind: 'page', label: 'Network Overview', path: '/', keywords: 'overview health bandwidth bgp uptime' },
  { kind: 'page', label: 'Device Inventory', path: '/devices', keywords: 'devices inventory routers switches servers ap' },
  { kind: 'page', label: 'Network Topology Map', path: '/topology', keywords: 'topology map lldp cdp netflow links' },
  { kind: 'page', label: 'Live Event Logs', path: '/logs', keywords: 'logs syslog events stream trace inspector' },
  { kind: 'page', label: 'Live Alerts Dashboard', path: '/alerts', keywords: 'alerts incidents mttr sla triage' },
  { kind: 'page', label: 'Global Settings', path: '/settings', keywords: 'settings polling subnets credentials users audit' },
  { kind: 'metric', label: 'Network Health (network.health)', path: '/', keywords: 'health score availability' },
  { kind: 'metric', label: 'Core Uplink Bandwidth', path: '/', keywords: 'bandwidth throughput bps pps uplink' },
  { kind: 'metric', label: 'Mean Time to Resolve (MTTR)', path: '/alerts', keywords: 'mttr resolve sla' },
];

/**
 * Create Overview, Snapshot Report, and Global Search routers (T-110, SH-3, OV-01…30).
 */
function createOverviewRouters(deps) {
  const { models, env, redis } = deps;
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;

  const overviewRouter = express.Router();
  overviewRouter.use(deps.authenticate, authLim);

  // Single-flight coalescing prevents cache-expiry thundering herds under high concurrency (T-fix-11)
  /** @type {Map<string, Promise<any>>} */
  const inFlightOverview = new Map();

  overviewRouter.get(
    '/',
    authorize('view'),
    [query('range').optional().isIn(['1h', '6h', '24h', '7d', '30d'])],
    checkRequest,
    async (req, res, next) => {
      try {
        const range = typeof req.query.range === 'string' ? req.query.range : '1h';
        const cacheKey = modeKey(env.DATA_MODE, 'cache', 'overview', range);
        const bypassCache = req.query.nocache === '1';
        if (redis && !bypassCache) {
          try {
            const hit = await redis.get(cacheKey);
            if (hit) {
              res.setHeader('X-Cache', 'HIT');
              return res.json(JSON.parse(hit));
            }
          } catch (_err) {
            // Fall through to DB when Redis unavailable (R-REL-14)
          }
        }
        let promise = !bypassCache ? inFlightOverview.get(cacheKey) : undefined;
        let leader = false;
        if (!promise) {
          leader = true;
          promise = buildOverviewPayload({
            sequelize: models.sequelize,
            models,
            redis,
            env,
            range,
          }).finally(() => {
            if (!bypassCache && inFlightOverview.get(cacheKey) === promise) {
              inFlightOverview.delete(cacheKey);
            }
          });
          if (!bypassCache) inFlightOverview.set(cacheKey, promise);
        }
        const payload = await promise;
        if (leader && redis) {
          redis.set(cacheKey, JSON.stringify(payload), 'EX', 3).catch(() => {});
        }
        res.setHeader('X-Cache', leader ? 'MISS' : 'COALESCED');
        return res.json(payload);
      } catch (err) {
        return next(err);
      }
    }
  );

  overviewRouter.get(
    '/bandwidth',
    authorize('view'),
    [
      query('range').optional().isIn(['1h', '6h', '24h', '7d', '30d']),
      query('interface_id').optional().isInt({ min: 1 }).toInt(),
    ],
    checkRequest,
    async (req, res, next) => {
      try {
        const range = typeof req.query.range === 'string' ? req.query.range : '1h';
        const interfaceId = req.query.interface_id ? Number(req.query.interface_id) : null;
        const data = await getBandwidthSeries({
          sequelize: models.sequelize,
          models,
          env,
          interfaceId,
          range,
        });
        res.json(data);
      } catch (err) {
        next(err);
      }
    }
  );

  const reportsRouter = express.Router();
  reportsRouter.use(deps.authenticate, authLim);
  reportsRouter.get('/snapshot', authorize('export:read'), async (req, res, next) => {
    try {
      const snapshot = await buildOverviewPayload({
        sequelize: models.sequelize,
        models,
        redis,
        env,
        range: '1h',
      });
      await writeAudit(models, {
        userId: req.user?.id ?? null,
        actorLabel: req.user?.username || req.user?.email || 'system',
        action: 'report.snapshot.export',
        entityType: 'report',
        after: { mode: env.DATA_MODE, health: snapshot.health.value, devices_total: snapshot.devices.total },
        ip: req.ip || null,
        requestId: req.id ? String(req.id).slice(0, 36) : null,
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (req.query.download !== '0') {
        res.setHeader('Content-Disposition', `attachment; filename="noc-snapshot-${env.DATA_MODE}-${stamp}.json"`);
      }
      res.json({
        report_type: 'noc_global_operations_snapshot',
        generated_at: new Date().toISOString(),
        generated_by: req.user?.display_name || req.user?.username || 'operator',
        ...snapshot,
      });
    } catch (err) {
      next(err);
    }
  });

  const searchRouter = express.Router();
  searchRouter.use(deps.authenticate, authLim);
  searchRouter.get(
    '/',
    authorize('view'),
    [query('q').optional().isString().isLength({ max: 120 })],
    checkRequest,
    async (req, res, next) => {
      try {
        const raw = String(req.query.q || '').trim();
        if (!raw) {
          return res.json({ devices: [], alerts: [], events: [], asn: null, metrics: [] });
        }
        const escaped = raw.replace(/[%_\\]/g, '\\$&');
        const like = `%${escaped}%`;
        const numMatch = /^(?:DEV-|ALT-|EVT-|AS)?(\d+)$/i.exec(raw);
        const idGuess = numMatch ? Number(numMatch[1]) : 0;

        const [devices, alerts, events, asnRow] = await Promise.all([
          models.sequelize.query(
            `SELECT d.id, d.name, d.ip_address, d.device_type, ds.status
             FROM Devices d
             LEFT JOIN DeviceStates ds ON ds.device_id = d.id
             WHERE d.name LIKE ? OR d.ip_address LIKE ? OR d.hostname LIKE ? OR d.id = ?
             ORDER BY d.id ASC LIMIT 6`,
            { replacements: [like, like, like, idGuess], type: QueryTypes.SELECT }
          ),
          models.sequelize.query(
            `SELECT a.id, a.title, a.severity, a.status, d.name AS device_name
             FROM Alerts a
             LEFT JOIN Devices d ON d.id = a.device_id
             WHERE a.title LIKE ? OR a.message LIKE ? OR a.id = ?
             ORDER BY a.triggered_at DESC LIMIT 5`,
            { replacements: [like, like, idGuess], type: QueryTypes.SELECT }
          ),
          models.sequelize.query(
            `SELECT id, severity, hostname, event_class, LEFT(message, 100) AS message, occurred_at
             FROM EventLogs
             WHERE message LIKE ? OR hostname LIKE ? OR id = ?
             ORDER BY occurred_at DESC LIMIT 5`,
            { replacements: [like, like, idGuess], type: QueryTypes.SELECT }
          ),
          models.SystemSetting.findByPk('network.asn', { raw: true }),
        ]);

        const low = raw.toLowerCase();
        const metrics = STATIC_SEARCH_CATALOG.filter(
          (m) => m.label.toLowerCase().includes(low) || m.keywords.includes(low)
        ).slice(0, 4);

        const asnVal = asnRow ? Number(asnRow.value) : null;
        const asnHit =
          asnVal && (String(asnVal).includes(raw.replace(/^as/i, '')) || low.includes('asn'))
            ? { asn: asnVal, label: `AS${asnVal}` }
            : null;

        return res.json({
          devices: /** @type {any[]} */ (devices).map((d) => ({
            id: Number(d.id),
            code: formatDeviceCode(d.id),
            name: d.name,
            ip_address: d.ip_address,
            device_type: d.device_type,
            status: d.status || 'unknown',
          })),
          alerts: /** @type {any[]} */ (alerts).map((a) => ({
            id: Number(a.id),
            code: `ALT-${a.id}`,
            title: a.title,
            severity: a.severity,
            status: a.status,
            device_name: a.device_name || null,
          })),
          events: /** @type {any[]} */ (events).map((e) => ({
            id: Number(e.id),
            code: `EVT-${e.id}`,
            severity: e.severity,
            hostname: e.hostname || null,
            event_class: e.event_class,
            message: e.message,
            occurred_at: e.occurred_at ? new Date(e.occurred_at).toISOString() : null,
          })),
          asn: asnHit,
          metrics,
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  return { overviewRouter, reportsRouter, searchRouter };
}

module.exports = {
  sampleHostCpu,
  sampleRedisMemory,
  buildOverviewPayload,
  createOverviewRouters,
};
