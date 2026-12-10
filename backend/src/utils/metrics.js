'use strict';
// @ts-check

const net = require('net');

const TWO32 = 2n ** 32n;

/**
 * Escape a CSV cell and neutralize formula injection (`= + - @ \t \r`, R-SEC-26).
 * @param {unknown} value
 * @returns {string}
 */
function csvCell(value) {
  if (value === null || value === undefined) return '""';
  let s = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Convert a dotted IPv4 address string to an unsigned 32-bit integer, or null if invalid.
 * @param {string} ip
 * @returns {number | null}
 */
function ipv4ToInt(ip) {
  if (typeof ip !== 'string' || net.isIPv4(ip) === false) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith('0'))) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out = (out * 256 + n) >>> 0;
  }
  return out >>> 0;
}

/**
 * Convert an unsigned 32-bit integer to dotted IPv4.
 * @param {number} n
 * @returns {string}
 */
function intToIpv4(n) {
  const u = n >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

/**
 * Parse and normalize an IPv4 CIDR string. Returns null if malformed.
 * @param {string} cidr
 * @returns {{ cidr: string, network: number, broadcast: number, mask: number, prefix: number, size: number } | null}
 */
function parseIpv4Cidr(cidr) {
  if (typeof cidr !== 'string') return null;
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || trimmed.indexOf('/', slash + 1) !== -1) return null;
  const ipPart = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return null;
  const ipInt = ipv4ToInt(ipPart);
  if (ipInt === null) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (ipInt & mask) >>> 0;
  const size = prefix === 0 ? 4294967296 : 2 ** (32 - prefix);
  const broadcast = (network + size - 1) >>> 0;
  return {
    cidr: `${intToIpv4(network)}/${prefix}`,
    network,
    broadcast,
    mask,
    prefix,
    size,
  };
}

/**
 * Check whether an IPv4 address belongs to a given IPv4 CIDR (R-SEC-18, T-121).
 * @param {string} ip
 * @param {string} cidr
 * @returns {boolean}
 */
function isIpInCidr(ip, cidr) {
  const parsed = parseIpv4Cidr(cidr);
  const ipInt = ipv4ToInt(ip);
  if (!parsed || ipInt === null) return false;
  return ((ipInt & parsed.mask) >>> 0) === parsed.network;
}

/**
 * Expand usable host IPv4 addresses inside a CIDR, enforcing `prefix >= minPrefix` (default /22 = 1024, R-SEC-18).
 * For /32 returns the single IP; for /31 returns both point-to-point IPs; for <=/30 omits network & broadcast.
 * @param {string} cidr
 * @param {number} [minPrefix]
 * @returns {string[]}
 */
function expandIpv4Hosts(cidr, minPrefix = 22) {
  const parsed = parseIpv4Cidr(cidr);
  if (!parsed) throw new Error(`Invalid IPv4 CIDR: ${cidr}`);
  if (parsed.prefix < minPrefix) {
    throw new Error(`CIDR ${cidr} exceeds maximum allowed scope /${minPrefix} (R-SEC-18)`);
  }
  if (parsed.prefix === 32) return [intToIpv4(parsed.network)];
  if (parsed.prefix === 31) return [intToIpv4(parsed.network), intToIpv4(parsed.broadcast)];
  const hosts = [];
  for (let addr = parsed.network + 1; addr < parsed.broadcast; addr += 1) {
    hosts.push(intToIpv4(addr));
  }
  return hosts;
}

/**
 * Compute interface counter rate in bits/s (R-DATA-10, SKILL P-06).
 * Returns null on non-positive dt, 64-bit counter reset, missing prev, or > 110% of interface speed.
 * @param {{ octets: bigint, ts: number } | null | undefined} prev
 * @param {{ octets: bigint, ts: number }} curr
 * @param {{ bits?: 32 | 64, speedBps?: number | null }} [opt]
 * @returns {number | null}
 */
function rateBps(prev, curr, { bits = 64, speedBps } = {}) {
  if (!prev || !curr) return null;
  const dt = (curr.ts - prev.ts) / 1000;
  if (!(dt > 0)) return null;
  let delta = BigInt(curr.octets) - BigInt(prev.octets);
  if (delta < 0n) {
    if (bits === 32) delta += TWO32;
    else return null;
  }
  const bps = (Number(delta) * 8) / dt;
  if (!Number.isFinite(bps) || bps < 0) return null;
  if (speedBps && speedBps > 0 && bps > speedBps * 1.1) return null;
  return Math.round(bps);
}

/**
 * Compute interface packet rate in packets/s (R-DATA-10, FR-OV / SCHEMA §6).
 * @param {{ packets: bigint, ts: number } | null | undefined} prev
 * @param {{ packets: bigint, ts: number }} curr
 * @param {{ bits?: 32 | 64, speedBps?: number | null }} [opt]
 * @returns {number | null}
 */
function ratePps(prev, curr, { bits = 64, speedBps } = {}) {
  if (!prev || !curr) return null;
  const dt = (curr.ts - prev.ts) / 1000;
  if (!(dt > 0)) return null;
  let delta = BigInt(curr.packets) - BigInt(prev.packets);
  if (delta < 0n) {
    if (bits === 32) delta += TWO32;
    else return null;
  }
  const pps = Number(delta) / dt;
  if (!Number.isFinite(pps) || pps < 0) return null;
  // Min Ethernet frame (64B + 20B overhead = 672 bits) sanity ceiling at 110% speed
  if (speedBps && speedBps > 0 && pps > (speedBps / 672) * 1.1) return null;
  return Math.round(pps);
}

/**
 * Mean absolute difference jitter across sequential RTT probe samples (ms, DESIGN §8).
 * @param {number[]} times
 * @returns {number | null}
 */
function computeJitterMs(times) {
  if (!Array.isArray(times) || times.length === 0) return null;
  if (times.length === 1) return 0;
  let sum = 0;
  for (let i = 1; i < times.length; i += 1) {
    sum += Math.abs(times[i] - times[i - 1]);
  }
  return Number((sum / (times.length - 1)).toFixed(3));
}

/**
 * Composite Network Health formula (DESIGN §8.1, OQ-02).
 * Returns null if no devices are monitored (never disguises missing data as 0, R-BAN-19).
 * @param {{
 *   devicesUp: number,
 *   devicesTotal: number,
 *   linksUp?: number | null,
 *   linksTotal?: number | null,
 *   meanRttMs?: number | null,
 *   meanLossPct?: number | null,
 *   weights?: { availability?: number, links?: number, quality?: number },
 *   rttCritMs?: number,
 *   lossCritPct?: number
 * }} input
 * @returns {number | null}
 */
function computeNetworkHealth(input) {
  const {
    devicesUp,
    devicesTotal,
    linksUp = null,
    linksTotal = null,
    meanRttMs = null,
    meanLossPct = null,
    weights = {},
    rttCritMs = 100,
    lossCritPct = 5,
  } = input;

  if (!devicesTotal || devicesTotal <= 0) return null;
  const availScore = Math.max(0, Math.min(1, devicesUp / devicesTotal));

  const wAvail = weights.availability ?? 0.7;
  const wLinks = weights.links ?? 0.15;
  const wQuality = weights.quality ?? 0.15;

  let weightedSum = availScore * wAvail;
  let totalWeight = wAvail;

  if (linksTotal !== null && linksTotal > 0 && linksUp !== null) {
    const linkScore = Math.max(0, Math.min(1, linksUp / linksTotal));
    weightedSum += linkScore * wLinks;
    totalWeight += wLinks;
  }

  if (meanRttMs !== null || meanLossPct !== null) {
    const rttPenalty = meanRttMs !== null && rttCritMs > 0 ? Math.min(1, Math.max(0, meanRttMs) / rttCritMs) : 0;
    const lossPenalty = meanLossPct !== null && lossCritPct > 0 ? Math.min(1, Math.max(0, meanLossPct) / lossCritPct) : 0;
    const qualityScore = Math.max(0, 1 - 0.5 * rttPenalty - 0.5 * lossPenalty);
    weightedSum += qualityScore * wQuality;
    totalWeight += wQuality;
  }

  if (totalWeight <= 0) return null;
  return Number(((weightedSum / totalWeight) * 100).toFixed(2));
}

/**
 * Simple availability percentage (`up / total * 100`), or null when `total <= 0`.
 * @param {number} upCount
 * @param {number} totalCount
 * @returns {number | null}
 */
function computeAvailabilityPct(upCount, totalCount) {
  if (!totalCount || totalCount <= 0) return null;
  return Number((Math.max(0, Math.min(1, upCount / totalCount)) * 100).toFixed(2));
}

/**
 * Evaluate collector heartbeat freshness per DESIGN §8.8:
 * - No collector rows -> `'not_configured'`
 * - Any enabled row `'running'` with heartbeat age <= `3 * ttlSec` (or `mode === 'demo'` & status `'running'`) -> `'fresh'`
 * - Any row `'error'` -> `'error'`
 * - Otherwise (`status === 'disconnected'` or heartbeat age > `3 * ttlSec`) -> `'collector_disconnected'`
 * @param {Array<{ status?: string, is_enabled?: boolean | number, last_heartbeat_at?: Date | string | null }> | null | undefined} rows
 * @param {{ nowMs?: number, ttlSec?: number, mode?: string }} [opts]
 * @returns {'fresh' | 'stale' | 'no_data' | 'not_configured' | 'collector_disconnected' | 'error'}
 */
function evaluateCollectorFreshness(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : rows ? [rows] : [];
  if (list.length === 0) return 'not_configured';
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = Math.max(10, Number(opts.ttlSec) || 30) * 3 * 1000;
  const isDemo = opts.mode === 'demo';

  let sawError = false;
  let sawStale = false;
  for (const r of list) {
    if (r.is_enabled === false || r.is_enabled === 0) continue;
    if (r.status === 'disconnected') continue;
    if (r.status === 'error') {
      sawError = true;
      continue;
    }
    if (r.status === 'not_configured') continue;
    const hbMs = r.last_heartbeat_at ? Date.parse(String(r.last_heartbeat_at)) : NaN;
    const hbFresh = isDemo || (Number.isFinite(hbMs) && nowMs - hbMs <= maxAgeMs);
    if (r.status === 'running' && hbFresh) return 'fresh';
    if (r.status === 'stale' && hbFresh) sawStale = true;
  }
  if (sawStale) return 'stale';
  if (sawError) return 'error';
  if (list.every((r) => r.status === 'not_configured')) return 'not_configured';
  return 'collector_disconnected';
}

/** @type {{ anchorMs: number | null, expiresAt: number }} */
const frozenAnchorCache = { anchorMs: null, expiresAt: 0 };

/**
 * Return `now` if explicitly supplied; otherwise, when `DATA_MODE === 'demo'` and `DEMO_FREEZE` is enabled,
 * resolve the frozen `meta.demo_anchor` timestamp from `SystemSettings` (`DESIGN §11`) so all time-range
 * queries (`1h` bandwidth, `24h` logs, `12h` alert spike curve, discovery age) align with the frozen snapshot.
 * @param {{ models?: any, env?: any, now?: Date }} [ctx]
 * @returns {Promise<Date>}
 */
async function resolveQueryNow(ctx = {}) {
  if (ctx.now instanceof Date && !Number.isNaN(ctx.now.getTime())) return ctx.now;
  const env = ctx.env;
  const isFrozenDemo =
    env &&
    env.DATA_MODE === 'demo' &&
    (env.DEMO_FREEZE === true || process.env.DEMO_FREEZE === '1' || process.env.DEMO_FREEZE === 'true');
  if (!isFrozenDemo || !ctx.models?.SystemSetting) {
    return new Date();
  }
  const realNow = Date.now();
  if (frozenAnchorCache.anchorMs !== null && realNow < frozenAnchorCache.expiresAt) {
    return new Date(frozenAnchorCache.anchorMs);
  }
  try {
    const row = await ctx.models.SystemSetting.findByPk('meta.demo_anchor', { raw: true });
    const rawVal = row ? (row.value_json ?? row.value) : null;
    const ms = Number(rawVal);
    if (Number.isFinite(ms) && ms > 0) {
      frozenAnchorCache.anchorMs = ms;
      frozenAnchorCache.expiresAt = realNow + 5000;
      return new Date(ms);
    }
  } catch (_err) {
    // Fall back to wall clock if SystemSettings unavailable
  }
  return new Date();
}

module.exports = {
  csvCell,
  ipv4ToInt,
  intToIpv4,
  parseIpv4Cidr,
  isIpInCidr,
  expandIpv4Hosts,
  rateBps,
  ratePps,
  computeJitterMs,
  computeNetworkHealth,
  computeAvailabilityPct,
  evaluateCollectorFreshness,
  resolveQueryNow,
};
