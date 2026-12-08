'use strict';
// @ts-check

const dns = require('dns').promises;
const net = require('net');
const nodemailer = require('nodemailer');
const { z } = require('zod');
const { parseKeyring, encrypt, decrypt, hmacSha256Hex } = require('../utils/crypto');
const { isIpInCidr } = require('../utils/metrics');
const { serializeChannel, formatAlertCode } = require('../models');

const PRIVATE_V4_CIDRS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

/**
 * Determine whether an IPv4/IPv6 address belongs to a private, loopback, link-local,
 * or metadata range (SSRF protection, R-SEC-17).
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    return PRIVATE_V4_CIDRS.some((cidr) => isIpInCidr(clean, cidr));
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return (
      low === '::1' ||
      low === '::' ||
      low.startsWith('fc') ||
      low.startsWith('fd') ||
      low.startsWith('fe8') ||
      low.startsWith('fe9') ||
      low.startsWith('fea') ||
      low.startsWith('feb') ||
      low.startsWith('ff')
    );
  }
  return true;
}

/**
 * Parse comma-separated `WEBHOOK_ALLOWED_HOSTS` allowlist into lowercase hostname set.
 */
function parseAllowedHosts(raw) {
  if (Array.isArray(raw)) {
    return new Set(raw.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  }
  if (typeof raw !== 'string') return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function makeErr(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Validate outbound webhook URL against SSRF rules (R-SEC-17):
 * - HTTPS required (HTTP permitted ONLY when `allowHttpForAllowlisted` is true and host is explicitly allowlisted)
 * - Private/loopback/metadata IPs blocked unless hostname is in `WEBHOOK_ALLOWED_HOSTS`
 * - Rejects embedded credentials in URL (`user:pass@host`)
 * @param {string} rawUrl
 * @param {{ allowedHosts?: string | string[] | Set<string>, lookup?: (h: string) => Promise<Array<{ address: string }>>, allowHttpForAllowlisted?: boolean }} [opts]
 */
async function assertSafeWebhookUrl(rawUrl, opts = {}) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw makeErr(400, 'INVALID_WEBHOOK_URL', 'Webhook URL is malformed');
  }

  if (u.username || u.password) {
    throw makeErr(400, 'INVALID_WEBHOOK_URL', 'Webhook URL must not include embedded credentials');
  }

  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const allowedSet = opts.allowedHosts instanceof Set ? opts.allowedHosts : parseAllowedHosts(opts.allowedHosts);
  const isAllowlisted = allowedSet.has(host) || allowedSet.has(u.host.toLowerCase());

  if (u.protocol !== 'https:') {
    if (!(opts.allowHttpForAllowlisted && u.protocol === 'http:' && isAllowlisted)) {
      throw makeErr(400, 'SSRF_BLOCKED', 'Webhook URL must use https:// scheme (R-SEC-17)');
    }
  }

  if (isAllowlisted) {
    return u;
  }

  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw makeErr(400, 'SSRF_BLOCKED', `Webhook target IP "${host}" is private/reserved and not in WEBHOOK_ALLOWED_HOSTS (R-SEC-17)`);
    }
    return u;
  }

  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw makeErr(400, 'SSRF_BLOCKED', `Webhook host "${host}" is private and not in WEBHOOK_ALLOWED_HOSTS (R-SEC-17)`);
  }

  const lookupFn = opts.lookup || ((h) => dns.lookup(h, { all: true }));
  let addrs;
  try {
    addrs = await lookupFn(host);
  } catch {
    throw makeErr(400, 'SSRF_BLOCKED', `Unable to resolve webhook host "${host}"`);
  }
  if (!Array.isArray(addrs) || addrs.length === 0) {
    throw makeErr(400, 'SSRF_BLOCKED', `Webhook host "${host}" resolved to no addresses`);
  }
  for (const a of addrs) {
    if (isPrivateOrReservedIp(a.address)) {
      throw makeErr(400, 'SSRF_BLOCKED', `Webhook host "${host}" resolves to private IP (blocked by R-SEC-17)`);
    }
  }
  return u;
}

const createChannelSchema = z
  .object({
    type: z.enum(['email', 'slack', 'pagerduty', 'webhook']),
    name: z.string().trim().min(1).max(120),
    is_enabled: z.boolean().optional().default(true),
    display_target: z.string().trim().min(1).max(255),
    severities: z.array(z.enum(['critical', 'warning', 'info'])).min(1).default(['critical', 'warning']),
    is_escalation_target: z.boolean().optional().default(false),
    config: z
      .object({
        url: z.string().trim().max(512).optional(),
        webhook_url: z.string().trim().max(512).optional(),
        secret: z.string().min(8).max(256).optional(),
        routing_key: z.string().min(4).max(256).optional(),
        recipients: z.array(z.string().email()).max(25).optional(),
        from: z.string().email().optional(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

const updateChannelSchema = createChannelSchema.partial().strict();

function decryptChannelConfig(row, env) {
  const ch = typeof row.get === 'function' ? row.get({ plain: true }) : row;
  if (!ch.config_enc) return null;
  const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
  return JSON.parse(decrypt(ch.config_enc, keyring));
}

async function listChannels({ models, env }) {
  const rows = await models.NotificationChannel.findAll({ order: [['id', 'ASC']] });
  return {
    meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh', source: 'mysql' },
    items: rows.map((r) => {
      const s = serializeChannel(r);
      if (s.type === 'email' && !env.SMTP_HOST) {
        s.smtp_status = 'not_configured';
      }
      return s;
    }),
  };
}

async function createChannel({ models, env }, payload, actor, opts = {}) {
  const data = createChannelSchema.parse(payload);
  const urlToCheck = data.config?.url || data.config?.webhook_url;
  if (urlToCheck) {
    await assertSafeWebhookUrl(urlToCheck, {
      allowedHosts: env.WEBHOOK_ALLOWED_HOSTS,
      allowHttpForAllowlisted: opts.allowHttpForAllowlisted || env.NODE_ENV === 'test',
      lookup: opts.lookup,
    });
  }
  const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
  const configEnc = data.config ? encrypt(JSON.stringify(data.config), keyring) : null;

  try {
    return await models.sequelize.transaction(async (t) => {
      const created = await models.NotificationChannel.create(
        {
          type: data.type,
          name: data.name,
          is_enabled: data.is_enabled,
          display_target: data.display_target,
          config_enc: configEnc,
          severities: data.severities,
          is_escalation_target: data.is_escalation_target,
          last_status: 'unknown',
          created_by: actor?.user_id ?? null,
        },
        { transaction: t }
      );
      const safe = serializeChannel(created);
      await models.AuditLog.create(
        {
          user_id: actor?.user_id ?? null,
          actor_label: actor?.actor_label || 'system',
          action: 'channel.create',
          entity_type: 'notification_channel',
          entity_id: String(created.id),
          after_json: {
            type: safe.type,
            name: safe.name,
            display_target: safe.display_target,
            is_enabled: safe.is_enabled,
            configured: safe.configured,
          },
          ip: actor?.ip ?? null,
          request_id: actor?.request_id ?? null,
          created_at: new Date(),
        },
        { transaction: t }
      );
      return safe;
    });
  } catch (err) {
    if (err && err.name === 'SequelizeUniqueConstraintError') {
      throw makeErr(409, 'CONFLICT', `Notification channel "${data.name}" already exists`);
    }
    throw err;
  }
}

async function updateChannel({ models, env }, id, payload, actor, opts = {}) {
  const data = updateChannelSchema.parse(payload);
  const urlToCheck = data.config?.url || data.config?.webhook_url;
  if (urlToCheck) {
    await assertSafeWebhookUrl(urlToCheck, {
      allowedHosts: env.WEBHOOK_ALLOWED_HOSTS,
      allowHttpForAllowlisted: opts.allowHttpForAllowlisted || env.NODE_ENV === 'test',
      lookup: opts.lookup,
    });
  }
  const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);

  return models.sequelize.transaction(async (t) => {
    const row = await models.NotificationChannel.findByPk(id, { transaction: t });
    if (!row) throw makeErr(404, 'NOT_FOUND', `Notification channel ${id} not found`);
    const patch = {
      ...(data.name !== undefined ? { name: data.name } : {}),
      ...(data.type !== undefined ? { type: data.type } : {}),
      ...(data.is_enabled !== undefined ? { is_enabled: data.is_enabled } : {}),
      ...(data.display_target !== undefined ? { display_target: data.display_target } : {}),
      ...(data.severities !== undefined ? { severities: data.severities } : {}),
      ...(data.is_escalation_target !== undefined ? { is_escalation_target: data.is_escalation_target } : {}),
      ...(data.config !== undefined ? { config_enc: data.config ? encrypt(JSON.stringify(data.config), keyring) : null } : {}),
    };
    await row.update(patch, { transaction: t });
    const safe = serializeChannel(row);
    await models.AuditLog.create(
      {
        user_id: actor?.user_id ?? null,
        actor_label: actor?.actor_label || 'system',
        action: 'channel.update',
        entity_type: 'notification_channel',
        entity_id: String(id),
        after_json: { name: safe.name, is_enabled: safe.is_enabled, rotated_config: data.config !== undefined },
        ip: actor?.ip ?? null,
        request_id: actor?.request_id ?? null,
        created_at: new Date(),
      },
      { transaction: t }
    );
    return safe;
  });
}

async function deleteChannel({ models }, id, actor) {
  await models.sequelize.transaction(async (t) => {
    const row = await models.NotificationChannel.findByPk(id, { transaction: t });
    if (!row) throw makeErr(404, 'NOT_FOUND', `Notification channel ${id} not found`);
    const snap = { id: row.id, name: row.name, type: row.type };
    await row.destroy({ transaction: t });
    await models.AuditLog.create(
      {
        user_id: actor?.user_id ?? null,
        actor_label: actor?.actor_label || 'system',
        action: 'channel.delete',
        entity_type: 'notification_channel',
        entity_id: String(id),
        before_json: snap,
        ip: actor?.ip ?? null,
        request_id: actor?.request_id ?? null,
        created_at: new Date(),
      },
      { transaction: t }
    );
  });
  return { deleted: true, id };
}

/**
 * Perform the actual outbound HTTP/SMTP send with SSRF validation, no redirects, and firm timeout (R-SEC-17, R-REL-01).
 */
async function sendRawNotification({ channel, config, env, alert, kind, deliveryKey, fetchImpl, smtpTransport, allowHttpForAllowlisted, lookup }) {
  const timeoutMs = env.NOTIFY_TIMEOUT_MS || 5000;
  const doFetch = fetchImpl || fetch;
  const code = alert.id ? formatAlertCode(alert.id) : 'TEST';
  const title = alert.title || 'NOC Test Notification';
  const message = alert.message || 'Verification notification from NOC Console.';
  const severity = alert.severity || 'info';

  if (channel.type === 'email') {
    const smtpHost = env.SMTP_HOST;
    const recipients = config?.recipients?.length ? config.recipients : channel.display_target.includes('@') ? [channel.display_target] : [];
    if (!smtpTransport && !smtpHost) {
      return { ok: false, status: 'not_configured', error: 'SMTP is not configured (OQ-18)' };
    }
    if (recipients.length === 0) {
      return { ok: false, status: 'not_configured', error: 'No email recipients configured' };
    }
    const transport =
      smtpTransport ||
      nodemailer.createTransport({
        host: smtpHost,
        port: Number(env.SMTP_PORT || 587),
        secure: Number(env.SMTP_PORT) === 465,
        auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS || '' } : undefined,
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        socketTimeout: timeoutMs,
      });
    try {
      const info = await transport.sendMail({
        from: config?.from || env.SMTP_FROM || 'noc@localhost',
        to: recipients.join(', '),
        subject: `[NOC ${severity.toUpperCase()}] ${code}: ${title}`,
        text: `${code} (${kind})\nSeverity: ${severity}\nTitle: ${title}\nMessage: ${message}\nDelivery-Key: ${deliveryKey}\nMode: ${env.DATA_MODE}`,
        headers: { 'X-NOC-Delivery-Key': deliveryKey },
      });
      return { ok: true, status: 'sent', messageId: info?.messageId || null };
    } finally {
      if (!smtpTransport && typeof transport.close === 'function') {
        transport.close();
      }
    }
  }

  let targetUrl;
  let bodyObj;
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'NOC-Console-Notifier/1.0',
    'X-NOC-Delivery-Key': deliveryKey,
  };

  if (channel.type === 'slack') {
    targetUrl = config?.webhook_url || config?.url;
    if (!targetUrl) return { ok: false, status: 'not_configured', error: 'Slack webhook URL not configured' };
    bodyObj = {
      text: `[${severity.toUpperCase()}] ${code} — ${title}: ${message} (${kind}, mode=${env.DATA_MODE})`,
    };
  } else if (channel.type === 'pagerduty') {
    targetUrl = config?.url || 'https://events.pagerduty.com/v2/enqueue';
    if (!config?.routing_key) return { ok: false, status: 'not_configured', error: 'PagerDuty routing_key not configured' };
    bodyObj = {
      routing_key: config.routing_key,
      dedup_key: alert.dedup_key || deliveryKey,
      event_action: kind === 'resolved' ? 'resolve' : kind === 'acknowledged' ? 'acknowledge' : 'trigger',
      payload: {
        summary: `${code}: ${title}`,
        severity: severity === 'critical' ? 'critical' : severity === 'warning' ? 'warning' : 'info',
        source: alert.device_name || 'noc-console',
        custom_details: { message, mode: env.DATA_MODE, delivery_key: deliveryKey },
      },
    };
  } else {
    // Generic HMAC-signed webhook (R-SEC-17)
    targetUrl = config?.url || config?.webhook_url;
    if (!targetUrl) return { ok: false, status: 'not_configured', error: 'Webhook URL not configured' };
    bodyObj = {
      event: `alert.${kind}`,
      delivery_key: deliveryKey,
      mode: env.DATA_MODE,
      timestamp: new Date().toISOString(),
      alert: {
        id: alert.id || null,
        code,
        severity,
        priority: alert.priority || 'P3',
        title,
        message,
        device_id: alert.device_id || null,
        dry_run: Boolean(alert.dry_run),
      },
    };
  }

  await assertSafeWebhookUrl(targetUrl, {
    allowedHosts: env.WEBHOOK_ALLOWED_HOSTS,
    allowHttpForAllowlisted: Boolean(allowHttpForAllowlisted),
    lookup,
  });

  const bodyText = JSON.stringify(bodyObj);
  if (channel.type === 'webhook') {
    const signingKey = config?.secret || env.JWT_SECRET;
    headers['X-NOC-Signature'] = `sha256=${hmacSha256Hex(signingKey, bodyText)}`;
  }

  const res = await doFetch(targetUrl, {
    method: 'POST',
    headers,
    body: bodyText,
    redirect: 'error', // forbid redirects to block SSRF bypass (R-SEC-17)
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    throw makeErr(502, 'NOTIFY_FAILED', `Channel "${channel.name}" returned HTTP ${res.status}`);
  }
  return { ok: true, status: 'sent', httpStatus: res.status };
}

/**
 * Idempotently dispatch an alert notification using `AlertEvents.delivery_key` unique guard (R-DATA-14).
 */
async function dispatchAlertNotification({ models, env, alert, channelId, kind = 'detected', deliveryKey, fetchImpl, smtpTransport, allowHttpForAllowlisted, lookup }) {
  // Check idempotency before sending so retries never send duplicates
  const existing = await models.AlertEvent.findOne({
    where: { delivery_key: deliveryKey },
    attributes: ['id'],
  });
  if (existing) {
    return { ok: true, deduplicated: true, deliveryKey };
  }

  const channel = await models.NotificationChannel.findByPk(channelId);
  if (!channel || !channel.is_enabled) {
    return { ok: false, skipped: true, reason: 'disabled_or_missing' };
  }

  const config = decryptChannelConfig(channel, env);
  const now = new Date();

  try {
    const result = await sendRawNotification({
      channel,
      config,
      env,
      alert,
      kind,
      deliveryKey,
      fetchImpl,
      smtpTransport,
      allowHttpForAllowlisted,
      lookup,
    });

    await channel.update({
      last_status: result.ok ? 'connected' : result.status === 'not_configured' ? 'unknown' : 'error',
      last_checked_at: now,
      last_error: result.ok ? null : String(result.error || 'failed').slice(0, 255),
    });

    if (result.ok && alert.id) {
      try {
        await models.AlertEvent.create({
          alert_id: alert.id,
          event_type: 'notified',
          channel_id: channel.id,
          delivery_key: deliveryKey,
          detail: { channel_name: channel.name, channel_type: channel.type, kind, display_target: channel.display_target },
          created_at: now,
        });
      } catch (e) {
        if (e && e.name === 'SequelizeUniqueConstraintError') {
          return { ok: true, deduplicated: true, deliveryKey };
        }
        throw e;
      }
    }
    return { ...result, deliveryKey };
  } catch (err) {
    await channel.update({
      last_status: 'error',
      last_checked_at: now,
      last_error: String(err && err.message ? err.message : 'delivery error').slice(0, 255),
    });
    throw err;
  }
}

/**
 * Send a test notification on a configured channel (`POST /api/v1/channels/:id/test`).
 */
async function testChannel({ models, env }, id, actor, opts = {}) {
  const channel = await models.NotificationChannel.findByPk(id);
  if (!channel) throw makeErr(404, 'NOT_FOUND', `Notification channel ${id} not found`);

  const config = decryptChannelConfig(channel, env);
  const deliveryKey = `test-${channel.id}-${Date.now()}`;
  const now = new Date();
  let result;
  try {
    result = await sendRawNotification({
      channel,
      config,
      env,
      alert: {
        id: null,
        severity: 'info',
        priority: 'P3',
        title: 'NOC Channel Connectivity Test',
        message: `Test notification dispatched for channel "${channel.name}"`,
      },
      kind: 'test',
      deliveryKey,
      fetchImpl: opts.fetchImpl,
      smtpTransport: opts.smtpTransport,
      allowHttpForAllowlisted: opts.allowHttpForAllowlisted || env.NODE_ENV === 'test',
      lookup: opts.lookup,
    });
  } catch (err) {
    await channel.update({
      last_status: 'error',
      last_checked_at: now,
      last_error: String(err.message || 'test failed').slice(0, 255),
    });
    throw err;
  }

  await channel.update({
    last_status: result.ok ? 'connected' : 'unknown',
    last_checked_at: now,
    last_error: result.ok ? null : String(result.error || '').slice(0, 255),
  });

  await models.AuditLog.create({
    user_id: actor?.user_id ?? null,
    actor_label: actor?.actor_label || 'system',
    action: 'channel.test',
    entity_type: 'notification_channel',
    entity_id: String(id),
    after_json: { ok: result.ok, status: result.status },
    ip: actor?.ip ?? null,
    request_id: actor?.request_id ?? null,
    created_at: now,
  });

  return { ...result, channel: serializeChannel(channel) };
}

module.exports = {
  isPrivateOrReservedIp,
  assertSafeWebhookUrl,
  createChannelSchema,
  updateChannelSchema,
  listChannels,
  createChannel,
  updateChannel,
  deleteChannel,
  decryptChannelConfig,
  dispatchAlertNotification,
  testChannel,
};
