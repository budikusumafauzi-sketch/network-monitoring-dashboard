'use strict';
// @ts-check

const crypto = require('crypto');
const { Op, QueryTypes } = require('sequelize');
const { z } = require('zod');
const { modeKey } = require('../config/redis');
const { formatDeviceCode } = require('../models');
const {
  OIDS,
  vbString,
  formatMacAddress,
  oidSuffix,
  decryptCredentialProfile,
  withV3Session,
  subtreeAsync,
} = require('../collectors/snmp');
const { recordCollectorHeartbeat } = require('../collectors/icmp');
const { recordEventLog } = require('./logs');
const { writeAudit } = require('./auth');
const { resolveQueryNow } = require('../utils/metrics');

const LINK_CLASSES = /** @type {const} */ (['backbone_100g', 'distribution_10g', 'access', 'redundant']);
const LINK_STATUSES = /** @type {const} */ (['up', 'down', 'degraded', 'unknown']);

const createManualLinkSchema = z
  .object({
    a_device_id: z.number().int().positive(),
    b_device_id: z.number().int().positive(),
    a_interface_id: z.number().int().positive().nullable().optional(),
    b_interface_id: z.number().int().positive().nullable().optional(),
    link_class: z.enum(LINK_CLASSES).optional().default('distribution_10g'),
    speed_bps: z.number().int().nonnegative().nullable().optional(),
    is_redundant: z.boolean().optional().default(false),
    vlan: z.string().trim().max(32).nullable().optional(),
    status: z.enum(LINK_STATUSES).optional().default('up'),
  })
  .strict()
  .refine((v) => v.a_device_id !== v.b_device_id, {
    message: 'Self-loop links (a_device_id === b_device_id) are not allowed',
  });

const positionSchema = z
  .object({
    x: z.number().finite().min(-50000).max(50000),
    y: z.number().finite().min(-50000).max(50000),
  })
  .strict();

const batchPositionsSchema = z
  .object({
    positions: z
      .array(
        z
          .object({
            device_id: z.number().int().positive(),
            x: z.number().finite().min(-50000).max(50000),
            y: z.number().finite().min(-50000).max(50000),
          })
          .strict()
      )
      .min(1)
      .max(500),
  })
  .strict();

/**
 * Compute deterministic symmetric SHA-256 link key (`A<->B === B<->A`, port-sensitive, SKILL P-09).
 * @param {{ deviceId: number, ifId?: number | null }} a
 * @param {{ deviceId: number, ifId?: number | null }} b
 * @returns {string}
 */
function computeLinkKey(a, b) {
  const sa = `${Number(a.deviceId)}:${Number(a.ifId || 0)}`;
  const sb = `${Number(b.deviceId)}:${Number(b.ifId || 0)}`;
  const [x, y] = [sa, sb].sort();
  return crypto.createHash('sha256').update(`${x}|${y}`).digest('hex');
}

/**
 * Derive visual link class from speed & redundancy flag.
 * @param {number | null | undefined} speedBps
 * @param {boolean} [isRedundant]
 * @returns {'backbone_100g'|'distribution_10g'|'access'|'redundant'}
 */
function classifyLinkClass(speedBps, isRedundant = false) {
  if (isRedundant) return 'redundant';
  if (typeof speedBps === 'number' && speedBps >= 40_000_000_000) return 'backbone_100g';
  if (typeof speedBps === 'number' && speedBps >= 10_000_000_000) return 'distribution_10g';
  return 'access';
}

/**
 * Parse a 4-byte CDP address buffer or dotted string into IPv4, else null.
 * @param {unknown} v
 * @returns {string | null}
 */
function parseCdpIpv4(v) {
  if (Buffer.isBuffer(v) && v.length === 4) {
    return `${v[0]}.${v[1]}.${v[2]}.${v[3]}`;
  }
  const s = vbString(v);
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(s) ? s : null;
}

/**
 * Extract IPv4 management address from `lldpRemManAddrTable` OID suffix:
 * `<timeMark>.<localPortNum>.<remIndex>.<addrSubtype=1>.<addrLen=4>.<a>.<b>.<c>.<d>`
 * @param {string} suffix
 * @returns {{ remKey: string, ip: string } | null}
 */
function parseLldpManAddrSuffix(suffix) {
  const parts = String(suffix || '').split('.').map(Number);
  if (parts.length >= 9) {
    const subtype = parts[3];
    const len = parts[4];
    if (subtype === 1 && len === 4 && parts.slice(5, 9).every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return {
        remKey: `${parts[0]}.${parts[1]}.${parts[2]}`,
        ip: `${parts[5]}.${parts[6]}.${parts[7]}.${parts[8]}`,
      };
    }
  }
  return null;
}

/**
 * Walk LLDP-MIB and/or CISCO-CDP-MIB on a single SNMPv3 device (SKILL P-09).
 * @param {any} device
 * @param {any} cred
 * @param {{ protocols?: { lldp?: boolean, cdp?: boolean }, timeoutMs?: number, retries?: number, sessionFactory?: Function }} [opts]
 * @returns {Promise<Array<{
 *   source: 'lldp'|'cdp',
 *   localPortNum: number | null,
 *   localPortName: string | null,
 *   remoteChassisMac: string | null,
 *   remoteSysName: string | null,
 *   remotePortName: string | null,
 *   remoteIp: string | null,
 *   remotePlatform: string | null,
 * }>>}
 */
async function walkLldpCdpNeighbors(device, cred, opts = {}) {
  const useLldp = opts.protocols?.lldp !== false;
  const useCdp = opts.protocols?.cdp !== false;
  const timeoutMs = Math.max(250, Number(opts.timeoutMs) || 3000);
  const hardMs = Math.max(2000, timeoutMs * 2 + 1000);
  const results = [];

  await withV3Session(
    device,
    cred,
    async (session) => {
      const safeWalk = (oid) =>
        subtreeAsync(session, oid, { maxRepetitions: 20, maxRows: 500, hardTimeoutMs: hardMs }).catch(() => []);

      if (useLldp) {
        const [locPorts, chassis, remPorts, remPortDescs, sysNames, manAddrs] = await Promise.all([
          safeWalk(OIDS.lldpLocPortId),
          safeWalk(OIDS.lldpRemChassisId),
          safeWalk(OIDS.lldpRemPortId),
          safeWalk(OIDS.lldpRemPortDesc),
          safeWalk(OIDS.lldpRemSysName),
          safeWalk(OIDS.lldpRemManAddrIfSubtype),
        ]);

        const locPortMap = new Map();
        for (const vb of locPorts) {
          const idx = Number.parseInt(oidSuffix(vb.oid, OIDS.lldpLocPortId), 10);
          if (Number.isInteger(idx)) locPortMap.set(idx, vbString(vb.value));
        }

        const byRem = new Map();
        const ensure = (oid, base) => {
          const suf = oidSuffix(oid, base);
          const segs = suf.split('.');
          if (segs.length < 2) return null;
          const localPortNum = Number.parseInt(segs.length >= 3 ? segs[1] : segs[0], 10);
          if (!byRem.has(suf)) {
            byRem.set(suf, {
              source: 'lldp',
              localPortNum: Number.isInteger(localPortNum) ? localPortNum : null,
              localPortName: Number.isInteger(localPortNum) ? locPortMap.get(localPortNum) || null : null,
              remoteChassisMac: null,
              remoteSysName: null,
              remotePortName: null,
              remoteIp: null,
              remotePlatform: null,
            });
          }
          return byRem.get(suf);
        };

        for (const vb of chassis) { const r = ensure(vb.oid, OIDS.lldpRemChassisId); if (r) r.remoteChassisMac = formatMacAddress(vb.value); }
        for (const vb of remPorts) { const r = ensure(vb.oid, OIDS.lldpRemPortId); if (r) r.remotePortName = vbString(vb.value) || null; }
        for (const vb of remPortDescs) { const r = ensure(vb.oid, OIDS.lldpRemPortDesc); if (r && !r.remotePortName) r.remotePortName = vbString(vb.value) || null; }
        for (const vb of sysNames) { const r = ensure(vb.oid, OIDS.lldpRemSysName); if (r) r.remoteSysName = vbString(vb.value) || null; }
        for (const vb of manAddrs) {
          const parsed = parseLldpManAddrSuffix(oidSuffix(vb.oid, OIDS.lldpRemManAddrIfSubtype));
          if (parsed && byRem.has(parsed.remKey)) {
            byRem.get(parsed.remKey).remoteIp = parsed.ip;
          }
        }
        for (const r of byRem.values()) {
          if (r.remoteChassisMac || r.remoteSysName || r.remoteIp) results.push(r);
        }
      }

      if (useCdp) {
        const [addrs, devIds, devPorts, platforms] = await Promise.all([
          safeWalk(OIDS.cdpCacheAddress),
          safeWalk(OIDS.cdpCacheDeviceId),
          safeWalk(OIDS.cdpCacheDevicePort),
          safeWalk(OIDS.cdpCachePlatform),
        ]);
        const byCdp = new Map();
        const ensure = (oid, base) => {
          const suf = oidSuffix(oid, base);
          const segs = suf.split('.');
          const ifIndex = Number.parseInt(segs[0], 10);
          if (!byCdp.has(suf)) {
            byCdp.set(suf, {
              source: 'cdp',
              localPortNum: Number.isInteger(ifIndex) ? ifIndex : null,
              localPortName: null,
              remoteChassisMac: null,
              remoteSysName: null,
              remotePortName: null,
              remoteIp: null,
              remotePlatform: null,
            });
          }
          return byCdp.get(suf);
        };
        for (const vb of addrs) { const r = ensure(vb.oid, OIDS.cdpCacheAddress); if (r) r.remoteIp = parseCdpIpv4(vb.value); }
        for (const vb of devIds) { const r = ensure(vb.oid, OIDS.cdpCacheDeviceId); if (r) r.remoteSysName = vbString(vb.value) || null; }
        for (const vb of devPorts) { const r = ensure(vb.oid, OIDS.cdpCacheDevicePort); if (r) r.remotePortName = vbString(vb.value) || null; }
        for (const vb of platforms) { const r = ensure(vb.oid, OIDS.cdpCachePlatform); if (r) r.remotePlatform = vbString(vb.value) || null; }
        for (const r of byCdp.values()) {
          if (r.remoteSysName || r.remoteIp) results.push(r);
        }
      }
    },
    { timeoutMs, retries: opts.retries ?? 1, sessionFactory: opts.sessionFactory }
  );

  return results;
}

async function publishTopologyUpdate(redis, env, summary) {
  if (!redis || !env) return;
  await redis
    .publish(
      modeKey(env.DATA_MODE, 'realtime'),
      JSON.stringify({
        rooms: ['page:topology', 'page:overview'],
        event: 'v1:topology.updated',
        coalesceKey: 'topology.updated',
        payload: { ...summary, as_of: new Date().toISOString() },
      })
    )
    .catch(() => {});
}

/**
 * Reconcile discovered neighbor links into `NetworkLinks` and age stale discovered links after 3 cycles.
 * Manual (`source='manual'`) and seed links are never aged down automatically.
 * Unknown neighbors invoke optional `onUnknownNeighbor(item)` (used by T-121 authorized subnet auto-registration).
 * @param {{
 *   models: any,
 *   redis?: any,
 *   env: any,
 *   discoveries: Array<{ localDevice: any, neighbors: any[] }>,
 *   staleAfterSec?: number,
 *   now?: Date,
 *   onUnknownNeighbor?: (item: { localDevice: any, neighbor: any }) => Promise<any>,
 * }} ctx
 */
async function reconcileDiscoveredLinks(ctx) {
  const { models, redis, env, discoveries } = ctx;
  const now = ctx.now || new Date();
  const staleAfterSec = Math.max(30, Number(ctx.staleAfterSec) || 180);

  const allDevices = await models.Device.findAll({
    attributes: ['id', 'name', 'hostname', 'ip_address', 'mac_address'],
    raw: true,
  });
  const allIfs = await models.DeviceInterface.findAll({
    attributes: ['id', 'device_id', 'if_index', 'if_name', 'mac_address', 'speed_bps'],
    raw: true,
  });

  const byIp = new Map();
  const byMac = new Map();
  const byName = new Map();
  const registerDev = (d) => {
    if (d.ip_address) byIp.set(String(d.ip_address).trim(), d);
    if (d.mac_address) byMac.set(String(d.mac_address).toUpperCase(), d);
    if (d.name) byName.set(String(d.name).toLowerCase(), d);
    if (d.hostname) {
      const h = String(d.hostname).toLowerCase();
      byName.set(h, d);
      const short = h.split('.')[0];
      if (short) byName.set(short, d);
    }
  };
  for (const d of allDevices) registerDev(d);

  /** @type {Map<number, any[]>} */
  const ifsByDev = new Map();
  for (const f of allIfs) {
    if (!ifsByDev.has(f.device_id)) ifsByDev.set(f.device_id, []);
    ifsByDev.get(f.device_id).push(f);
    if (f.mac_address) {
      const owner = allDevices.find((d) => d.id === f.device_id);
      if (owner) byMac.set(String(f.mac_address).toUpperCase(), owner);
    }
  }

  const findIf = (devId, portNum, portName) => {
    const list = ifsByDev.get(devId) || [];
    if (portName) {
      const low = String(portName).toLowerCase();
      const byNm = list.find((f) => String(f.if_name).toLowerCase() === low);
      if (byNm) return byNm;
    }
    if (portNum !== null && portNum !== undefined) {
      const byIdx = list.find((f) => Number(f.if_index) === Number(portNum));
      if (byIdx) return byIdx;
    }
    return null;
  };

  let created = 0;
  let updated = 0;
  let unknownNeighbors = 0;

  for (const entry of discoveries) {
    const localDev = entry.localDevice;
    for (const n of entry.neighbors || []) {
      let remoteDev =
        (n.remoteIp && byIp.get(String(n.remoteIp).trim())) ||
        (n.remoteChassisMac && byMac.get(String(n.remoteChassisMac).toUpperCase())) ||
        (n.remoteSysName && byName.get(String(n.remoteSysName).toLowerCase())) ||
        (n.remoteSysName && byName.get(String(n.remoteSysName).toLowerCase().split('.')[0])) ||
        null;

      if (!remoteDev) {
        unknownNeighbors += 1;
        if (typeof ctx.onUnknownNeighbor === 'function') {
          const registered = await ctx.onUnknownNeighbor({ localDevice: localDev, neighbor: n }).catch(() => null);
          if (registered && registered.id) {
            remoteDev = registered;
            registerDev(registered);
          }
        }
      }
      if (!remoteDev || remoteDev.id === localDev.id) continue;

      const aIf = findIf(localDev.id, n.localPortNum, n.localPortName);
      const bIf = findIf(remoteDev.id, null, n.remotePortName);

      // Canonical ordering for cleaner storage
      const swap = localDev.id > remoteDev.id;
      const aDevId = swap ? remoteDev.id : localDev.id;
      const bDevId = swap ? localDev.id : remoteDev.id;
      const aIfId = swap ? (bIf?.id ?? null) : (aIf?.id ?? null);
      const bIfId = swap ? (aIf?.id ?? null) : (bIf?.id ?? null);

      const key = computeLinkKey({ deviceId: aDevId, ifId: aIfId }, { deviceId: bDevId, ifId: bIfId });
      const speedBps = Number(aIf?.speed_bps || bIf?.speed_bps || 0) || null;
      const existing = await models.NetworkLink.findOne({ where: { link_key: key } });

      if (!existing) {
        const cls = classifyLinkClass(speedBps, false);
        await models.NetworkLink.create({
          link_key: key,
          a_device_id: aDevId,
          b_device_id: bDevId,
          a_interface_id: aIfId,
          b_interface_id: bIfId,
          link_class: cls,
          speed_bps: speedBps,
          is_redundant: false,
          status: 'up',
          source: n.source === 'cdp' ? 'cdp' : 'lldp',
          first_seen_at: now,
          last_seen_at: now,
          updated_at: now,
        });
        created += 1;
        await recordEventLog({
          models,
          redis,
          env,
          deviceId: localDev.id,
          sourceType: 'topology',
          severity: 'info',
          eventClass: 'topology',
          hostname: localDev.name,
          appName: 'topology-discovery',
          message: `Discovered ${String(n.source || 'lldp').toUpperCase()} link ${localDev.name} <-> ${remoteDev.name}`,
          rawPayload: { action: 'link_added', link_key: key, source: n.source, a_device_id: aDevId, b_device_id: bDevId },
          dataSource: 'snmp',
          occurredAt: now,
        }).catch(() => {});
      } else if (existing.source !== 'manual') {
        const prevStatus = existing.status;
        await existing.update({
          status: 'up',
          speed_bps: speedBps ?? existing.speed_bps,
          source: n.source === 'cdp' ? 'cdp' : existing.source,
          last_seen_at: now,
          updated_at: now,
        });
        updated += 1;
        if (prevStatus === 'down') {
          await recordEventLog({
            models,
            redis,
            env,
            deviceId: localDev.id,
            sourceType: 'topology',
            severity: 'info',
            eventClass: 'topology',
            hostname: localDev.name,
            appName: 'topology-discovery',
            message: `Topology link restored ${localDev.name} <-> ${remoteDev.name} (${String(n.source).toUpperCase()})`,
            rawPayload: { action: 'link_up', link_id: existing.id, link_key: key },
            dataSource: 'snmp',
            occurredAt: now,
          }).catch(() => {});
        }
      }
    }
  }

  // Age stale discovered links not seen for 3 cycles (`last_seen_at < cutoff`) -> `status = 'down'`
  const cutoff = new Date(now.getTime() - staleAfterSec * 1000);
  const staleLinks = await models.NetworkLink.findAll({
    where: {
      source: { [Op.in]: ['lldp', 'cdp', 'snmp'] },
      status: { [Op.ne]: 'down' },
      last_seen_at: { [Op.lt]: cutoff },
    },
  });
  let agedDown = 0;
  for (const lk of staleLinks) {
    await lk.update({ status: 'down', updated_at: now });
    agedDown += 1;
    await recordEventLog({
      models,
      redis,
      env,
      deviceId: lk.a_device_id,
      sourceType: 'topology',
      severity: 'warning',
      eventClass: 'topology',
      appName: 'topology-discovery',
      message: `Topology link #${lk.id} (${formatDeviceCode(lk.a_device_id)} <-> ${formatDeviceCode(lk.b_device_id)}) marked DOWN after 3 missed discovery cycles`,
      rawPayload: { action: 'link_down_stale', link_id: lk.id, last_seen_at: lk.last_seen_at },
      dataSource: 'snmp',
      occurredAt: now,
    }).catch(() => {});
  }

  if (created > 0 || agedDown > 0) {
    await publishTopologyUpdate(redis, env, { created, updated, agedDown });
  }

  return { created, updated, agedDown, unknownNeighbors };
}

/**
 * Run a full LLDP/CDP discovery pass across eligible SNMPv3 devices (`lldp==='ok' || cdp==='ok'`).
 */
async function runTopologyDiscovery(ctx) {
  const { models, redis, env, sessionFactory, onUnknownNeighbor } = ctx;
  const now = ctx.now || new Date();
  const instanceId = ctx.instanceId || 'worker';

  const settingRows = await models.SystemSetting.findAll({
    where: { setting_key: ['discovery.protocols', 'discovery.interval_sec'] },
    raw: true,
  });
  const sMap = Object.fromEntries(settingRows.map((r) => [r.setting_key, r.value]));
  const protocols = sMap['discovery.protocols'] || { lldp: true, cdp: true, snmpv3: true };
  const intervalSec = Math.max(30, Number(sMap['discovery.interval_sec']) || 60);

  if (protocols.snmpv3 === false || (protocols.lldp === false && protocols.cdp === false)) {
    return { skipped: true, reason: 'discovery_protocols_disabled' };
  }

  const devices = await models.Device.findAll({
    where: { is_monitored: true, snmp_enabled: true },
    include: [
      { model: models.DeviceState, as: 'state', required: false },
      { model: models.CredentialProfile, as: 'credentialProfile', required: true },
    ],
  });

  const discoveries = [];
  let walked = 0;
  for (const dev of devices) {
    const plain = dev.get({ plain: true });
    const caps = plain.state?.capabilities || {};
    const wantLldp = protocols.lldp !== false && (caps.lldp === 'ok' || ctx.forceWalkAll);
    const wantCdp = protocols.cdp !== false && (caps.cdp === 'ok' || ctx.forceWalkAll);
    if (!wantLldp && !wantCdp) continue;
    try {
      const cred = decryptCredentialProfile(plain.credentialProfile, env);
      const neighbors = await walkLldpCdpNeighbors(plain, cred, {
        protocols: { lldp: wantLldp, cdp: wantCdp },
        timeoutMs: ctx.timeoutMs ?? env.SNMP_TIMEOUT_MS ?? 3000,
        retries: ctx.retries ?? 1,
        sessionFactory,
      });
      discoveries.push({ localDevice: plain, neighbors });
      walked += 1;
    } catch (_err) {
      // Device transiently unreachable; stale-link aging handles 3 missed cycles honestly
    }
  }

  const res = await reconcileDiscoveredLinks({
    models,
    redis,
    env,
    discoveries,
    staleAfterSec: ctx.staleAfterSec ?? intervalSec * 3,
    now,
    onUnknownNeighbor,
  });

  await recordCollectorHeartbeat({
    models,
    collectorType: 'topology',
    instanceId,
    status: 'running',
    lastDataAt: now,
    config: { protocols, interval_sec: intervalSec },
    stats: { walked, ...res },
  }).catch(() => {});

  return { walked, ...res, as_of: now.toISOString() };
}

/**
 * Create a manual topology link (`source='manual'`, Admin-only, audited + topology EventLog, TP-16).
 */
async function createManualLink({ models, redis, env, data, actor }) {
  const [devA, devB] = await Promise.all([
    models.Device.findByPk(data.a_device_id, { attributes: ['id', 'name'], raw: true }),
    models.Device.findByPk(data.b_device_id, { attributes: ['id', 'name'], raw: true }),
  ]);
  if (!devA || !devB) {
    throw Object.assign(new Error('One or both referenced devices do not exist'), { status: 404, code: 'NOT_FOUND' });
  }
  const key = computeLinkKey(
    { deviceId: data.a_device_id, ifId: data.a_interface_id },
    { deviceId: data.b_device_id, ifId: data.b_interface_id }
  );
  const existing = await models.NetworkLink.findOne({ where: { link_key: key }, raw: true });
  if (existing) {
    throw Object.assign(new Error('A link between those endpoints already exists'), { status: 409, code: 'CONFLICT' });
  }
  const now = new Date();
  const row = await models.NetworkLink.create({
    link_key: key,
    a_device_id: data.a_device_id,
    b_device_id: data.b_device_id,
    a_interface_id: data.a_interface_id ?? null,
    b_interface_id: data.b_interface_id ?? null,
    link_class: data.is_redundant ? 'redundant' : data.link_class,
    speed_bps: data.speed_bps ?? null,
    is_redundant: Boolean(data.is_redundant || data.link_class === 'redundant'),
    vlan: data.vlan ?? null,
    status: data.status || 'up',
    source: 'manual',
    first_seen_at: now,
    last_seen_at: now,
    created_by: actor.user_id ?? null,
    updated_at: now,
  });

  await writeAudit(models, {
    userId: actor.user_id,
    actorLabel: actor.actor_label,
    action: 'topology.link.create',
    entityType: 'network_link',
    entityId: String(row.id),
    after: { a_device_id: row.a_device_id, b_device_id: row.b_device_id, link_class: row.link_class, source: 'manual' },
    ip: actor.ip,
    requestId: actor.request_id,
  });
  await recordEventLog({
    models,
    redis,
    env,
    deviceId: devA.id,
    sourceType: 'topology',
    severity: 'info',
    eventClass: 'topology',
    appName: 'noc-api',
    message: `Manual link created by ${actor.actor_label}: ${devA.name} <-> ${devB.name}`,
    rawPayload: { link_id: row.id, source: 'manual', link_class: row.link_class },
    dataSource: 'manual',
    occurredAt: now,
  }).catch(() => {});
  await publishTopologyUpdate(redis, env, { created: 1, manual: true });
  return row.get({ plain: true });
}

/**
 * Delete a topology link (Admin-only, audited + topology EventLog, TP-16).
 */
async function deleteLink({ models, redis, env, id, actor }) {
  const row = await models.NetworkLink.findByPk(id);
  if (!row) throw Object.assign(new Error('Topology link not found'), { status: 404, code: 'NOT_FOUND' });
  const snap = row.get({ plain: true });
  await row.destroy();
  await writeAudit(models, {
    userId: actor.user_id,
    actorLabel: actor.actor_label,
    action: 'topology.link.delete',
    entityType: 'network_link',
    entityId: String(id),
    before: { a_device_id: snap.a_device_id, b_device_id: snap.b_device_id, source: snap.source },
    ip: actor.ip,
    requestId: actor.request_id,
  });
  await recordEventLog({
    models,
    redis,
    env,
    deviceId: snap.a_device_id,
    sourceType: 'topology',
    severity: 'info',
    eventClass: 'topology',
    appName: 'noc-api',
    message: `Topology link #${id} (${formatDeviceCode(snap.a_device_id)} <-> ${formatDeviceCode(snap.b_device_id)}) removed by ${actor.actor_label}`,
    rawPayload: { link_id: id, source: snap.source },
    dataSource: 'manual',
  }).catch(() => {});
  await publishTopologyUpdate(redis, env, { deleted: id });
  return { deleted: true, id: Number(id) };
}

/**
 * Persist topology canvas coordinates into `Devices.topology_meta` (Admin-only, TP-16).
 */
async function updateNodePositions({ models, env, positions, actor }) {
  let saved = 0;
  for (const p of positions) {
    const dev = await models.Device.findByPk(p.device_id);
    if (!dev) continue;
    const prevMeta = dev.topology_meta && typeof dev.topology_meta === 'object' ? dev.topology_meta : {};
    await dev.update({ topology_meta: { ...prevMeta, x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 } });
    saved += 1;
  }
  await writeAudit(models, {
    userId: actor.user_id,
    actorLabel: actor.actor_label,
    action: 'topology.positions.save',
    entityType: 'topology',
    after: { count: saved, mode: env.DATA_MODE },
    ip: actor.ip,
    requestId: actor.request_id,
  });
  return { saved };
}

/**
 * Full `GET /api/v1/topology` payload covering `TP-01..TP-14` (`DESIGN §6.2`).
 */
async function getTopologyMap({ sequelize, models, env, now: explicitNow }) {
  const now = await resolveQueryNow({ models, env, now: explicitNow });
  const lossSinceIso = new Date(now.getTime() - 5 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 23);
  const [groups, devRows, linkRows, latestIfRows, topoCollector, lossRows, subnets] = await Promise.all([
    models.DeviceGroup.findAll({ order: [['sort_order', 'ASC'], ['id', 'ASC']], raw: true }),
    sequelize.query(
      `SELECT d.id, d.name, d.hostname, d.ip_address, d.device_type, d.device_subtype, d.vendor, d.model,
              d.location, d.group_id, d.subnet_id, d.is_key_device, d.is_monitored, d.topology_meta,
              ds.status, ds.last_rtt_ms, ds.last_jitter_ms, ds.last_loss_pct, ds.cpu_pct, ds.mem_pct,
              ds.uptime_seconds, ds.error_code, ds.capabilities, ds.last_check_at
       FROM Devices d
       LEFT JOIN DeviceStates ds ON ds.device_id = d.id
       ORDER BY d.id ASC`,
      { type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT nl.*,
              ia.if_name AS a_if_name, ia.speed_bps AS a_if_speed,
              ib.if_name AS b_if_name, ib.speed_bps AS b_if_speed
       FROM NetworkLinks nl
       LEFT JOIN DeviceInterfaces ia ON ia.id = nl.a_interface_id
       LEFT JOIN DeviceInterfaces ib ON ib.id = nl.b_interface_id
       ORDER BY nl.id ASC`,
      { type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT im.interface_id, im.in_bps, im.out_bps, im.collected_at
       FROM InterfaceMetrics im
       INNER JOIN (
         SELECT interface_id, MAX(collected_at) AS max_ts
         FROM InterfaceMetrics
         GROUP BY interface_id
       ) latest ON latest.interface_id = im.interface_id AND latest.max_ts = im.collected_at`,
      { type: QueryTypes.SELECT }
    ),
    models.CollectorSource.findOne({
      where: { collector_type: 'topology' },
      order: [['last_data_at', 'DESC']],
      raw: true,
    }),
    sequelize.query(
      `SELECT SUM(probes_sent) AS sent, SUM(probes_lost) AS lost
       FROM MonitoringChecks
       WHERE check_type = 'icmp' AND status = 'up'
         AND collected_at >= ?`,
      { replacements: [lossSinceIso], type: QueryTypes.SELECT }
    ),
    models.MonitoredSubnet.findAll({ attributes: ['id', 'cidr', 'label', 'is_enabled'], raw: true }),
  ]);

  const ifRateMap = new Map();
  for (const r of /** @type {any[]} */ (latestIfRows)) {
    ifRateMap.set(Number(r.interface_id), {
      in_bps: Number(r.in_bps || 0),
      out_bps: Number(r.out_bps || 0),
      max_bps: Math.max(Number(r.in_bps || 0), Number(r.out_bps || 0)),
    });
  }

  const counts = { total: 0, up: 0, warning: 0, down: 0, unknown: 0 };
  let hasBgp = false;
  let hasOspf = false;
  const nodeById = new Map();

  const nodes = /** @type {any[]} */ (devRows).map((d) => {
    const status = d.status || 'unknown';
    counts.total += 1;
    if (status === 'up') counts.up += 1;
    else if (status === 'warning') counts.warning += 1;
    else if (status === 'down') counts.down += 1;
    else counts.unknown += 1;

    const caps = typeof d.capabilities === 'string' ? JSON.parse(d.capabilities) : d.capabilities || null;
    if (caps?.bgp === 'ok') hasBgp = true;
    if (caps?.ospf === 'ok') hasOspf = true;
    const tmeta = typeof d.topology_meta === 'string' ? JSON.parse(d.topology_meta) : d.topology_meta || null;

    const node = {
      id: Number(d.id),
      code: formatDeviceCode(d.id),
      name: d.name,
      label: tmeta?.label || d.name,
      sublabel: tmeta?.sublabel || null,
      hostname: d.hostname ?? null,
      ip_address: d.ip_address,
      device_type: d.device_type,
      device_subtype: d.device_subtype ?? null,
      vendor: d.vendor ?? null,
      model: d.model ?? null,
      location: d.location ?? null,
      group_id: d.group_id ? Number(d.group_id) : null,
      subnet_id: d.subnet_id ? Number(d.subnet_id) : null,
      is_key_device: Boolean(d.is_key_device),
      status,
      rtt_ms: d.last_rtt_ms !== null ? Number(d.last_rtt_ms) : null,
      jitter_ms: d.last_jitter_ms !== null ? Number(d.last_jitter_ms) : null,
      loss_pct: d.last_loss_pct !== null ? Number(d.last_loss_pct) : null,
      cpu_pct: d.cpu_pct !== null ? Number(d.cpu_pct) : null,
      mem_pct: d.mem_pct !== null ? Number(d.mem_pct) : null,
      uptime_seconds: d.uptime_seconds !== null ? Number(d.uptime_seconds) : null,
      error_code: d.error_code ?? null,
      clients_count: typeof tmeta?.clients === 'number' ? tmeta.clients : null,
      position:
        typeof tmeta?.x === 'number' && typeof tmeta?.y === 'number' ? { x: tmeta.x, y: tmeta.y } : null,
      capabilities: caps,
    };
    nodeById.set(node.id, node);
    return node;
  });

  let activeLinks = 0;
  const linkSources = new Set();
  const upLinksByDevice = new Map();
  const throughputByGroup = new Map();

  const links = /** @type {any[]} */ (linkRows).map((l) => {
    if (l.status === 'up') {
      activeLinks += 1;
      upLinksByDevice.set(Number(l.a_device_id), (upLinksByDevice.get(Number(l.a_device_id)) || 0) + 1);
      upLinksByDevice.set(Number(l.b_device_id), (upLinksByDevice.get(Number(l.b_device_id)) || 0) + 1);
    }
    if (l.source === 'lldp' || l.source === 'cdp') linkSources.add(l.source.toUpperCase());

    const speedBps = l.speed_bps !== null ? Number(l.speed_bps) : l.a_if_speed ? Number(l.a_if_speed) : null;
    const rate =
      (l.a_interface_id && ifRateMap.get(Number(l.a_interface_id))) ||
      (l.b_interface_id && ifRateMap.get(Number(l.b_interface_id))) ||
      null;
    const throughputBps = rate ? rate.max_bps : null;
    const utilPct =
      throughputBps !== null && speedBps && speedBps > 0
        ? Number(Math.min(100, (throughputBps / speedBps) * 100).toFixed(2))
        : null;

    const devA = nodeById.get(Number(l.a_device_id));
    const devB = nodeById.get(Number(l.b_device_id));
    if (throughputBps !== null && devA?.group_id) {
      throughputByGroup.set(devA.group_id, (throughputByGroup.get(devA.group_id) || 0) + throughputBps);
    }

    return {
      id: Number(l.id),
      link_key: l.link_key,
      a_device_id: Number(l.a_device_id),
      b_device_id: Number(l.b_device_id),
      a_interface_id: l.a_interface_id ? Number(l.a_interface_id) : null,
      b_interface_id: l.b_interface_id ? Number(l.b_interface_id) : null,
      a_if_name: l.a_if_name ?? null,
      b_if_name: l.b_if_name ?? null,
      link_class: l.link_class,
      speed_bps: speedBps,
      throughput_bps: throughputBps,
      utilization_pct: utilPct,
      rtt_ms: devB?.rtt_ms ?? devA?.rtt_ms ?? null,
      is_redundant: Boolean(l.is_redundant),
      vlan: l.vlan ?? null,
      status: l.status,
      source: l.source,
      first_seen_at: l.first_seen_at ? new Date(l.first_seen_at).toISOString() : null,
      last_seen_at: l.last_seen_at ? new Date(l.last_seen_at).toISOString() : null,
    };
  });

  const groupSummaries = groups.map((g) => {
    const meta = typeof g.meta === 'string' ? JSON.parse(g.meta) : g.meta || null;
    const members = nodes.filter((n) => n.group_id === Number(g.id));
    const downCnt = members.filter((n) => n.status === 'down').length;
    const warnCnt = members.filter((n) => n.status === 'warning').length;
    const badCnt = downCnt + warnCnt;
    let badge = null;
    if (badCnt > 0) {
      badge = meta?.down_badge_label || `${badCnt} Degraded`;
    }
    return {
      id: Number(g.id),
      name: g.name,
      kind: g.kind,
      label: g.label,
      sort_order: Number(g.sort_order),
      meta,
      node_count: members.length,
      down_count: downCnt,
      warning_count: warnCnt,
      badge,
      throughput_bps: throughputByGroup.has(Number(g.id)) ? throughputByGroup.get(Number(g.id)) : null,
    };
  });

  const isolatedFaults = nodes.filter((n) => n.status === 'down' && (upLinksByDevice.get(n.id) || 0) === 0).length;
  const routing = hasBgp && hasOspf ? 'BGP/OSPF' : hasBgp ? 'BGP' : hasOspf ? 'OSPF' : 'NO ROUTING DATA';

  const lr = /** @type {any[]} */ (lossRows)[0];
  let packetLossPct = null;
  if (Number(lr?.sent || 0) > 0) {
    packetLossPct = Number(((Number(lr.lost || 0) / Number(lr.sent)) * 100).toFixed(3));
  }

  const lastDiscAt = topoCollector?.last_data_at ? new Date(topoCollector.last_data_at) : null;
  const lastDiscAgeSec = lastDiscAt ? Math.max(0, Math.round((now.getTime() - lastDiscAt.getTime()) / 1000)) : null;
  const discProto = linkSources.size > 0 ? Array.from(linkSources).sort().join('/') : lastDiscAt ? 'CDP/LLDP' : null;
  const { evaluateCollectorFreshness } = require('../utils/metrics');
  const topoColState = topoCollector
    ? evaluateCollectorFreshness([topoCollector], { nowMs: now.getTime(), mode: env.DATA_MODE })
    : 'not_configured';
  const topoFreshness =
    topoColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : nodes.length === 0
        ? 'no_data'
        : links.length === 0 && !lastDiscAt
          ? 'not_configured'
          : 'fresh';

  return {
    meta: {
      data_mode: env.DATA_MODE,
      as_of: now.toISOString(),
      freshness: topoFreshness,
      source: 'mysql',
    },
    groups: groupSummaries,
    subnets: subnets.map((s) => ({ id: Number(s.id), cidr: s.cidr, label: s.label, is_enabled: Boolean(s.is_enabled) })),
    nodes,
    links,
    matrix: {
      routing,
      counts,
    },
    bar: {
      nodes_total: counts.total,
      active_links: activeLinks,
      total_links: links.length,
      packet_loss_pct: packetLossPct,
      faults: counts.down,
      isolated_faults: isolatedFaults,
      last_discovery_at: lastDiscAt ? lastDiscAt.toISOString() : null,
      last_discovery_age_sec: lastDiscAgeSec,
      discovery_protocol: discProto,
      collector_state: topoColState,
    },
  };
}

module.exports = {
  LINK_CLASSES,
  LINK_STATUSES,
  createManualLinkSchema,
  positionSchema,
  batchPositionsSchema,
  computeLinkKey,
  classifyLinkClass,
  parseCdpIpv4,
  parseLldpManAddrSuffix,
  walkLldpCdpNeighbors,
  reconcileDiscoveredLinks,
  runTopologyDiscovery,
  createManualLink,
  deleteLink,
  updateNodePositions,
  getTopologyMap,
};
