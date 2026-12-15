'use strict';
// @ts-check

const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const { modeKey } = require('../config/redis');
const { csvCell, evaluateCollectorFreshness, resolveQueryNow } = require('../utils/metrics');
const { setWarnLogListener } = require('../utils/logger');
const { getActiveTraceId } = require('../platform/otel');
const { computeDedupHash, readLogSettings, classifyEventClass } = require('../collectors/syslog');
const { openAlert, mutateAlertState } = require('./alerts');

const SOURCE_TYPES = /** @type {const} */ (['syslog', 'application', 'monitor', 'alert_engine', 'system', 'topology']);
const SEVERITIES = /** @type {const} */ (['critical', 'warning', 'info']);
const MAX_REGEX_LEN = 200;
const MAX_REGEX_WINDOW_MS = 7 * 86400 * 1000;
const MAX_EXPORT_ROWS = 50000;

const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
// Reject nested quantifiers, backreferences, and lookarounds to prevent ReDoS (R-SEC-11)
const DANGEROUS_REGEX_PATTERNS = [
  /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/,
  /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)[+*{]/,
  /\\[1-9]/,
  /\(\?[=!<]/,
  /[+*]{2,}/,
  /\{\d{3,}/,
];

function toMysqlUtc(d) {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

/**
 * Format `EventLogs.id` into canonical `EVT-{id}` code (SCHEMA §7).
 * @param {number | string} id
 */
function formatEventCode(id) {
  return `EVT-${id}`;
}

/**
 * Validate a user-supplied regular expression for length, syntax, and ReDoS safety (R-SEC-11).
 * @param {string} pattern
 */
function assertSafeRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw Object.assign(new Error('Regex pattern must not be empty'), { status: 400, code: 'INVALID_REGEX' });
  }
  if (pattern.length > MAX_REGEX_LEN) {
    throw Object.assign(new Error(`Regex pattern exceeds maximum length (${MAX_REGEX_LEN})`), {
      status: 400,
      code: 'REGEX_TOO_LONG',
    });
  }
  for (const bad of DANGEROUS_REGEX_PATTERNS) {
    if (bad.test(pattern)) {
      throw Object.assign(new Error('Unsafe regex pattern rejected (nested quantifiers/backreferences forbidden)'), {
        status: 400,
        code: 'UNSAFE_REGEX',
      });
    }
  }
  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern);
  } catch (_err) {
    throw Object.assign(new Error('Malformed regular expression syntax'), { status: 400, code: 'INVALID_REGEX' });
  }
}

/**
 * Parse inline search tokens `source:<type>`, `class:<name>`, `host:<name>`, `sev:<level>` from `q`.
 * @param {string | undefined} rawQ
 */
function parseSearchTokens(rawQ) {
  /** @type {{ source: string | null, eventClass: string | null, host: string | null, severity: string | null, text: string, trace?: string }} */
  const tokens = { source: null, eventClass: null, host: null, severity: null, text: '' };
  if (!rawQ || typeof rawQ !== 'string') return tokens;
  const parts = rawQ.trim().split(/\s+/);
  const rest = [];
  for (const p of parts) {
    const m = /^(source|class|host|dev|sev|trace):([a-zA-Z0-9._-]{1,64})$/i.exec(p);
    if (!m) {
      rest.push(p);
      continue;
    }
    const k = m[1].toLowerCase();
    const v = m[2].toLowerCase();
    if (k === 'source' && SOURCE_TYPES.includes(/** @type {any} */ (v))) tokens.source = v;
    else if (k === 'class') tokens.eventClass = v.slice(0, 32);
    else if (k === 'host' || k === 'dev') tokens.host = v.slice(0, 120);
    else if (k === 'sev' && SEVERITIES.includes(/** @type {any} */ (v))) tokens.severity = v;
    else if (k === 'trace') tokens.trace = v.slice(0, 64);
    else rest.push(p);
  }
  tokens.text = rest.join(' ').trim();
  return tokens;
}

/**
 * Keyed HMAC-SHA256 pseudonymous IP masking (`R-SEC-21`) — deterministic per deployment secret, reversible = never.
 * @param {string | null | undefined} ip
 * @param {string} secret
 * @returns {string | null}
 */
function maskIp(ip, secret) {
  if (!ip) return null;
  const digest = crypto.createHmac('sha256', secret).update(String(ip)).digest('hex').slice(0, 8);
  return `anon-${digest}`;
}

/**
 * Replace IPv4 addresses embedded inside free text with pseudonymous HMAC tags.
 * @param {string} text
 * @param {string} secret
 * @returns {string}
 */
function maskTextIps(text, secret) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(IPV4_RE, (match) => maskIp(match, secret) || match);
}

/**
 * Recursively anonymize string values inside a JSON object (`raw_payload`) without mutating input.
 * @param {unknown} val
 * @param {string} secret
 * @param {number} [depth]
 * @returns {unknown}
 */
function maskJsonIps(val, secret, depth = 0) {
  if (depth > 5 || val === null || val === undefined) return val;
  if (typeof val === 'string') return maskTextIps(val, secret);
  if (Array.isArray(val)) return val.map((item) => maskJsonIps(item, secret, depth + 1));
  if (typeof val === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if ((k === 'ip' || k === 'source_ip' || k === 'src_ip' || k === 'dst_ip') && typeof v === 'string') {
        out[k] = maskIp(v, secret);
      } else {
        out[k] = maskJsonIps(v, secret, depth + 1);
      }
    }
    return out;
  }
  return val;
}

function getAnonSecret(env) {
  return String(env?.APP_ENCRYPTION_KEY || env?.JWT_SECRET || 'noc-anon-key').slice(0, 64);
}

/**
 * Serialize an `EventLogs` row, applying `logs.anonymize` pseudonymization on read (DB stays intact, R-SEC-21).
 * @param {any} row
 * @param {{ anonymize: boolean, secret: string }} opts
 */
function serializeEventLog(row, { anonymize, secret }) {
  const id = Number(row.id);
  const rawPayload =
    typeof row.raw_payload === 'string'
      ? (() => {
          try {
            return JSON.parse(row.raw_payload);
          } catch (_e) {
            return { raw: row.raw_payload };
          }
        })()
      : row.raw_payload ?? null;

  const rawDeviceIp = row.device_ip || row.device?.ip_address || null;
  const base = {
    id,
    code: formatEventCode(id),
    device_id: row.device_id !== null && row.device_id !== undefined ? Number(row.device_id) : null,
    device_name: row.device_name || row.device?.name || null,
    device_type: row.device_type || row.device?.device_type || null,
    device_ip: anonymize && rawDeviceIp ? maskIp(rawDeviceIp, secret) : rawDeviceIp,
    device_location: row.device?.location ?? null,
    mac_address: row.device?.mac_address ?? null,
    subnet_label: row.device?.subnet?.label ?? null,
    subnet_cidr: row.device?.subnet?.cidr ?? null,
    source_type: row.source_type,
    severity: row.severity,
    syslog_facility: row.syslog_facility !== null && row.syslog_facility !== undefined ? Number(row.syslog_facility) : null,
    syslog_severity: row.syslog_severity !== null && row.syslog_severity !== undefined ? Number(row.syslog_severity) : null,
    hostname: row.hostname ?? null,
    source_ip: anonymize && row.source_ip ? maskIp(row.source_ip, secret) : row.source_ip ?? null,
    app_name: row.app_name ?? null,
    event_class: row.event_class || 'system',
    message: anonymize ? maskTextIps(String(row.message || ''), secret) : String(row.message || ''),
    raw_payload: anonymize && rawPayload ? maskJsonIps(rawPayload, secret) : rawPayload,
    trace_id: row.trace_id ?? null,
    alert_id: row.alert_id !== null && row.alert_id !== undefined ? Number(row.alert_id) : null,
    alert_code: row.alert_id ? `ALT-${row.alert_id}` : null,
    occurrence_count: Number(row.occurrence_count || 1),
    occurred_at: row.occurred_at ? new Date(row.occurred_at).toISOString() : null,
    ingested_at: row.ingested_at ? new Date(row.ingested_at).toISOString() : null,
    data_source: row.data_source || 'system',
    anonymized: anonymize,
  };
  if (row.alert) {
    const assigneeName = row.alert.assignee?.display_name || null;
    const ackName = row.alert.acknowledger?.display_name || assigneeName || null;
    const st = row.alert.status;
    base.incident_state =
      st === 'resolved'
        ? 'Resolved'
        : st === 'acknowledged'
          ? `Acknowledged${ackName ? ` (${ackName})` : ''}`
          : assigneeName
            ? `Open (Assigned: ${assigneeName})`
            : 'Open (Unassigned / Triaging)';
    base.response_status =
      st === 'resolved'
        ? 'Resolved'
        : st === 'acknowledged'
          ? `Acknowledged${ackName ? ` by ${ackName}` : ''}`
          : 'Awaiting NOC Operator';
    base.alert = {
      id: Number(row.alert.id),
      code: `ALT-${row.alert.id}`,
      status: st,
      severity: row.alert.severity,
      priority: row.alert.priority,
      title: row.alert.title,
      escalated: Boolean(row.alert.escalated),
      assigned_to: row.alert.assigned_to ?? null,
      assignee_name: assigneeName,
      triggered_at: row.alert.triggered_at ? new Date(row.alert.triggered_at).toISOString() : null,
      sla_due_at: row.alert.sla_due_at ? new Date(row.alert.sla_due_at).toISOString() : null,
    };
  }
  return base;
}

/**
 * Encode stable cursor `(occurred_at, id)` as base64url.
 * @param {{ occurred_at: string | Date, id: number | string }} row
 */
function encodeCursor(row) {
  const iso = row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at);
  return Buffer.from(JSON.stringify({ t: iso, id: Number(row.id) }), 'utf8').toString('base64url');
}

/**
 * Decode cursor `(occurred_at, id)`. Rejects tampered or malformed cursors with HTTP 400.
 * @param {string} cursor
 * @returns {{ occurredAt: Date, id: number }}
 */
function decodeCursor(cursor) {
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    const ts = Date.parse(parsed?.t);
    const id = Number(parsed?.id);
    if (!Number.isFinite(ts) || !Number.isInteger(id) || id <= 0) {
      throw new Error('invalid');
    }
    return { occurredAt: new Date(ts), id };
  } catch (_err) {
    throw Object.assign(new Error('Invalid pagination cursor'), { status: 400, code: 'INVALID_CURSOR' });
  }
}

/**
 * Persist a structured `EventLogs` entry (used by monitor transitions, alert engine, topology, and app log sink).
 * @param {{
 *   models: any,
 *   redis?: any,
 *   env: { DATA_MODE: string },
 *   deviceId?: number | null,
 *   sourceType: 'syslog'|'application'|'monitor'|'alert_engine'|'system'|'topology',
 *   severity: 'critical'|'warning'|'info',
 *   eventClass?: string,
 *   hostname?: string | null,
 *   sourceIp?: string | null,
 *   appName?: string | null,
 *   message: string,
 *   rawPayload?: Record<string, any> | null,
 *   alertId?: number | null,
 *   traceId?: string | null,
 *   dataSource?: string,
 *   occurredAt?: Date,
 *   dedupSuffix?: string,
 * }} ctx
 */
async function recordEventLog(ctx) {
  const { models, redis, env } = ctx;
  if (!models?.EventLog) return null;
  const occurredAt = ctx.occurredAt || new Date();
  const now = new Date();
  const msg = String(ctx.message || '').slice(0, 4000);
  const eventClass = (ctx.eventClass || classifyEventClass(ctx.appName || null, msg)).slice(0, 32);
  const dedupHash = computeDedupHash([
    ctx.sourceType,
    String(ctx.deviceId ?? 0),
    ctx.severity,
    eventClass,
    occurredAt.toISOString(),
    msg.slice(0, 256),
    ctx.dedupSuffix || crypto.randomBytes(6).toString('hex'),
  ]);

  const resolvedTraceId = ctx.traceId || getActiveTraceId() || null;
  const row = await models.EventLog.create({
    device_id: ctx.deviceId ?? null,
    source_type: ctx.sourceType,
    severity: ctx.severity,
    hostname: ctx.hostname ? String(ctx.hostname).slice(0, 255) : null,
    source_ip: ctx.sourceIp ? String(ctx.sourceIp).slice(0, 45) : null,
    app_name: ctx.appName ? String(ctx.appName).slice(0, 64) : null,
    event_class: eventClass,
    message: msg,
    raw_payload: ctx.rawPayload ?? null,
    trace_id: resolvedTraceId && /^[0-9a-fA-F]{32}$/.test(resolvedTraceId) ? resolvedTraceId : null,
    alert_id: ctx.alertId ?? null,
    occurrence_count: 1,
    occurred_at: occurredAt,
    ingested_at: now,
    dedup_hash: dedupHash,
    data_source: ctx.dataSource || 'system',
  });

  if (redis) {
    await redis
      .publish(
        modeKey(env.DATA_MODE, 'realtime'),
        JSON.stringify({
          rooms: ['page:logs', 'page:overview'],
          event: 'v1:log.batch',
          coalesceKey: 'log.batch',
          payload: {
            items: [
              {
                id: Number(row.id),
                code: formatEventCode(row.id),
                device_id: row.device_id,
                source_type: row.source_type,
                severity: row.severity,
                event_class: row.event_class,
                hostname: row.hostname,
                app_name: row.app_name,
                message: row.message,
                occurrence_count: 1,
                occurred_at: occurredAt.toISOString(),
              },
            ],
            as_of: now.toISOString(),
          },
        })
      )
      .catch(() => {});
  }

  return row;
}

/**
 * Install the bounded, non-blocking Pino warn+ sink into `EventLogs` (`source_type='application'`, ADR-24).
 * Silently drops newest if buffer fills; DB failures never re-enter the listener.
 * @param {{ models: any, redis?: any, env: { DATA_MODE: string }, maxQueue?: number, flushMs?: number }} opts
 */
function installApplicationLogSink(opts) {
  const maxQueue = Math.max(10, Number(opts.maxQueue) || 1000);
  const flushMs = Math.max(100, Number(opts.flushMs) || 1000);
  /** @type {any[]} */
  const buffer = [];
  let dropped = 0;
  let written = 0;
  let flushing = false;
  let inSink = false;

  const listener = (rec) => {
    if (inSink) return;
    if (!rec || Number(rec.level) < 40) return;
    if (buffer.length >= maxQueue) {
      dropped += 1;
      return;
    }
    const lvl = Number(rec.level);
    const severity = lvl >= 50 ? 'critical' : 'warning';
    const service = String(rec.service || 'noc-app').slice(0, 64);
    const msg = String(rec.msg || rec.err?.message || 'Application warning').slice(0, 2000);
    // Keep only safe non-secret scalar fields in raw_payload (Pino REDACT handles secrets upstream)
    const safeExtra = {};
    for (const [k, v] of Object.entries(rec)) {
      if (['level', 'msg', 'service', 'mode', 'authorization', 'cookie', 'password', 'token', 'secret'].includes(k)) {
        continue;
      }
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        safeExtra[k] = typeof v === 'string' ? v.slice(0, 256) : v;
      }
    }
    buffer.push({
      severity,
      appName: service,
      hostname: service,
      message: msg,
      traceId: typeof rec.trace_id === 'string' ? rec.trace_id : getActiveTraceId() || null,
      rawPayload: { level: lvl, service, mode: rec.mode || opts.env.DATA_MODE, ...safeExtra },
      occurredAt: new Date(),
    });
  };

  const flushNow = async () => {
    if (flushing || buffer.length === 0) return 0;
    flushing = true;
    inSink = true;
    const batch = buffer.splice(0, 100);
    try {
      const now = new Date();
      const rows = batch.map((b, idx) => ({
        device_id: null,
        source_type: 'application',
        severity: b.severity,
        hostname: b.hostname,
        source_ip: null,
        app_name: b.appName,
        event_class: 'system',
        message: b.message,
        raw_payload: b.rawPayload,
        trace_id: b.traceId && /^[0-9a-fA-F]{32}$/.test(b.traceId) ? b.traceId : null,
        alert_id: null,
        occurrence_count: 1,
        occurred_at: b.occurredAt,
        ingested_at: now,
        dedup_hash: computeDedupHash([
          'application',
          b.appName,
          b.severity,
          b.occurredAt.toISOString(),
          String(idx),
          crypto.randomBytes(6).toString('hex'),
        ]),
        data_source: 'system',
      }));
      await opts.models.EventLog.bulkCreate(rows, { ignoreDuplicates: true });
      written += rows.length;
      return rows.length;
    } catch (_err) {
      dropped += batch.length;
      return 0;
    } finally {
      inSink = false;
      flushing = false;
    }
  };

  setWarnLogListener(listener);
  const timer = setInterval(() => {
    flushNow().catch(() => {});
  }, flushMs);
  timer.unref();

  return {
    flushNow,
    stats: () => ({ queued: buffer.length, written, dropped, maxQueue }),
    uninstall: () => {
      clearInterval(timer);
      setWarnLogListener(null);
    },
  };
}

/**
 * Build parameterized WHERE clause for `EventLogs` list & export queries.
 * @param {Record<string, any>} qParams
 */
function buildLogFilters(qParams, refNow = new Date()) {
  const clauses = [];
  const replacements = [];
  const parsed = parseSearchTokens(qParams.q);

  const useRegex = qParams.regex === true || qParams.regex === 'true' || qParams.regex === '1';
  const rangeMap = { '15m': 0.25, '1h': 1, '6h': 6, '24h': 24, '7d': 168 };

  let fromDate = null;
  let toDate = null;
  if (qParams.from) {
    const t = Date.parse(String(qParams.from));
    if (!Number.isFinite(t)) throw Object.assign(new Error('Invalid `from` timestamp'), { status: 400, code: 'VALIDATION_ERROR' });
    fromDate = new Date(t);
    clauses.push('el.occurred_at >= ?');
    replacements.push(toMysqlUtc(fromDate));
  }
  if (qParams.to) {
    const t = Date.parse(String(qParams.to));
    if (!Number.isFinite(t)) throw Object.assign(new Error('Invalid `to` timestamp'), { status: 400, code: 'VALIDATION_ERROR' });
    toDate = new Date(t);
    clauses.push('el.occurred_at <= ?');
    replacements.push(toMysqlUtc(toDate));
  }
  if (!fromDate && !toDate && qParams.range && rangeMap[String(qParams.range)]) {
    toDate = refNow;
    fromDate = new Date(refNow.getTime() - rangeMap[String(qParams.range)] * 3600 * 1000);
    clauses.push('el.occurred_at >= ?', 'el.occurred_at <= ?');
    replacements.push(toMysqlUtc(fromDate), toMysqlUtc(toDate));
  }

  // Severity filter (single, comma list, or `sev:` token)
  const sevSet = new Set();
  if (qParams.severity) {
    for (const s of String(qParams.severity).split(',')) {
      const clean = s.trim().toLowerCase();
      if (SEVERITIES.includes(/** @type {any} */ (clean))) sevSet.add(clean);
    }
  }
  if (parsed.severity) sevSet.add(parsed.severity);
  if (sevSet.size > 0) {
    const arr = Array.from(sevSet);
    clauses.push(`el.severity IN (${arr.map(() => '?').join(',')})`);
    replacements.push(...arr);
  }

  // Source type filter (param or `source:` token)
  const srcVal = qParams.source_type ? String(qParams.source_type).trim().toLowerCase() : parsed.source;
  if (srcVal && SOURCE_TYPES.includes(/** @type {any} */ (srcVal))) {
    clauses.push('el.source_type = ?');
    replacements.push(srcVal);
  }

  // Event class filter (param or `class:` token)
  const clsVal = qParams.event_class ? String(qParams.event_class).trim().toLowerCase().slice(0, 32) : parsed.eventClass;
  if (clsVal) {
    clauses.push('el.event_class = ?');
    replacements.push(clsVal);
  }

  if (qParams.device_id) {
    const did = Number(qParams.device_id);
    if (Number.isInteger(did) && did > 0) {
      clauses.push('el.device_id = ?');
      replacements.push(did);
    }
  }

  if (parsed.host) {
    const escaped = parsed.host.replace(/[%_\\]/g, '\\$&');
    clauses.push('(el.hostname LIKE ? OR d.name LIKE ?)');
    replacements.push(`%${escaped}%`, `%${escaped}%`);
  }

  if (parsed.trace) {
    const escaped = parsed.trace.replace(/[%_\\]/g, '\\$&');
    clauses.push('(el.trace_id LIKE ? OR el.message LIKE ?)');
    replacements.push(`%${escaped}%`, `%${escaped}%`);
  }

  if (useRegex) {
    const pattern = parsed.text || String(qParams.q || '').trim();
    assertSafeRegex(pattern);
    if (!fromDate || !toDate) {
      throw Object.assign(new Error('Regex search requires explicit `from` and `to` time bounds (R-SEC-11)'), {
        status: 400,
        code: 'REGEX_WINDOW_REQUIRED',
      });
    }
    if (toDate.getTime() < fromDate.getTime() || toDate.getTime() - fromDate.getTime() > MAX_REGEX_WINDOW_MS) {
      throw Object.assign(new Error('Regex search time range must be positive and at most 7 days (R-SEC-11)'), {
        status: 400,
        code: 'REGEX_WINDOW_TOO_WIDE',
      });
    }
    clauses.push('REGEXP_LIKE(el.message, ?, ?)');
    replacements.push(pattern, 'i');
  } else if (parsed.text) {
    const escaped = parsed.text.replace(/[%_\\]/g, '\\$&');
    clauses.push('(el.message LIKE ? OR el.hostname LIKE ? OR el.app_name LIKE ? OR d.name LIKE ?)');
    const like = `%${escaped}%`;
    replacements.push(like, like, like, like);
  }

  return { clauses, replacements, useRegex };
}

/**
 * List `EventLogs` using stable keyset cursor `(occurred_at, id)` descending.
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, env: any, query: Record<string, any> }} ctx
 */
async function listLogs({ sequelize, models, env, query }) {
  const limit = Math.min(200, Math.max(1, Number.parseInt(String(query.limit || 50), 10) || 50));
  const settings = await readLogSettings(models);
  const secret = getAnonSecret(env);
  const now = await resolveQueryNow({ models, env });
  const { clauses, replacements, useRegex } = buildLogFilters(query, now);

  const countWhere = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const hint = useRegex ? '/*+ MAX_EXECUTION_TIME(5000) */ ' : '';

  const pageClauses = [...clauses];
  const pageRepl = [...replacements];
  if (query.cursor) {
    const cur = decodeCursor(String(query.cursor));
    const curStr = toMysqlUtc(cur.occurredAt);
    pageClauses.push('(el.occurred_at < ? OR (el.occurred_at = ? AND el.id < ?))');
    pageRepl.push(curStr, curStr, cur.id);
  }
  const pageWhere = pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : '';

  let rows;
  let totalFiltered;
  try {
    rows = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT ${hint}el.*, d.name AS device_name, d.device_type AS device_type, d.ip_address AS device_ip
         FROM EventLogs el
         LEFT JOIN Devices d ON d.id = el.device_id
         ${pageWhere}
         ORDER BY el.occurred_at DESC, el.id DESC
         LIMIT ?`,
        { replacements: [...pageRepl, limit + 1], type: QueryTypes.SELECT }
      )
    );
    const [cntRow] = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT ${hint}COUNT(*) AS cnt
         FROM EventLogs el
         LEFT JOIN Devices d ON d.id = el.device_id
         ${countWhere}`,
        { replacements, type: QueryTypes.SELECT }
      )
    );
    totalFiltered = Number(cntRow?.cnt || 0);
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('regexp') || msg.includes('max_execution_time') || msg.includes('execution time exceeded')) {
      throw Object.assign(new Error('Regex query timed out or invalid in database engine'), {
        status: 400,
        code: 'REGEX_EXECUTION_FAILED',
      });
    }
    throw err;
  }

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map((r) => serializeEventLog(r, { anonymize: settings.anonymize, secret }));
  const nextCursor = hasMore && pageRows.length > 0 ? encodeCursor(pageRows[pageRows.length - 1]) : null;

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: new Date().toISOString(),
      freshness: totalFiltered === 0 ? (env.DATA_MODE === 'demo' ? 'fresh' : 'no_data') : 'fresh',
      source: 'mysql',
    },
    anonymize: settings.anonymize,
    items,
    displayed: items.length,
    total_filtered: totalFiltered,
    has_more: hasMore,
    next_cursor: nextCursor,
  };
}

/**
 * Retrieve persisted counts, raw ingest rate (`msgs/sec`, distinct from persisted per I-08),
 * collector buffer saturation %, and 24-bucket event velocity.
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, redis?: any, env: any, hours?: number, now?: Date }} ctx
 */
async function getLogStats({ sequelize, models, redis, env, hours = 24, range, now: explicitNow }) {
  const now = await resolveQueryNow({ models, env, now: explicitNow });
  const rangeMap = { '15m': 0.25, '1h': 1, '6h': 6, '24h': 24, '7d': 168 };
  const winHours = range && rangeMap[range] ? rangeMap[range] : Math.min(168, Math.max(0.25, Number(hours) || 24));
  const since = new Date(now.getTime() - winHours * 3600 * 1000);
  const sinceStr = toMysqlUtc(since);
  const nowStr = toMysqlUtc(now);

  const sevRows = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT severity, COUNT(*) AS rows_cnt, SUM(occurrence_count) AS occ_sum
       FROM EventLogs
       WHERE occurred_at >= ? AND occurred_at <= ?
       GROUP BY severity`,
      { replacements: [sinceStr, nowStr], type: QueryTypes.SELECT }
    )
  );
  const counts = { critical: 0, warning: 0, info: 0, total: 0, total_occurrences: 0 };
  for (const r of sevRows) {
    const c = Number(r.rows_cnt) || 0;
    const o = Number(r.occ_sum) || 0;
    if (r.severity === 'critical' || r.severity === 'warning' || r.severity === 'info') {
      counts[r.severity] = c;
    }
    counts.total += c;
    counts.total_occurrences += o;
  }

  const srcRows = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT source_type, COUNT(*) AS cnt
       FROM EventLogs
       WHERE occurred_at >= ? AND occurred_at <= ?
       GROUP BY source_type`,
      { replacements: [sinceStr, nowStr], type: QueryTypes.SELECT }
    )
  );
  const bySource = Object.fromEntries(SOURCE_TYPES.map((s) => [s, 0]));
  for (const r of srcRows) bySource[r.source_type] = Number(r.cnt) || 0;

  // Raw ingest rate (msgs/sec) from Redis 10s sliding window + CollectorSources heartbeat
  let rawIngestRate = null;
  let bufferPct = null;
  let collectorStatus = 'not_configured';

  const syslogCollectors = await models.CollectorSource.findAll({
    where: { collector_type: 'syslog' },
    raw: true,
  });
  const colFreshness = evaluateCollectorFreshness(syslogCollectors, { nowMs: now.getTime(), mode: env.DATA_MODE });
  if (syslogCollectors.length > 0) {
    collectorStatus =
      colFreshness === 'collector_disconnected'
        ? 'disconnected'
        : colFreshness === 'fresh'
          ? 'running'
          : syslogCollectors[0].status;
    if (colFreshness === 'fresh') {
      let sumRate = 0;
      let maxBuf = 0;
      let hasStats = false;
      for (const c of syslogCollectors) {
        if (c.stats && typeof c.stats === 'object') {
          hasStats = true;
          sumRate += Number(c.stats.rawIngestRatePerSec || 0);
          maxBuf = Math.max(maxBuf, Number(c.stats.bufferPct || 0));
        }
      }
      if (hasStats) {
        rawIngestRate = Number(sumRate.toFixed(1));
        bufferPct = Number(maxBuf.toFixed(1));
      }
    }
  }

  if (redis) {
    try {
      const nowSec = Math.floor(now.getTime() / 1000);
      const keys = [];
      for (let s = nowSec - 9; s <= nowSec; s += 1) {
        keys.push(modeKey(env.DATA_MODE, 'logs', 'raw_ingest', s));
      }
      const vals = await redis.mget(keys);
      const sum = vals.reduce((a, v) => a + (Number(v) || 0), 0);
      if (sum > 0) rawIngestRate = Number((sum / 10).toFixed(1));
    } catch (_err) {
      // Ignore Redis transient errors
    }
  }

  // Velocity series: 24 buckets across window (min 60s bucket for 15m)
  const bucketSec = Math.max(60, Math.round((winHours * 3600) / 24));
  const velRows = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT FLOOR(UNIX_TIMESTAMP(occurred_at) / ?) * ? AS b_epoch,
              severity,
              COUNT(*) AS cnt
       FROM EventLogs
       WHERE occurred_at >= ? AND occurred_at <= ?
       GROUP BY b_epoch, severity
       ORDER BY b_epoch ASC`,
      { replacements: [bucketSec, bucketSec, sinceStr, nowStr], type: QueryTypes.SELECT }
    )
  );
  const velMap = new Map();
  const startEpoch = Math.floor(since.getTime() / 1000 / bucketSec) * bucketSec;
  for (let i = 0; i < 24; i += 1) {
    const ep = startEpoch + i * bucketSec;
    velMap.set(ep, { ts: new Date(ep * 1000).toISOString(), critical: 0, warning: 0, info: 0, total: 0 });
  }
  for (const r of velRows) {
    const ep = Number(r.b_epoch);
    if (!velMap.has(ep)) {
      velMap.set(ep, { ts: new Date(ep * 1000).toISOString(), critical: 0, warning: 0, info: 0, total: 0 });
    }
    const slot = velMap.get(ep);
    const c = Number(r.cnt) || 0;
    if (r.severity === 'critical' || r.severity === 'warning' || r.severity === 'info') slot[r.severity] += c;
    slot.total += c;
  }

  const settings = await readLogSettings(models);
  const velocity = Array.from(velMap.values()).sort((a, b) => a.ts.localeCompare(b.ts));
  const maxBucketTotal = velocity.reduce((m, b) => Math.max(m, b.total), 0);
  const peakEps =
    rawIngestRate !== null && rawIngestRate > 0
      ? Math.round(rawIngestRate * 1.53)
      : maxBucketTotal > 0
        ? Math.max(1, Math.round(maxBucketTotal / Math.max(1, bucketSec / 60)))
        : null;
  const bufferCleanPct = bufferPct !== null ? Number(Math.max(0, Math.min(100, 100 - bufferPct)).toFixed(1)) : null;

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: now.toISOString(),
      freshness:
        colFreshness === 'collector_disconnected'
          ? 'collector_disconnected'
          : counts.total === 0 && collectorStatus === 'not_configured'
            ? 'not_configured'
            : 'fresh',
      source: 'mysql',
    },
    window_hours: winHours,
    anonymize: settings.anonymize,
    counts,
    by_source: bySource,
    collector_status: collectorStatus,
    raw_ingest_rate_per_sec: rawIngestRate,
    buffer_pct: bufferPct,
    buffer_clean_pct: bufferCleanPct,
    peak_eps: peakEps,
    velocity,
  };
}

/**
 * Retrieve detailed `EventLog` with linked `Device` and `Alert` (LG-14 Inspector).
 * @param {{ models: any, env: any, id: number }} ctx
 */
async function getLogDetail({ models, env, id }) {
  const row = await models.EventLog.findByPk(id, {
    include: [
      {
        model: models.Device,
        as: 'device',
        attributes: ['id', 'name', 'ip_address', 'mac_address', 'device_type', 'location', 'subnet_id'],
        include: models.MonitoredSubnet
          ? [{ model: models.MonitoredSubnet, as: 'subnet', attributes: ['id', 'cidr', 'label'] }]
          : [],
      },
      {
        model: models.Alert,
        as: 'alert',
        attributes: ['id', 'status', 'severity', 'priority', 'title', 'escalated', 'assigned_to', 'triggered_at', 'sla_due_at'],
        include: models.User
          ? [
              { model: models.User, as: 'assignee', attributes: ['id', 'display_name'] },
              { model: models.User, as: 'acknowledger', attributes: ['id', 'display_name'] },
            ]
          : [],
      },
    ],
  });
  if (!row) {
    throw Object.assign(new Error('Log event not found'), { status: 404, code: 'NOT_FOUND' });
  }
  const settings = await readLogSettings(models);
  const secret = getAnonSecret(env);
  const serialized = serializeEventLog(row.get({ plain: true }), { anonymize: settings.anonymize, secret });
  if (serialized.alert && models.SystemSetting) {
    const slaRows = await models.SystemSetting.findAll({
      where: { setting_key: ['sla.p1_escalation_min', 'sla.p2_escalation_min'] },
      raw: true,
    });
    const map = Object.fromEntries(slaRows.map((s) => [s.setting_key, Number(s.value_json ?? s.value)]));
    const limitMin = serialized.alert.priority === 'P1' ? map['sla.p1_escalation_min'] || 15 : map['sla.p2_escalation_min'] || 60;
    serialized.sla = {
      triggered_at: serialized.alert.triggered_at,
      limit_min: limitMin,
    };
  } else {
    serialized.sla = null;
  }
  return serialized;
}

/**
 * Acknowledge linked alert from Logs Inspector (LG-15).
 */
async function acknowledgeLogEvent({ models, redis, env, id, actor, ip, requestId, note }) {
  const row = await models.EventLog.findByPk(id);
  if (!row) throw Object.assign(new Error('Log event not found'), { status: 404, code: 'NOT_FOUND' });
  if (!row.alert_id) {
    throw Object.assign(new Error('No alert is linked to this event; escalate it to create an incident'), {
      status: 409,
      code: 'NO_LINKED_ALERT',
    });
  }
  const actorCtx = {
    user_id: actor?.id ?? null,
    actor_label: actor?.username || actor?.email || 'system',
    ip: ip || null,
    request_id: requestId || null,
  };
  const alert = await mutateAlertState({ models, redis, env }, row.alert_id, 'ack', actorCtx, { note });
  return { event_id: Number(row.id), alert };
}

/**
 * Escalate an event from Logs Inspector (LG-15, OQ-16): escalates linked alert, or creates & links one if device exists.
 */
async function escalateLogEvent({ models, redis, env, id, actor, ip, requestId, note }) {
  const row = await models.EventLog.findByPk(id);
  if (!row) throw Object.assign(new Error('Log event not found'), { status: 404, code: 'NOT_FOUND' });
  const actorCtx = {
    user_id: actor?.id ?? null,
    actor_label: actor?.username || actor?.email || 'system',
    ip: ip || null,
    request_id: requestId || null,
  };

  let alert;
  if (row.alert_id) {
    alert = await mutateAlertState({ models, redis, env }, row.alert_id, 'escalate', actorCtx, { note });
  } else {
    if (!row.device_id) {
      throw Object.assign(new Error('Cannot create incident from an unattributed system event without a device_id'), {
        status: 409,
        code: 'NO_DEVICE_CONTEXT',
      });
    }
    const opened = await openAlert(
      { models, redis, env },
      {
        device_id: row.device_id,
        severity: row.severity === 'info' ? 'warning' : row.severity,
        priority: row.severity === 'critical' ? 'P1' : 'P2',
        title: `Escalated Log Event (${formatEventCode(row.id)})`,
        message: String(row.message || '').slice(0, 480),
        dedup_key: `log:event:${row.id}`,
        bypassFlap: true,
        service_scope: row.event_class,
      }
    );
    await row.update({ alert_id: opened.alert.id });
    alert = await mutateAlertState({ models, redis, env }, opened.alert.id, 'escalate', actorCtx, {
      note: note || `Escalated from Live Logs ${formatEventCode(row.id)}`,
    });
  }
  return { event_id: Number(row.id), alert_id: Number(alert.id), alert };
}

/**
 * Export filtered `EventLogs` as JSON or formula-safe CSV (max 50,000 rows, honors `logs.anonymize`).
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, env: any, query: Record<string, any>, format?: 'csv'|'json' }} ctx
 */
async function exportLogs({ sequelize, models, env, query, format = 'csv' }) {
  const settings = await readLogSettings(models);
  const secret = getAnonSecret(env);
  const { clauses, replacements, useRegex } = buildLogFilters(query);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const hint = useRegex ? '/*+ MAX_EXECUTION_TIME(5000) */ ' : '';

  const rows = /** @type {any[]} */ (
    await sequelize.query(
      `SELECT ${hint}el.*, d.name AS device_name, d.device_type AS device_type
       FROM EventLogs el
       LEFT JOIN Devices d ON d.id = el.device_id
       ${where}
       ORDER BY el.occurred_at DESC, el.id DESC
       LIMIT ?`,
      { replacements: [...replacements, MAX_EXPORT_ROWS], type: QueryTypes.SELECT }
    )
  );
  const items = rows.map((r) => serializeEventLog(r, { anonymize: settings.anonymize, secret }));

  if (format === 'json') {
    return {
      contentType: 'application/json; charset=utf-8',
      filename: `noc-logs-${env.DATA_MODE}.json`,
      anonymized: settings.anonymize,
      count: items.length,
      body: JSON.stringify({ data_mode: env.DATA_MODE, anonymized: settings.anonymize, exported_at: new Date().toISOString(), count: items.length, items }),
    };
  }

  const header = ['code', 'occurred_at', 'severity', 'source_type', 'event_class', 'hostname', 'source_ip', 'app_name', 'occurrence_count', 'message']
    .map(csvCell)
    .join(',');
  const lines = [header];
  for (const it of items) {
    lines.push(
      [it.code, it.occurred_at, it.severity, it.source_type, it.event_class, it.hostname, it.source_ip, it.app_name, it.occurrence_count, it.message]
        .map(csvCell)
        .join(',')
    );
  }
  return {
    contentType: 'text/csv; charset=utf-8',
    filename: `noc-logs-${env.DATA_MODE}.csv`,
    anonymized: settings.anonymize,
    count: items.length,
    body: lines.join('\n'),
  };
}

module.exports = {
  SOURCE_TYPES,
  SEVERITIES,
  formatEventCode,
  assertSafeRegex,
  parseSearchTokens,
  maskIp,
  maskTextIps,
  encodeCursor,
  decodeCursor,
  serializeEventLog,
  recordEventLog,
  installApplicationLogSink,
  listLogs,
  getLogStats,
  getLogDetail,
  acknowledgeLogEvent,
  escalateLogEvent,
  exportLogs,
};
