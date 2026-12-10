'use strict';
// @ts-check

const crypto = require('crypto');
const { Op, Transaction } = require('sequelize');
const { z } = require('zod');
const { withTxRetry } = require('../config/database');
const { modeKey } = require('../config/redis');
const { RULE_TYPE_VALUES } = require('../models/events');
const { formatAlertCode, formatDeviceCode, serializeAlert, serializeAlertRule, serializeAlertEvent } = require('../models');
const { dispatchAlertNotification } = require('./notifier');
const { resolveQueryNow } = require('../utils/metrics');

const createRuleSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    rule_type: z.enum(/** @type {[string, ...string[]]} */ (RULE_TYPE_VALUES)),
    scope: z.enum(['all', 'key', 'group', 'device']).default('all'),
    scope_id: z.number().int().positive().nullable().optional(),
    severity: z.enum(['critical', 'warning', 'info']).default('warning'),
    priority: z.enum(['P1', 'P2', 'P3']).default('P2'),
    params: z.record(z.string(), z.unknown()).default({}),
    is_enabled: z.boolean().optional().default(true),
    impact_note: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

const updateRuleSchema = createRuleSchema.partial().strict();

const assignSchema = z
  .object({
    assigned_to: z.number().int().positive().nullable(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

const actionNoteSchema = z
  .object({
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .optional()
  .default({});

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

async function readAlertSettings(models) {
  const rows = await models.SystemSetting.findAll({
    where: {
      setting_key: [
        'alerting.flap_damping_enabled',
        'alerting.flap_damping_sec',
        'alerting.auto_remediation_enabled',
        'alerting.remediation_webhook_channel_id',
        'sla.p1_escalation_min',
        'sla.p2_escalation_min',
        'sla.auto_escalate',
        'sla.escalation_target',
        'sla.target_availability_pct',
      ],
    },
    raw: true,
  });
  const m = Object.fromEntries(rows.map((r) => [r.setting_key, r.value]));
  return {
    flapEnabled: m['alerting.flap_damping_enabled'] !== false,
    flapSec: Math.max(10, Number(m['alerting.flap_damping_sec']) || 60),
    remediationEnabled: m['alerting.auto_remediation_enabled'] === true, // ALWAYS default OFF (R-SEC-19)
    remediationChannelId: m['alerting.remediation_webhook_channel_id'] ? Number(m['alerting.remediation_webhook_channel_id']) : null,
    p1Min: Math.max(1, Number(m['sla.p1_escalation_min']) || 15),
    p2Min: Math.max(1, Number(m['sla.p2_escalation_min']) || 60),
    autoEscalate: m['sla.auto_escalate'] !== false,
    escalationTarget: String(m['sla.escalation_target'] || 'L3 Engineering'),
    targetAvailPct: Number(m['sla.target_availability_pct']) || 99.98,
  };
}

function computeSlaDueAt(priority, cfg, fromDate = new Date()) {
  if (priority === 'P1') return new Date(fromDate.getTime() + cfg.p1Min * 60000);
  if (priority === 'P2') return new Date(fromDate.getTime() + cfg.p2Min * 60000);
  return null;
}

async function publishRealtime(redis, env, event, payload, coalesceKey) {
  if (!redis || !env) return;
  const msg = {
    rooms: ['page:overview', 'page:alerts', 'page:devices'],
    event,
    coalesceKey: coalesceKey || `${event}:${payload?.id || 'bulk'}`,
    payload,
  };
  await redis.publish(modeKey(env.DATA_MODE, 'realtime'), JSON.stringify(msg)).catch(() => {});
}

/**
 * Atomic alert open / dedup using the proven UPDATE-first + INSERT-if-none + retry-in-new-tx pattern
 * (R-DB-06, R-DB-07, R-REL-15, SKILL P-10). Safe under 20+ concurrent transactions with zero deadlocks.
 */
async function openAlert({ models, redis, env }, data) {
  const now = data.triggered_at instanceof Date ? data.triggered_at : new Date();
  const dedupKey = String(data.dedup_key).slice(0, 128);
  const cfg = await readAlertSettings(models);

  // Flap damping: if recently auto-resolved within damping window, suppress reopen noise
  if (redis && env && cfg.flapEnabled && !data.bypassFlap) {
    const flapKey = modeKey(env.DATA_MODE, 'flap', dedupKey);
    const recentId = await redis.get(flapKey).catch(() => null);
    if (recentId) {
      const prevAlert = await models.Alert.findByPk(Number(recentId));
      if (prevAlert) {
        await models.AlertEvent.create({
          alert_id: prevAlert.id,
          event_type: 'suppressed',
          detail: { reason: 'flap_damping', window_sec: cfg.flapSec, dedup_key: dedupKey },
          created_at: now,
        });
        return { created: false, suppressed: true, alert: serializeAlert(prevAlert) };
      }
    }
  }

  const priority = data.priority || (data.severity === 'critical' ? 'P1' : data.severity === 'warning' ? 'P2' : 'P3');
  const slaDueAt = data.sla_due_at !== undefined ? data.sla_due_at : computeSlaDueAt(priority, cfg, now);

  const result = await withTxRetry(
    async (t) => {
      // 1) UPDATE existing open/acknowledged row first (acquires direct exclusive lock on unique index)
      const [bumped] = await models.Alert.update(
        {
          occurrence_count: models.sequelize.literal('occurrence_count + 1'),
          last_seen_at: now,
          updated_at: now,
          ...(data.probes ? { probes: data.probes } : {}),
        },
        { where: { active_key: dedupKey }, transaction: t }
      );
      if (bumped > 0) {
        return { created: false, alertId: null };
      }

      // 2) INSERT only when no active alert matched; ER_DUP_ENTRY / ER_LOCK_DEADLOCK rolls back & retries
      const created = await models.Alert.create(
        {
          rule_id: data.rule_id ?? null,
          device_id: data.device_id,
          interface_id: data.interface_id ?? null,
          severity: data.severity || 'warning',
          priority,
          title: String(data.title || 'Alert').slice(0, 160),
          message: String(data.message || data.title || 'Alert triggered').slice(0, 500),
          status: 'open',
          escalated: false,
          escalation_level: 0,
          triggered_at: now,
          last_seen_at: now,
          occurrence_count: 1,
          dedup_key: dedupKey,
          active_key: dedupKey,
          probes: data.probes ?? null,
          topology_parent: data.topology_parent ?? null,
          service_scope: data.service_scope ?? null,
          sla_due_at: slaDueAt,
          resolved: false,
        },
        { transaction: t }
      );

      await models.AlertEvent.create(
        {
          alert_id: created.id,
          event_type: 'detected',
          detail: {
            rule_id: data.rule_id ?? null,
            severity: created.severity,
            priority: created.priority,
            dedup_key: dedupKey,
          },
          created_at: now,
        },
        { transaction: t }
      );

      await models.OutboxEvent.create(
        {
          aggregate_type: 'alert',
          aggregate_id: String(created.id),
          event_type: 'alert.created',
          payload: {
            alert_id: created.id,
            code: formatAlertCode(created.id),
            device_id: created.device_id,
            severity: created.severity,
            priority: created.priority,
            title: created.title,
            message: created.message,
            dedup_key: dedupKey,
          },
          status: 'pending',
          attempts: 0,
          available_at: now,
          created_at: now,
        },
        { transaction: t }
      );

      return { created: true, alertId: created.id, alert: serializeAlert(created) };
    },
    {
      sequelize: models.sequelize,
      maxRetries: 8,
      baseDelayMs: 12,
      isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED,
    }
  );

  if (result.created && result.alert) {
    await publishRealtime(redis, env, 'v1:alert.created', result.alert, `alert:${result.alert.id}`);
  }
  if (result.created && models.EventLog) {
    const hash = crypto
      .createHash('sha256')
      .update(`alert_engine\x1f${result.alert.id}\x1fopen\x1f${now.toISOString()}`)
      .digest()
      .subarray(0, 16);
    models.EventLog.create({
      device_id: result.alert.device_id,
      source_type: 'alert_engine',
      severity: result.alert.severity,
      app_name: 'alert-engine',
      event_class: 'probe',
      message: `${formatAlertCode(result.alert.id)} opened: ${result.alert.title} — ${result.alert.message}`.slice(0, 1000),
      raw_payload: { alert_id: result.alert.id, code: formatAlertCode(result.alert.id), priority: result.alert.priority, dedup_key: dedupKey },
      alert_id: result.alert.id,
      occurrence_count: 1,
      occurred_at: now,
      ingested_at: now,
      dedup_hash: hash,
      data_source: 'system',
    }).catch(() => {});
  }
  return result;
}

/**
 * Auto-resolve any active alert matching `dedupKey` on target recovery; sets flap-damping Redis TTL.
 */
async function resolveByDedupKey({ models, redis, env }, dedupKey, reason = 'Target recovered') {
  const now = new Date();
  const cfg = await readAlertSettings(models);

  const resolvedAlert = await withTxRetry(
    async (t) => {
      const alert = await models.Alert.findOne({
        where: { active_key: dedupKey },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (!alert) return null;
      await alert.update(
        {
          status: 'resolved',
          active_key: null,
          resolved: true,
          resolved_at: now,
          updated_at: now,
        },
        { transaction: t }
      );
      await models.AlertEvent.create(
        {
          alert_id: alert.id,
          event_type: 'resolved',
          detail: { auto: true, reason },
          created_at: now,
        },
        { transaction: t }
      );
      await models.OutboxEvent.create(
        {
          aggregate_type: 'alert',
          aggregate_id: String(alert.id),
          event_type: 'alert.resolved',
          payload: { alert_id: alert.id, code: formatAlertCode(alert.id), auto: true, severity: alert.severity },
          status: 'pending',
          attempts: 0,
          available_at: now,
          created_at: now,
        },
        { transaction: t }
      );
      return serializeAlert(alert);
    },
    { sequelize: models.sequelize }
  );

  if (resolvedAlert) {
    if (redis && env && cfg.flapEnabled) {
      await redis.set(modeKey(env.DATA_MODE, 'flap', dedupKey), String(resolvedAlert.id), 'EX', cfg.flapSec).catch(() => {});
    }
    await publishRealtime(redis, env, 'v1:alert.resolved', resolvedAlert, `alert:${resolvedAlert.id}`);
  }
  return resolvedAlert;
}

/**
 * Evaluate SLA escalation deadlines and auto-escalate overdue alerts (FR-AE, SCHEMA §9).
 */
async function sweepSlaEscalations({ models, redis, env }, now = new Date()) {
  const cfg = await readAlertSettings(models);
  if (!cfg.autoEscalate) return { escalated: 0 };

  const overdue = await models.Alert.findAll({
    where: {
      status: { [Op.in]: ['open', 'acknowledged'] },
      escalated: false,
      sla_due_at: { [Op.lte]: now },
    },
    limit: 100,
  });

  let count = 0;
  for (const row of overdue) {
    const out = await models.sequelize.transaction(async (t) => {
      const a = await models.Alert.findByPk(row.id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!a || a.status === 'resolved' || a.escalated) return null;
      const nextLevel = Number(a.escalation_level || 0) + 1;
      await a.update(
        { escalated: true, escalation_level: nextLevel, escalated_at: now, updated_at: now },
        { transaction: t }
      );
      await models.AlertEvent.create(
        {
          alert_id: a.id,
          event_type: 'escalated',
          detail: { auto: true, level: nextLevel, target: cfg.escalationTarget, reason: 'SLA deadline exceeded' },
          created_at: now,
        },
        { transaction: t }
      );
      await models.OutboxEvent.create(
        {
          aggregate_type: 'alert',
          aggregate_id: String(a.id),
          event_type: 'alert.escalated',
          payload: { alert_id: a.id, severity: a.severity, level: nextLevel, target: cfg.escalationTarget },
          status: 'pending',
          attempts: 0,
          available_at: now,
          created_at: now,
        },
        { transaction: t }
      );
      return serializeAlert(a);
    });
    if (out) {
      count += 1;
      await publishRealtime(redis, env, 'v1:alert.updated', out, `alert:${out.id}`);
    }
  }
  return { escalated: count };
}

/**
 * Auto-remediation webhook dispatch — STRICTLY webhook-only, default OFF, never SSH/NETCONF (R-SEC-19).
 */
async function triggerRemediationWebhook({ models, env }, alert, opts = {}) {
  const cfg = await readAlertSettings(models);
  if (!cfg.remediationEnabled) {
    return { dispatched: false, reason: 'disabled_by_default' };
  }
  if (!cfg.remediationChannelId) {
    return { dispatched: false, reason: 'no_channel_configured' };
  }
  const dryRun = Boolean(opts.dryRun);
  const deliveryKey = `rem-${alert.id}-${dryRun ? 'dry' : 'live'}-${opts.seq || 1}`;
  await models.AuditLog.create({
    user_id: opts.actor?.user_id ?? null,
    actor_label: opts.actor?.actor_label || 'system',
    action: 'alert.remediation_webhook',
    entity_type: 'alert',
    entity_id: String(alert.id),
    after_json: { channel_id: cfg.remediationChannelId, dry_run: dryRun, delivery_key: deliveryKey },
    created_at: new Date(),
  });
  if (dryRun) {
    return { dispatched: true, dry_run: true, delivery_key: deliveryKey, channel_id: cfg.remediationChannelId };
  }
  const res = await dispatchAlertNotification({
    models,
    env,
    alert: { ...alert, dry_run: false },
    channelId: cfg.remediationChannelId,
    kind: 'remediation',
    deliveryKey,
    fetchImpl: opts.fetchImpl,
    allowHttpForAllowlisted: opts.allowHttpForAllowlisted,
  });
  return { dispatched: Boolean(res.ok), dry_run: false, ...res };
}

/**
 * List alerts with Active/History toggle (`UA-13`), severity/status/device/search filters, and pagination.
 */
async function listAlerts({ models, env }, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const offset = (page - 1) * limit;
  const view = query.view || query.scope || 'active';

  /** @type {any} */
  const where = {};
  if (query.status) {
    where.status = query.status;
  } else if (view === 'active') {
    where.status = { [Op.in]: ['open', 'acknowledged'] };
  } else if (view === 'history') {
    where.status = 'resolved';
  }

  if (query.severity) where.severity = query.severity;
  if (query.priority) where.priority = query.priority;
  if (query.device_id) where.device_id = Number(query.device_id);
  if (query.escalated === 'true' || query.escalated === '1') where.escalated = true;

  const q = typeof query.q === 'string' ? query.q.trim() : '';
  if (q) {
    const escaped = q.replace(/[\\%_]/g, '\\$&');
    const like = `%${escaped}%`;
    const or = [
      { title: { [Op.like]: like } },
      { message: { [Op.like]: like } },
      { '$device.name$': { [Op.like]: like } },
      { '$device.ip_address$': { [Op.like]: like } },
    ];
    const m = /^ALT-0*(\d+)$/i.exec(q);
    if (m) or.push({ id: Number(m[1]) });
    where[Op.or] = or;
  }

  // Sort: severity rank (critical -> warning -> info) then newest triggered_at by default (SCHEMA §13)
  let order =
    view === 'history' && !query.sort
      ? [['resolved_at', 'DESC'], ['id', 'DESC']]
      : [
          [models.sequelize.literal("FIELD(`Alert`.`severity`, 'critical', 'warning', 'info')"), 'ASC'],
          ['triggered_at', 'DESC'],
          ['id', 'DESC'],
        ];
  const dir = query.order === 'asc' ? 'ASC' : 'DESC';
  if (query.sort === 'triggered_at') order = [['triggered_at', dir], ['id', dir]];
  else if (query.sort === 'target') order = [[{ model: models.Device, as: 'device' }, 'name', query.order === 'desc' ? 'DESC' : 'ASC'], ['triggered_at', 'DESC']];
  else if (query.sort === 'status') order = [['status', dir], ['triggered_at', 'DESC']];
  else if (query.sort === 'occurrence_count') order = [['occurrence_count', dir], ['triggered_at', 'DESC']];

  const { rows, count } = await models.Alert.findAndCountAll({
    where,
    include: [
      { model: models.Device, as: 'device', attributes: ['id', 'name', 'ip_address', 'device_type', 'location'] },
      { model: models.User, as: 'assignee', attributes: ['id', 'username', 'display_name'], required: false },
      { model: models.User, as: 'resolver', attributes: ['id', 'username', 'display_name'], required: false },
    ],
    order,
    limit,
    offset,
    subQuery: false,
  });

  let listFreshness = 'fresh';
  if (env.DATA_MODE !== 'demo' && count === 0) {
    const devCount = await models.Device.count();
    if (devCount === 0) listFreshness = 'no_data';
  }

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: new Date().toISOString(),
      freshness: listFreshness,
      source: 'mysql',
    },
    view,
    items: rows.map(serializeAlert),
    page,
    limit,
    total: count,
  };
}

/**
 * Alerts summary (open counts & distribution %, MTTR 24h vs 30d baseline, 12h spike curve, SLA target).
 */
async function getAlertsSummary({ models, env }) {
  const cfg = await readAlertSettings(models);
  const now = await resolveQueryNow({ models, env });
  const nowIso = now.toISOString().replace('T', ' ').slice(0, 23);

  const [countRows] = await models.sequelize.query(
    `
    SELECT
      SUM(CASE WHEN status IN ('open','acknowledged') THEN 1 ELSE 0 END) AS active_total,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_only,
      SUM(CASE WHEN status = 'acknowledged' THEN 1 ELSE 0 END) AS acknowledged,
      SUM(CASE WHEN status IN ('open','acknowledged') AND severity = 'critical' THEN 1 ELSE 0 END) AS critical,
      SUM(CASE WHEN status IN ('open','acknowledged') AND severity = 'warning' THEN 1 ELSE 0 END) AS warning,
      SUM(CASE WHEN status IN ('open','acknowledged') AND severity = 'info' THEN 1 ELSE 0 END) AS info,
      SUM(CASE WHEN status IN ('open','acknowledged') AND escalated = 1 THEN 1 ELSE 0 END) AS escalated,
      SUM(CASE WHEN triggered_at <= ? - INTERVAL 1 HOUR
               AND (resolved_at IS NULL OR resolved_at > ? - INTERVAL 1 HOUR)
          THEN 1 ELSE 0 END) AS open_1h_ago,
      SUM(CASE WHEN status = 'resolved' AND resolved_at >= ? - INTERVAL 24 HOUR THEN 1 ELSE 0 END) AS resolved_24h,
      AVG(CASE WHEN status = 'resolved' AND resolved_at >= ? - INTERVAL 24 HOUR
          THEN TIMESTAMPDIFF(SECOND, triggered_at, resolved_at) ELSE NULL END) AS mttr_24h_sec,
      AVG(CASE WHEN status = 'resolved'
               AND resolved_at < ? - INTERVAL 24 HOUR
               AND resolved_at >= ? - INTERVAL 30 DAY
          THEN TIMESTAMPDIFF(SECOND, triggered_at, resolved_at) ELSE NULL END) AS mttr_2_30d_sec,
      AVG(CASE WHEN status = 'resolved' AND resolved_at >= ? - INTERVAL 30 DAY
          THEN TIMESTAMPDIFF(SECOND, triggered_at, resolved_at) ELSE NULL END) AS mttr_30d_sec
    FROM \`Alerts\`
  `,
    { replacements: [nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso] }
  );
  const c = /** @type {any} */ (countRows[0] || {});
  const total = Number(c.active_total || 0);
  const critical = Number(c.critical || 0);
  const warning = Number(c.warning || 0);
  const info = Number(c.info || 0);
  const open1hAgo = Number(c.open_1h_ago || 0);
  const delta1h = total - open1hAgo;

  const pct = (n) => (total > 0 ? Number(((n / total) * 100).toFixed(1)) : 0);
  const mttr24 = c.mttr_24h_sec !== null && c.mttr_24h_sec !== undefined ? Math.round(Number(c.mttr_24h_sec)) : null;
  const rawBase = c.mttr_2_30d_sec !== null && c.mttr_2_30d_sec !== undefined ? c.mttr_2_30d_sec : c.mttr_30d_sec;
  const mttr30 = rawBase !== null && rawBase !== undefined ? Math.round(Number(rawBase)) : null;
  const mttrDeltaPct =
    mttr24 !== null && mttr30 !== null && mttr30 > 0
      ? Number((((mttr24 - mttr30) / mttr30) * 100).toFixed(1))
      : null;

  // Sweep interval from SystemSettings (`polling.interval_sec`, default 5s, AL-02 / I-11)
  const pollRow = await models.SystemSetting.findByPk('polling.interval_sec', { raw: true });
  const sweepIntervalSec = Math.max(1, Number(pollRow?.value) || 5);

  // 12-hour spike curve in 15-minute buckets by severity (DESIGN §7.2 AL-19 & §8.6)
  const nowMs = now.getTime();
  const bucketSec = 900;
  const endEpoch = Math.floor(nowMs / 1000 / bucketSec) * bucketSec;
  const startEpoch = endEpoch - 47 * bucketSec;
  const [spikeRows] = await models.sequelize.query(
    `SELECT FLOOR(UNIX_TIMESTAMP(triggered_at) / 900) * 900 AS b_epoch,
            severity,
            COUNT(*) AS cnt,
            SUBSTRING_INDEX(GROUP_CONCAT(title ORDER BY id DESC SEPARATOR '||'), '||', 1) AS sample_title
       FROM \`Alerts\`
      WHERE triggered_at >= FROM_UNIXTIME(?)
      GROUP BY b_epoch, severity
      ORDER BY b_epoch ASC`,
    { replacements: [startEpoch] }
  );

  // Check optional DEMO spike/cause metadata stored in SystemSettings if present
  const [causeRow] = await models.sequelize.query(
    "SELECT value FROM `SystemSettings` WHERE setting_key = 'demo.alert_spike_cause' LIMIT 1"
  );
  const demoCause =
    env.DATA_MODE === 'demo' && Array.isArray(causeRow) && causeRow[0] ? String(causeRow[0].value || '') : null;

  const bucketMap = new Map();
  for (let ep = startEpoch; ep <= endEpoch; ep += bucketSec) {
    bucketMap.set(ep, {
      bucket: new Date(ep * 1000).toISOString(),
      critical: 0,
      warning: 0,
      info: 0,
      count: 0,
      cause: null,
    });
  }
  for (const r of /** @type {any[]} */ (spikeRows)) {
    const ep = Number(r.b_epoch);
    if (!bucketMap.has(ep)) continue;
    const slot = bucketMap.get(ep);
    const cnt = Number(r.cnt || 0);
    if (r.severity === 'critical' || r.severity === 'warning' || r.severity === 'info') {
      slot[r.severity] += cnt;
    }
    slot.count += cnt;
    if (!slot.cause && r.sample_title) slot.cause = String(r.sample_title);
  }
  const curve = Array.from(bucketMap.values());
  let maxSlot = null;
  for (const pt of curve) {
    if (pt.count > 0 && (!maxSlot || pt.count >= maxSlot.count)) {
      maxSlot = pt;
    }
  }
  const peakCause = demoCause || maxSlot?.cause || null;

  let summaryFreshness = 'fresh';
  if (env.DATA_MODE !== 'demo' && total === 0) {
    const devCount = await models.Device.count();
    if (devCount === 0) summaryFreshness = 'no_data';
  }

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: now.toISOString(),
      freshness: summaryFreshness,
      source: 'mysql',
    },
    sweep_interval_sec: sweepIntervalSec,
    delta_1h: delta1h,
    counts: {
      total,
      open: Number(c.open_only || 0),
      acknowledged: Number(c.acknowledged || 0),
      critical,
      warning,
      info,
      escalated: Number(c.escalated || 0),
      resolved_24h: Number(c.resolved_24h || 0),
    },
    distribution: {
      critical_pct: pct(critical),
      warning_pct: pct(warning),
      info_pct: pct(info),
    },
    mttr: {
      current_24h_sec: mttr24,
      baseline_30d_sec: mttr30,
      delta_pct: mttrDeltaPct,
    },
    sla: {
      target_availability_pct: cfg.targetAvailPct,
      p1_escalation_min: cfg.p1Min,
      p2_escalation_min: cfg.p2Min,
    },
    spike_12h: {
      points: curve,
      peak_cause: peakCause,
      max: maxSlot ? { ts: maxSlot.bucket, count: maxSlot.count, cause: peakCause } : null,
    },
  };
}

async function getAlertDetail({ models, env }, id) {
  const alert = await models.Alert.findByPk(id, {
    include: [
      {
        model: models.Device,
        as: 'device',
        attributes: ['id', 'name', 'ip_address', 'device_type', 'vendor', 'model', 'location', 'impact_note', 'subnet_id'],
        include: models.MonitoredSubnet
          ? [{ model: models.MonitoredSubnet, as: 'subnet', attributes: ['id', 'cidr', 'label'] }]
          : [],
      },
      { model: models.AlertRule, as: 'rule', attributes: ['id', 'name', 'rule_type', 'impact_note'], required: false },
      { model: models.User, as: 'assignee', attributes: ['id', 'username', 'display_name'], required: false },
      { model: models.User, as: 'resolver', attributes: ['id', 'username', 'display_name'], required: false },
      {
        model: models.AlertEvent,
        as: 'events',
        separate: true,
        order: [['created_at', 'ASC'], ['id', 'ASC']],
        include: [
          { model: models.User, as: 'actor', attributes: ['id', 'username', 'display_name'], required: false },
          { model: models.NotificationChannel, as: 'channel', attributes: ['id', 'name', 'type', 'display_target'], required: false },
        ],
      },
    ],
  });
  if (!alert) throw httpError(404, 'NOT_FOUND', `Alert ${formatAlertCode(id)} not found`);
  return {
    meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh', source: 'mysql' },
    alert: serializeAlert(alert),
    timeline: (alert.events || []).map(serializeAlertEvent),
  };
}

async function mutateAlertState({ models, redis, env }, id, kind, actor, extra = {}) {
  const now = new Date();
  const updated = await models.sequelize.transaction(async (t) => {
    const a = await models.Alert.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!a) throw httpError(404, 'NOT_FOUND', `Alert ${formatAlertCode(id)} not found`);

    if (kind === 'ack') {
      if (a.status === 'resolved') throw httpError(409, 'INVALID_STATE', 'Cannot acknowledge a resolved alert');
      await a.update(
        { status: 'acknowledged', acknowledged_by: actor.user_id, acknowledged_at: now, updated_at: now },
        { transaction: t }
      );
      await models.AlertEvent.create(
        { alert_id: a.id, event_type: 'acknowledged', actor_user_id: actor.user_id, detail: { note: extra.note || null }, created_at: now },
        { transaction: t }
      );
    } else if (kind === 'assign') {
      if (extra.assigned_to) {
        const u = await models.User.findByPk(extra.assigned_to, { attributes: ['id', 'display_name'], transaction: t });
        if (!u) throw httpError(422, 'INVALID_REFERENCE', `User ${extra.assigned_to} does not exist`);
      }
      await a.update({ assigned_to: extra.assigned_to ?? null, updated_at: now }, { transaction: t });
      await models.AlertEvent.create(
        {
          alert_id: a.id,
          event_type: 'assigned',
          actor_user_id: actor.user_id,
          detail: { assigned_to: extra.assigned_to ?? null, note: extra.note || null },
          created_at: now,
        },
        { transaction: t }
      );
    } else if (kind === 'escalate') {
      if (a.status === 'resolved') throw httpError(409, 'INVALID_STATE', 'Cannot escalate a resolved alert');
      const nextLevel = Number(a.escalation_level || 0) + 1;
      await a.update(
        { escalated: true, escalation_level: nextLevel, escalated_at: now, updated_at: now },
        { transaction: t }
      );
      await models.AlertEvent.create(
        {
          alert_id: a.id,
          event_type: 'escalated',
          actor_user_id: actor.user_id,
          detail: { level: nextLevel, note: extra.note || null },
          created_at: now,
        },
        { transaction: t }
      );
    } else if (kind === 'resolve') {
      await a.update(
        {
          status: 'resolved',
          active_key: null,
          resolved: true,
          resolved_by: actor.user_id,
          resolved_at: now,
          updated_at: now,
        },
        { transaction: t }
      );
      await models.AlertEvent.create(
        { alert_id: a.id, event_type: 'resolved', actor_user_id: actor.user_id, detail: { note: extra.note || null }, created_at: now },
        { transaction: t }
      );
    }

    await models.OutboxEvent.create(
      {
        aggregate_type: 'alert',
        aggregate_id: String(a.id),
        event_type: kind === 'resolve' ? 'alert.resolved' : kind === 'escalate' ? 'alert.escalated' : 'alert.updated',
        payload: { alert_id: a.id, kind, status: a.status, severity: a.severity },
        status: 'pending',
        attempts: 0,
        available_at: now,
        created_at: now,
      },
      { transaction: t }
    );

    await models.AuditLog.create(
      {
        user_id: actor.user_id,
        actor_label: actor.actor_label,
        action: `alert.${kind}`,
        entity_type: 'alert',
        entity_id: String(a.id),
        after_json: { code: formatAlertCode(a.id), status: a.status, escalated: Boolean(a.escalated), assigned_to: a.assigned_to },
        ip: actor.ip ?? null,
        request_id: actor.request_id ?? null,
        created_at: now,
      },
      { transaction: t }
    );
    return serializeAlert(a);
  });

  await publishRealtime(
    redis,
    env,
    kind === 'resolve' ? 'v1:alert.resolved' : 'v1:alert.updated',
    updated,
    `alert:${updated.id}`
  );
  return updated;
}

async function ackWarningsBulk({ models, redis, env }, actor) {
  const now = new Date();
  const ids = await models.sequelize.transaction(async (t) => {
    const rows = await models.Alert.findAll({
      where: { status: 'open', severity: 'warning' },
      attributes: ['id'],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (rows.length === 0) return [];
    const targetIds = rows.map((r) => r.id);
    await models.Alert.update(
      { status: 'acknowledged', acknowledged_by: actor.user_id, acknowledged_at: now, updated_at: now },
      { where: { id: targetIds }, transaction: t }
    );
    await models.AlertEvent.bulkCreate(
      targetIds.map((alertId) => ({
        alert_id: alertId,
        event_type: 'acknowledged',
        actor_user_id: actor.user_id,
        detail: { bulk: 'ack_warnings' },
        created_at: now,
      })),
      { transaction: t }
    );
    await models.AuditLog.create(
      {
        user_id: actor.user_id,
        actor_label: actor.actor_label,
        action: 'alert.ack_warnings',
        entity_type: 'alert',
        after_json: { count: targetIds.length, alert_ids: targetIds.slice(0, 50) },
        ip: actor.ip ?? null,
        request_id: actor.request_id ?? null,
        created_at: now,
      },
      { transaction: t }
    );
    return targetIds;
  });

  if (ids.length > 0) {
    await publishRealtime(redis, env, 'v1:alert.updated', { bulk: true, acknowledged_ids: ids }, 'alert:bulk-ack');
  }
  return { acknowledged_count: ids.length, ids };
}

// ---------- AlertRules CRUD (OV-30 / UA-14 Thresholds Drawer) ----------

async function listAlertRules({ models, env }) {
  const rows = await models.AlertRule.findAll({ order: [['id', 'ASC']] });
  return {
    meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh', source: 'mysql' },
    items: rows.map(serializeAlertRule),
  };
}

async function createAlertRule({ models }, payload, actor) {
  const data = createRuleSchema.parse(payload);
  try {
    return await models.sequelize.transaction(async (t) => {
      const row = await models.AlertRule.create({ ...data, created_by: actor.user_id }, { transaction: t });
      const safe = serializeAlertRule(row);
      await models.AuditLog.create(
        {
          user_id: actor.user_id,
          actor_label: actor.actor_label,
          action: 'alert_rule.create',
          entity_type: 'alert_rule',
          entity_id: String(row.id),
          after_json: safe,
          ip: actor.ip ?? null,
          request_id: actor.request_id ?? null,
          created_at: new Date(),
        },
        { transaction: t }
      );
      return safe;
    });
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      throw httpError(409, 'CONFLICT', `Alert rule "${data.name}" already exists`);
    }
    throw err;
  }
}

async function updateAlertRule({ models }, id, payload, actor) {
  const data = updateRuleSchema.parse(payload);
  return models.sequelize.transaction(async (t) => {
    const row = await models.AlertRule.findByPk(id, { transaction: t });
    if (!row) throw httpError(404, 'NOT_FOUND', `Alert rule ${id} not found`);
    const before = serializeAlertRule(row);
    await row.update(data, { transaction: t });
    const after = serializeAlertRule(row);
    await models.AuditLog.create(
      {
        user_id: actor.user_id,
        actor_label: actor.actor_label,
        action: 'alert_rule.update',
        entity_type: 'alert_rule',
        entity_id: String(id),
        before_json: { is_enabled: before.is_enabled, params: before.params, severity: before.severity },
        after_json: { is_enabled: after.is_enabled, params: after.params, severity: after.severity },
        ip: actor.ip ?? null,
        request_id: actor.request_id ?? null,
        created_at: new Date(),
      },
      { transaction: t }
    );
    return after;
  });
}

async function deleteAlertRule({ models }, id, actor) {
  await models.sequelize.transaction(async (t) => {
    const row = await models.AlertRule.findByPk(id, { transaction: t });
    if (!row) throw httpError(404, 'NOT_FOUND', `Alert rule ${id} not found`);
    const snap = { id: row.id, name: row.name };
    await row.destroy({ transaction: t });
    await models.AuditLog.create(
      {
        user_id: actor.user_id,
        actor_label: actor.actor_label,
        action: 'alert_rule.delete',
        entity_type: 'alert_rule',
        entity_id: String(id),
        before_json: snap,
        ip: actor.ip ?? null,
        request_id: actor.request_id ?? null,
        created_at: new Date(),
      },
      { transaction: t }
    );
  });
  return { deleted: true, id };
}

/**
 * Helper wired into ICMP collector `onTransition` (opens/resolves `device_down` alerts).
 */
async function handleDeviceStatusTransition({ models, redis, env }, transition) {
  const { device, probe, wentDown, recovered } = transition;
  const rule = await models.AlertRule.findOne({
    where: { rule_type: 'device_down', is_enabled: true },
    order: [['id', 'ASC']],
  });
  const ruleKey = rule ? String(rule.id) : 'default-down';
  const dedupKey = `${ruleKey}:device:${device.id}`;

  if (wentDown) {
    return openAlert(
      { models, redis, env },
      {
        rule_id: rule?.id ?? null,
        device_id: device.id,
        severity: rule?.severity || 'critical',
        priority: rule?.priority || 'P1',
        title: 'Ping unreachable (No response)',
        message: `${formatDeviceCode(device.id)} ${device.name} (${device.ip_address}) failed consecutive ICMP probes (${probe.error_code || 'ERR_TIMEOUT'}).`,
        dedup_key: dedupKey,
        probes: {
          icmp: {
            loss_pct: probe.packet_loss_pct,
            sent: probe.probes_sent,
            lost: probe.probes_lost,
            error_code: probe.error_code,
          },
        },
      }
    );
  }
  if (recovered) {
    return resolveByDedupKey({ models, redis, env }, dedupKey, `ICMP reply recovered (${probe.latency_ms ?? '-'} ms)`);
  }
  return null;
}

module.exports = {
  createRuleSchema,
  updateRuleSchema,
  assignSchema,
  actionNoteSchema,
  openAlert,
  resolveByDedupKey,
  sweepSlaEscalations,
  triggerRemediationWebhook,
  handleDeviceStatusTransition,
  listAlerts,
  getAlertsSummary,
  getAlertDetail,
  mutateAlertState,
  ackWarningsBulk,
  listAlertRules,
  createAlertRule,
  updateAlertRule,
  deleteAlertRule,
};
