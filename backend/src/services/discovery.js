'use strict';
// @ts-check

const net = require('net');
const { expandIpv4Hosts, isIpInCidr, parseIpv4Cidr } = require('../utils/metrics');
const { probeIcmp, recordCollectorHeartbeat } = require('../collectors/icmp');
const {
  decryptCredentialProfile,
  runSnmpProbeRaw,
  inferDeviceTypeFromIdentity,
  discoverInterfaces,
} = require('../collectors/snmp');
const { recordEventLog } = require('./logs');
const { writeAudit } = require('./auth');
const { jobIds, timeBucket } = require('../queue/queues');

const MAX_PREFIX_MIN = 22; // Max /22 (1024 addresses, R-SEC-18)
const MAX_HOSTS_PER_SEC = 50; // Bounded rate pacer (T-121 AC)
const MAX_CONCURRENCY = 20; // Bounded concurrent probes (T-121 AC)

const discoveryMetrics = {
  sweepsTotal: 0,
  sweepsSkippedUnauthorized: 0,
  sweepsSkippedDemo: 0,
  hostsProbed: 0,
  hostsSkippedKnown: 0,
  hostsResponded: 0,
  devicesRegistered: 0,
  devicesRegisteredSnmp: 0,
  devicesRegisteredIcmpOnly: 0,
  neighborsRegistered: 0,
  neighborsSkippedOutside: 0,
  lastDurationMs: 0,
};

function getDiscoveryStats() {
  return { ...discoveryMetrics };
}

/**
 * Determine strictly whether a `MonitoredSubnet` row is eligible for active sweeping (R-SEC-18, T-121).
 * Requires: enabled, discovery_enabled, `authorized_by`, `authorized_at`, and non-empty `authorization_note`,
 * plus a valid IPv4 CIDR with prefix >= /22.
 * @param {any} subnet
 * @returns {{ allowed: boolean, reason: string | null }}
 */
function checkSubnetSweepEligibility(subnet) {
  if (!subnet) return { allowed: false, reason: 'not_found' };
  if (!subnet.is_enabled) return { allowed: false, reason: 'disabled' };
  if (!subnet.discovery_enabled) return { allowed: false, reason: 'discovery_disabled' };
  if (!subnet.authorized_by || !subnet.authorized_at) {
    return { allowed: false, reason: 'unauthorized' };
  }
  if (!subnet.authorization_note || String(subnet.authorization_note).trim().length < 3) {
    return { allowed: false, reason: 'missing_authorization_note' };
  }
  const parsed = parseIpv4Cidr(subnet.cidr);
  if (!parsed) return { allowed: false, reason: 'invalid_cidr' };
  if (parsed.prefix < MAX_PREFIX_MIN) return { allowed: false, reason: 'cidr_too_wide' };
  return { allowed: true, reason: null };
}

/**
 * Execute an async task over `items` respecting both `concurrency <= 20` and `ratePerSec <= 50`.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} worker
 * @param {{ concurrency?: number, maxPerSec?: number }} [opts]
 * @returns {Promise<R[]>}
 */
async function runBoundedPaced(items, worker, opts = {}) {
  const concurrency = Math.max(1, Math.min(MAX_CONCURRENCY, Number(opts.concurrency) || MAX_CONCURRENCY));
  const maxPerSec = Math.max(1, Math.min(MAX_HOSTS_PER_SEC, Number(opts.maxPerSec) || MAX_HOSTS_PER_SEC));
  const minIntervalMs = 1000 / maxPerSec;
  /** @type {R[]} */
  const results = new Array(items.length);
  let cursor = 0;
  let nextSlotMs = Date.now();

  const waitForSlot = async () => {
    const now = Date.now();
    const waitMs = Math.max(0, nextSlotMs - now);
    nextSlotMs = Math.max(now, nextSlotMs) + minIntervalMs;
    if (waitMs > 0) {
      await new Promise((r) => {
        const t = setTimeout(r, waitMs);
        t.unref();
      });
    }
  };

  const runner = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await waitForSlot();
      results[idx] = await worker(items[idx]);
    }
  };

  const count = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: count }, () => runner()));
  return results;
}

/**
 * Safely auto-register a single newly discovered device (`discovery_source='discovered'`, `is_monitored=true`).
 * Never modifies or deletes existing devices (`ER_DUP_ENTRY` returns `{ created: false, skipped: true }`).
 * @param {{
 *   models: any,
 *   redis?: any,
 *   env: any,
 *   ip: string,
 *   subnet: any,
 *   probe: { alive?: boolean, rtt_ms?: number | null, jitter_ms?: number | null, loss_pct?: number | null } | null,
 *   snmpResult: { ok: boolean, identity: any, capabilities: any, error?: string | null } | null,
 *   fallbackName?: string | null,
 *   sourceNote?: string | null,
 *   snmpPort?: number,
 *   sessionFactory?: Function,
 *   discoverIfs?: boolean,
 *   now?: Date,
 * }} ctx
 */
async function autoRegisterDiscoveredDevice(ctx) {
  const { models, redis, env, ip, subnet, probe, snmpResult } = ctx;
  const now = ctx.now || new Date();
  const snmpOk = Boolean(snmpResult?.ok && snmpResult.identity);
  const ident = snmpOk ? snmpResult.identity : null;
  const caps = snmpResult?.capabilities || {
    icmp: probe?.alive ? 'ok' : 'not_configured',
    snmp: subnet?.credential_profile_id ? 'error' : 'not_configured',
    cpu: 'not_configured',
    memory: 'not_configured',
    lldp: 'not_configured',
    cdp: 'not_configured',
    bgp: 'not_configured',
    ospf: 'not_configured',
    tcp: 'not_configured',
    flows: 'not_configured',
    probed_at: now.toISOString(),
  };

  const inferred = inferDeviceTypeFromIdentity({
    sysDescr: ident?.sysDescr || null,
    sysObjectId: ident?.sysObjectId || null,
    sysServices: ident?.sysServices ?? null,
    capabilities: caps,
  });

  const rawName = (ident?.sysName || ctx.fallbackName || ip).trim();
  const name = rawName.slice(0, 120) || ip;
  const notes = [inferred.note, ctx.sourceNote].filter(Boolean).join(' ').trim();
  const description = notes ? notes.slice(0, 255) : null;

  let createdDev;
  try {
    createdDev = await models.Device.create({
      name,
      hostname: ident?.sysName ? ident.sysName.slice(0, 255) : null,
      ip_address: ip,
      description,
      device_type: inferred.device_type,
      vendor: ident?.vendor || null,
      model: ident?.model || null,
      firmware_version: ident?.firmware_version || null,
      serial_number: ident?.serial_number || null,
      location: ident?.sysLocation ? ident.sysLocation.slice(0, 64) : null,
      subnet_id: subnet ? subnet.id : null,
      is_monitored: true,
      icmp_enabled: true,
      snmp_enabled: snmpOk,
      snmp_port: Number(ctx.snmpPort) || 161,
      credential_profile_id: snmpOk && subnet?.credential_profile_id ? subnet.credential_profile_id : null,
      discovery_source: 'discovered',
      first_seen_at: now,
      last_seen_at: now,
    });
  } catch (err) {
    if (err?.name === 'SequelizeUniqueConstraintError' || err?.parent?.code === 'ER_DUP_ENTRY') {
      return { created: false, skipped: true, device: null };
    }
    throw err;
  }

  await models.DeviceState.upsert({
    device_id: createdDev.id,
    status: probe?.alive ? 'up' : 'unknown',
    status_since: now,
    last_check_at: probe ? now : null,
    last_success_at: probe?.alive ? now : null,
    last_rtt_ms: probe?.rtt_ms ?? null,
    last_jitter_ms: probe?.jitter_ms ?? null,
    last_loss_pct: probe?.loss_pct ?? null,
    consecutive_failures: 0,
    uptime_seconds: ident?.uptimeSeconds ?? null,
    uptime_sampled_at: ident?.uptimeSeconds !== null && ident?.uptimeSeconds !== undefined ? now : null,
    capabilities: caps,
    data_source: snmpOk ? 'snmp' : 'icmp',
    updated_at: now,
  });

  if (snmpOk && ctx.discoverIfs !== false && subnet?.credential_profile_id) {
    await discoverInterfaces({
      models,
      env,
      device: createdDev.get({ plain: true }),
      sessionFactory: ctx.sessionFactory,
      timeoutMs: 1500,
      retries: 0,
      now,
    }).catch(() => {});
  }

  discoveryMetrics.devicesRegistered += 1;
  if (snmpOk) discoveryMetrics.devicesRegisteredSnmp += 1;
  else discoveryMetrics.devicesRegisteredIcmpOnly += 1;

  await writeAudit(models, {
    userId: null,
    actorLabel: 'subnet-discovery',
    action: 'device.auto_register',
    entityType: 'device',
    entityId: String(createdDev.id),
    after: {
      ip_address: ip,
      name: createdDev.name,
      device_type: createdDev.device_type,
      snmp_enabled: snmpOk,
      subnet_id: subnet?.id ?? null,
      subnet_cidr: subnet?.cidr ?? null,
      discovery_source: 'discovered',
    },
  });

  await recordEventLog({
    models,
    redis,
    env,
    deviceId: createdDev.id,
    sourceType: 'topology',
    severity: 'info',
    eventClass: 'topology',
    hostname: createdDev.name,
    sourceIp: ip,
    appName: 'subnet-discovery',
    message: `Auto-registered ${createdDev.name} (${ip}) as ${createdDev.device_type} (${snmpOk ? 'SNMPv3' : 'ICMP-only'}) from ${subnet?.cidr || 'authorized subnet'}`,
    rawPayload: {
      subnet_id: subnet?.id ?? null,
      cidr: subnet?.cidr ?? null,
      snmp_ok: snmpOk,
      device_type: createdDev.device_type,
      note: description,
    },
    dataSource: snmpOk ? 'snmp' : 'icmp',
    occurredAt: now,
  }).catch(() => {});

  return { created: true, skipped: false, snmpOk, device: createdDev.get({ plain: true }) };
}

/**
 * Execute a bounded, authorized ICMP + SNMPv3 subnet discovery sweep for one `MonitoredSubnet` (T-121).
 * - Refuses DEMO mode real sweeps (`R-DATA-04`) unless `allowSimulatorInDemo: true` with an injected `pinger`.
 * - Enforces `is_enabled`, `discovery_enabled`, explicit authorization, max `/22`, `<= 50 hosts/s`, `concurrency <= 20`.
 * - Skips already-known `Devices.ip_address`. NEVER deletes any device.
 * @param {{
 *   models: any,
 *   redis?: any,
 *   env: any,
 *   subnetId?: number,
 *   subnet?: any,
 *   pinger?: (host: string, probes: number, timeoutSec: number) => Promise<any>,
 *   snmpTargetResolver?: (ip: string) => { ip_address: string, snmp_port?: number } | null,
 *   sessionFactory?: Function,
 *   concurrency?: number,
 *   maxPerSec?: number,
 *   timeoutMs?: number,
 *   discoverIfs?: boolean,
 *   allowSimulatorInDemo?: boolean,
 *   actorLabel?: string,
 *   now?: Date,
 * }} ctx
 */
async function sweepSubnet(ctx) {
  const { models, redis, env } = ctx;
  const now = ctx.now || new Date();
  const startMs = Date.now();

  if (env.DATA_MODE !== 'live' && !(ctx.allowSimulatorInDemo && typeof ctx.pinger === 'function')) {
    discoveryMetrics.sweepsSkippedDemo += 1;
    return { skipped: true, reason: 'demo_mode_disabled', probed: 0, responded: 0, registered: 0 };
  }

  const subnetRow =
    ctx.subnet ||
    (ctx.subnetId ? await models.MonitoredSubnet.findByPk(ctx.subnetId) : null);
  const plainSubnet = subnetRow && typeof subnetRow.get === 'function' ? subnetRow.get({ plain: true }) : subnetRow;

  const elig = checkSubnetSweepEligibility(plainSubnet);
  if (!elig.allowed) {
    discoveryMetrics.sweepsSkippedUnauthorized += 1;
    return {
      skipped: true,
      reason: elig.reason,
      subnet_id: plainSubnet?.id ?? ctx.subnetId ?? null,
      cidr: plainSubnet?.cidr ?? null,
      probed: 0,
      responded: 0,
      registered: 0,
    };
  }

  discoveryMetrics.sweepsTotal += 1;

  const hosts = expandIpv4Hosts(plainSubnet.cidr, MAX_PREFIX_MIN);
  const existingRows = await models.Device.findAll({ attributes: ['ip_address'], raw: true });
  const knownIps = new Set(existingRows.map((r) => String(r.ip_address).trim()));
  const candidates = hosts.filter((ip) => !knownIps.has(ip));
  const skippedKnown = hosts.length - candidates.length;
  discoveryMetrics.hostsSkippedKnown += skippedKnown;

  let cred = null;
  if (plainSubnet.credential_profile_id) {
    const profile = await models.CredentialProfile.findByPk(plainSubnet.credential_profile_id, { raw: true });
    if (profile) {
      cred = decryptCredentialProfile(profile, env);
    }
  }

  let probed = 0;
  let responded = 0;
  let registered = 0;
  let registeredSnmp = 0;
  let registeredIcmpOnly = 0;
  let errors = 0;
  const registeredIps = [];

  await runBoundedPaced(
    candidates,
    async (ip) => {
      probed += 1;
      discoveryMetrics.hostsProbed += 1;
      try {
        const probe = await probeIcmp(ip, {
          probes: 1,
          timeoutSec: 1,
          pinger: ctx.pinger,
          now,
        });
        if (!probe.alive) return;
        responded += 1;
        discoveryMetrics.hostsResponded += 1;

        let snmpRes = null;
        if (cred) {
          const resolvedTarget =
            typeof ctx.snmpTargetResolver === 'function'
              ? ctx.snmpTargetResolver(ip)
              : { ip_address: ip, snmp_port: 161 };
          if (resolvedTarget) {
            snmpRes = await runSnmpProbeRaw(resolvedTarget, cred, {
              timeoutMs: ctx.timeoutMs ?? 1500,
              retries: 0,
              sessionFactory: ctx.sessionFactory,
              now,
              icmpOk: true,
            });
          } else {
            // Host explicitly has no SNMP agent in simulator (ping-only responder)
            snmpRes = {
              ok: false,
              identity: null,
              capabilities: {
                icmp: 'ok',
                snmp: 'error',
                cpu: 'error',
                memory: 'error',
                lldp: 'error',
                cdp: 'error',
                bgp: 'error',
                ospf: 'error',
                tcp: 'error',
                flows: 'not_configured',
                probed_at: now.toISOString(),
              },
              error: 'SNMP unreachable',
            };
          }
        }

        const reg = await autoRegisterDiscoveredDevice({
          models,
          redis,
          env,
          ip,
          subnet: plainSubnet,
          probe: {
            alive: true,
            rtt_ms: probe.latency_ms,
            jitter_ms: probe.jitter_ms,
            loss_pct: probe.packet_loss_pct,
          },
          snmpResult: snmpRes,
          snmpPort:
            typeof ctx.snmpTargetResolver === 'function'
              ? ctx.snmpTargetResolver(ip)?.snmp_port || 161
              : 161,
          sessionFactory: ctx.sessionFactory,
          discoverIfs: ctx.discoverIfs,
          now,
        });
        if (reg.created) {
          registered += 1;
          registeredIps.push(ip);
          if (reg.snmpOk) registeredSnmp += 1;
          else registeredIcmpOnly += 1;
        }
      } catch (_err) {
        errors += 1;
      }
    },
    { concurrency: ctx.concurrency ?? MAX_CONCURRENCY, maxPerSec: ctx.maxPerSec ?? MAX_HOSTS_PER_SEC }
  );

  const durationMs = Date.now() - startMs;
  discoveryMetrics.lastDurationMs = durationMs;

  const summary = {
    swept_at: now.toISOString(),
    duration_ms: durationMs,
    cidr: plainSubnet.cidr,
    total_hosts: hosts.length,
    skipped_known: skippedKnown,
    probed,
    responded,
    registered,
    registered_snmp: registeredSnmp,
    registered_icmp_only: registeredIcmpOnly,
    errors,
    registered_ips: registeredIps.slice(0, 50),
  };

  if (plainSubnet.id) {
    await models.MonitoredSubnet.update(
      { last_scan_at: now, last_sweep_summary: summary },
      { where: { id: plainSubnet.id } }
    );
  }

  await writeAudit(models, {
    userId: null,
    actorLabel: ctx.actorLabel || 'subnet-discovery',
    action: 'subnet.discovery.sweep',
    entityType: 'monitored_subnet',
    entityId: plainSubnet.id ? String(plainSubnet.id) : null,
    after: summary,
  });

  await recordCollectorHeartbeat({
    models,
    collectorType: 'topology',
    instanceId: ctx.instanceId || 'subnet-discovery',
    status: 'running',
    lastDataAt: now,
    stats: { ...getDiscoveryStats(), last_subnet: plainSubnet.cidr },
  }).catch(() => {});

  return { skipped: false, subnet_id: plainSubnet.id, ...summary };
}

/**
 * Callback wired into `runTopologyDiscovery`'s `onUnknownNeighbor` (T-121).
 * Auto-registers an unknown LLDP/CDP neighbor ONLY if its management IPv4 falls inside an
 * enabled, discovery-enabled, and explicitly authorized `MonitoredSubnet`.
 */
async function registerUnknownNeighborIfAuthorized(ctx, { neighbor }) {
  const { models, redis, env } = ctx;
  const now = ctx.now || new Date();
  if (env.DATA_MODE !== 'live' && !ctx.allowSimulatorInDemo) {
    return null;
  }
  const ip = typeof neighbor?.remoteIp === 'string' ? neighbor.remoteIp.trim() : '';
  if (!ip || net.isIPv4(ip) === false) {
    discoveryMetrics.neighborsSkippedOutside += 1;
    return null;
  }

  const subnets = await models.MonitoredSubnet.findAll({
    where: { is_enabled: true, discovery_enabled: true },
    raw: true,
  });
  const matching = subnets.find((s) => checkSubnetSweepEligibility(s).allowed && isIpInCidr(ip, s.cidr));
  if (!matching) {
    discoveryMetrics.neighborsSkippedOutside += 1;
    return null;
  }

  let snmpRes = null;
  if (matching.credential_profile_id) {
    const profile = await models.CredentialProfile.findByPk(matching.credential_profile_id, { raw: true });
    if (profile) {
      const cred = decryptCredentialProfile(profile, env);
      const target =
        typeof ctx.snmpTargetResolver === 'function'
          ? ctx.snmpTargetResolver(ip)
          : { ip_address: ip, snmp_port: 161 };
      if (target) {
        snmpRes = await runSnmpProbeRaw(target, cred, {
          timeoutMs: ctx.timeoutMs ?? 1500,
          retries: 0,
          sessionFactory: ctx.sessionFactory,
          now,
        });
      }
    }
  }

  const reg = await autoRegisterDiscoveredDevice({
    models,
    redis,
    env,
    ip,
    subnet: matching,
    probe: null,
    snmpResult: snmpRes,
    fallbackName: neighbor.remoteSysName || ip,
    sourceNote: `Auto-registered from ${String(neighbor.source || 'lldp').toUpperCase()} neighbor advertisement inside authorized subnet ${matching.cidr}.`,
    sessionFactory: ctx.sessionFactory,
    discoverIfs: false,
    now,
  });
  if (reg.created) {
    discoveryMetrics.neighborsRegistered += 1;
    return reg.device;
  }
  return null;
}

/**
 * Enqueue a bounded sweep job for a single subnet onto the `discovery` BullMQ queue (LIVE only).
 */
async function enqueueSubnetSweep({ queues, env, subnetId, reason = 'manual', key }) {
  if (!queues || env.DATA_MODE !== 'live') return { queued: false, reason: 'demo_or_no_queue' };
  const q = queues.get('discovery');
  const suffix = key || `${reason}-${timeBucket(60)}`;
  await q.add('subnet-sweep', { subnetId, reason }, { jobId: jobIds.discovery(`sub-${subnetId}`, suffix) });
  return { queued: true, subnetId };
}

/**
 * Fan out sweep jobs for all enabled, discovery-enabled, authorized `MonitoredSubnets` (LIVE only).
 */
async function fanOutSubnetSweeps({ models, queues, env, intervalMin = 60, nowMs = Date.now() }) {
  if (env.DATA_MODE !== 'live') return { queued: 0, skipped: true };
  const bucket = timeBucket(Math.max(5, intervalMin) * 60, nowMs);
  const rows = await models.MonitoredSubnet.findAll({
    where: { is_enabled: true, discovery_enabled: true },
    raw: true,
  });
  const eligible = rows.filter((r) => checkSubnetSweepEligibility(r).allowed);
  if (eligible.length === 0) return { queued: 0, bucket };
  const q = queues.get('discovery');
  await q.addBulk(
    eligible.map((s) => ({
      name: 'subnet-sweep',
      data: { subnetId: s.id, reason: 'scheduled' },
      opts: { jobId: jobIds.discovery(`sub-${s.id}`, bucket) },
    }))
  );
  return { queued: eligible.length, bucket };
}

/**
 * Read `discovery.subnet_sweep_interval_min` from `SystemSettings` (default 60).
 */
async function readSubnetSweepIntervalMin(models) {
  const row = await models.SystemSetting.findByPk('discovery.subnet_sweep_interval_min', { raw: true });
  const v = Number(row?.value);
  return Number.isInteger(v) && v >= 5 && v <= 1440 ? v : 60;
}

module.exports = {
  MAX_PREFIX_MIN,
  MAX_HOSTS_PER_SEC,
  MAX_CONCURRENCY,
  getDiscoveryStats,
  checkSubnetSweepEligibility,
  runBoundedPaced,
  autoRegisterDiscoveredDevice,
  sweepSubnet,
  registerUnknownNeighborIfAuthorized,
  enqueueSubnetSweep,
  fanOutSubnetSweeps,
  readSubnetSweepIntervalMin,
};
