'use strict';
// @ts-check

const net = require('net');
const { Op } = require('sequelize');
const { z } = require('zod');
const { parseKeyring, encrypt, decrypt } = require('../utils/crypto');
const { parseIpv4Cidr, csvCell } = require('../utils/metrics');
const {
  serializeDevice,
  serializeSubnet,
  serializeCredentialProfile,
  serializeInterface,
  formatDeviceCode,
} = require('../models');
const { computeCurrentNetworkHealth } = require('./aggregation');

const DEVICE_TYPES = /** @type {const} */ (['router', 'switch', 'firewall', 'access_point', 'server']);
const DEVICE_SUBTYPES = /** @type {const} */ (['storage', 'database', 'application']);
const AUTH_PROTOCOLS = /** @type {const} */ (['sha', 'sha224', 'sha256', 'sha384', 'sha512']);
const PRIV_PROTOCOLS = /** @type {const} */ (['aes', 'aes256b', 'aes256r']);
const SECURITY_LEVELS = /** @type {const} */ (['authPriv', 'authNoPriv']);

const MAC_RE = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/;
const MAX_EXPORT_ROWS = 50000;

const ipString = z
  .string()
  .trim()
  .min(3)
  .max(45)
  .refine((v) => net.isIP(v) !== 0, 'Must be a valid IPv4 or IPv6 address');

const createDeviceSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    hostname: z.string().trim().max(255).nullable().optional(),
    ip_address: ipString,
    description: z.string().trim().max(255).nullable().optional(),
    device_type: z.enum(DEVICE_TYPES).default('server'),
    device_subtype: z.enum(DEVICE_SUBTYPES).nullable().optional(),
    vendor: z.string().trim().max(64).nullable().optional(),
    model: z.string().trim().max(96).nullable().optional(),
    firmware_version: z.string().trim().max(64).nullable().optional(),
    serial_number: z.string().trim().max(64).nullable().optional(),
    mac_address: z
      .string()
      .trim()
      .regex(MAC_RE, 'Invalid MAC address')
      .nullable()
      .optional(),
    location: z.string().trim().max(64).nullable().optional(),
    group_id: z.number().int().positive().nullable().optional(),
    subnet_id: z.number().int().positive().nullable().optional(),
    is_key_device: z.boolean().optional().default(false),
    is_monitored: z.boolean().optional().default(true),
    icmp_enabled: z.boolean().optional().default(true),
    snmp_enabled: z.boolean().optional().default(false),
    snmp_port: z.number().int().min(1).max(65535).optional().default(161),
    credential_profile_id: z.number().int().positive().nullable().optional(),
    polling_interval_sec: z.number().int().min(5).max(3600).nullable().optional(),
    impact_note: z.string().trim().max(500).nullable().optional(),
    topology_meta: z
      .object({
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        label: z.string().max(120).optional(),
        sublabel: z.string().max(120).optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // Optional explicit authorization attestation on manual add (OQ-09, R-SEC-18)
    authorization_note: z.string().trim().max(255).optional(),
  })
  .strict();

const updateDeviceSchema = createDeviceSchema.partial().strict();

const createSubnetSchema = z
  .object({
    cidr: z
      .string()
      .trim()
      .min(7)
      .max(43)
      .refine((v) => {
        const p = parseIpv4Cidr(v);
        return Boolean(p && p.prefix >= 22);
      }, 'Must be a valid IPv4 CIDR with prefix length /22 or narrower (R-SEC-18)'),
    label: z.string().trim().min(1).max(120),
    is_enabled: z.boolean().optional().default(true),
    discovery_enabled: z.boolean().optional().default(true),
    authorized: z.literal(true, {
      error: 'Explicit scanning authorization confirmation (`authorized: true`) is required (R-SEC-18)',
    }),
    authorization_note: z
      .string()
      .trim()
      .min(3, 'Authorization note is required (R-SEC-18)')
      .max(255),
    credential_profile_id: z.number().int().positive().nullable().optional(),
  })
  .strict();

const updateSubnetSchema = z
  .object({
    label: z.string().trim().min(1).max(120).optional(),
    is_enabled: z.boolean().optional(),
    discovery_enabled: z.boolean().optional(),
    authorization_note: z.string().trim().min(3).max(255).optional(),
    credential_profile_id: z.number().int().positive().nullable().optional(),
  })
  .strict();

const createCredentialSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    type: z.enum(['snmpv3']).optional().default('snmpv3'),
    username: z.string().trim().min(1).max(64),
    security_level: z.enum(SECURITY_LEVELS).default('authPriv'),
    auth_protocol: z.enum(AUTH_PROTOCOLS).default('sha256'),
    auth_key: z.string().min(8, 'SNMPv3 auth key must be at least 8 characters').max(256),
    priv_protocol: z.enum(PRIV_PROTOCOLS).nullable().optional(),
    priv_key: z.string().min(8).max(256).nullable().optional(),
    context_name: z.string().trim().max(64).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.security_level === 'authPriv') {
      if (!val.priv_protocol) {
        ctx.addIssue({
          code: 'custom',
          path: ['priv_protocol'],
          message: 'priv_protocol is required for authPriv',
        });
      }
      if (!val.priv_key) {
        ctx.addIssue({
          code: 'custom',
          path: ['priv_key'],
          message: 'priv_key is required for authPriv',
        });
      }
    }
  });

const updateCredentialSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    username: z.string().trim().min(1).max(64).optional(),
    security_level: z.enum(SECURITY_LEVELS).optional(),
    auth_protocol: z.enum(AUTH_PROTOCOLS).optional(),
    auth_key: z.string().min(8).max(256).optional(),
    priv_protocol: z.enum(PRIV_PROTOCOLS).nullable().optional(),
    priv_key: z.string().min(8).max(256).nullable().optional(),
    context_name: z.string().trim().max(64).nullable().optional(),
  })
  .strict();

function httpError(status, code, message, details) {
  const err = /** @type {any} */ (new Error(message));
  err.status = status;
  err.code = code;
  if (details) err.details = details;
  return err;
}

/**
 * Normalize audit actor metadata from request context (never writes secrets, R-SEC-20).
 */
async function writeAudit(models, actor, entry, transaction) {
  await models.AuditLog.create(
    {
      user_id: actor?.user_id ?? null,
      actor_label: actor?.actor_label || 'system',
      action: entry.action,
      entity_type: entry.entity_type,
      entity_id: entry.entity_id !== undefined && entry.entity_id !== null ? String(entry.entity_id) : null,
      before_json: entry.before_json ?? null,
      after_json: entry.after_json ?? null,
      ip: actor?.ip ?? null,
      user_agent: actor?.user_agent ?? null,
      request_id: actor?.request_id ?? null,
      created_at: new Date(),
    },
    { transaction }
  );
}

/**
 * Validate optional foreign keys exist before write (422 semantic error instead of raw FK 500).
 */
async function assertForeignKeysExist(models, payload, transaction) {
  if (payload.group_id) {
    const g = await models.DeviceGroup.findByPk(payload.group_id, { attributes: ['id'], transaction });
    if (!g) throw httpError(422, 'INVALID_REFERENCE', `DeviceGroup ${payload.group_id} does not exist`);
  }
  if (payload.subnet_id) {
    const s = await models.MonitoredSubnet.findByPk(payload.subnet_id, { attributes: ['id'], transaction });
    if (!s) throw httpError(422, 'INVALID_REFERENCE', `MonitoredSubnet ${payload.subnet_id} does not exist`);
  }
  if (payload.credential_profile_id) {
    const c = await models.CredentialProfile.findByPk(payload.credential_profile_id, {
      attributes: ['id'],
      transaction,
    });
    if (!c) {
      throw httpError(
        422,
        'INVALID_REFERENCE',
        `CredentialProfile ${payload.credential_profile_id} does not exist`
      );
    }
  }
}

const DEVICE_SORT_KEYS = /** @type {const} */ ([
  'id',
  'name',
  'ip_address',
  'device_type',
  'location',
  'status',
  'rtt',
  'uptime',
  'created_at',
]);

/**
 * Build Sequelize ORDER clause strictly from allowlisted sort key (R-SEC-10).
 */
function buildDeviceOrder(models, sortKey, orderDir) {
  const dir = orderDir === 'desc' ? 'DESC' : 'ASC';
  switch (sortKey) {
    case 'name':
      return [['name', dir], ['id', 'ASC']];
    case 'ip_address':
      return [['ip_address', dir], ['id', 'ASC']];
    case 'device_type':
      return [['device_type', dir], ['id', 'ASC']];
    case 'location':
      return [['location', dir], ['id', 'ASC']];
    case 'status':
      return [[{ model: models.DeviceState, as: 'state' }, 'status', dir], ['id', 'ASC']];
    case 'rtt':
      return [[{ model: models.DeviceState, as: 'state' }, 'last_rtt_ms', dir], ['id', 'ASC']];
    case 'uptime':
      return [[{ model: models.DeviceState, as: 'state' }, 'uptime_seconds', dir], ['id', 'ASC']];
    case 'created_at':
      return [['created_at', dir], ['id', 'ASC']];
    case 'id':
    default:
      return [['id', dir]];
  }
}

/** @type {WeakMap<object, Promise<any>>} */
const inFlightChipCounts = new WeakMap();

/**
 * Single grouped query for device chip/status counters (counts firewalls under `servers`, OQ-03).
 * Coalesces strictly simultaneous in-flight reads per Sequelize instance (zero stale TTL, T-fix-11).
 */
async function fetchDeviceChipCounts(models) {
  const existing = inFlightChipCounts.get(models);
  if (existing) return existing;

  const task = (async () => {
    const hasAlertModel = Boolean(models.Alert);
    const critSql = hasAlertModel
      ? `(SELECT COUNT(DISTINCT a.device_id) FROM \`Alerts\` a WHERE a.status IN ('open','acknowledged') AND a.severity = 'critical')`
      : '0';

    const [rows] = await models.sequelize.query(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN d.is_monitored = 1 THEN 1 ELSE 0 END) AS monitored,
      SUM(CASE WHEN d.is_key_device = 1 THEN 1 ELSE 0 END) AS key_devices,
      SUM(CASE WHEN d.device_type = 'router' THEN 1 ELSE 0 END) AS routers,
      SUM(CASE WHEN d.device_type = 'switch' THEN 1 ELSE 0 END) AS switches,
      SUM(CASE WHEN d.device_type IN ('server','firewall') THEN 1 ELSE 0 END) AS servers,
      SUM(CASE WHEN d.device_type = 'firewall' THEN 1 ELSE 0 END) AS firewalls,
      SUM(CASE WHEN d.device_type = 'access_point' THEN 1 ELSE 0 END) AS access_points,
      SUM(CASE WHEN COALESCE(s.status, 'unknown') = 'up' THEN 1 ELSE 0 END) AS up,
      SUM(CASE WHEN COALESCE(s.status, 'unknown') = 'down' THEN 1 ELSE 0 END) AS down,
      SUM(CASE WHEN COALESCE(s.status, 'unknown') = 'warning' THEN 1 ELSE 0 END) AS warning,
      SUM(CASE WHEN COALESCE(s.status, 'unknown') = 'unknown' THEN 1 ELSE 0 END) AS unknown_count,
      ${critSql} AS critical_devices
    FROM \`Devices\` d
    LEFT JOIN \`DeviceStates\` s ON s.device_id = d.id
  `);

    const r = /** @type {any} */ (Array.isArray(rows) && rows[0] ? rows[0] : {});
    return {
      all: Number(r.total || 0),
      total: Number(r.total || 0),
      monitored: Number(r.monitored || 0),
      key_devices: Number(r.key_devices || 0),
      routers: Number(r.routers || 0),
      switches: Number(r.switches || 0),
      servers: Number(r.servers || 0),
      firewalls: Number(r.firewalls || 0),
      access_points: Number(r.access_points || 0),
      up: Number(r.up || 0),
      down: Number(r.down || 0),
      warning: Number(r.warning || 0),
      unknown: Number(r.unknown_count || 0),
      critical: Number(r.critical_devices || 0),
    };
  })().finally(() => {
    if (inFlightChipCounts.get(models) === task) inFlightChipCounts.delete(models);
  });

  inFlightChipCounts.set(models, task);
  return task;
}

/**
 * List org-wide devices with search, chip/status/type/group/subnet filters, sort allowlist,
 * and chip counts in strictly <= 3 SQL queries (T-101 AC, SCHEMA §13, D-04, D-14).
 */
async function listDevices({ models, env }, filters = {}) {
  const page = Math.max(1, Number(filters.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(filters.limit) || 50));
  const offset = (page - 1) * limit;

  /** @type {any} */
  const where = {};
  /** @type {any} */
  const stateWhere = {};
  let requireState = false;

  if (filters.device_type) {
    where.device_type = filters.device_type;
  }
  if (filters.group_id) {
    where.group_id = Number(filters.group_id);
  }
  if (filters.subnet_id) {
    where.subnet_id = Number(filters.subnet_id);
  }
  if (filters.is_key_device !== undefined && filters.is_key_device !== '') {
    where.is_key_device = filters.is_key_device === true || filters.is_key_device === 'true' || filters.is_key_device === '1';
  }
  if (filters.is_monitored !== undefined && filters.is_monitored !== '') {
    where.is_monitored = filters.is_monitored === true || filters.is_monitored === 'true' || filters.is_monitored === '1';
  }

  // Chip filter maps PG-2 category/health chips cleanly (servers includes firewalls per OQ-03)
  switch (filters.chip) {
    case 'router':
    case 'routers':
      where.device_type = 'router';
      break;
    case 'switch':
    case 'switches':
      where.device_type = 'switch';
      break;
    case 'server':
    case 'servers':
      where.device_type = { [Op.in]: ['server', 'firewall'] };
      break;
    case 'access_point':
    case 'access_points':
      where.device_type = 'access_point';
      break;
    case 'down':
      stateWhere.status = 'down';
      requireState = true;
      break;
    case 'up':
      stateWhere.status = 'up';
      requireState = true;
      break;
    case 'warning':
      stateWhere.status = 'warning';
      requireState = true;
      break;
    case 'critical':
      if (models.Alert) {
        where.id = {
          [Op.in]: models.sequelize.literal(
            "(SELECT DISTINCT device_id FROM `Alerts` WHERE status IN ('open','acknowledged') AND severity = 'critical')"
          ),
        };
      } else {
        stateWhere.status = 'down';
        requireState = true;
      }
      break;
    default:
      break;
  }

  if (filters.status) {
    stateWhere.status = filters.status;
    requireState = true;
  }

  const rawSearch = typeof filters.q === 'string' ? filters.q.trim() : '';
  if (rawSearch) {
    // Escape LIKE metacharacters safely; parameterized bindings via Sequelize (R-SEC-10)
    const escaped = rawSearch.replace(/[\\%_]/g, '\\$&');
    const likeTerm = `%${escaped}%`;
    const orClauses = [
      { name: { [Op.like]: likeTerm } },
      { ip_address: { [Op.like]: likeTerm } },
      { hostname: { [Op.like]: likeTerm } },
      { location: { [Op.like]: likeTerm } },
      { vendor: { [Op.like]: likeTerm } },
      { model: { [Op.like]: likeTerm } },
    ];
    const codeMatch = /^DEV-0*(\d+)$/i.exec(rawSearch);
    if (codeMatch) {
      orClauses.push({ id: Number(codeMatch[1]) });
    }
    where[Op.or] = orClauses;
  }

  const include = [
    {
      model: models.DeviceState,
      as: 'state',
      required: requireState,
      ...(requireState ? { where: stateWhere } : {}),
    },
    {
      model: models.MonitoredSubnet,
      as: 'subnet',
      attributes: ['id', 'cidr', 'label'],
      required: false,
    },
    {
      model: models.DeviceGroup,
      as: 'group',
      attributes: ['id', 'name', 'kind', 'label'],
      required: false,
    },
  ];

  // Avoid redundant COUNT(*) when unfiltered because fetchDeviceChipCounts already computes exact total (T-fix-11)
  const hasFilter = Reflect.ownKeys(where).length > 0 || Reflect.ownKeys(stateWhere).length > 0 || requireState;
  const queryOpts = {
    where,
    include,
    order: buildDeviceOrder(models, filters.sort, filters.order),
    limit,
    offset,
    subQuery: false,
    raw: true,
    nest: true,
  };

  let rows;
  let count;
  let chips;
  if (!hasFilter) {
    [rows, chips] = await Promise.all([models.Device.findAll(queryOpts), fetchDeviceChipCounts(models)]);
    count = chips.total;
  } else {
    let res;
    [res, chips] = await Promise.all([
      models.Device.findAndCountAll({ ...queryOpts, distinct: true }),
      fetchDeviceChipCounts(models),
    ]);
    rows = res.rows;
    count = res.count;
  }

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: new Date().toISOString(),
      freshness: chips.total === 0 ? 'no_data' : 'fresh',
      source: 'mysql',
    },
    items: rows.map(serializeDevice),
    chips,
    page,
    limit,
    total: count,
  };
}

/**
 * Devices summary endpoint (PG-2 KPI cards & Firmware Compliance baseline check).
 */
async function getDevicesSummary({ models, env }) {
  const counts = await fetchDeviceChipCounts(models);

  // Optional firmware compliance against `firmware.baselines` setting
  let baselineSetting = null;
  const row = await models.SystemSetting.findByPk('firmware.baselines');
  if (row && row.value && typeof row.value === 'object') {
    baselineSetting = row.value;
  }

  let firmwareCompliant = null;
  let firmwareEvaluated = 0;
  let firmwareStatus = 'not_configured';
  if (baselineSetting && Object.keys(baselineSetting).length > 0) {
    const devs = await models.Device.findAll({
      attributes: ['vendor', 'model', 'firmware_version'],
      raw: true,
    });
    let okCount = 0;
    for (const d of devs) {
      const key = `${d.vendor || ''} ${d.model || ''}`.trim();
      if (key && Object.prototype.hasOwnProperty.call(baselineSetting, key)) {
        firmwareEvaluated += 1;
        if (d.firmware_version && d.firmware_version === baselineSetting[key]) {
          okCount += 1;
        }
      }
    }
    if (firmwareEvaluated > 0) {
      firmwareCompliant = Number(((okCount / firmwareEvaluated) * 100).toFixed(1));
      firmwareStatus = 'fresh';
    } else {
      firmwareStatus = 'no_data';
    }
  }

  // Mean latency & packet loss across currently UP devices
  const [rttRows] = await models.sequelize.query(`
    SELECT
      AVG(s.last_rtt_ms) AS avg_rtt_ms,
      AVG(s.last_jitter_ms) AS avg_jitter_ms,
      AVG(s.last_loss_pct) AS avg_loss_pct,
      MAX(s.last_check_at) AS last_check_at
    FROM \`Devices\` d
    JOIN \`DeviceStates\` s ON s.device_id = d.id
    WHERE d.is_monitored = 1 AND s.status = 'up'
  `);
  const rtt = /** @type {any} */ (Array.isArray(rttRows) && rttRows[0] ? rttRows[0] : {});

  // Shared authoritative Network Health (R-DATA-09, I-01: identical to PG-1 OV-06)
  const healthSnap = await computeCurrentNetworkHealth({ sequelize: models.sequelize, models, env });

  // Dynamic breadcrumb from settings (DV-01, I-12)
  const crumbRows = await models.SystemSetting.findAll({
    where: { setting_key: ['network.asn', 'network.vlan_label', 'network.fabric_label'] },
    raw: true,
  });
  const cMap = Object.fromEntries(crumbRows.map((r) => [r.setting_key, r.value]));
  const crumbs = [
    `AS${cMap['network.asn'] ?? 64512}`,
    String(cMap['network.vlan_label'] || 'INFRA-VLAN-10'),
    String(cMap['network.fabric_label'] || 'CORE_SWITCH_FABRIC'),
  ];

  // Dual-PSU Resiliency (DV-20)
  let psuRedundant = 0;
  let psuReporting = 0;
  try {
    const [psuRows] = await models.sequelize.query(`
      SELECT COUNT(*) AS reporting, SUM(CASE WHEN dm.value >= 1 THEN 1 ELSE 0 END) AS redundant
      FROM DeviceMetrics dm
      INNER JOIN (
        SELECT device_id, MAX(collected_at) AS max_ts
        FROM DeviceMetrics WHERE metric = 'psu_redundant' GROUP BY device_id
      ) latest ON latest.device_id = dm.device_id AND latest.max_ts = dm.collected_at
      WHERE dm.metric = 'psu_redundant'
    `);
    const pr = /** @type {any} */ (Array.isArray(psuRows) && psuRows[0] ? psuRows[0] : {});
    psuReporting = Number(pr.reporting || 0);
    psuRedundant = Number(pr.redundant || 0);
  } catch (_err) {
    // DeviceMetrics unavailable
  }

  // Core vs Edge Firmware Compliance (DV-21)
  let corePct = null;
  let edgePct = null;
  if (baselineSetting && Object.keys(baselineSetting).length > 0) {
    const [fwDevs] = await models.sequelize.query(`
      SELECT d.vendor, d.model, d.firmware_version, g.name AS group_name
      FROM Devices d LEFT JOIN DeviceGroups g ON g.id = d.group_id
    `);
    let cTot = 0; let cOk = 0; let eTot = 0; let eOk = 0;
    for (const d of /** @type {any[]} */ (fwDevs || [])) {
      const k = `${d.vendor || ''} ${d.model || ''}`.trim();
      if (!k || !Object.prototype.hasOwnProperty.call(baselineSetting, k)) continue;
      const ok = d.firmware_version === baselineSetting[k];
      const gn = String(d.group_name || '').toLowerCase();
      if (gn.includes('core')) { cTot += 1; if (ok) cOk += 1; }
      else { eTot += 1; if (ok) eOk += 1; }
    }
    if (cTot > 0) corePct = Math.round((cOk / cTot) * 100);
    if (eTot > 0) edgePct = Math.round((eOk / eTot) * 100);
  }

  // Auto-generated open incident tickets pending ACK (DV-22)
  let pendingTickets = 0;
  if (models.Alert) {
    pendingTickets = await models.Alert.count({ where: { status: 'open', rule_id: { [Op.ne]: null } } });
  }

  let snmpColState = 'not_configured';
  if (models.CollectorSource) {
    const { evaluateCollectorFreshness } = require('../utils/metrics');
    const snmpCols = await models.CollectorSource.findAll({ where: { collector_type: 'snmp' }, raw: true });
    snmpColState = evaluateCollectorFreshness(snmpCols, { mode: env.DATA_MODE });
  }
  const psuState =
    snmpColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : psuReporting > 0
        ? 'fresh'
        : 'not_configured';

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: healthSnap.as_of,
      freshness: counts.total === 0 && healthSnap.freshness !== 'collector_disconnected' ? 'no_data' : healthSnap.freshness,
      source: 'mysql',
    },
    crumbs,
    health: {
      value: healthSnap.health,
      label: healthSnap.caption,
      state: healthSnap.freshness,
    },
    counts,
    telemetry: {
      avg_rtt_ms:
        healthSnap.components.mean_rtt_ms !== null
          ? healthSnap.components.mean_rtt_ms
          : rtt.avg_rtt_ms !== null && rtt.avg_rtt_ms !== undefined
            ? Number(Number(rtt.avg_rtt_ms).toFixed(2))
            : null,
      avg_jitter_ms: rtt.avg_jitter_ms !== null && rtt.avg_jitter_ms !== undefined ? Number(Number(rtt.avg_jitter_ms).toFixed(2)) : null,
      avg_loss_pct: rtt.avg_loss_pct !== null && rtt.avg_loss_pct !== undefined ? Number(Number(rtt.avg_loss_pct).toFixed(3)) : null,
      last_check_at: rtt.last_check_at ? new Date(rtt.last_check_at).toISOString() : null,
    },
    firmware: {
      compliance_pct: firmwareCompliant,
      core_pct: corePct,
      edge_pct: edgePct,
      evaluated_devices: firmwareEvaluated,
      status: firmwareStatus,
    },
    cards: {
      psu: {
        redundant: psuRedundant,
        reporting: psuReporting,
        total: counts.total,
        state: psuState,
      },
      firmware: {
        compliance_pct: firmwareCompliant,
        core_pct: corePct,
        edge_pct: edgePct,
        state: firmwareStatus,
      },
      tickets: pendingTickets,
    },
  };
}

/**
 * Full device details (device + state + interfaces + recent alerts & events when available).
 */
async function getDeviceDetails({ models, env }, id) {
  const device = await models.Device.findByPk(id, {
    include: [
      { model: models.DeviceState, as: 'state' },
      { model: models.MonitoredSubnet, as: 'subnet', attributes: ['id', 'cidr', 'label'] },
      { model: models.DeviceGroup, as: 'group', attributes: ['id', 'name', 'kind', 'label'] },
      { model: models.CredentialProfile, as: 'credentialProfile' },
      {
        model: models.DeviceInterface,
        as: 'interfaces',
        separate: true,
        order: [['if_index', 'ASC']],
      },
    ],
  });
  if (!device) {
    throw httpError(404, 'NOT_FOUND', `Device ${formatDeviceCode(id)} not found`);
  }

  let recentAlerts = [];
  if (models.Alert) {
    const aRows = await models.Alert.findAll({
      where: { device_id: id },
      order: [['triggered_at', 'DESC']],
      limit: 20,
    });
    recentAlerts = aRows.map((a) => (typeof a.get === 'function' ? a.get({ plain: true }) : a));
  }

  let recentEvents = [];
  if (models.EventLog) {
    const eRows = await models.EventLog.findAll({
      where: { device_id: id },
      order: [['occurred_at', 'DESC'], ['id', 'DESC']],
      limit: 20,
    });
    recentEvents = eRows.map((e) => (typeof e.get === 'function' ? e.get({ plain: true }) : e));
  }

  // Attach latest InterfaceMetrics (in_bps, out_bps, in_pps, out_pps, utilization) & 1h RTT history for UA-6 drawer
  const serializedIfs = (device.interfaces || []).map(serializeInterface);
  if (serializedIfs.length > 0 && models.InterfaceMetric) {
    const ifIds = serializedIfs.map((i) => i.id);
    const [latestIf] = await models.sequelize.query(
      `SELECT im.interface_id, im.in_bps, im.out_bps, im.in_pps, im.out_pps,
              im.in_errors, im.out_errors, im.in_discards, im.out_discards, im.collected_at
       FROM InterfaceMetrics im
       INNER JOIN (
         SELECT interface_id, MAX(collected_at) AS max_ts
         FROM InterfaceMetrics
         WHERE interface_id IN (${ifIds.map(() => '?').join(',')})
         GROUP BY interface_id
       ) l ON l.interface_id = im.interface_id AND l.max_ts = im.collected_at`,
      { replacements: ifIds }
    );
    const byIf = new Map();
    for (const r of /** @type {any[]} */ (latestIf || [])) byIf.set(Number(r.interface_id), r);
    for (const iface of serializedIfs) {
      const m = byIf.get(Number(iface.id));
      iface.in_bps = m ? Number(m.in_bps) : null;
      iface.out_bps = m ? Number(m.out_bps) : null;
      iface.in_pps = m && m.in_pps !== null ? Number(m.in_pps) : null;
      iface.out_pps = m && m.out_pps !== null ? Number(m.out_pps) : null;
      iface.in_errors = m ? Number(m.in_errors) : 0;
      iface.out_errors = m ? Number(m.out_errors) : 0;
      iface.utilization_pct =
        m && iface.speed_bps && iface.speed_bps > 0
          ? Number(Math.min(100, (Math.max(Number(m.in_bps), Number(m.out_bps)) / iface.speed_bps) * 100).toFixed(2))
          : null;
    }
  }

  let rttHistory = [];
  if (models.MonitoringCheck) {
    const [hRows] = await models.sequelize.query(
      `SELECT collected_at, latency_ms, packet_loss_pct, status
       FROM MonitoringChecks
       WHERE device_id = ? AND check_type = 'icmp'
         AND collected_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 HOUR)
       ORDER BY collected_at ASC LIMIT 120`,
      { replacements: [id] }
    );
    rttHistory = /** @type {any[]} */ (hRows || []).map((r) => ({
      ts: new Date(r.collected_at).toISOString(),
      rtt_ms: r.latency_ms !== null ? Number(r.latency_ms) : null,
      loss_pct: r.packet_loss_pct !== null ? Number(r.packet_loss_pct) : null,
      status: r.status,
    }));
  }

  const serialized = serializeDevice(device);
  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: new Date().toISOString(),
      freshness: serialized.state && serialized.state.last_check_at ? 'fresh' : 'no_data',
      source: 'mysql',
    },
    device: serialized,
    interfaces: serializedIfs,
    rtt_history: rttHistory,
    recent_alerts: recentAlerts,
    recent_events: recentEvents,
  };
}

/**
 * Create a device + default `unknown` DeviceState + AuditLog in one transaction.
 */
async function createDevice({ models }, payload, actor) {
  const data = createDeviceSchema.parse(payload);
  const { authorization_note: authNote, ...fields } = data;
  const now = new Date();

  try {
    const created = await models.sequelize.transaction(async (t) => {
      await assertForeignKeysExist(models, fields, t);
      const dev = await models.Device.create(
        {
          ...fields,
          mac_address: fields.mac_address ? fields.mac_address.toUpperCase().replace(/-/g, ':') : null,
          discovery_source: 'manual',
          first_seen_at: now,
          created_by: actor?.user_id ?? null,
        },
        { transaction: t }
      );
      const state = await models.DeviceState.create(
        {
          device_id: dev.id,
          status: 'unknown',
          status_since: now,
          consecutive_failures: 0,
          data_source: 'system',
          updated_at: now,
        },
        { transaction: t }
      );
      const out = { ...serializeDevice(dev), state: state.get({ plain: true }) };
      await writeAudit(
        models,
        actor,
        {
          action: 'device.create',
          entity_type: 'device',
          entity_id: dev.id,
          after_json: {
            code: out.code,
            name: out.name,
            ip_address: out.ip_address,
            device_type: out.device_type,
            authorization_note: authNote || null,
          },
        },
        t
      );
      return dev.id;
    });

    const full = await models.Device.findByPk(created, {
      include: [
        { model: models.DeviceState, as: 'state' },
        { model: models.MonitoredSubnet, as: 'subnet', attributes: ['id', 'cidr', 'label'] },
        { model: models.DeviceGroup, as: 'group', attributes: ['id', 'name', 'kind', 'label'] },
      ],
    });
    return serializeDevice(full);
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      throw httpError(409, 'CONFLICT', `Device with IP "${data.ip_address}" already exists`);
    }
    throw err;
  }
}

/**
 * Update a device (admin only) with before/after audit logging.
 */
async function updateDevice({ models }, id, payload, actor) {
  const data = updateDeviceSchema.parse(payload);
  const { authorization_note: authNote, ...fields } = data;
  if (Object.keys(fields).length === 0) {
    throw httpError(400, 'VALIDATION_ERROR', 'No updatable fields supplied');
  }

  try {
    await models.sequelize.transaction(async (t) => {
      const dev = await models.Device.findByPk(id, { transaction: t });
      if (!dev) throw httpError(404, 'NOT_FOUND', `Device ${formatDeviceCode(id)} not found`);
      await assertForeignKeysExist(models, fields, t);
      const before = serializeDevice(dev);
      if (typeof fields.mac_address === 'string') {
        fields.mac_address = fields.mac_address.toUpperCase().replace(/-/g, ':');
      }
      await dev.update(fields, { transaction: t });
      const after = serializeDevice(dev);
      await writeAudit(
        models,
        actor,
        {
          action: 'device.update',
          entity_type: 'device',
          entity_id: id,
          before_json: { name: before.name, ip_address: before.ip_address, device_type: before.device_type, is_monitored: before.is_monitored },
          after_json: { name: after.name, ip_address: after.ip_address, device_type: after.device_type, is_monitored: after.is_monitored, authorization_note: authNote || null },
        },
        t
      );
    });

    const refreshed = await models.Device.findByPk(id, {
      include: [
        { model: models.DeviceState, as: 'state' },
        { model: models.MonitoredSubnet, as: 'subnet', attributes: ['id', 'cidr', 'label'] },
        { model: models.DeviceGroup, as: 'group', attributes: ['id', 'name', 'kind', 'label'] },
      ],
    });
    return serializeDevice(refreshed);
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      throw httpError(409, 'CONFLICT', `Device with IP "${data.ip_address}" already exists`);
    }
    throw err;
  }
}

/**
 * Delete a device (cascades DeviceStates, DeviceInterfaces per SCHEMA §4) and audit.
 */
async function deleteDevice({ models }, id, actor) {
  await models.sequelize.transaction(async (t) => {
    const dev = await models.Device.findByPk(id, { transaction: t });
    if (!dev) throw httpError(404, 'NOT_FOUND', `Device ${formatDeviceCode(id)} not found`);
    const snapshot = { code: formatDeviceCode(dev.id), name: dev.name, ip_address: dev.ip_address };
    await dev.destroy({ transaction: t });
    await writeAudit(
      models,
      actor,
      {
        action: 'device.delete',
        entity_type: 'device',
        entity_id: id,
        before_json: snapshot,
      },
      t
    );
  });
  return { deleted: true, id, code: formatDeviceCode(id) };
}

/**
 * Stream CSV (formula-injection safe, R-SEC-26) or JSON device export in batches <= 50,000 rows (R-API-07).
 */
async function streamDevicesExport({ models, env }, res, format, actor) {
  const chunkSize = 500;
  let lastId = 0;
  let exported = 0;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="noc-devices-${env.DATA_MODE}-${stamp}.json"`);
    res.write('{"data_mode":' + JSON.stringify(env.DATA_MODE) + ',"exported_at":' + JSON.stringify(new Date().toISOString()) + ',"items":[');
  } else {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="noc-devices-${env.DATA_MODE}-${stamp}.csv"`);
    res.write(
      [
        'code',
        'name',
        'ip_address',
        'device_type',
        'device_subtype',
        'vendor',
        'model',
        'firmware_version',
        'location',
        'status',
        'last_rtt_ms',
        'uptime_seconds',
        'is_monitored',
        'discovery_source',
        'subnet_cidr',
      ].join(',') + '\n'
    );
  }

  let firstJson = true;
  while (exported < MAX_EXPORT_ROWS) {
    const batchLimit = Math.min(chunkSize, MAX_EXPORT_ROWS - exported);
    const rows = await models.Device.findAll({
      where: { id: { [Op.gt]: lastId } },
      include: [
        { model: models.DeviceState, as: 'state' },
        { model: models.MonitoredSubnet, as: 'subnet', attributes: ['id', 'cidr', 'label'] },
      ],
      order: [['id', 'ASC']],
      limit: batchLimit,
    });
    if (rows.length === 0) break;

    for (const r of rows) {
      const d = serializeDevice(r);
      lastId = d.id;
      exported += 1;
      if (format === 'json') {
        res.write((firstJson ? '' : ',') + JSON.stringify(d));
        firstJson = false;
      } else {
        const line = [
          csvCell(d.code),
          csvCell(d.name),
          csvCell(d.ip_address),
          csvCell(d.device_type),
          csvCell(d.device_subtype),
          csvCell(d.vendor),
          csvCell(d.model),
          csvCell(d.firmware_version),
          csvCell(d.location),
          csvCell(d.state?.status ?? 'unknown'),
          csvCell(d.state?.last_rtt_ms ?? ''),
          csvCell(d.state?.uptime_seconds ?? ''),
          csvCell(d.is_monitored),
          csvCell(d.discovery_source),
          csvCell(d.subnet?.cidr ?? ''),
        ].join(',');
        res.write(`${line}\n`);
      }
    }
    if (rows.length < batchLimit) break;
  }

  if (format === 'json') {
    res.write(`],"count":${exported}}`);
  }
  res.end();

  await writeAudit(models, actor, {
    action: 'devices.export',
    entity_type: 'device',
    after_json: { format, count: exported },
  });
}

// ---------- CredentialProfiles (SNMPv3, encrypted AES-256-GCM, write-only secrets) ----------

async function listCredentials({ models, env }) {
  const rows = await models.CredentialProfile.findAll({ order: [['name', 'ASC']] });
  return {
    meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh', source: 'mysql' },
    items: rows.map(serializeCredentialProfile),
  };
}

async function createCredential({ models, env }, payload, actor) {
  const data = createCredentialSchema.parse(payload);
  const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);

  try {
    const row = await models.sequelize.transaction(async (t) => {
      const created = await models.CredentialProfile.create(
        {
          name: data.name,
          type: 'snmpv3',
          username: data.username,
          security_level: data.security_level,
          auth_protocol: data.auth_protocol,
          auth_key_enc: encrypt(data.auth_key, keyring),
          priv_protocol: data.security_level === 'authPriv' ? data.priv_protocol : null,
          priv_key_enc: data.security_level === 'authPriv' && data.priv_key ? encrypt(data.priv_key, keyring) : null,
          context_name: data.context_name ?? null,
          created_by: actor?.user_id ?? null,
        },
        { transaction: t }
      );
      const safe = serializeCredentialProfile(created);
      await writeAudit(
        models,
        actor,
        {
          action: 'credential.create',
          entity_type: 'credential_profile',
          entity_id: created.id,
          after_json: {
            name: safe.name,
            username: safe.username,
            security_level: safe.security_level,
            auth_protocol: safe.auth_protocol,
            priv_protocol: safe.priv_protocol,
            auth_key: '[REDACTED]',
            priv_key: safe.has_priv_key ? '[REDACTED]' : null,
          },
        },
        t
      );
      return safe;
    });
    return row;
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      throw httpError(409, 'CONFLICT', `Credential profile "${data.name}" already exists`);
    }
    throw err;
  }
}

async function updateCredential({ models, env }, id, payload, actor) {
  const data = updateCredentialSchema.parse(payload);
  if (Object.keys(data).length === 0) {
    throw httpError(400, 'VALIDATION_ERROR', 'No updatable fields supplied');
  }
  const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);

  try {
    return await models.sequelize.transaction(async (t) => {
      const row = await models.CredentialProfile.findByPk(id, { transaction: t });
      if (!row) throw httpError(404, 'NOT_FOUND', `Credential profile ${id} not found`);

      const nextLevel = data.security_level || row.security_level;
      const nextPrivProto = data.priv_protocol !== undefined ? data.priv_protocol : row.priv_protocol;
      const nextPrivEnc =
        data.priv_key !== undefined
          ? data.priv_key
            ? encrypt(data.priv_key, keyring)
            : null
          : row.priv_key_enc;

      if (nextLevel === 'authPriv' && (!nextPrivProto || !nextPrivEnc)) {
        throw httpError(400, 'VALIDATION_ERROR', 'authPriv requires both priv_protocol and priv_key');
      }

      const patch = {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.username !== undefined ? { username: data.username } : {}),
        ...(data.security_level !== undefined ? { security_level: data.security_level } : {}),
        ...(data.auth_protocol !== undefined ? { auth_protocol: data.auth_protocol } : {}),
        ...(data.auth_key !== undefined ? { auth_key_enc: encrypt(data.auth_key, keyring) } : {}),
        ...(nextLevel === 'authNoPriv'
          ? { priv_protocol: null, priv_key_enc: null }
          : {
              ...(data.priv_protocol !== undefined ? { priv_protocol: data.priv_protocol } : {}),
              ...(data.priv_key !== undefined ? { priv_key_enc: nextPrivEnc } : {}),
            }),
        ...(data.context_name !== undefined ? { context_name: data.context_name } : {}),
      };

      await row.update(patch, { transaction: t });
      const safe = serializeCredentialProfile(row);
      await writeAudit(
        models,
        actor,
        {
          action: 'credential.update',
          entity_type: 'credential_profile',
          entity_id: id,
          after_json: {
            name: safe.name,
            security_level: safe.security_level,
            rotated_auth_key: Boolean(data.auth_key),
            rotated_priv_key: Boolean(data.priv_key),
          },
        },
        t
      );
      return safe;
    });
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      throw httpError(409, 'CONFLICT', `Credential profile "${data.name}" already exists`);
    }
    throw err;
  }
}

async function deleteCredential({ models }, id, actor) {
  await models.sequelize.transaction(async (t) => {
    const row = await models.CredentialProfile.findByPk(id, { transaction: t });
    if (!row) throw httpError(404, 'NOT_FOUND', `Credential profile ${id} not found`);
    const snap = { id: row.id, name: row.name };
    await row.destroy({ transaction: t }); // Devices.credential_profile_id SET NULL via FK
    await writeAudit(
      models,
      actor,
      { action: 'credential.delete', entity_type: 'credential_profile', entity_id: id, before_json: snap },
      t
    );
  });
  return { deleted: true, id };
}

/**
 * Decrypt a CredentialProfile strictly for internal collector use (never expose via HTTP).
 */
function decryptCredentialProfile(row, env) {
  const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
  const c = typeof row.get === 'function' ? row.get({ plain: true }) : row;
  return {
    id: c.id,
    name: c.name,
    username: c.username,
    security_level: c.security_level,
    auth_protocol: c.auth_protocol,
    authKey: decrypt(c.auth_key_enc, keyring),
    priv_protocol: c.priv_protocol || undefined,
    privKey: c.priv_key_enc ? decrypt(c.priv_key_enc, keyring) : undefined,
    context_name: c.context_name || undefined,
  };
}

// ---------- MonitoredSubnets (mandatory authorization + max /22, R-SEC-18) ----------

async function listSubnets({ models, env }) {
  const rows = await models.MonitoredSubnet.findAll({
    order: [['id', 'ASC']],
  });
  return {
    meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh', source: 'mysql' },
    items: rows.map(serializeSubnet),
  };
}

async function createSubnet({ models, onSubnetEnabled }, payload, actor) {
  if (!actor || !actor.user_id) {
    throw httpError(401, 'UNAUTHORIZED', 'Authenticated admin required to authorize a subnet');
  }
  const data = createSubnetSchema.parse(payload);
  const normalized = parseIpv4Cidr(data.cidr);
  if (!normalized || normalized.prefix < 22) {
    throw httpError(400, 'VALIDATION_ERROR', 'CIDR must be /22 or narrower (R-SEC-18)');
  }

  try {
    const created = await models.sequelize.transaction(async (t) => {
      if (data.credential_profile_id) {
        const cp = await models.CredentialProfile.findByPk(data.credential_profile_id, {
          attributes: ['id'],
          transaction: t,
        });
        if (!cp) throw httpError(422, 'INVALID_REFERENCE', `CredentialProfile ${data.credential_profile_id} does not exist`);
      }
      const attrs = {
        cidr: normalized.cidr,
        label: data.label,
        is_enabled: data.is_enabled,
        discovery_enabled: data.discovery_enabled,
        authorized_by: actor.user_id,
        authorized_at: new Date(),
        authorization_note: data.authorization_note,
      };
      if (models.MonitoredSubnet.rawAttributes.credential_profile_id && data.credential_profile_id !== undefined) {
        attrs.credential_profile_id = data.credential_profile_id;
      }
      const row = await models.MonitoredSubnet.create(attrs, { transaction: t });
      const safe = serializeSubnet(row);
      await writeAudit(
        models,
        actor,
        {
          action: 'subnet.create',
          entity_type: 'subnet',
          entity_id: row.id,
          after_json: {
            cidr: safe.cidr,
            label: safe.label,
            authorized_by: safe.authorized_by,
            authorization_note: safe.authorization_note,
            discovery_enabled: safe.discovery_enabled,
          },
        },
        t
      );
      return safe;
    });

    if (onSubnetEnabled && created.is_enabled && created.discovery_enabled) {
      await onSubnetEnabled(created.id, 'create');
    }
    return created;
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      throw httpError(409, 'CONFLICT', `Subnet "${normalized.cidr}" already exists`);
    }
    throw err;
  }
}

async function updateSubnet({ models, onSubnetEnabled }, id, payload, actor) {
  const data = updateSubnetSchema.parse(payload);
  if (Object.keys(data).length === 0) {
    throw httpError(400, 'VALIDATION_ERROR', 'No updatable fields supplied');
  }

  let shouldTrigger = false;
  const updated = await models.sequelize.transaction(async (t) => {
    const row = await models.MonitoredSubnet.findByPk(id, { transaction: t });
    if (!row) throw httpError(404, 'NOT_FOUND', `Subnet ${id} not found`);
    if (data.credential_profile_id) {
      const cp = await models.CredentialProfile.findByPk(data.credential_profile_id, {
        attributes: ['id'],
        transaction: t,
      });
      if (!cp) throw httpError(422, 'INVALID_REFERENCE', `CredentialProfile ${data.credential_profile_id} does not exist`);
    }
    const wasActive = Boolean(row.is_enabled && row.discovery_enabled);
    const patch = { ...data };
    if (!models.MonitoredSubnet.rawAttributes.credential_profile_id) {
      delete patch.credential_profile_id;
    }
    const before = { label: row.label, is_enabled: Boolean(row.is_enabled), discovery_enabled: Boolean(row.discovery_enabled) };
    await row.update(patch, { transaction: t });
    const isActive = Boolean(row.is_enabled && row.discovery_enabled);
    shouldTrigger = !wasActive && isActive;
    const safe = serializeSubnet(row);
    await writeAudit(
      models,
      actor,
      {
        action: 'subnet.update',
        entity_type: 'subnet',
        entity_id: id,
        before_json: before,
        after_json: { label: safe.label, is_enabled: safe.is_enabled, discovery_enabled: safe.discovery_enabled },
      },
      t
    );
    return safe;
  });

  if (shouldTrigger && onSubnetEnabled) {
    await onSubnetEnabled(updated.id, 'enable');
  }
  return updated;
}

async function deleteSubnet({ models }, id, actor) {
  await models.sequelize.transaction(async (t) => {
    const row = await models.MonitoredSubnet.findByPk(id, { transaction: t });
    if (!row) throw httpError(404, 'NOT_FOUND', `Subnet ${id} not found`);
    const snap = { id: row.id, cidr: row.cidr, label: row.label };
    await row.destroy({ transaction: t }); // Devices.subnet_id SET NULL via FK
    await writeAudit(
      models,
      actor,
      { action: 'subnet.delete', entity_type: 'subnet', entity_id: id, before_json: snap },
      t
    );
  });
  return { deleted: true, id };
}

async function listGroups({ models, env }) {
  const rows = await models.DeviceGroup.findAll({
    order: [['sort_order', 'ASC'], ['id', 'ASC']],
  });
  return {
    meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh', source: 'mysql' },
    items: rows.map((r) => {
      const g = r.get({ plain: true });
      return {
        id: g.id,
        name: g.name,
        kind: g.kind,
        label: g.label,
        sort_order: g.sort_order,
        meta: g.meta ?? null,
      };
    }),
  };
}

module.exports = {
  DEVICE_TYPES,
  DEVICE_SORT_KEYS,
  MAX_EXPORT_ROWS,
  createDeviceSchema,
  updateDeviceSchema,
  createSubnetSchema,
  updateSubnetSchema,
  createCredentialSchema,
  updateCredentialSchema,
  listDevices,
  getDevicesSummary,
  getDeviceDetails,
  createDevice,
  updateDevice,
  deleteDevice,
  streamDevicesExport,
  listCredentials,
  createCredential,
  updateCredential,
  deleteCredential,
  decryptCredentialProfile,
  listSubnets,
  createSubnet,
  updateSubnet,
  deleteSubnet,
  listGroups,
  fetchDeviceChipCounts,
};
