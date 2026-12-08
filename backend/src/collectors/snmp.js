'use strict';
// @ts-check

const snmp = require('net-snmp');
const { modeKey } = require('../config/redis');
const { parseKeyring, decrypt } = require('../utils/crypto');
const { rateBps, ratePps } = require('../utils/metrics');
const { jobIds, timeBucket, jitteredBackoff } = require('../queue/queues');

const TWO32 = 2n ** 32n;
const MAX_WALK_ROWS = 500;
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_RETRIES = 1;

/**
 * Verified RFC / enterprise SNMP OIDs (SKILL P-05, P-30; R-DATA-12).
 * Vendor OIDs are only read when capability-probed as `ok`.
 */
const OIDS = Object.freeze({
  // SNMPv2-MIB system
  sysDescr: '1.3.6.1.2.1.1.1.0',
  sysObjectID: '1.3.6.1.2.1.1.2.0',
  sysUpTime: '1.3.6.1.2.1.1.3.0',
  sysName: '1.3.6.1.2.1.1.5.0',
  sysLocation: '1.3.6.1.2.1.1.6.0',
  sysServices: '1.3.6.1.2.1.1.7.0',

  // ENTITY-MIB
  entPhysicalSoftwareRev: '1.3.6.1.2.1.47.1.1.1.1.10',
  entPhysicalSerialNum: '1.3.6.1.2.1.47.1.1.1.1.11',
  entPhysicalMfgName: '1.3.6.1.2.1.47.1.1.1.1.12',
  entPhysicalModelName: '1.3.6.1.2.1.47.1.1.1.1.13',

  // IF-MIB ifTable
  ifDescr: '1.3.6.1.2.1.2.2.1.2',
  ifType: '1.3.6.1.2.1.2.2.1.3',
  ifSpeed: '1.3.6.1.2.1.2.2.1.5',
  ifPhysAddress: '1.3.6.1.2.1.2.2.1.6',
  ifAdminStatus: '1.3.6.1.2.1.2.2.1.7',
  ifOperStatus: '1.3.6.1.2.1.2.2.1.8',
  ifInOctets: '1.3.6.1.2.1.2.2.1.10',
  ifInUcastPkts: '1.3.6.1.2.1.2.2.1.11',
  ifInDiscards: '1.3.6.1.2.1.2.2.1.13',
  ifInErrors: '1.3.6.1.2.1.2.2.1.14',
  ifOutOctets: '1.3.6.1.2.1.2.2.1.16',
  ifOutUcastPkts: '1.3.6.1.2.1.2.2.1.17',
  ifOutDiscards: '1.3.6.1.2.1.2.2.1.19',
  ifOutErrors: '1.3.6.1.2.1.2.2.1.20',

  // IF-MIB ifXTable (64-bit high-capacity counters)
  ifName: '1.3.6.1.2.1.31.1.1.1.1',
  ifHCInOctets: '1.3.6.1.2.1.31.1.1.1.6',
  ifHCInUcastPkts: '1.3.6.1.2.1.31.1.1.1.7',
  ifHCOutOctets: '1.3.6.1.2.1.31.1.1.1.10',
  ifHCOutUcastPkts: '1.3.6.1.2.1.31.1.1.1.11',
  ifHighSpeed: '1.3.6.1.2.1.31.1.1.1.15',
  ifAlias: '1.3.6.1.2.1.31.1.1.1.18',

  // HOST-RESOURCES-MIB
  hrProcessorLoad: '1.3.6.1.2.1.25.3.3.1.2',
  hrStorageType: '1.3.6.1.2.1.25.2.3.1.2',
  hrStorageDescr: '1.3.6.1.2.1.25.2.3.1.3',
  hrStorageAllocationUnits: '1.3.6.1.2.1.25.2.3.1.4',
  hrStorageSize: '1.3.6.1.2.1.25.2.3.1.5',
  hrStorageUsed: '1.3.6.1.2.1.25.2.3.1.6',
  hrStorageRamType: '1.3.6.1.2.1.25.2.1.2',

  // TCP-MIB
  tcpOutSegs: '1.3.6.1.2.1.6.11.0',
  tcpRetransSegs: '1.3.6.1.2.1.6.12.0',

  // BGP4-MIB & OSPF-MIB
  bgpPeerState: '1.3.6.1.2.1.15.3.1.2', // 6 = established
  ospfNbrState: '1.3.6.1.2.1.14.10.1.6', // 8 = full

  // LLDP-MIB & CISCO-CDP-MIB
  lldpLocChassisId: '1.0.8802.1.1.2.1.3.2.0',
  lldpLocSysName: '1.0.8802.1.1.2.1.3.3.0',
  lldpLocPortId: '1.0.8802.1.1.2.1.3.7.1.3',
  lldpRemChassisId: '1.0.8802.1.1.2.1.4.1.1.5',
  lldpRemPortId: '1.0.8802.1.1.2.1.4.1.1.7',
  lldpRemPortDesc: '1.0.8802.1.1.2.1.4.1.1.8',
  lldpRemSysName: '1.0.8802.1.1.2.1.4.1.1.9',
  lldpRemManAddrIfSubtype: '1.0.8802.1.1.2.1.4.2.1.3',
  cdpCacheAddress: '1.3.6.1.4.1.9.9.23.1.2.1.1.4',
  cdpCacheDeviceId: '1.3.6.1.4.1.9.9.23.1.2.1.1.6',
  cdpCacheDevicePort: '1.3.6.1.4.1.9.9.23.1.2.1.1.7',
  cdpCachePlatform: '1.3.6.1.4.1.9.9.23.1.2.1.1.8',
});

const VENDOR_ENTERPRISE_MAP = Object.freeze([
  { prefix: '1.3.6.1.4.1.9', vendor: 'Cisco', cpuOid: '1.3.6.1.4.1.9.9.109.1.1.1.1.7' },
  { prefix: '1.3.6.1.4.1.2636', vendor: 'Juniper', cpuOid: '1.3.6.1.4.1.2636.3.1.13.1.8' },
  { prefix: '1.3.6.1.4.1.12356', vendor: 'Fortinet', cpuOid: '1.3.6.1.4.1.12356.101.4.1.3.0' },
  { prefix: '1.3.6.1.4.1.30065', vendor: 'Arista', cpuOid: null },
  { prefix: '1.3.6.1.4.1.14988', vendor: 'MikroTik', cpuOid: null },
  { prefix: '1.3.6.1.4.1.25461', vendor: 'Palo Alto', cpuOid: null },
  { prefix: '1.3.6.1.4.1.41112', vendor: 'Ubiquiti', cpuOid: null },
  { prefix: '1.3.6.1.4.1.14823', vendor: 'Aruba', cpuOid: null },
  { prefix: '1.3.6.1.4.1.2011', vendor: 'Huawei', cpuOid: null },
  { prefix: '1.3.6.1.4.1.11', vendor: 'HPE', cpuOid: null },
  { prefix: '1.3.6.1.4.1.674', vendor: 'Dell', cpuOid: null },
  { prefix: '1.3.6.1.4.1.8072', vendor: 'Net-SNMP', cpuOid: null },
]);

const UPLINK_HINT_RE = /(?:hundredgige|fortygige|twentyfivegige|tengige|^hu|^fo|^te|^et-|^xe-|^eth.*uplink|uplink|trunk|wan|transit|peer)/i;

const snmpMetrics = {
  pollsTotal: 0,
  pollsOk: 0,
  pollsError: 0,
  probesTotal: 0,
  interfacesDiscovered: 0,
  counterSamplesWritten: 0,
  counterSamplesDropped: 0,
  deviceMetricsWritten: 0,
  sessionsOpened: 0,
  sessionsClosed: 0,
  lastDurationMs: 0,
};

function getSnmpStats() {
  return { ...snmpMetrics };
}

/**
 * Convert a net-snmp varbind value (including Counter64 Buffer) safely into BigInt.
 * @param {unknown} v
 * @returns {bigint | null}
 */
function toBigInt(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v;
  if (Buffer.isBuffer(v)) {
    if (v.length === 0) return 0n;
    return BigInt(`0x${v.toString('hex')}`);
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0) return null;
    return BigInt(Math.trunc(v));
  }
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    return BigInt(v.trim());
  }
  return null;
}

/**
 * Convert an SNMP varbind octet string or value to a trimmed UTF-8 string.
 * @param {unknown} v
 * @returns {string}
 */
function vbString(v) {
  if (v === null || v === undefined) return '';
  if (Buffer.isBuffer(v)) return v.toString('utf8').replace(/\0/g, '').trim();
  return String(v).replace(/\0/g, '').trim();
}

/**
 * Format a 6-byte MAC Buffer (or hex string) into `AA:BB:CC:DD:EE:FF`, or null.
 * @param {unknown} v
 * @returns {string | null}
 */
function formatMacAddress(v) {
  if (!v) return null;
  if (Buffer.isBuffer(v)) {
    if (v.length !== 6) return null;
    if (v.every((b) => b === 0)) return null;
    return Array.from(v)
      .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
      .join(':');
  }
  if (typeof v === 'string') {
    const clean = v.trim();
    if (/^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(clean)) {
      return clean.replace(/-/g, ':').toUpperCase();
    }
  }
  return null;
}

/**
 * Map RFC 2863 ifAdminStatus / ifOperStatus numeric code to schema ENUM.
 * @param {unknown} code
 * @returns {'up' | 'down' | 'testing' | 'unknown'}
 */
function mapIfStatus(code) {
  const n = Number(code);
  if (n === 1) return 'up';
  if (n === 2 || n === 5 || n === 6 || n === 7) return 'down';
  if (n === 3) return 'testing';
  return 'unknown';
}

/**
 * Determine if a net-snmp varbind represents an unsupported OID (not a transport error).
 * @param {any} vb
 * @returns {boolean}
 */
function isVarbindUnsupported(vb) {
  if (!vb) return true;
  if (
    vb.type === snmp.ObjectType.NoSuchObject ||
    vb.type === snmp.ObjectType.NoSuchInstance ||
    vb.type === snmp.ObjectType.EndOfMibView
  ) {
    return true;
  }
  return snmp.isVarbindError(vb);
}

/**
 * Infer vendor label conservatively from `sysObjectID` or `sysDescr`.
 * @param {string | null} sysObjectId
 * @param {string | null} sysDescr
 * @returns {{ vendor: string | null, cpuOid: string | null }}
 */
function inferVendorFromIdentity(sysObjectId, sysDescr) {
  const oid = String(sysObjectId || '').replace(/^\./, '');
  if (oid) {
    for (const entry of VENDOR_ENTERPRISE_MAP) {
      if (oid === entry.prefix || oid.startsWith(`${entry.prefix}.`)) {
        return { vendor: entry.vendor, cpuOid: entry.cpuOid };
      }
    }
  }
  const d = String(sysDescr || '').toLowerCase();
  if (d.includes('cisco')) return { vendor: 'Cisco', cpuOid: VENDOR_ENTERPRISE_MAP[0].cpuOid };
  if (d.includes('juniper') || d.includes('junos')) return { vendor: 'Juniper', cpuOid: VENDOR_ENTERPRISE_MAP[1].cpuOid };
  if (d.includes('fortigate') || d.includes('fortinet')) return { vendor: 'Fortinet', cpuOid: VENDOR_ENTERPRISE_MAP[2].cpuOid };
  if (d.includes('arista') || d.includes('eos')) return { vendor: 'Arista', cpuOid: null };
  if (d.includes('mikrotik') || d.includes('routeros')) return { vendor: 'MikroTik', cpuOid: null };
  if (d.includes('palo alto') || d.includes('pan-os')) return { vendor: 'Palo Alto', cpuOid: null };
  if (d.includes('ubiquiti') || d.includes('unifi')) return { vendor: 'Ubiquiti', cpuOid: null };
  if (d.includes('aruba')) return { vendor: 'Aruba', cpuOid: null };
  if (d.includes('linux')) return { vendor: 'Linux', cpuOid: null };
  return { vendor: null, cpuOid: null };
}

/**
 * Conservatively infer `device_type` from SNMP identity & capabilities (used by T-121).
 * Defaults to `'server'` with an explanatory note when ambiguous.
 * @param {{ sysDescr?: string | null, sysObjectId?: string | null, sysServices?: number | null, capabilities?: Record<string, any> | null }} info
 * @returns {{ device_type: 'router'|'switch'|'firewall'|'access_point'|'server', note: string | null }}
 */
function inferDeviceTypeFromIdentity(info) {
  const d = String(info?.sysDescr || '').toLowerCase();
  const oid = String(info?.sysObjectId || '');
  const svc = Number.isFinite(Number(info?.sysServices)) ? Number(info.sysServices) : 0;
  const caps = info?.capabilities || {};

  if (/(?:fortigate|palo alto|pan-os|cisco asa|firepower|pfsense|opnsense|checkpoint|firewall|srx\d)/i.test(d)) {
    return { device_type: 'firewall', note: null };
  }
  if (/(?:unifi.*ap|uap-|aironet|catalyst.*91\d\d|aruba.*ap|access point|ruckus|wireless ap)/i.test(d)) {
    return { device_type: 'access_point', note: null };
  }
  if (/(?:ios-xr|ios xr|asr\s*\d|isr\s*\d|csr1000|mx\d{3}|routeros|ccr\d|edge\s*router|core\s*router)/i.test(d) || caps.bgp === 'ok') {
    return { device_type: 'router', note: null };
  }
  if (/(?:nexus|catalyst|arista eos|dcs-|ex\d{4}|qfx\d|procurve|powerconnect|crs\d|switch)/i.test(d)) {
    return { device_type: 'switch', note: null };
  }
  // sysServices RFC 1213 bitmask: bit 2 (value 2) = L2 bridge, bit 3 (value 4) = L3 IP forwarding, bit 7 (value 64) = application
  const hasL2 = (svc & 2) !== 0;
  const hasL3 = (svc & 4) !== 0;
  const hasApp = (svc & 64) !== 0;
  if (hasL3 && !hasApp && !oid.startsWith('1.3.6.1.4.1.8072')) {
    return { device_type: 'router', note: 'Inferred router from SNMP sysServices L3 bit.' };
  }
  if (hasL2 && !hasApp && !oid.startsWith('1.3.6.1.4.1.8072')) {
    return { device_type: 'switch', note: 'Inferred switch from SNMP sysServices L2 bit.' };
  }
  return {
    device_type: 'server',
    note: d
      ? 'Defaulted device_type to server (ambiguous SNMP sysDescr; review in Devices).'
      : 'Defaulted device_type to server (SNMP identity unavailable; ICMP-only auto-registration).',
  };
}

/**
 * Decrypt a stored SNMPv3 `CredentialProfile` row into runtime keys (R-SEC-09, R-SEC-17, SKILL P-15).
 * Never caches plaintext beyond the active poll call and never logs keys.
 * @param {any} profile
 * @param {{ APP_ENCRYPTION_KEY: string }} env
 */
function decryptCredentialProfile(profile, env) {
  if (!profile) return null;
  if (profile.type && profile.type !== 'snmpv3') {
    throw new Error('Only SNMPv3 credential profiles are permitted (R-SEC-09)');
  }
  if (profile.security_level !== 'authPriv' && profile.security_level !== 'authNoPriv') {
    throw new Error('SNMPv3 requires authPriv or authNoPriv (noAuthNoPriv forbidden, R-SEC-09)');
  }
  const authProto = snmp.AuthProtocols[profile.auth_protocol];
  if (!authProto || profile.auth_protocol === 'md5' || profile.auth_protocol === 'none') {
    throw new Error(`Unsupported SNMPv3 auth protocol: ${profile.auth_protocol}`);
  }
  const keyring = parseKeyring(env.APP_ENCRYPTION_KEY);
  const authKey = decrypt(profile.auth_key_enc, keyring);
  let privKey;
  let privProto;
  if (profile.security_level === 'authPriv') {
    if (!profile.priv_protocol || !profile.priv_key_enc) {
      throw new Error('SNMPv3 authPriv requires priv_protocol and encrypted priv_key');
    }
    privProto = snmp.PrivProtocols[profile.priv_protocol];
    if (!privProto || profile.priv_protocol === 'des' || profile.priv_protocol === 'none') {
      throw new Error(`Unsupported SNMPv3 privacy protocol: ${profile.priv_protocol}`);
    }
    privKey = decrypt(profile.priv_key_enc, keyring);
  }
  return {
    username: profile.username,
    security_level: profile.security_level,
    auth_protocol: profile.auth_protocol,
    authProtocol: authProto,
    authKey,
    priv_protocol: profile.priv_protocol || null,
    privProtocol: privProto,
    privKey,
    context_name: profile.context_name || '',
  };
}

/**
 * Open a strict SNMPv3 session (R-SEC-09, SKILL P-05).
 * Callers MUST prefer `withV3Session` so `session.close()` always executes in `finally`.
 * @param {{ ip_address: string, snmp_port?: number }} target
 * @param {ReturnType<typeof decryptCredentialProfile>} cred
 * @param {{ timeoutMs?: number, retries?: number, sessionFactory?: Function }} [opts]
 */
function openV3Session(target, cred, opts = {}) {
  if (!cred) throw new Error('SNMPv3 credentials required');
  if (typeof opts.sessionFactory === 'function') {
    return opts.sessionFactory(target, cred, opts);
  }
  const user = {
    name: cred.username,
    level:
      cred.security_level === 'authPriv'
        ? snmp.SecurityLevel.authPriv
        : snmp.SecurityLevel.authNoPriv,
    authProtocol: cred.authProtocol || snmp.AuthProtocols[cred.auth_protocol],
    authKey: cred.authKey,
    ...(cred.security_level === 'authPriv'
      ? {
          privProtocol: cred.privProtocol || snmp.PrivProtocols[cred.priv_protocol],
          privKey: cred.privKey,
        }
      : {}),
  };
  return snmp.createV3Session(target.ip_address, user, {
    port: Number(target.snmp_port) || 161,
    timeout: Math.max(250, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS),
    retries: Math.max(0, Number.isFinite(Number(opts.retries)) ? Number(opts.retries) : DEFAULT_RETRIES),
    version: snmp.Version3,
    context: cred.context_name || '',
    idBitsSize: 32,
  });
}

/**
 * Execute an async callback with an SNMPv3 session guaranteed to close in `finally` (R-REL-06).
 * @template T
 * @param {{ ip_address: string, snmp_port?: number }} target
 * @param {any} cred
 * @param {(session: any) => Promise<T>} fn
 * @param {{ timeoutMs?: number, retries?: number, sessionFactory?: Function }} [opts]
 * @returns {Promise<T>}
 */
async function withV3Session(target, cred, fn, opts = {}) {
  const session = openV3Session(target, cred, opts);
  snmpMetrics.sessionsOpened += 1;
  let closed = false;
  const closeSafely = () => {
    if (closed) return;
    closed = true;
    snmpMetrics.sessionsClosed += 1;
    try {
      if (session && typeof session.close === 'function') session.close();
    } catch (_err) {
      // Ignore double-close or already-destroyed socket errors
    }
  };
  try {
    return await fn(session);
  } finally {
    closeSafely();
  }
}

/**
 * Execute SNMP GET with hard wrapper timeout.
 * @param {any} session
 * @param {string[]} oids
 * @param {number} [hardTimeoutMs]
 * @returns {Promise<any[]>}
 */
function getAsync(session, oids, hardTimeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error('SNMP GET hard timeout'), { code: 'ETIMEDOUT' }));
    }, hardTimeoutMs);
    timer.unref();
    session.get(oids, (err, varbinds) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(varbinds || []);
    });
  });
}

/**
 * Execute bounded SNMP subtree walk (`maxRows` cap protects memory, R-REL-06).
 * @param {any} session
 * @param {string} baseOid
 * @param {{ maxRepetitions?: number, maxRows?: number, hardTimeoutMs?: number }} [opts]
 * @returns {Promise<any[]>}
 */
function subtreeAsync(session, baseOid, opts = {}) {
  const maxRepetitions = opts.maxRepetitions || 20;
  const maxRows = opts.maxRows || MAX_WALK_ROWS;
  const hardTimeoutMs = opts.hardTimeoutMs || 8000;
  return new Promise((resolve, reject) => {
    /** @type {any[]} */
    const rows = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(`SNMP subtree hard timeout on ${baseOid}`), { code: 'ETIMEDOUT' }));
    }, hardTimeoutMs);
    timer.unref();

    session.subtree(
      baseOid,
      maxRepetitions,
      (varbinds) => {
        if (settled) return;
        for (const vb of varbinds || []) {
          if (rows.length >= maxRows) return;
          if (!isVarbindUnsupported(vb)) rows.push(vb);
        }
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(rows);
      }
    );
  });
}

/**
 * Run an SNMP operation with jittered exponential backoff for transient timeouts (R-REL-02).
 * Auth failures (`UnknownUserName`, `WrongDigest`, `DecryptionError`) fail fast without retry.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ attempts?: number, baseDelayMs?: number }} [opts]
 * @returns {Promise<T>}
 */
async function withSnmpRetry(fn, opts = {}) {
  const attempts = Math.max(1, opts.attempts || 1);
  const baseDelayMs = Math.max(10, opts.baseDelayMs || 150);
  let lastErr;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '').toLowerCase();
      if (
        msg.includes('authorization') ||
        msg.includes('digest') ||
        msg.includes('decryption') ||
        msg.includes('unknown user') ||
        msg.includes('unknown engine') ||
        msg.includes('security')
      ) {
        throw err;
      }
      if (i < attempts) {
        const waitMs = jitteredBackoff(i, baseDelayMs, 2000);
        await new Promise((r) => {
          const t = setTimeout(r, waitMs);
          t.unref();
        });
      }
    }
  }
  throw lastErr;
}

/**
 * Check if `subtreeAsync` returns at least 1 valid row, classifying errors cleanly.
 * @param {any} session
 * @param {string} oid
 * @param {number} hardTimeoutMs
 * @returns {Promise<'ok' | 'unsupported'>}
 */
async function probeSubtreeCap(session, oid, hardTimeoutMs) {
  try {
    const rows = await subtreeAsync(session, oid, { maxRepetitions: 5, maxRows: 2, hardTimeoutMs });
    return rows.length > 0 ? 'ok' : 'unsupported';
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('nosuch') || msg.includes('endofmib') || msg.includes('timeout')) {
      return 'unsupported';
    }
    return 'unsupported';
  }
}

/**
 * Compute integer suffix index of a walked OID relative to `baseOid`.
 * @param {string} oid
 * @param {string} baseOid
 * @returns {string}
 */
function oidSuffix(oid, baseOid) {
  const cleanOid = String(oid || '').replace(/^\./, '');
  const cleanBase = String(baseOid || '').replace(/^\./, '');
  if (cleanOid.startsWith(`${cleanBase}.`)) {
    return cleanOid.slice(cleanBase.length + 1);
  }
  const parts = cleanOid.split('.');
  return parts[parts.length - 1] || '';
}

/**
 * Read minimal device identity over an existing SNMPv3 session (reused by probe & T-121).
 * @param {any} session
 * @param {number} [hardTimeoutMs]
 */
async function readIdentityWithSession(session, hardTimeoutMs = 5000) {
  const vbs = await getAsync(
    session,
    [OIDS.sysDescr, OIDS.sysObjectID, OIDS.sysUpTime, OIDS.sysName, OIDS.sysLocation, OIDS.sysServices],
    hardTimeoutMs
  );
  if (!vbs[0] || isVarbindUnsupported(vbs[0])) {
    throw new Error('SNMP sysDescr unsupported or unavailable');
  }
  const sysDescr = vbString(vbs[0].value);
  const sysObjectId = vbs[1] && !isVarbindUnsupported(vbs[1]) ? vbString(vbs[1].value) : null;
  const sysUpTimeTicks = vbs[2] && !isVarbindUnsupported(vbs[2]) ? Number(vbs[2].value) : null;
  const sysName = vbs[3] && !isVarbindUnsupported(vbs[3]) ? vbString(vbs[3].value) : null;
  const sysLocation = vbs[4] && !isVarbindUnsupported(vbs[4]) ? vbString(vbs[4].value) : null;
  const sysServices = vbs[5] && !isVarbindUnsupported(vbs[5]) ? Number(vbs[5].value) : null;

  const { vendor: inferredVendor, cpuOid } = inferVendorFromIdentity(sysObjectId, sysDescr);

  // Optional ENTITY-MIB chassis metadata (first non-empty value)
  const firstNonEmpty = async (oid) => {
    try {
      const rows = await subtreeAsync(session, oid, { maxRepetitions: 10, maxRows: 10, hardTimeoutMs: Math.min(3000, hardTimeoutMs) });
      for (const r of rows) {
        const s = vbString(r.value);
        if (s) return s;
      }
    } catch (_err) {
      // Optional MIB
    }
    return null;
  };

  const [model, firmware, serial, mfg] = await Promise.all([
    firstNonEmpty(OIDS.entPhysicalModelName),
    firstNonEmpty(OIDS.entPhysicalSoftwareRev),
    firstNonEmpty(OIDS.entPhysicalSerialNum),
    firstNonEmpty(OIDS.entPhysicalMfgName),
  ]);

  const uptimeSeconds =
    sysUpTimeTicks !== null && Number.isFinite(sysUpTimeTicks) && sysUpTimeTicks >= 0
      ? Math.floor(sysUpTimeTicks / 100)
      : null;

  return {
    sysDescr,
    sysObjectId,
    sysUpTimeTicks,
    uptimeSeconds,
    sysName: sysName || null,
    sysLocation: sysLocation || null,
    sysServices: Number.isFinite(sysServices) ? sysServices : null,
    vendor: (mfg || inferredVendor || '').slice(0, 64) || null,
    model: model ? model.slice(0, 96) : null,
    firmware_version: firmware ? firmware.slice(0, 64) : null,
    serial_number: serial ? serial.slice(0, 64) : null,
    vendorCpuOid: cpuOid,
  };
}

/**
 * Stand-alone SNMPv3 identity + capability probe against any target IP (used by T-121 before Device insert).
 * Never throws on unreachable/bad auth — returns `{ ok: false, error, capabilities }`.
 * @param {{ ip_address: string, snmp_port?: number }} target
 * @param {any} cred  Already-decrypted credential object
 * @param {{ timeoutMs?: number, retries?: number, sessionFactory?: Function, now?: Date, icmpOk?: boolean }} [opts]
 */
async function runSnmpProbeRaw(target, cred, opts = {}) {
  const now = opts.now || new Date();
  const baseCaps = {
    icmp: opts.icmpOk === true ? 'ok' : opts.icmpOk === false ? 'error' : 'not_configured',
    snmp: 'not_configured',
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

  if (!cred) {
    return { ok: false, identity: null, capabilities: baseCaps, error: null };
  }

  const timeoutMs = Math.max(250, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const hardMs = Math.max(1500, timeoutMs * ((opts.retries ?? DEFAULT_RETRIES) + 1) + 500);

  try {
    return await withV3Session(
      target,
      cred,
      async (session) => {
        const identity = await readIdentityWithSession(session, hardMs);
        const [hrCpu, hrMem, lldp, cdp, bgp, ospf] = await Promise.all([
          probeSubtreeCap(session, OIDS.hrProcessorLoad, hardMs),
          probeSubtreeCap(session, OIDS.hrStorageSize, hardMs),
          probeSubtreeCap(session, OIDS.lldpRemChassisId, hardMs),
          probeSubtreeCap(session, OIDS.cdpCacheDeviceId, hardMs),
          probeSubtreeCap(session, OIDS.bgpPeerState, hardMs),
          probeSubtreeCap(session, OIDS.ospfNbrState, hardMs),
        ]);

        let cpu = hrCpu;
        if (cpu === 'unsupported' && identity.vendorCpuOid) {
          cpu = identity.vendorCpuOid.endsWith('.0')
            ? await getAsync(session, [identity.vendorCpuOid], hardMs)
                .then((v) => (v[0] && !isVarbindUnsupported(v[0]) ? 'ok' : 'unsupported'))
                .catch(() => 'unsupported')
            : await probeSubtreeCap(session, identity.vendorCpuOid, hardMs);
        }

        const tcp = await getAsync(session, [OIDS.tcpOutSegs, OIDS.tcpRetransSegs], hardMs)
          .then((v) => (v[0] && !isVarbindUnsupported(v[0]) && v[1] && !isVarbindUnsupported(v[1]) ? 'ok' : 'unsupported'))
          .catch(() => 'unsupported');

        return {
          ok: true,
          identity,
          capabilities: {
            ...baseCaps,
            snmp: 'ok',
            cpu,
            memory: hrMem,
            lldp,
            cdp,
            bgp,
            ospf,
            tcp,
            probed_at: now.toISOString(),
          },
          error: null,
        };
      },
      { timeoutMs, retries: opts.retries ?? DEFAULT_RETRIES, sessionFactory: opts.sessionFactory }
    );
  } catch (err) {
    return {
      ok: false,
      identity: null,
      capabilities: {
        ...baseCaps,
        snmp: 'error',
        cpu: 'error',
        memory: 'error',
        lldp: 'error',
        cdp: 'error',
        bgp: 'error',
        ospf: 'error',
        tcp: 'error',
        probed_at: now.toISOString(),
      },
      error: String(err?.message || 'SNMPv3 probe failed').slice(0, 200),
    };
  }
}

/**
 * Capability probe (SKILL P-30) for a persisted `Device` row.
 * Persists `DeviceStates.capabilities` (+ `uptime_seconds`) and updates `Devices` identity columns when `snmp='ok'`.
 * @param {{ models: any, env: any, device: any, credProfile?: any, sessionFactory?: Function, timeoutMs?: number, retries?: number, now?: Date }} ctx
 */
async function probeCapabilities(ctx) {
  const { models, env, device, sessionFactory, timeoutMs, retries } = ctx;
  const now = ctx.now || new Date();
  const start = Date.now();
  snmpMetrics.probesTotal += 1;

  const existingState = await models.DeviceState.findByPk(device.id, { raw: true });
  const icmpCap = !device.icmp_enabled
    ? 'not_configured'
    : existingState?.status === 'up' || existingState?.status === 'warning'
      ? 'ok'
      : existingState?.last_check_at
        ? 'error'
        : 'not_configured';

  // Detect recent NetFlow/IPFIX/sFlow exporter packets if TrafficFlow model is mounted (T-108)
  let flowsCap = 'not_configured';
  if (models.TrafficFlow) {
    try {
      const { Op } = require('sequelize');
      const since = new Date(now.getTime() - 5 * 60 * 1000);
      const hit = await models.TrafficFlow.findOne({
        where: { exporter_device_id: device.id, collected_at: { [Op.gte]: since } },
        attributes: ['id'],
        raw: true,
      });
      flowsCap = hit ? 'ok' : 'not_configured';
    } catch (_err) {
      flowsCap = 'not_configured';
    }
  }

  let cred = null;
  if (device.snmp_enabled) {
    const profile =
      ctx.credProfile ||
      (device.credential_profile_id
        ? await models.CredentialProfile.findByPk(device.credential_profile_id, { raw: true })
        : null);
    if (profile) {
      try {
        cred = decryptCredentialProfile(profile, env);
      } catch (err) {
        const capabilities = {
          icmp: icmpCap,
          snmp: 'error',
          cpu: 'error',
          memory: 'error',
          lldp: 'error',
          cdp: 'error',
          bgp: 'error',
          ospf: 'error',
          tcp: 'error',
          flows: flowsCap,
          probed_at: now.toISOString(),
          last_error: String(err.message).slice(0, 160),
        };
        await models.DeviceState.upsert({
          device_id: device.id,
          status: existingState?.status || 'unknown',
          status_since: existingState?.status_since || now,
          capabilities,
          data_source: existingState?.data_source || 'snmp',
          updated_at: now,
        });
        snmpMetrics.pollsError += 1;
        snmpMetrics.lastDurationMs = Date.now() - start;
        return { ok: false, capabilities, identity: null, error: err.message };
      }
    }
  }

  const res = await runSnmpProbeRaw(device, cred, {
    timeoutMs: timeoutMs ?? env.SNMP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS,
    retries: retries ?? DEFAULT_RETRIES,
    sessionFactory,
    now,
  });

  const capabilities = {
    ...res.capabilities,
    icmp: icmpCap,
    flows: flowsCap,
    ...(res.error ? { last_error: res.error } : {}),
  };

  if (res.ok && res.identity) {
    const devPatch = {};
    if (res.identity.sysName) devPatch.hostname = res.identity.sysName.slice(0, 255);
    if (res.identity.vendor) devPatch.vendor = res.identity.vendor;
    if (res.identity.model) devPatch.model = res.identity.model;
    if (res.identity.firmware_version) devPatch.firmware_version = res.identity.firmware_version;
    if (res.identity.serial_number) devPatch.serial_number = res.identity.serial_number;
    if (res.identity.sysLocation && !device.location) {
      devPatch.location = res.identity.sysLocation.slice(0, 64);
    }
    if (Object.keys(devPatch).length > 0) {
      await models.Device.update(devPatch, { where: { id: device.id } });
    }
    await models.DeviceState.upsert({
      device_id: device.id,
      status: existingState?.status || 'unknown',
      status_since: existingState?.status_since || now,
      capabilities,
      uptime_seconds: res.identity.uptimeSeconds ?? existingState?.uptime_seconds ?? null,
      uptime_sampled_at: res.identity.uptimeSeconds !== null ? now : existingState?.uptime_sampled_at ?? null,
      data_source: existingState?.data_source || 'snmp',
      updated_at: now,
    });
    snmpMetrics.pollsOk += 1;
  } else {
    await models.DeviceState.upsert({
      device_id: device.id,
      status: existingState?.status || 'unknown',
      status_since: existingState?.status_since || now,
      capabilities,
      data_source: existingState?.data_source || 'system',
      updated_at: now,
    });
    if (res.error) snmpMetrics.pollsError += 1;
  }

  snmpMetrics.lastDurationMs = Date.now() - start;
  return { ok: res.ok, capabilities, identity: res.identity, error: res.error };
}

/**
 * Determine interface `is_uplink` & `poll_class` (`fast` | `normal` | `off`).
 * @param {{ ifName: string, ifAlias: string | null, ifType: number | null, speedBps: number | null, adminStatus: string, existingUplink?: boolean }} info
 */
function classifyInterface(info) {
  const isLoopback = info.ifType === 24 || /^lo\d*$/i.test(info.ifName);
  if (isLoopback || info.adminStatus === 'down') {
    return { is_uplink: Boolean(info.existingUplink && !isLoopback), poll_class: 'off' };
  }
  const speedHigh = typeof info.speedBps === 'number' && info.speedBps >= 10_000_000_000;
  const nameHint = UPLINK_HINT_RE.test(info.ifName) || (info.ifAlias ? UPLINK_HINT_RE.test(info.ifAlias) : false);
  const isUplink = Boolean(info.existingUplink || speedHigh || nameHint);
  return {
    is_uplink: isUplink,
    poll_class: isUplink ? 'fast' : 'normal',
  };
}

/**
 * Discover interfaces on an SNMPv3-enabled device and upsert `DeviceInterfaces`.
 * Detects 64-bit (`ifHCInOctets`) vs 32-bit counters automatically.
 * @param {{ models: any, env: any, device: any, credProfile?: any, sessionFactory?: Function, timeoutMs?: number, retries?: number, now?: Date }} ctx
 */
async function discoverInterfaces(ctx) {
  const { models, env, device, sessionFactory } = ctx;
  const now = ctx.now || new Date();
  const profile =
    ctx.credProfile ||
    (device.credential_profile_id
      ? await models.CredentialProfile.findByPk(device.credential_profile_id, { raw: true })
      : null);
  const cred = decryptCredentialProfile(profile, env);
  if (!cred) return { discovered: 0, interfaces: [] };

  const timeoutMs = Math.max(250, Number(ctx.timeoutMs ?? env.SNMP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS));
  const hardMs = Math.max(2000, timeoutMs * 2 + 1000);

  const rawMap = await withV3Session(
    device,
    cred,
    async (session) => {
      const safeWalk = (oid) =>
        subtreeAsync(session, oid, { maxRepetitions: 20, maxRows: MAX_WALK_ROWS, hardTimeoutMs: hardMs }).catch(() => []);
      const [descrs, types, speeds, macs, admins, opers, names, highSpeeds, aliases, hcIns] = await Promise.all([
        safeWalk(OIDS.ifDescr),
        safeWalk(OIDS.ifType),
        safeWalk(OIDS.ifSpeed),
        safeWalk(OIDS.ifPhysAddress),
        safeWalk(OIDS.ifAdminStatus),
        safeWalk(OIDS.ifOperStatus),
        safeWalk(OIDS.ifName),
        safeWalk(OIDS.ifHighSpeed),
        safeWalk(OIDS.ifAlias),
        safeWalk(OIDS.ifHCInOctets),
      ]);

      /** @type {Map<number, any>} */
      const byIdx = new Map();
      const ensure = (oid, base) => {
        const idx = Number.parseInt(oidSuffix(oid, base), 10);
        if (!Number.isInteger(idx) || idx <= 0) return null;
        if (!byIdx.has(idx)) byIdx.set(idx, { if_index: idx, hasHc: false });
        return byIdx.get(idx);
      };

      for (const vb of descrs) { const r = ensure(vb.oid, OIDS.ifDescr); if (r) r.ifDescr = vbString(vb.value); }
      for (const vb of types) { const r = ensure(vb.oid, OIDS.ifType); if (r) r.ifType = Number(vb.value); }
      for (const vb of speeds) { const r = ensure(vb.oid, OIDS.ifSpeed); if (r) r.ifSpeed = Number(vb.value); }
      for (const vb of macs) { const r = ensure(vb.oid, OIDS.ifPhysAddress); if (r) r.mac = formatMacAddress(vb.value); }
      for (const vb of admins) { const r = ensure(vb.oid, OIDS.ifAdminStatus); if (r) r.admin = mapIfStatus(vb.value); }
      for (const vb of opers) { const r = ensure(vb.oid, OIDS.ifOperStatus); if (r) r.oper = mapIfStatus(vb.value); }
      for (const vb of names) { const r = ensure(vb.oid, OIDS.ifName); if (r) r.ifName = vbString(vb.value); }
      for (const vb of highSpeeds) { const r = ensure(vb.oid, OIDS.ifHighSpeed); if (r) r.ifHighSpeed = Number(vb.value); }
      for (const vb of aliases) { const r = ensure(vb.oid, OIDS.ifAlias); if (r) r.ifAlias = vbString(vb.value); }
      for (const vb of hcIns) { const r = ensure(vb.oid, OIDS.ifHCInOctets); if (r) r.hasHc = toBigInt(vb.value) !== null; }
      return byIdx;
    },
    { timeoutMs, retries: ctx.retries ?? DEFAULT_RETRIES, sessionFactory }
  );

  const existingRows = await models.DeviceInterface.findAll({
    where: { device_id: device.id },
    raw: true,
  });
  const existingByIdx = new Map(existingRows.map((r) => [r.if_index, r]));
  const out = [];

  for (const [ifIndex, raw] of rawMap.entries()) {
    const prev = existingByIdx.get(ifIndex);
    const ifName = (raw.ifName || raw.ifDescr || `if-${ifIndex}`).slice(0, 64);
    const ifAlias = raw.ifAlias ? raw.ifAlias.slice(0, 128) : null;
    const ifType = Number.isInteger(raw.ifType) && raw.ifType >= 0 && raw.ifType <= 32767 ? raw.ifType : null;
    let speedBps = null;
    if (Number.isFinite(raw.ifHighSpeed) && raw.ifHighSpeed > 0) {
      speedBps = Math.round(raw.ifHighSpeed) * 1_000_000;
    } else if (Number.isFinite(raw.ifSpeed) && raw.ifSpeed > 0) {
      speedBps = Math.round(raw.ifSpeed);
    }
    const adminStatus = raw.admin || 'unknown';
    const operStatus = raw.oper || 'unknown';
    const cls = classifyInterface({
      ifName,
      ifAlias,
      ifType,
      speedBps,
      adminStatus,
      existingUplink: prev ? Boolean(prev.is_uplink) : false,
    });
    const counterBits = raw.hasHc ? 64 : 32;
    const changed = prev && prev.oper_status !== operStatus;

    if (prev) {
      await models.DeviceInterface.update(
        {
          if_name: ifName,
          if_alias: ifAlias,
          if_type: ifType,
          speed_bps: speedBps,
          mac_address: raw.mac ?? prev.mac_address ?? null,
          admin_status: adminStatus,
          oper_status: operStatus,
          is_uplink: cls.is_uplink,
          poll_class: cls.poll_class,
          counter_bits: counterBits,
          last_change_at: changed ? now : prev.last_change_at,
          updated_at: now,
        },
        { where: { id: prev.id } }
      );
      out.push({ id: prev.id, if_index: ifIndex, if_name: ifName, poll_class: cls.poll_class, counter_bits: counterBits, speed_bps: speedBps });
    } else {
      const created = await models.DeviceInterface.create({
        device_id: device.id,
        if_index: ifIndex,
        if_name: ifName,
        if_alias: ifAlias,
        if_type: ifType,
        speed_bps: speedBps,
        mac_address: raw.mac ?? null,
        admin_status: adminStatus,
        oper_status: operStatus,
        is_uplink: cls.is_uplink,
        poll_class: cls.poll_class,
        counter_bits: counterBits,
        last_change_at: now,
        updated_at: now,
      });
      out.push({ id: created.id, if_index: ifIndex, if_name: ifName, poll_class: cls.poll_class, counter_bits: counterBits, speed_bps: speedBps });
    }
  }

  snmpMetrics.interfacesDiscovered += out.length;
  return { discovered: out.length, interfaces: out };
}

/**
 * Compute non-negative 32-bit counter delta for error/discard counters.
 * @param {string | number | bigint | null | undefined} prevVal
 * @param {bigint | null} currVal
 * @returns {number}
 */
function counterDelta32(prevVal, currVal) {
  if (prevVal === null || prevVal === undefined || currVal === null) return 0;
  let d = currVal - BigInt(prevVal);
  if (d < 0n) {
    // Only wrap if previous value was near 2^32 (avoid turning a reboot reset into a 4-billion error spike)
    if (BigInt(prevVal) > TWO32 - 1_000_000n) d += TWO32;
    else return 0;
  }
  const n = Number(d);
  return Number.isFinite(n) && n >= 0 && n <= 0xffffffff ? Math.trunc(n) : 0;
}

/**
 * Poll SNMP interface counters for `pollClass` (`fast` | `normal` | `all`), storing raw previous values in Redis
 * and inserting `InterfaceMetrics` rows (`in_bps`, `out_bps`, `in_pps`, `out_pps`, errors, discards).
 * First sample stores baseline only (never writes fake 0). 64-bit reset / >110% speed / dt<=0 drops the sample cleanly.
 * @param {{ models: any, redis: any, env: any, device: any, credProfile?: any, pollClass?: 'fast'|'normal'|'all', sessionFactory?: Function, timeoutMs?: number, retries?: number, ttlSec?: number, now?: Date }} ctx
 */
async function pollSnmpCounters(ctx) {
  const { models, redis, env, device, sessionFactory } = ctx;
  const pollClass = ctx.pollClass || 'normal';
  const now = ctx.now || new Date();
  const nowMs = now.getTime();
  const ttlSec = Math.max(300, Number(ctx.ttlSec) || 600);
  const start = Date.now();
  snmpMetrics.pollsTotal += 1;

  const where = { device_id: device.id };
  if (pollClass !== 'all') where.poll_class = pollClass;
  const ifRows = await models.DeviceInterface.findAll({
    where,
    order: [['if_index', 'ASC']],
    raw: true,
  });
  const activeIfs = ifRows.filter((r) => r.poll_class !== 'off');
  if (activeIfs.length === 0) {
    return { polled: 0, written: 0, skipped: 0, dropped: 0, samples: [] };
  }

  const profile =
    ctx.credProfile ||
    (device.credential_profile_id
      ? await models.CredentialProfile.findByPk(device.credential_profile_id, { raw: true })
      : null);
  const cred = decryptCredentialProfile(profile, env);
  if (!cred) return { polled: 0, written: 0, skipped: activeIfs.length, dropped: 0, samples: [] };

  const timeoutMs = Math.max(250, Number(ctx.timeoutMs ?? env.SNMP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS));
  const hardMs = Math.max(2000, timeoutMs * 2 + 1000);

  const readings = await withSnmpRetry(
    () =>
      withV3Session(
        device,
        cred,
        async (session) => {
          /** @type {Array<{ row: any, inOct: bigint|null, outOct: bigint|null, inPkts: bigint|null, outPkts: bigint|null, inErr: bigint|null, outErr: bigint|null, inDisc: bigint|null, outDisc: bigint|null, oper: string }>} */
          const list = [];
          // Batch 4 interfaces per GET PDU (~36 OIDs) to stay safely under 1500B UDP MTU
          for (let i = 0; i < activeIfs.length; i += 4) {
            const chunk = activeIfs.slice(i, i + 4);
            const oids = [];
            for (const r of chunk) {
              const idx = r.if_index;
              const is64 = Number(r.counter_bits) === 64;
              oids.push(
                `${is64 ? OIDS.ifHCInOctets : OIDS.ifInOctets}.${idx}`,
                `${is64 ? OIDS.ifHCOutOctets : OIDS.ifOutOctets}.${idx}`,
                `${is64 ? OIDS.ifHCInUcastPkts : OIDS.ifInUcastPkts}.${idx}`,
                `${is64 ? OIDS.ifHCOutUcastPkts : OIDS.ifOutUcastPkts}.${idx}`,
                `${OIDS.ifInErrors}.${idx}`,
                `${OIDS.ifOutErrors}.${idx}`,
                `${OIDS.ifInDiscards}.${idx}`,
                `${OIDS.ifOutDiscards}.${idx}`,
                `${OIDS.ifOperStatus}.${idx}`
              );
            }
            const vbs = await getAsync(session, oids, hardMs);
            for (let j = 0; j < chunk.length; j += 1) {
              const base = j * 9;
              const val = (k) => (vbs[base + k] && !isVarbindUnsupported(vbs[base + k]) ? toBigInt(vbs[base + k].value) : null);
              const operVb = vbs[base + 8];
              list.push({
                row: chunk[j],
                inOct: val(0),
                outOct: val(1),
                inPkts: val(2),
                outPkts: val(3),
                inErr: val(4),
                outErr: val(5),
                inDisc: val(6),
                outDisc: val(7),
                oper: operVb && !isVarbindUnsupported(operVb) ? mapIfStatus(operVb.value) : chunk[j].oper_status,
              });
            }
          }
          return list;
        },
        { timeoutMs, retries: ctx.retries ?? DEFAULT_RETRIES, sessionFactory }
      ),
    { attempts: ctx.attempts || 2, baseDelayMs: 150 }
  );

  let written = 0;
  let skipped = 0;
  let dropped = 0;
  const toInsert = [];

  for (const item of readings) {
    const r = item.row;
    const key = modeKey(env.DATA_MODE, 'snmp', 'prev', device.id, r.if_index);
    const prevRaw = await redis.get(key);
    const prev = prevRaw ? JSON.parse(prevRaw) : null;

    if (item.oper && item.oper !== r.oper_status) {
      await models.DeviceInterface.update(
        { oper_status: item.oper, last_change_at: now, updated_at: now },
        { where: { id: r.id } }
      );
    }

    if (item.inOct === null || item.outOct === null) {
      skipped += 1;
      continue;
    }

    const currSnap = {
      ts: nowMs,
      inOct: item.inOct.toString(),
      outOct: item.outOct.toString(),
      inPkts: item.inPkts !== null ? item.inPkts.toString() : null,
      outPkts: item.outPkts !== null ? item.outPkts.toString() : null,
      inErr: item.inErr !== null ? item.inErr.toString() : null,
      outErr: item.outErr !== null ? item.outErr.toString() : null,
      inDisc: item.inDisc !== null ? item.inDisc.toString() : null,
      outDisc: item.outDisc !== null ? item.outDisc.toString() : null,
    };

    // Always advance baseline in Redis so next interval recovers after counter reset
    await redis.set(key, JSON.stringify(currSnap), 'EX', ttlSec);

    if (!prev) {
      skipped += 1;
      continue;
    }

    const bits = Number(r.counter_bits) === 32 ? 32 : 64;
    const speedBps = r.speed_bps !== null && r.speed_bps !== undefined ? Number(r.speed_bps) : null;
    const intervalMs = Math.round(nowMs - Number(prev.ts));

    const inBps = rateBps(
      { octets: BigInt(prev.inOct), ts: Number(prev.ts) },
      { octets: item.inOct, ts: nowMs },
      { bits, speedBps }
    );
    const outBps = rateBps(
      { octets: BigInt(prev.outOct), ts: Number(prev.ts) },
      { octets: item.outOct, ts: nowMs },
      { bits, speedBps }
    );

    if (inBps === null || outBps === null || intervalMs <= 0) {
      dropped += 1;
      snmpMetrics.counterSamplesDropped += 1;
      continue;
    }

    const inPps =
      prev.inPkts !== null && item.inPkts !== null
        ? ratePps(
            { packets: BigInt(prev.inPkts), ts: Number(prev.ts) },
            { packets: item.inPkts, ts: nowMs },
            { bits, speedBps }
          )
        : null;
    const outPps =
      prev.outPkts !== null && item.outPkts !== null
        ? ratePps(
            { packets: BigInt(prev.outPkts), ts: Number(prev.ts) },
            { packets: item.outPkts, ts: nowMs },
            { bits, speedBps }
          )
        : null;

    toInsert.push({
      interface_id: r.id,
      in_bps: inBps,
      out_bps: outBps,
      in_pps: inPps,
      out_pps: outPps,
      in_errors: counterDelta32(prev.inErr, item.inErr),
      out_errors: counterDelta32(prev.outErr, item.outErr),
      in_discards: counterDelta32(prev.inDisc, item.inDisc),
      out_discards: counterDelta32(prev.outDisc, item.outDisc),
      oper_status: item.oper || 'unknown',
      interval_ms: intervalMs,
      collected_at: now,
      data_source: 'snmp',
    });
  }

  if (toInsert.length > 0) {
    await models.InterfaceMetric.bulkCreate(toInsert);
    written = toInsert.length;
    snmpMetrics.counterSamplesWritten += written;
  }

  snmpMetrics.pollsOk += 1;
  snmpMetrics.lastDurationMs = Date.now() - start;
  return { polled: activeIfs.length, written, skipped, dropped, samples: toInsert };
}

/**
 * Poll device-level SNMP metrics (CPU, memory, TCP retrans %, BGP peers, OSPF neighbors, sysUpTime)
 * ONLY for capabilities marked `'ok'` (R-DATA-12, SKILL P-30).
 * @param {{ models: any, redis: any, env: any, device: any, credProfile?: any, capabilities?: Record<string, any>, sessionFactory?: Function, timeoutMs?: number, retries?: number, now?: Date }} ctx
 */
async function pollDeviceMetrics(ctx) {
  const { models, redis, env, device, sessionFactory } = ctx;
  const now = ctx.now || new Date();
  const state = await models.DeviceState.findByPk(device.id, { raw: true });
  const caps = ctx.capabilities || state?.capabilities || {};
  if (caps.snmp !== 'ok') {
    return { written: 0, metrics: {} };
  }

  const profile =
    ctx.credProfile ||
    (device.credential_profile_id
      ? await models.CredentialProfile.findByPk(device.credential_profile_id, { raw: true })
      : null);
  const cred = decryptCredentialProfile(profile, env);
  if (!cred) return { written: 0, metrics: {} };

  const timeoutMs = Math.max(250, Number(ctx.timeoutMs ?? env.SNMP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS));
  const hardMs = Math.max(2000, timeoutMs * 2 + 1000);

  /** @type {Array<{ device_id: number, metric: string, value: number, unit: string, collected_at: Date, data_source: 'snmp' }>} */
  const rows = [];
  /** @type {Record<string, number>} */
  const summary = {};
  let uptimeSeconds = null;

  await withV3Session(
    device,
    cred,
    async (session) => {
      // Uptime
      try {
        const upVb = await getAsync(session, [OIDS.sysUpTime], hardMs);
        if (upVb[0] && !isVarbindUnsupported(upVb[0])) {
          const ticks = Number(upVb[0].value);
          if (Number.isFinite(ticks) && ticks >= 0) uptimeSeconds = Math.floor(ticks / 100);
        }
      } catch (_err) {
        // Optional
      }

      // CPU (%)
      if (caps.cpu === 'ok') {
        let cpuVal = null;
        const loads = await subtreeAsync(session, OIDS.hrProcessorLoad, { hardTimeoutMs: hardMs }).catch(() => []);
        const nums = loads.map((v) => Number(v.value)).filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
        if (nums.length > 0) {
          cpuVal = Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2));
        } else {
          const { cpuOid } = inferVendorFromIdentity(null, device.vendor || '');
          if (cpuOid) {
            const vbs = cpuOid.endsWith('.0')
              ? await getAsync(session, [cpuOid], hardMs).catch(() => [])
              : await subtreeAsync(session, cpuOid, { hardTimeoutMs: hardMs }).catch(() => []);
            const vNums = vbs
              .filter((v) => !isVarbindUnsupported(v))
              .map((v) => Number(v.value))
              .filter((n) => Number.isFinite(n) && n >= 0 && n <= 100);
            if (vNums.length > 0) {
              cpuVal = Number((vNums.reduce((a, b) => a + b, 0) / vNums.length).toFixed(2));
            }
          }
        }
        if (cpuVal !== null) {
          summary.cpu_pct = cpuVal;
          rows.push({ device_id: device.id, metric: 'cpu_pct', value: cpuVal, unit: 'pct', collected_at: now, data_source: 'snmp' });
        }
      }

      // Memory (%) — prefer hrStorageType === hrStorageRamType or descr containing Physical/RAM
      if (caps.memory === 'ok') {
        const [types, descrs, sizes, useds] = await Promise.all([
          subtreeAsync(session, OIDS.hrStorageType, { hardTimeoutMs: hardMs }).catch(() => []),
          subtreeAsync(session, OIDS.hrStorageDescr, { hardTimeoutMs: hardMs }).catch(() => []),
          subtreeAsync(session, OIDS.hrStorageSize, { hardTimeoutMs: hardMs }).catch(() => []),
          subtreeAsync(session, OIDS.hrStorageUsed, { hardTimeoutMs: hardMs }).catch(() => []),
        ]);
        const byIdx = new Map();
        const put = (list, base, field, fn) => {
          for (const vb of list) {
            const idx = oidSuffix(vb.oid, base);
            if (!byIdx.has(idx)) byIdx.set(idx, {});
            byIdx.get(idx)[field] = fn(vb.value);
          }
        };
        put(types, OIDS.hrStorageType, 'type', vbString);
        put(descrs, OIDS.hrStorageDescr, 'descr', vbString);
        put(sizes, OIDS.hrStorageSize, 'size', Number);
        put(useds, OIDS.hrStorageUsed, 'used', Number);

        let ramRow = null;
        for (const r of byIdx.values()) {
          if (!(r.size > 0) || !Number.isFinite(r.used) || r.used < 0) continue;
          const isRam =
            r.type === OIDS.hrStorageRamType ||
            /physical memory|^ram$|^memory$/i.test(r.descr || '');
          if (isRam) {
            ramRow = r;
            break;
          }
        }
        if (ramRow) {
          const memPct = Number(Math.max(0, Math.min(100, (ramRow.used / ramRow.size) * 100)).toFixed(2));
          summary.mem_pct = memPct;
          rows.push({ device_id: device.id, metric: 'mem_pct', value: memPct, unit: 'pct', collected_at: now, data_source: 'snmp' });
        }
      }

      // TCP retransmission ratio (%)
      if (caps.tcp === 'ok') {
        const vbs = await getAsync(session, [OIDS.tcpOutSegs, OIDS.tcpRetransSegs], hardMs).catch(() => []);
        const outSegs = vbs[0] && !isVarbindUnsupported(vbs[0]) ? toBigInt(vbs[0].value) : null;
        const retSegs = vbs[1] && !isVarbindUnsupported(vbs[1]) ? toBigInt(vbs[1].value) : null;
        if (outSegs !== null && retSegs !== null) {
          const tcpKey = modeKey(env.DATA_MODE, 'snmp', 'tcp', device.id);
          const prevRaw = redis ? await redis.get(tcpKey) : null;
          if (redis) {
            await redis.set(tcpKey, JSON.stringify({ out: outSegs.toString(), ret: retSegs.toString(), ts: now.getTime() }), 'EX', 1800);
          }
          if (prevRaw) {
            const p = JSON.parse(prevRaw);
            const dOut = counterDelta32(p.out, outSegs);
            const dRet = counterDelta32(p.ret, retSegs);
            if (dOut > 0) {
              const pct = Number(Math.min(100, (dRet / dOut) * 100).toFixed(3));
              summary.tcp_retrans_pct = pct;
              rows.push({ device_id: device.id, metric: 'tcp_retrans_pct', value: pct, unit: 'pct', collected_at: now, data_source: 'snmp' });
            }
          }
        }
      }

      // BGP4 peers (state 6 = established)
      if (caps.bgp === 'ok') {
        const peers = await subtreeAsync(session, OIDS.bgpPeerState, { hardTimeoutMs: hardMs }).catch(() => []);
        if (peers.length > 0) {
          const up = peers.filter((v) => Number(v.value) === 6).length;
          summary.bgp_peers_up = up;
          summary.bgp_peers_total = peers.length;
          rows.push(
            { device_id: device.id, metric: 'bgp_peers_up', value: up, unit: 'count', collected_at: now, data_source: 'snmp' },
            { device_id: device.id, metric: 'bgp_peers_total', value: peers.length, unit: 'count', collected_at: now, data_source: 'snmp' }
          );
        }
      }

      // OSPF neighbors (state 8 = full)
      if (caps.ospf === 'ok') {
        const nbrs = await subtreeAsync(session, OIDS.ospfNbrState, { hardTimeoutMs: hardMs }).catch(() => []);
        if (nbrs.length > 0) {
          const full = nbrs.filter((v) => Number(v.value) === 8).length;
          summary.ospf_neighbors_full = full;
          summary.ospf_neighbors_total = nbrs.length;
          rows.push(
            { device_id: device.id, metric: 'ospf_neighbors_full', value: full, unit: 'count', collected_at: now, data_source: 'snmp' },
            { device_id: device.id, metric: 'ospf_neighbors_total', value: nbrs.length, unit: 'count', collected_at: now, data_source: 'snmp' }
          );
        }
      }
    },
    { timeoutMs, retries: ctx.retries ?? DEFAULT_RETRIES, sessionFactory }
  );

  if (rows.length > 0) {
    await models.DeviceMetric.bulkCreate(rows);
    snmpMetrics.deviceMetricsWritten += rows.length;
  }

  const statePatch = { updated_at: now };
  if (summary.cpu_pct !== undefined) statePatch.cpu_pct = summary.cpu_pct;
  if (summary.mem_pct !== undefined) statePatch.mem_pct = summary.mem_pct;
  if (uptimeSeconds !== null) {
    statePatch.uptime_seconds = uptimeSeconds;
    statePatch.uptime_sampled_at = now;
  }
  if (Object.keys(statePatch).length > 1) {
    await models.DeviceState.update(statePatch, { where: { device_id: device.id } });
  }

  return { written: rows.length, metrics: summary, uptimeSeconds };
}

/**
 * Fan out SNMP polling jobs onto `snmp-poll` queue with deterministic bucket jobIds (R-REL-04).
 * @param {{ models: any, queue: any, pollClass: 'fast'|'normal'|'probe', intervalSec: number, nowMs?: number }} ctx
 */
async function fanOutSnmpCycle({ models, queue, pollClass, intervalSec, nowMs = Date.now() }) {
  const bucket = timeBucket(intervalSec, nowMs);
  const devices = await models.Device.findAll({
    where: { is_monitored: true, snmp_enabled: true },
    attributes: ['id', 'name', 'ip_address', 'snmp_port', 'credential_profile_id'],
    raw: true,
  });
  const eligible = devices.filter((d) => d.credential_profile_id);
  if (eligible.length === 0) return { queued: 0, bucket };

  const jobs = eligible.map((d) => ({
    name: pollClass === 'probe' ? 'probe' : 'poll',
    data: { deviceId: d.id, pollClass, bucketTs: nowMs },
    opts: { jobId: jobIds.snmp(d.id, pollClass, bucket) },
  }));
  await queue.addBulk(jobs);
  return { queued: jobs.length, bucket };
}

/**
 * Read SNMP polling interval settings from `SystemSettings`.
 * @param {any} models
 */
async function readSnmpSettings(models) {
  const rows = await models.SystemSetting.findAll({
    where: { setting_key: ['polling.interval_sec', 'polling.snmp_normal_interval_sec', 'discovery.protocols'] },
    raw: true,
  });
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.value]));
  const fastIntervalSec = Math.max(5, Number(map['polling.interval_sec']) || 5);
  const normalIntervalSec = Math.max(30, Number(map['polling.snmp_normal_interval_sec']) || 60);
  const enabled = map['discovery.protocols'] ? map['discovery.protocols'].snmpv3 !== false : true;
  return { fastIntervalSec, normalIntervalSec, probeIntervalSec: 300, enabled };
}

module.exports = {
  OIDS,
  toBigInt,
  vbString,
  formatMacAddress,
  mapIfStatus,
  isVarbindUnsupported,
  oidSuffix,
  inferVendorFromIdentity,
  inferDeviceTypeFromIdentity,
  classifyInterface,
  counterDelta32,
  decryptCredentialProfile,
  openV3Session,
  withV3Session,
  getAsync,
  subtreeAsync,
  withSnmpRetry,
  readIdentityWithSession,
  runSnmpProbeRaw,
  probeCapabilities,
  discoverInterfaces,
  pollSnmpCounters,
  pollDeviceMetrics,
  fanOutSnmpCycle,
  readSnmpSettings,
  getSnmpStats,
};
