'use strict';
// @ts-check

const { z } = require('zod');
const { modeKey } = require('../config/redis');
const { computeStorageAllocation } = require('./retention');
const { getMfaPolicyStatus } = require('./webauthn');
const { hmacSha256Hex, sha256Hex, safeEqual } = require('../utils/crypto');
const { writeAudit } = require('./auth');
const { serializeAuditLog } = require('../models');

const TWO_TIB = 2 * 1024 * 1024 * 1024 * 1024; // 2,199,023,255,552 bytes (SCHEMA §9)
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * Sensitivity presets applied to default alert rules (SCHEMA §9).
 */
const SENSITIVITY_PRESETS = Object.freeze({
  low: {
    consecutive_failures: 5,
    latency_multiplier: 3,
    util_warn_pct: 90,
    util_crit_pct: 98,
    packet_loss_warn_pct: 5,
  },
  balanced: {
    consecutive_failures: 3,
    latency_multiplier: 2,
    util_warn_pct: 80,
    util_crit_pct: 95,
    packet_loss_warn_pct: 2,
  },
  aggressive: {
    consecutive_failures: 2,
    latency_multiplier: 1.5,
    util_warn_pct: 70,
    util_crit_pct: 90,
    packet_loss_warn_pct: 1,
  },
});

/**
 * Default alert rules created by `seeders/initial.js` once `AlertRules` exists (P1 M-011).
 */
const DEFAULT_ALERT_RULES = Object.freeze([
  {
    name: 'Device Unreachable (ICMP)',
    rule_type: 'device_down',
    scope: 'all',
    severity: 'critical',
    priority: 'P1',
    params: { consecutive_count: 3 },
    is_enabled: true,
    impact_note: 'Device unreachable via automated ICMP heartbeat probe.',
  },
  {
    name: 'High Interface Latency',
    rule_type: 'high_latency',
    scope: 'all',
    severity: 'warning',
    priority: 'P2',
    params: { multiplier: 2, min_ms: 50, window_sec: 300 },
    is_enabled: true,
    impact_note: 'Elevated round-trip latency above baseline threshold.',
  },
  {
    name: 'Packet Loss Threshold Exceeded',
    rule_type: 'packet_loss',
    scope: 'all',
    severity: 'warning',
    priority: 'P2',
    params: { threshold_pct: 2, window_sec: 300 },
    is_enabled: true,
    impact_note: 'Sustained packet loss detected across active probe cycle.',
  },
  {
    name: 'Interface Link Down',
    rule_type: 'interface_down',
    scope: 'all',
    severity: 'critical',
    priority: 'P1',
    params: { consecutive_count: 2 },
    is_enabled: true,
    impact_note: 'Monitored network interface operational status dropped to DOWN.',
  },
  {
    name: 'Interface Utilization High',
    rule_type: 'interface_utilization',
    scope: 'all',
    severity: 'warning',
    priority: 'P2',
    params: { warn_pct: 80, crit_pct: 95, window_sec: 300 },
    is_enabled: true,
    impact_note: 'Link utilization approaching capacity saturation.',
  },
  {
    name: 'Interface RX/TX Errors',
    rule_type: 'interface_errors',
    scope: 'all',
    severity: 'warning',
    priority: 'P3',
    params: { threshold_per_min: 10, window_sec: 300 },
    is_enabled: true,
    impact_note: 'Elevated interface packet errors detected.',
  },
  {
    name: 'High CPU Utilization',
    rule_type: 'cpu_high',
    scope: 'all',
    severity: 'warning',
    priority: 'P2',
    params: { threshold_pct: 85, window_sec: 300 },
    is_enabled: true,
    impact_note: 'Control plane CPU utilization exceeded threshold.',
  },
  {
    name: 'High Memory Utilization',
    rule_type: 'memory_high',
    scope: 'all',
    severity: 'warning',
    priority: 'P2',
    params: { threshold_pct: 90, window_sec: 300 },
    is_enabled: true,
    impact_note: 'Device memory utilization exceeded threshold.',
  },
  {
    name: 'BGP Peer Down',
    rule_type: 'bgp_peer_down',
    scope: 'all',
    severity: 'critical',
    priority: 'P1',
    params: { consecutive_count: 1 },
    is_enabled: true,
    impact_note: 'BGP peering session left Established state.',
  },
]);

/**
 * Writable settings catalog with Zod validators and SCHEMA §9 defaults.
 * Internal keys (`meta.data_mode`, `config.revision`, `meta.policy_checksum`) are managed server-side only.
 */
const WRITABLE_SETTINGS_SPEC = Object.freeze({
  'general.cluster_name': {
    default: 'NODE-EAST-CLUSTER',
    schema: z.string().trim().min(1).max(64),
  },
  'general.breadcrumb': {
    default: ['NOC-NET', 'GLOBAL-GRID', 'PRIMARY_CLUSTER'],
    schema: z.tuple([
      z.string().trim().min(1).max(40),
      z.string().trim().min(1).max(40),
      z.string().trim().min(1).max(40),
    ]),
  },
  'general.timezone': {
    default: 'UTC',
    schema: z.string().trim().refine(isValidTimeZone, 'Must be a valid IANA timezone'),
  },
  'general.theme': {
    default: 'dark',
    schema: z.enum(['dark', 'light']),
  },
  'general.noc_domain': {
    default: 'noc-core.enterprise.internal',
    schema: z.string().trim().regex(HOSTNAME_RE, 'Must be a valid hostname'),
  },
  'network.asn': {
    default: 64512,
    schema: z.number().int().min(1).max(4294967295),
  },
  'network.vlan_label': {
    default: 'INFRA-VLAN-10',
    schema: z.string().trim().min(1).max(64),
  },
  'network.fabric_label': {
    default: 'CORE_SWITCH_FABRIC',
    schema: z.string().trim().min(1).max(64),
  },
  'polling.interval_sec': {
    default: 5,
    schema: z.number().int().refine((v) => [5, 10, 30, 60, 300].includes(v), {
      message: 'Must be one of 5, 10, 30, 60, 300',
    }),
  },
  'polling.snmp_normal_interval_sec': {
    default: 60,
    schema: z.number().int().min(30).max(3600),
  },
  'polling.icmp_probes': {
    default: 3,
    schema: z.number().int().min(1).max(5),
  },
  'realtime.flush_ms': {
    default: 1000,
    schema: z.number().int().min(200).max(3000),
  },
  'discovery.protocols': {
    default: { cdp: true, lldp: true, snmpv3: true, netflow: true },
    schema: z
      .object({
        cdp: z.boolean(),
        lldp: z.boolean(),
        snmpv3: z.boolean(),
        netflow: z.boolean(),
      })
      .strict(),
  },
  'discovery.interval_sec': {
    default: 60,
    schema: z.number().int().min(30).max(86400),
  },
  'discovery.subnet_sweep_interval_min': {
    default: 60,
    schema: z.number().int().min(5).max(1440),
  },
  'retention.hot_days': {
    default: 90,
    schema: z.number().int().min(7).max(365),
  },
  'retention.raw_days': {
    default: 7,
    schema: z.number().int().min(1).max(30),
  },
  'retention.flows_days': {
    default: 7,
    schema: z.number().int().min(1).max(30),
  },
  'retention.cold_archive_enabled': {
    default: true,
    schema: z.boolean(),
  },
  'storage.quota_bytes': {
    default: TWO_TIB,
    schema: z.number().int().min(1024 * 1024 * 1024).max(1024 * TWO_TIB),
  },
  'logs.anonymize': {
    default: true,
    schema: z.boolean(),
  },
  'logs.min_persist_severity': {
    default: 6,
    schema: z.number().int().min(0).max(7),
  },
  'logs.severity_map': {
    default: {
      0: 'critical',
      1: 'critical',
      2: 'critical',
      3: 'warning',
      4: 'warning',
      5: 'info',
      6: 'info',
      7: 'info',
    },
    schema: z.record(
      z.string().regex(/^[0-7]$/),
      z.enum(['critical', 'warning', 'info'])
    ),
  },
  'security.session_timeout_min': {
    default: 30,
    schema: z.number().int().min(5).max(480),
  },
  'security.mfa_enforced': {
    default: false,
    schema: z.boolean(),
  },
  'security.allow_public_registration': {
    default: false,
    schema: z.boolean(),
  },
  'security.enforcement_mode': {
    default: 'ENFORCING_STRICT',
    schema: z.enum(['ENFORCING_STRICT', 'PERMISSIVE_AUDIT']),
  },
  'alerting.auto_remediation_enabled': {
    default: false,
    schema: z.boolean(),
  },
  'alerting.remediation_webhook_channel_id': {
    default: null,
    schema: z.number().int().positive().nullable(),
  },
  'alerting.sensitivity': {
    default: 'balanced',
    schema: z.enum(['low', 'balanced', 'aggressive']),
  },
  'alerting.flap_damping_enabled': {
    default: true,
    schema: z.boolean(),
  },
  'alerting.flap_damping_sec': {
    default: 60,
    schema: z.number().int().min(10).max(3600),
  },
  'sla.p1_escalation_min': {
    default: 15,
    schema: z.number().int().min(1).max(1440),
  },
  'sla.p2_escalation_min': {
    default: 60,
    schema: z.number().int().min(1).max(2880),
  },
  'sla.auto_escalate': {
    default: true,
    schema: z.boolean(),
  },
  'sla.escalation_target': {
    default: 'L3 Engineering',
    schema: z.string().trim().min(1).max(120),
  },
  'sla.target_availability_pct': {
    default: 99.98,
    schema: z.number().min(50).max(100),
  },
  'health.weights': {
    default: { availability: 0.7, links: 0.15, quality: 0.15 },
    schema: z
      .object({
        availability: z.number().min(0).max(1),
        links: z.number().min(0).max(1),
        quality: z.number().min(0).max(1),
      })
      .strict()
      .refine((w) => Math.abs(w.availability + w.links + w.quality - 1) <= 0.001, {
        message: 'health.weights must sum to 1.0',
      }),
  },
  'health.rtt_crit_ms': {
    default: 100,
    schema: z.number().min(1).max(10000),
  },
  'health.loss_crit_pct': {
    default: 5,
    schema: z.number().min(0.1).max(100),
  },
  'overview.bandwidth_interface_id': {
    default: null,
    schema: z.number().int().positive().nullable(),
  },
  'firmware.baselines': {
    default: {},
    schema: z.record(z.string().min(1).max(160), z.string().min(1).max(64)),
  },
});

const WRITABLE_KEYS = Object.freeze(Object.keys(WRITABLE_SETTINGS_SPEC));

function getDefaultSettings() {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of WRITABLE_KEYS) {
    const d = WRITABLE_SETTINGS_SPEC[key].default;
    out[key] = typeof d === 'object' && d !== null ? JSON.parse(JSON.stringify(d)) : d;
  }
  return out;
}

/**
 * Deterministic canonical JSON serialization (sorted object keys recursively)
 * so HMAC-SHA256 integrity checksums are independent of MySQL JSON key ordering.
 * @param {unknown} val
 * @returns {string}
 */
function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(/** @type {Record<string, unknown>} */ (val)).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(/** @type {any} */ (val)[k])}`).join(',')}}`;
}

function checksumSigningKey(env) {
  const activeKey = env.encryptionKeyring.keys[env.encryptionKeyring.activeKid];
  return sha256Hex(Buffer.concat([Buffer.from('noc:policy-checksum:v1:'), activeKey]));
}

/**
 * Parameterized upsert into `SystemSettings` storing real JSON literals (including JSON `null`)
 * so nullable settings satisfy `value JSON NOT NULL` without Sequelize rejecting JS `null`.
 */
async function upsertSettingRow(sequelize, { key, value, updatedBy = null, updatedAt = new Date() }, transaction) {
  await sequelize.query(
    `INSERT INTO \`SystemSettings\` (setting_key, value, schema_version, updated_by, updated_at)
     VALUES (:key, CAST(:json AS JSON), 1, :updatedBy, :updatedAt)
     ON DUPLICATE KEY UPDATE
       value = CAST(:json AS JSON),
       updated_by = :updatedBy,
       updated_at = :updatedAt`,
    {
      replacements: {
        key,
        json: JSON.stringify(value === undefined ? null : value),
        updatedBy,
        updatedAt,
      },
      transaction,
    }
  );
}

function computePolicyChecksum(env, revision, settingsObj) {
  return hmacSha256Hex(checksumSigningKey(env), canonicalJson({ revision, settings: settingsObj }));
}

function settingsCacheKey(mode) {
  return modeKey(mode, 'cache', 'settings');
}

function configPubSubChannel(mode) {
  return modeKey(mode, 'config');
}

/**
 * Check whether all currently heartbeating workers have applied `revision` (DESIGN ST-01).
 */
async function checkWorkerSync(redis, mode, revision) {
  if (!redis) return { synced: true, workers_total: 0, workers_synced: 0 };
  try {
    const keys = await redis.keys(modeKey(mode, 'collector', 'worker', '*'));
    if (keys.length === 0) {
      return { synced: true, workers_total: 0, workers_synced: 0 };
    }
    let syncedCount = 0;
    for (const k of keys) {
      const rev = Number(await redis.hget(k, 'revision'));
      if (Number.isFinite(rev) && rev >= revision) syncedCount += 1;
    }
    return {
      synced: syncedCount === keys.length,
      workers_total: keys.length,
      workers_synced: syncedCount,
    };
  } catch (_err) {
    return { synced: false, workers_total: 0, workers_synced: 0 };
  }
}

/**
 * Load all writable settings, revision, worker sync state, and verified HMAC-SHA256 checksum (OQ-14).
 */
async function getSettings({ models, redis, env }, opts = {}) {
  const cacheKey = settingsCacheKey(env.DATA_MODE);
  let snapshot = null;

  if (redis && !opts.bypassCache) {
    try {
      const hit = await redis.get(cacheKey);
      if (hit) snapshot = JSON.parse(hit);
    } catch (_err) {
      // Fall back to MySQL
    }
  }

  if (!snapshot) {
    const rows = await models.SystemSetting.findAll();
    const map = new Map(rows.map((r) => [r.setting_key, r.value]));
    const defaults = getDefaultSettings();
    /** @type {Record<string, any>} */
    const settings = {};
    for (const key of WRITABLE_KEYS) {
      settings[key] = map.has(key) ? map.get(key) : defaults[key];
    }
    const revision = Number.isFinite(Number(map.get('config.revision')))
      ? Number(map.get('config.revision'))
      : 1;
    const storedChecksum = typeof map.get('meta.policy_checksum') === 'string' ? map.get('meta.policy_checksum') : null;
    const computedChecksum = computePolicyChecksum(env, revision, settings);
    const verified = storedChecksum ? safeEqual(storedChecksum, computedChecksum) : true;

    snapshot = {
      revision,
      settings,
      integrity: {
        checksum: computedChecksum,
        verified,
        algorithm: 'HMAC-SHA256',
        label: verified ? 'Policy checksum verified (HMAC-SHA256)' : 'Checksum mismatch',
      },
    };

    if (redis) {
      redis.set(cacheKey, JSON.stringify(snapshot)).catch(() => {});
    }
  }

  const syncInfo = await checkWorkerSync(redis, env.DATA_MODE, snapshot.revision);

  // Compute current storage allocation (SCHEMA §10 & §12, ST-11)
  const quotaBytes = Number(snapshot.settings['storage.quota_bytes']) || TWO_TIB;
  const storage = await computeStorageAllocation({
    sequelize: models.sequelize,
    models,
    env,
    quotaBytes,
  });

  const mfaSetting = Boolean(snapshot.settings['security.mfa_enforced']);
  const mfa = await getMfaPolicyStatus({ models, mfaSetting });

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: new Date().toISOString(),
      freshness: 'fresh',
      source: 'mysql',
    },
    revision: snapshot.revision,
    synced: syncInfo.synced,
    workers_total: syncInfo.workers_total,
    workers_synced: syncInfo.workers_synced,
    settings: snapshot.settings,
    storage,
    mfa,
    integrity: snapshot.integrity,
  };
}

/**
 * Validate a partial settings patch against `WRITABLE_SETTINGS_SPEC`.
 * Rejects unknown or read-only (`meta.*`, `config.revision`) keys with uniform 400 VALIDATION_ERROR.
 */
function validateSettingsPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw Object.assign(new Error('Invalid request'), {
      status: 400,
      code: 'VALIDATION_ERROR',
      details: [{ path: '', message: 'Body must be a JSON object of setting keys' }],
    });
  }

  const entries = Object.entries(patch);
  if (entries.length === 0) {
    throw Object.assign(new Error('Invalid request'), {
      status: 400,
      code: 'VALIDATION_ERROR',
      details: [{ path: '', message: 'At least one setting key must be provided' }],
    });
  }

  /** @type {Array<{ path: string, message: string }>} */
  const details = [];
  /** @type {Record<string, any>} */
  const cleaned = {};

  for (const [key, value] of entries) {
    if (!Object.prototype.hasOwnProperty.call(WRITABLE_SETTINGS_SPEC, key)) {
      details.push({ path: key, message: `Setting "${key}" is unknown or read-only` });
      continue;
    }
    const parsed = WRITABLE_SETTINGS_SPEC[key].schema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const sub = issue.path.length ? `.${issue.path.join('.')}` : '';
        details.push({ path: `${key}${sub}`, message: issue.message });
      }
    } else {
      cleaned[key] = parsed.data;
    }
  }

  if (details.length > 0) {
    throw Object.assign(new Error('Invalid request'), {
      status: 400,
      code: 'VALIDATION_ERROR',
      details,
    });
  }
  return cleaned;
}

/**
 * Atomically persist validated settings changes, increment `config.revision` once,
 * refresh HMAC-SHA256 policy checksum, record AuditLog, invalidate Redis cache,
 * and broadcast revision to workers/collectors & Socket.IO clients (FR-ST-09, R-SEC-20).
 */
async function updateSettings(deps, rawPatch, actor = {}) {
  const { models, redis, env, realtime } = deps;
  const cleaned = validateSettingsPatch(rawPatch);
  const now = new Date();

  const result = await models.sequelize.transaction(async (t) => {
    const rows = await models.SystemSetting.findAll({ transaction: t, lock: t.LOCK.UPDATE });
    const map = new Map(rows.map((r) => [r.setting_key, r.value]));
    const defaults = getDefaultSettings();

    /** @type {Record<string, any>} */
    const fullSettings = {};
    for (const key of WRITABLE_KEYS) {
      fullSettings[key] = map.has(key) ? map.get(key) : defaults[key];
    }

    /** @type {Record<string, any>} */
    const before = {};
    /** @type {Record<string, any>} */
    const after = {};

    for (const [key, value] of Object.entries(cleaned)) {
      before[key] = fullSettings[key];
      after[key] = value;
      fullSettings[key] = value;
    }

    // Cross-key guard: auto-remediation requires a configured webhook notification channel (R-SEC-19)
    if (fullSettings['alerting.auto_remediation_enabled'] === true) {
      const chId = fullSettings['alerting.remediation_webhook_channel_id'];
      if (!chId) {
        throw Object.assign(new Error('Invalid request'), {
          status: 400,
          code: 'VALIDATION_ERROR',
          details: [
            {
              path: 'alerting.auto_remediation_enabled',
              message: 'Requires a configured remediation_webhook_channel_id (R-SEC-19)',
            },
          ],
        });
      }
      const ch = await models.NotificationChannel.findByPk(chId, { transaction: t });
      if (!ch || ch.type !== 'webhook') {
        throw Object.assign(new Error('Invalid request'), {
          status: 422,
          code: 'INVALID_REFERENCE',
          details: [
            {
              path: 'alerting.remediation_webhook_channel_id',
              message: 'Referenced channel must exist and have type "webhook"',
            },
          ],
        });
      }
    }

    // MFA lockout-safety guard (T-fix-13): refuse enabling security.mfa_enforced unless
    // the acting admin has >= 1 enrolled WebAuthn credential and an active admin remains usable.
    if (cleaned['security.mfa_enforced'] === true) {
      const actorId = actor && actor.userId ? Number(actor.userId) : null;
      const actorCreds =
        actorId && models.WebAuthnCredential
          ? await models.WebAuthnCredential.count({ where: { user_id: actorId }, transaction: t })
          : 0;
      if (actorCreds < 1) {
        throw Object.assign(
          new Error('Acting administrator must enroll at least one FIDO2 security key before enabling MFA enforcement'),
          {
            status: 409,
            code: 'MFA_ENROLLMENT_REQUIRED',
          }
        );
      }
      const activeAdmin =
        actorId && models.User
          ? await models.User.findOne({
              where: { id: actorId, role: 'admin', is_active: true },
              attributes: ['id'],
              transaction: t,
            })
          : null;
      if (!activeAdmin) {
        throw Object.assign(
          new Error('MFA enforcement requires an active enrolled administrator account'),
          {
            status: 409,
            code: 'MFA_LOCKOUT_PREVENTED',
          }
        );
      }
    }

    const currentRev = Number.isFinite(Number(map.get('config.revision')))
      ? Number(map.get('config.revision'))
      : 1;
    const nextRev = currentRev + 1;
    const nextChecksum = computePolicyChecksum(env, nextRev, fullSettings);

    for (const [key, value] of Object.entries(cleaned)) {
      await upsertSettingRow(
        models.sequelize,
        { key, value, updatedBy: actor.userId ?? null, updatedAt: now },
        t
      );
    }

    await upsertSettingRow(
      models.sequelize,
      { key: 'config.revision', value: nextRev, updatedBy: actor.userId ?? null, updatedAt: now },
      t
    );

    await upsertSettingRow(
      models.sequelize,
      { key: 'meta.policy_checksum', value: nextChecksum, updatedBy: actor.userId ?? null, updatedAt: now },
      t
    );

    await writeAudit(
      models,
      {
        userId: actor.userId ?? null,
        actorLabel: actor.actorLabel || 'system',
        action: actor.auditAction || 'settings.update',
        entityType: 'settings',
        entityId: `rev:${nextRev}`,
        before,
        after,
        ip: actor.ip ?? null,
        userAgent: actor.userAgent ?? null,
        requestId: actor.requestId ?? null,
      },
      t
    );

    return {
      revision: nextRev,
      settings: fullSettings,
      checksum: nextChecksum,
    };
  });

  // Invalidate cache & notify workers + other API replicas via Redis pub/sub
  if (redis) {
    try {
      await redis.del(settingsCacheKey(env.DATA_MODE));
      await redis.publish(
        configPubSubChannel(env.DATA_MODE),
        JSON.stringify({
          revision: result.revision,
          flush_ms: result.settings['realtime.flush_ms'],
          polling_interval_sec: result.settings['polling.interval_sec'],
          updated_at: now.toISOString(),
        })
      );
    } catch (_err) {
      // Workers re-sync on heartbeat if pub/sub transiently unavailable
    }
  }

  if (realtime) {
    realtime.setFlushInterval(result.settings['realtime.flush_ms']);
    realtime.broadcastConfigRevision(result.revision);
  }

  return getSettings({ models, redis, env }, { bypassCache: true });
}

/**
 * Reset all writable settings to catalog defaults in one audited transaction.
 */
async function resetSettings(deps, actor = {}) {
  return updateSettings(deps, getDefaultSettings(), { ...actor, auditAction: 'settings.reset' });
}

/**
 * Paginated AuditLogs listing for PG-6 Audit Trail drawer (Admin only, R-SEC-20).
 */
async function listAuditLogs({ models }, { page = 1, limit = 50, action, entityType }) {
  /** @type {Record<string, any>} */
  const where = {};
  if (action) where.action = action;
  if (entityType) where.entity_type = entityType;

  const { rows, count } = await models.AuditLog.findAndCountAll({
    where,
    order: [['id', 'DESC']],
    limit,
    offset: (page - 1) * limit,
  });

  return {
    items: rows.map(serializeAuditLog),
    page,
    limit,
    total: count,
  };
}

module.exports = {
  TWO_TIB,
  SENSITIVITY_PRESETS,
  DEFAULT_ALERT_RULES,
  WRITABLE_SETTINGS_SPEC,
  WRITABLE_KEYS,
  getDefaultSettings,
  canonicalJson,
  computePolicyChecksum,
  validateSettingsPatch,
  getSettings,
  updateSettings,
  resetSettings,
  listAuditLogs,
  upsertSettingRow,
  settingsCacheKey,
  configPubSubChannel,
};
