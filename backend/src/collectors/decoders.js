'use strict';
// @ts-check

const crypto = require('crypto');
const dgram = require('dgram');
const { QueryTypes } = require('sequelize');
const { normalizeIp, loadKnownDeviceIpMap, PerSourceRateLimiter } = require('./syslog');

const DEFAULT_MAX_TEMPLATES = 1000;
const DEFAULT_TEMPLATE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_FLOWS_PER_SEC = 5000;
const MAX_PACKET_BYTES = 65535;

/**
 * Bounded LRU + TTL cache for NetFlow v9 / IPFIX templates (ADR-08, SKILL P-08).
 * Keyed by `${exporterIp}|${domainId}|${templateId}` (max 1,000 entries, TTL 30m).
 */
class TemplateLruCache {
  /**
   * @param {{ maxEntries?: number, ttlMs?: number }} [opts]
   */
  constructor(opts = {}) {
    this.maxEntries = Math.max(1, Number(opts.maxEntries) || DEFAULT_MAX_TEMPLATES);
    this.ttlMs = Math.max(1000, Number(opts.ttlMs) || DEFAULT_TEMPLATE_TTL_MS);
    /** @type {Map<string, { fields: Array<{ type: number, length: number, enterpriseId?: number }>, recordLength: number, expiresAt: number }>} */
    this.map = new Map();
    this.evictions = 0;
  }

  static makeKey(exporterIp, domainId, templateId) {
    return `${exporterIp}|${domainId}|${templateId}`;
  }

  /**
   * @param {string} key
   * @param {Array<{ type: number, length: number, enterpriseId?: number }>} fields
   * @param {number} [nowMs]
   */
  set(key, fields, nowMs = Date.now()) {
    const recordLength = fields.reduce((acc, f) => acc + f.length, 0);
    if (recordLength <= 0 || fields.length === 0 || fields.length > 256) return;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
        this.evictions += 1;
      }
    }
    this.map.set(key, { fields, recordLength, expiresAt: nowMs + this.ttlMs });
  }

  /**
   * @param {string} key
   * @param {number} [nowMs]
   */
  get(key, nowMs = Date.now()) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      this.map.delete(key);
      return null;
    }
    // Refresh LRU order
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  get size() {
    return this.map.size;
  }
}

/**
 * Read dotted IPv4 address from buffer at `offset`.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {string}
 */
function readIpv4(buf, offset) {
  return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
}

/**
 * Read canonical compressed IPv6 string from 16 bytes at `offset`.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {string}
 */
function readIpv6(buf, offset) {
  const parts = [];
  for (let i = 0; i < 16; i += 2) {
    parts.push(buf.readUInt16BE(offset + i).toString(16));
  }
  return parts.join(':').replace(/(?:^|:)0(?::0)+(?::|$)/, '::');
}

/**
 * Read variable-length big-endian unsigned integer (`1..8` bytes) safely as JS number.
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} length
 * @returns {number}
 */
function readUIntBEVar(buf, offset, length) {
  if (length <= 0 || offset + length > buf.length) return 0;
  if (length === 1) return buf[offset];
  if (length === 2) return buf.readUInt16BE(offset);
  if (length === 4) return buf.readUInt32BE(offset);
  if (length <= 6) return buf.readUIntBE(offset, length);
  if (length === 8) return Number(buf.readBigUInt64BE(offset));
  return Number(BigInt(`0x${buf.subarray(offset, offset + length).toString('hex')}`));
}

/**
 * Decode a NetFlow v5 UDP packet (24-byte header + N * 48-byte records).
 * Pure JS, zero GPL dependencies (ADR-08, SKILL P-08).
 * @param {Buffer} buf
 * @param {Date} [receivedAt]
 */
function decodeNetflowV5(buf, receivedAt = new Date()) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf.readUInt16BE(0) !== 5) return null;
  const count = buf.readUInt16BE(2);
  if (count === 0 || count > 30 || buf.length < 24 + count * 48) return null;

  const sysUptime = buf.readUInt32BE(4);
  const unixSecs = buf.readUInt32BE(8);
  const flowSeq = buf.readUInt32BE(16);
  const samplingRaw = buf.readUInt16BE(22);
  const samplingRate = (samplingRaw & 0x3fff) || 1;
  const baseMs = unixSecs * 1000 - sysUptime;

  const flows = [];
  for (let i = 0; i < count; i += 1) {
    const o = 24 + i * 48;
    const first = buf.readUInt32BE(o + 24);
    const last = buf.readUInt32BE(o + 28);
    const rawPackets = buf.readUInt32BE(o + 16);
    const rawBytes = buf.readUInt32BE(o + 20);
    flows.push({
      flow_type: 'netflow_v5',
      src_ip: readIpv4(buf, o),
      dst_ip: readIpv4(buf, o + 4),
      input_if_index: buf.readUInt16BE(o + 12),
      output_if_index: buf.readUInt16BE(o + 14),
      packets: rawPackets * samplingRate,
      bytes: rawBytes * samplingRate,
      flow_start: new Date(Number.isFinite(baseMs + first) && unixSecs > 0 ? baseMs + first : receivedAt.getTime()),
      flow_end: new Date(Number.isFinite(baseMs + last) && unixSecs > 0 ? baseMs + last : receivedAt.getTime()),
      src_port: buf.readUInt16BE(o + 32),
      dst_port: buf.readUInt16BE(o + 34),
      tcp_flags: buf[o + 37],
      protocol: buf[o + 38],
      sampling_rate: samplingRate,
      seq: flowSeq + i,
      received_at: receivedAt,
    });
  }
  return { version: 5, flow_type: 'netflow_v5', templatesLearned: 0, noTemplate: 0, flows };
}

/**
 * Decode a single NetFlow v9 / IPFIX data record according to cached field descriptors.
 * Supports standard IANA IPFIX / NetFlow v9 field IDs (SKILL P-08).
 */
function decodeTemplateRecord(buf, offset, tpl, { flowType, baseMs, unixSecs, receivedAt, seq }) {
  /** @type {any} */
  const rec = {
    flow_type: flowType,
    src_ip: '0.0.0.0',
    dst_ip: '0.0.0.0',
    src_port: 0,
    dst_port: 0,
    protocol: 0,
    bytes: 0,
    packets: 0,
    tcp_flags: null,
    input_if_index: null,
    output_if_index: null,
    sampling_rate: 1,
    flow_start: receivedAt,
    flow_end: receivedAt,
    received_at: receivedAt,
    seq,
  };

  let cur = offset;
  for (const f of tpl.fields) {
    const len = f.length;
    if (cur + len > buf.length) break;
    // Skip vendor enterprise-specific fields cleanly
    if (!f.enterpriseId) {
      switch (f.type) {
        case 1: // IN_BYTES / octetDeltaCount
        case 85: // octetTotalCount
          rec.bytes = readUIntBEVar(buf, cur, len);
          break;
        case 2: // IN_PKTS / packetDeltaCount
        case 86: // packetTotalCount
          rec.packets = readUIntBEVar(buf, cur, len);
          break;
        case 4: // PROTOCOL
          rec.protocol = readUIntBEVar(buf, cur, len) & 0xff;
          break;
        case 6: // TCP_FLAGS
          rec.tcp_flags = readUIntBEVar(buf, cur, len) & 0xff;
          break;
        case 7: // L4_SRC_PORT
          rec.src_port = readUIntBEVar(buf, cur, len) & 0xffff;
          break;
        case 8: // IPV4_SRC_ADDR
          if (len === 4) rec.src_ip = readIpv4(buf, cur);
          break;
        case 10: // INPUT_SNMP / ingressInterface
          rec.input_if_index = readUIntBEVar(buf, cur, len);
          break;
        case 11: // L4_DST_PORT
          rec.dst_port = readUIntBEVar(buf, cur, len) & 0xffff;
          break;
        case 12: // IPV4_DST_ADDR
          if (len === 4) rec.dst_ip = readIpv4(buf, cur);
          break;
        case 14: // OUTPUT_SNMP / egressInterface
          rec.output_if_index = readUIntBEVar(buf, cur, len);
          break;
        case 21: // LAST_SWITCHED (ms since boot)
          if (unixSecs > 0 && baseMs !== null) rec.flow_end = new Date(baseMs + readUIntBEVar(buf, cur, len));
          break;
        case 22: // FIRST_SWITCHED (ms since boot)
          if (unixSecs > 0 && baseMs !== null) rec.flow_start = new Date(baseMs + readUIntBEVar(buf, cur, len));
          break;
        case 27: // IPV6_SRC_ADDR
          if (len === 16) rec.src_ip = readIpv6(buf, cur);
          break;
        case 28: // IPV6_DST_ADDR
          if (len === 16) rec.dst_ip = readIpv6(buf, cur);
          break;
        case 34: // SAMPLING_INTERVAL
          rec.sampling_rate = Math.max(1, readUIntBEVar(buf, cur, len));
          break;
        case 152: // flowStartMilliseconds (IPFIX)
          rec.flow_start = new Date(readUIntBEVar(buf, cur, len));
          break;
        case 153: // flowEndMilliseconds (IPFIX)
          rec.flow_end = new Date(readUIntBEVar(buf, cur, len));
          break;
        default:
          break;
      }
    }
    cur += len;
  }

  if (rec.sampling_rate > 1) {
    rec.bytes *= rec.sampling_rate;
    rec.packets *= rec.sampling_rate;
  }
  return rec;
}

/**
 * Decode a NetFlow v9 UDP packet (RFC 3954) with bounded LRU template caching.
 * @param {Buffer} buf
 * @param {string} exporterIp
 * @param {TemplateLruCache} templateCache
 * @param {Date} [receivedAt]
 */
function decodeNetflowV9(buf, exporterIp, templateCache, receivedAt = new Date()) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) return null;
  if (buf.readUInt16BE(0) !== 9) return null;
  const sysUptime = buf.readUInt32BE(4);
  const unixSecs = buf.readUInt32BE(8);
  const pkgSeq = buf.readUInt32BE(12);
  const sourceId = buf.readUInt32BE(16);
  const baseMs = unixSecs > 0 ? unixSecs * 1000 - sysUptime : null;
  const nowMs = receivedAt.getTime();

  const flows = [];
  let templatesLearned = 0;
  let noTemplate = 0;
  let offset = 20;
  let recIdx = 0;

  while (offset + 4 <= buf.length) {
    const flowSetId = buf.readUInt16BE(offset);
    const flowSetLen = buf.readUInt16BE(offset + 2);
    if (flowSetLen < 4 || offset + flowSetLen > buf.length) break;
    const setEnd = offset + flowSetLen;
    let cur = offset + 4;

    if (flowSetId === 0) {
      // Template FlowSet
      while (cur + 4 <= setEnd) {
        const templateId = buf.readUInt16BE(cur);
        const fieldCount = buf.readUInt16BE(cur + 2);
        cur += 4;
        if (templateId < 256 || fieldCount === 0 || cur + fieldCount * 4 > setEnd) break;
        const fields = [];
        for (let f = 0; f < fieldCount; f += 1) {
          const type = buf.readUInt16BE(cur);
          const length = buf.readUInt16BE(cur + 2);
          cur += 4;
          fields.push({ type, length });
        }
        templateCache.set(TemplateLruCache.makeKey(exporterIp, sourceId, templateId), fields, nowMs);
        templatesLearned += 1;
      }
    } else if (flowSetId >= 256) {
      // Data FlowSet
      const tpl = templateCache.get(TemplateLruCache.makeKey(exporterIp, sourceId, flowSetId), nowMs);
      if (!tpl) {
        noTemplate += 1;
      } else {
        while (cur + tpl.recordLength <= setEnd) {
          flows.push(
            decodeTemplateRecord(buf, cur, tpl, {
              flowType: 'netflow_v9',
              baseMs,
              unixSecs,
              receivedAt,
              seq: pkgSeq * 1000 + recIdx,
            })
          );
          cur += tpl.recordLength;
          recIdx += 1;
        }
      }
    }

    offset = setEnd;
  }

  return { version: 9, flow_type: 'netflow_v9', templatesLearned, noTemplate, flows };
}

/**
 * Decode an IPFIX (v10, RFC 7011) UDP packet with bounded LRU template caching & enterprise IE support.
 * @param {Buffer} buf
 * @param {string} exporterIp
 * @param {TemplateLruCache} templateCache
 * @param {Date} [receivedAt]
 */
function decodeIpfix(buf, exporterIp, templateCache, receivedAt = new Date()) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.readUInt16BE(0) !== 10) return null;
  const msgLen = buf.readUInt16BE(2);
  if (msgLen < 16 || msgLen > buf.length) return null;
  const exportTime = buf.readUInt32BE(4);
  const seqNum = buf.readUInt32BE(8);
  const obsDomainId = buf.readUInt32BE(12);
  const nowMs = receivedAt.getTime();

  const flows = [];
  let templatesLearned = 0;
  let noTemplate = 0;
  let offset = 16;
  let recIdx = 0;

  while (offset + 4 <= msgLen) {
    const setId = buf.readUInt16BE(offset);
    const setLen = buf.readUInt16BE(offset + 2);
    if (setLen < 4 || offset + setLen > msgLen) break;
    const setEnd = offset + setLen;
    let cur = offset + 4;

    if (setId === 2) {
      // IPFIX Template Set
      while (cur + 4 <= setEnd) {
        const templateId = buf.readUInt16BE(cur);
        const fieldCount = buf.readUInt16BE(cur + 2);
        cur += 4;
        if (templateId < 256 || fieldCount === 0) break;
        const fields = [];
        let valid = true;
        for (let f = 0; f < fieldCount; f += 1) {
          if (cur + 4 > setEnd) { valid = false; break; }
          const rawId = buf.readUInt16BE(cur);
          const length = buf.readUInt16BE(cur + 2);
          cur += 4;
          const isEnterprise = (rawId & 0x8000) !== 0;
          let enterpriseId = 0;
          if (isEnterprise) {
            if (cur + 4 > setEnd) { valid = false; break; }
            enterpriseId = buf.readUInt32BE(cur);
            cur += 4;
          }
          // Skip variable-length (0xffff) fields unsupported in fixed-record offset decoding
          if (length === 0xffff) { valid = false; break; }
          fields.push({ type: rawId & 0x7fff, length, enterpriseId: enterpriseId || undefined });
        }
        if (!valid) break;
        templateCache.set(TemplateLruCache.makeKey(exporterIp, obsDomainId, templateId), fields, nowMs);
        templatesLearned += 1;
      }
    } else if (setId >= 256) {
      const tpl = templateCache.get(TemplateLruCache.makeKey(exporterIp, obsDomainId, setId), nowMs);
      if (!tpl) {
        noTemplate += 1;
      } else {
        while (cur + tpl.recordLength <= setEnd) {
          flows.push(
            decodeTemplateRecord(buf, cur, tpl, {
              flowType: 'ipfix',
              baseMs: exportTime > 0 ? exportTime * 1000 : null,
              unixSecs: exportTime,
              receivedAt,
              seq: seqNum * 1000 + recIdx,
            })
          );
          cur += tpl.recordLength;
          recIdx += 1;
        }
      }
    }

    offset = setEnd;
  }

  return { version: 10, flow_type: 'ipfix', templatesLearned, noTemplate, flows };
}

/**
 * Decode an Ethernet raw packet header inside an sFlow v5 flow record (IPv4/IPv6, optional 802.1Q VLAN, TCP/UDP).
 * @param {Buffer} hdr
 */
function parseEthernetSampleHeader(hdr) {
  if (hdr.length < 14) return null;
  let off = 12;
  let etherType = hdr.readUInt16BE(off);
  off += 2;
  // Strip up to 2 802.1Q / QinQ VLAN tags
  for (let i = 0; i < 2 && (etherType === 0x8100 || etherType === 0x88a8); i += 1) {
    if (off + 4 > hdr.length) return null;
    etherType = hdr.readUInt16BE(off + 2);
    off += 4;
  }

  if (etherType === 0x0800) {
    // IPv4
    if (off + 20 > hdr.length) return null;
    const ihl = (hdr[off] & 0x0f) * 4;
    if (ihl < 20 || off + ihl > hdr.length) return null;
    const protocol = hdr[off + 9];
    const srcIp = readIpv4(hdr, off + 12);
    const dstIp = readIpv4(hdr, off + 16);
    const l4 = off + ihl;
    let srcPort = 0;
    let dstPort = 0;
    let tcpFlags = null;
    if ((protocol === 6 || protocol === 17) && l4 + 4 <= hdr.length) {
      srcPort = hdr.readUInt16BE(l4);
      dstPort = hdr.readUInt16BE(l4 + 2);
      if (protocol === 6 && l4 + 14 <= hdr.length) tcpFlags = hdr[l4 + 13];
    }
    return { src_ip: srcIp, dst_ip: dstIp, protocol, src_port: srcPort, dst_port: dstPort, tcp_flags: tcpFlags };
  }

  if (etherType === 0x86dd) {
    // IPv6 (fixed 40-byte header)
    if (off + 40 > hdr.length) return null;
    const protocol = hdr[off + 6];
    const srcIp = readIpv6(hdr, off + 8);
    const dstIp = readIpv6(hdr, off + 24);
    const l4 = off + 40;
    let srcPort = 0;
    let dstPort = 0;
    let tcpFlags = null;
    if ((protocol === 6 || protocol === 17) && l4 + 4 <= hdr.length) {
      srcPort = hdr.readUInt16BE(l4);
      dstPort = hdr.readUInt16BE(l4 + 2);
      if (protocol === 6 && l4 + 14 <= hdr.length) tcpFlags = hdr[l4 + 13];
    }
    return { src_ip: srcIp, dst_ip: dstIp, protocol, src_port: srcPort, dst_port: dstPort, tcp_flags: tcpFlags };
  }

  return null;
}

/**
 * Minimal pure-JS sFlow v5 decoder (`FLOW_SAMPLE` type 1 & `EXPANDED_FLOW_SAMPLE` type 3, ADR-08).
 * Scales sampled frame byte length and packet count by the sample's `sampling_rate`.
 * @param {Buffer} buf
 * @param {Date} [receivedAt]
 */
function decodeSflowV5(buf, receivedAt = new Date()) {
  if (!Buffer.isBuffer(buf) || buf.length < 28) return null;
  if (buf.readUInt32BE(0) !== 5) return null;
  const addrType = buf.readUInt32BE(4);
  const addrLen = addrType === 1 ? 4 : addrType === 2 ? 16 : 0;
  if (!addrLen || buf.length < 8 + addrLen + 16) return null;
  let off = 8 + addrLen;
  // subAgentId (4), seqNumber (4), uptime (4), numSamples (4)
  const dgSeq = buf.readUInt32BE(off + 4);
  const numSamples = buf.readUInt32BE(off + 12);
  off += 16;

  const flows = [];
  for (let s = 0; s < numSamples && off + 8 <= buf.length; s += 1) {
    const sampleFormat = buf.readUInt32BE(off);
    const sampleLen = buf.readUInt32BE(off + 4);
    off += 8;
    if (off + sampleLen > buf.length) break;
    const sampleEnd = off + sampleLen;
    const enterprise = sampleFormat >>> 12;
    const fmt = sampleFormat & 0xfff;

    if (enterprise === 0 && (fmt === 1 || fmt === 3)) {
      let cur = off;
      let samplingRate = 1;
      let inputIf = null;
      let outputIf = null;
      let numRecords = 0;

      if (fmt === 1) {
        // FLOW_SAMPLE: seq(4), sourceId(4), samplingRate(4), samplePool(4), drops(4), input(4), output(4), numRecords(4)
        if (cur + 32 > sampleEnd) { off = sampleEnd; continue; }
        samplingRate = Math.max(1, buf.readUInt32BE(cur + 8));
        inputIf = buf.readUInt32BE(cur + 20) & 0x3fffffff;
        outputIf = buf.readUInt32BE(cur + 24) & 0x3fffffff;
        numRecords = buf.readUInt32BE(cur + 28);
        cur += 32;
      } else {
        // EXPANDED_FLOW_SAMPLE: seq(4), srcType(4), srcIdx(4), samplingRate(4), pool(4), drops(4), inFmt(4), inVal(4), outFmt(4), outVal(4), numRecords(4)
        if (cur + 44 > sampleEnd) { off = sampleEnd; continue; }
        samplingRate = Math.max(1, buf.readUInt32BE(cur + 12));
        inputIf = buf.readUInt32BE(cur + 28);
        outputIf = buf.readUInt32BE(cur + 36);
        numRecords = buf.readUInt32BE(cur + 40);
        cur += 44;
      }

      for (let r = 0; r < numRecords && cur + 8 <= sampleEnd; r += 1) {
        const recFmt = buf.readUInt32BE(cur);
        const recLen = buf.readUInt32BE(cur + 4);
        cur += 8;
        if (cur + recLen > sampleEnd) break;
        if (recFmt === 1 && recLen >= 16) {
          // Raw Packet Header: protocol(4) [1=Ethernet], frameLen(4), stripped(4), headerLen(4), header(bytes)
          const hdrProto = buf.readUInt32BE(cur);
          const frameLen = buf.readUInt32BE(cur + 4);
          const headerLen = buf.readUInt32BE(cur + 12);
          if (hdrProto === 1 && cur + 16 + headerLen <= cur + recLen) {
            const parsed = parseEthernetSampleHeader(buf.subarray(cur + 16, cur + 16 + headerLen));
            if (parsed) {
              flows.push({
                flow_type: 'sflow',
                ...parsed,
                bytes: frameLen * samplingRate,
                packets: samplingRate,
                input_if_index: inputIf,
                output_if_index: outputIf,
                sampling_rate: samplingRate,
                flow_start: receivedAt,
                flow_end: receivedAt,
                received_at: receivedAt,
                seq: dgSeq * 1000 + s,
              });
            }
          }
        }
        cur += recLen;
      }
    }

    off = sampleEnd;
  }

  return { version: 5, flow_type: 'sflow', templatesLearned: 0, noTemplate: 0, flows };
}

/**
 * Decode any supported flow datagram (`netflow_v5`, `netflow_v9`, `ipfix`, `sflow`).
 * @param {Buffer} buf
 * @param {string} exporterIp
 * @param {TemplateLruCache} templateCache
 * @param {{ hint?: 'netflow'|'ipfix'|'sflow', receivedAt?: Date }} [opts]
 */
function decodeFlowPacket(buf, exporterIp, templateCache, opts = {}) {
  const receivedAt = opts.receivedAt || new Date();
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (opts.hint === 'sflow') return decodeSflowV5(buf, receivedAt);
  const v16 = buf.readUInt16BE(0);
  if (v16 === 5) return decodeNetflowV5(buf, receivedAt);
  if (v16 === 9) return decodeNetflowV9(buf, exporterIp, templateCache, receivedAt);
  if (v16 === 10) return decodeIpfix(buf, exporterIp, templateCache, receivedAt);
  if (buf.length >= 28 && buf.readUInt32BE(0) === 5) return decodeSflowV5(buf, receivedAt);
  return null;
}

/**
 * Start bounded UDP listeners for NetFlow (v5/v9), IPFIX (v10), and sFlow (v5) (R-DATA-13, R-REL-07).
 * Rejects exporters not present in `Devices` (`isKnownExporter`), caps per-exporter rate (5,000 flows/s).
 * @param {{
 *   netflowPort?: number | null,
 *   ipfixPort?: number | null,
 *   sflowPort?: number | null,
 *   host?: string,
 *   maxQueue?: number,
 *   batchSize?: number,
 *   flushMs?: number,
 *   maxFlowsPerExporterPerSec?: number,
 *   maxTemplates?: number,
 *   isKnownExporter: (ip: string) => boolean,
 *   onBatch: (flows: any[]) => Promise<void> | void,
 *   onError?: (err: Error) => void,
 * }} opts
 */
async function startFlowServer(opts) {
  const host = opts.host || '0.0.0.0';
  const maxQueue = Math.max(10, Number(opts.maxQueue) || 50000);
  const batchSize = Math.max(1, Math.min(2000, Number(opts.batchSize) || 500));
  const flushMs = Math.max(20, Number(opts.flushMs) || 100);
  const templateCache = new TemplateLruCache({ maxEntries: opts.maxTemplates || DEFAULT_MAX_TEMPLATES });
  const rateLimiter = new PerSourceRateLimiter(opts.maxFlowsPerExporterPerSec || DEFAULT_MAX_FLOWS_PER_SEC);

  /** @type {any[]} */
  const queue = [];
  const counters = {
    packetsReceived: 0,
    flowsAccepted: 0,
    flowsFlushed: 0,
    templatesLearned: 0,
    noTemplate: 0,
    parseErrors: 0,
    droppedUnknownExporter: 0,
    droppedRateLimit: 0,
    droppedOverload: 0,
  };

  const handlePacket = (buf, rinfo, hint) => {
    counters.packetsReceived += 1;
    const ip = normalizeIp(rinfo.address);
    if (!opts.isKnownExporter(ip)) {
      counters.droppedUnknownExporter += 1;
      if (opts.onDrop) opts.onDrop(hint || 'netflow', 'unknown_exporter', 1);
      return;
    }
    if (buf.length > MAX_PACKET_BYTES) {
      counters.parseErrors += 1;
      return;
    }
    const decoded = decodeFlowPacket(buf, ip, templateCache, { hint });
    if (!decoded) {
      counters.parseErrors += 1;
      return;
    }
    counters.templatesLearned += decoded.templatesLearned || 0;
    counters.noTemplate += decoded.noTemplate || 0;

    const nowMs = Date.now();
    for (const fl of decoded.flows) {
      if (!rateLimiter.allow(ip, nowMs)) {
        counters.droppedRateLimit += 1;
        if (opts.onDrop) opts.onDrop(hint || 'netflow', 'rate_limit', 1);
        continue;
      }
      if (queue.length >= maxQueue) {
        counters.droppedOverload += 1;
        if (opts.onDrop) opts.onDrop(hint || 'netflow', 'overload', 1);
        continue;
      }
      queue.push({ ...fl, exporter_ip: ip });
      counters.flowsAccepted += 1;
    }
    if (queue.length >= batchSize && !flushing) {
      setImmediate(() => {
        flushOnce().catch(() => {});
      });
    }
  };

  /** @type {Array<{ name: string, sock: dgram.Socket, port: number }>} */
  const sockets = [];
  /** @type {Record<string, { source: string, requestedBytes: number, grantedBytes: number, shortfall: boolean }>} */
  const udpRecvBuffers = {};
  const requestedRecvBytes = Math.max(65536, Number(opts.recvBufferBytes) || 4 * 1024 * 1024);

  const bindSock = async (name, port, hint) => {
    if (port === null || port === undefined) return null;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (err) => { if (opts.onError) opts.onError(err); });
    sock.on('message', (buf, rinfo) => handlePacket(buf, rinfo, hint));
    let grantedRecvBytes = 0;
    await new Promise((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(port, host, () => {
        sock.removeListener('error', reject);
        try {
          sock.setRecvBufferSize(requestedRecvBytes);
        } catch (_err) {
          // OS net.core.rmem_max may cap buffer size; read back actual granted value below
        }
        try {
          grantedRecvBytes = sock.getRecvBufferSize();
        } catch (_err) {
          grantedRecvBytes = 0;
        }
        resolve();
      });
    });
    const bound = sock.address().port;
    const bufInfo = {
      source: name,
      requestedBytes: requestedRecvBytes,
      grantedBytes: grantedRecvBytes,
      shortfall: grantedRecvBytes < requestedRecvBytes,
    };
    udpRecvBuffers[name] = bufInfo;
    if (opts.log) {
      if (bufInfo.shortfall) {
        opts.log.warn(
          {
            event: 'udp_recv_buffer_shortfall',
            source: name,
            port: bound,
            requested_bytes: requestedRecvBytes,
            granted_bytes: grantedRecvBytes,
            hint: 'On Linux hosts set sysctl -w net.core.rmem_max=8388608 to allow 4 MiB SO_RCVBUF',
          },
          'Flow UDP receive buffer capped below requested size by OS kernel'
        );
      } else {
        opts.log.info(
          {
            event: 'udp_recv_buffer_configured',
            source: name,
            port: bound,
            requested_bytes: requestedRecvBytes,
            granted_bytes: grantedRecvBytes,
          },
          'Flow UDP receive buffer configured'
        );
      }
    }
    sockets.push({ name, sock, port: bound });
    return bound;
  };

  const netflowPort = await bindSock('netflow', opts.netflowPort, 'netflow');
  const ipfixPort = await bindSock('ipfix', opts.ipfixPort, 'ipfix');
  const sflowPort = await bindSock('sflow', opts.sflowPort, 'sflow');

  let flushing = false;
  const flushOnce = async () => {
    if (flushing || queue.length === 0) return;
    flushing = true;
    try {
      let drained = 0;
      while (queue.length > 0 && drained < 20) {
        const batch = queue.splice(0, batchSize);
        await opts.onBatch(batch);
        counters.flowsFlushed += batch.length;
        drained += 1;
      }
    } catch (err) {
      if (opts.onError) opts.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      flushing = false;
    }
  };

  const timer = setInterval(() => {
    flushOnce().catch(() => {});
  }, flushMs);
  timer.unref();

  return {
    ports: { netflow: netflowPort, ipfix: ipfixPort, sflow: sflowPort },
    udpRecvBuffers,
    templateCache,
    stats: () => ({
      ...counters,
      queued: queue.length,
      maxQueue,
      templatesCached: templateCache.size,
      templateEvictions: templateCache.evictions,
      udpRecvBuffers,
    }),
    flushOnce,
    close: async () => {
      clearInterval(timer);
      await flushOnce().catch(() => {});
      await Promise.all(
        sockets.map(
          ({ sock }) =>
            new Promise((resolve) => {
              try { sock.close(() => resolve()); } catch (_e) { resolve(); }
            })
        )
      );
    },
  };
}

function toMysqlUtcMs(d) {
  const dt = d instanceof Date ? d : new Date(d || Date.now());
  const iso = dt.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

/**
 * Idempotent batch insert of decoded flows into `TrafficFlows` (`INSERT IGNORE` on `dedup_hash`).
 * Rejects flows whose `exporter_ip` is not a registered device (R-DATA-13).
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, batch: any[], deviceByIp?: Map<string, any> }} ctx
 */
async function ingestFlowBatch({ sequelize, models, batch, deviceByIp }) {
  if (!Array.isArray(batch) || batch.length === 0) return { inserted: 0, skippedUnknown: 0 };
  const ipMap = deviceByIp || (await loadKnownDeviceIpMap(models));
  let inserted = 0;
  let skippedUnknown = 0;
  const valid = [];

  for (const fl of batch) {
    const expIp = normalizeIp(fl.exporter_ip);
    const dev = ipMap.get(expIp);
    if (!dev) {
      skippedUnknown += 1;
      continue;
    }
    const startStr = toMysqlUtcMs(fl.flow_start);
    const endStr = toMysqlUtcMs(fl.flow_end);
    const recvStr = toMysqlUtcMs(fl.received_at);
    const hash = crypto
      .createHash('sha256')
      .update(
        [
          expIp,
          fl.flow_type,
          fl.src_ip,
          fl.dst_ip,
          fl.src_port,
          fl.dst_port,
          fl.protocol,
          fl.bytes,
          fl.packets,
          startStr,
          fl.seq ?? 0,
        ].join('\x1f')
      )
      .digest()
      .subarray(0, 16);
    valid.push([
      expIp,
      dev.id,
      fl.flow_type,
      String(fl.src_ip).slice(0, 45),
      String(fl.dst_ip).slice(0, 45),
      Math.max(0, Math.min(65535, Math.trunc(Number(fl.src_port) || 0))),
      Math.max(0, Math.min(65535, Math.trunc(Number(fl.dst_port) || 0))),
      Math.max(0, Math.min(255, Math.trunc(Number(fl.protocol) || 0))),
      Math.max(0, Math.trunc(Number(fl.bytes) || 0)),
      Math.max(0, Math.trunc(Number(fl.packets) || 0)),
      fl.tcp_flags === null || fl.tcp_flags === undefined ? null : Number(fl.tcp_flags) & 0xff,
      fl.input_if_index === null || fl.input_if_index === undefined ? null : Math.trunc(Number(fl.input_if_index)),
      fl.output_if_index === null || fl.output_if_index === undefined ? null : Math.trunc(Number(fl.output_if_index)),
      fl.sampling_rate === null || fl.sampling_rate === undefined ? null : Math.trunc(Number(fl.sampling_rate)),
      startStr,
      endStr,
      recvStr,
      hash,
    ]);
  }

  for (let i = 0; i < valid.length; i += 500) {
    const chunk = valid.slice(i, i + 500);
    const ph = chunk.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',');
    const flat = chunk.flat();
    const [, affected] = await sequelize.query(
      `INSERT IGNORE INTO TrafficFlows
        (exporter_ip, exporter_device_id, flow_type, src_ip, dst_ip, src_port, dst_port, protocol,
         bytes, packets, tcp_flags, input_if_index, output_if_index, sampling_rate,
         flow_start, flow_end, received_at, dedup_hash)
       VALUES ${ph}`,
      { replacements: flat, type: QueryTypes.INSERT }
    );
    inserted += Number(affected) || 0;
  }

  return { inserted, skippedUnknown };
}

/**
 * Raw NetFlow/IPFIX/sFlow diagnostics payload for the Topology drawer (`TP-15`, `OQ-06`).
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, env: any, limit?: number, hours?: number, deviceId?: number | null }} ctx
 */
async function getNetflowDiagnostics({ sequelize, models, env, limit = 50, hours = 1, deviceId = null }) {
  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
  const winH = Math.min(168, Math.max(1, Number(hours) || 1));
  const now = new Date();
  const sinceStr = toMysqlUtcMs(new Date(now.getTime() - winH * 3600 * 1000));

  const where = ['tf.received_at >= ?'];
  const repl = [sinceStr];
  if (deviceId) {
    where.push('tf.exporter_device_id = ?');
    repl.push(Number(deviceId));
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const [collectors, recent, topTalkers, protocols] = await Promise.all([
    models.CollectorSource.findAll({
      where: { collector_type: ['netflow', 'ipfix', 'sflow'] },
      raw: true,
    }),
    sequelize.query(
      `SELECT tf.*, d.name AS exporter_name
       FROM TrafficFlows tf
       LEFT JOIN Devices d ON d.id = tf.exporter_device_id
       ${whereSql}
       ORDER BY tf.received_at DESC, tf.id DESC
       LIMIT ?`,
      { replacements: [...repl, lim], type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT tf.src_ip, tf.dst_ip, tf.protocol,
              SUM(tf.bytes) AS total_bytes, SUM(tf.packets) AS total_packets, COUNT(*) AS flow_count
       FROM TrafficFlows tf
       ${whereSql}
       GROUP BY tf.src_ip, tf.dst_ip, tf.protocol
       ORDER BY total_bytes DESC
       LIMIT 10`,
      { replacements: repl, type: QueryTypes.SELECT }
    ),
    sequelize.query(
      `SELECT tf.protocol, tf.flow_type, SUM(tf.bytes) AS total_bytes, COUNT(*) AS flow_count
       FROM TrafficFlows tf
       ${whereSql}
       GROUP BY tf.protocol, tf.flow_type
       ORDER BY total_bytes DESC`,
      { replacements: repl, type: QueryTypes.SELECT }
    ),
  ]);

  const hasFlows = /** @type {any[]} */ (recent).length > 0;
  const { evaluateCollectorFreshness } = require('../utils/metrics');
  const flowColState = evaluateCollectorFreshness(collectors, { nowMs: now.getTime(), mode: env.DATA_MODE });
  const freshness =
    flowColState === 'collector_disconnected'
      ? 'collector_disconnected'
      : hasFlows
        ? 'fresh'
        : flowColState === 'fresh'
          ? 'no_data'
          : 'not_configured';

  return {
    meta: { data_mode: env.DATA_MODE, as_of: now.toISOString(), freshness, source: 'mysql' },
    window_hours: winH,
    collectors: collectors.map((c) => ({
      collector_type: c.collector_type,
      instance_id: c.instance_id,
      status: c.status,
      last_heartbeat_at: c.last_heartbeat_at ? new Date(c.last_heartbeat_at).toISOString() : null,
      last_data_at: c.last_data_at ? new Date(c.last_data_at).toISOString() : null,
      stats: c.stats ?? null,
    })),
    top_talkers: /** @type {any[]} */ (topTalkers).map((r) => ({
      src_ip: r.src_ip,
      dst_ip: r.dst_ip,
      protocol: Number(r.protocol),
      total_bytes: Number(r.total_bytes || 0),
      total_packets: Number(r.total_packets || 0),
      flow_count: Number(r.flow_count || 0),
    })),
    protocols: /** @type {any[]} */ (protocols).map((r) => ({
      protocol: Number(r.protocol),
      flow_type: r.flow_type,
      total_bytes: Number(r.total_bytes || 0),
      flow_count: Number(r.flow_count || 0),
    })),
    items: /** @type {any[]} */ (recent).map((r) => ({
      id: Number(r.id),
      exporter_ip: r.exporter_ip,
      exporter_device_id: r.exporter_device_id ? Number(r.exporter_device_id) : null,
      exporter_name: r.exporter_name || null,
      flow_type: r.flow_type,
      src_ip: r.src_ip,
      dst_ip: r.dst_ip,
      src_port: Number(r.src_port),
      dst_port: Number(r.dst_port),
      protocol: Number(r.protocol),
      bytes: Number(r.bytes),
      packets: Number(r.packets),
      tcp_flags: r.tcp_flags !== null ? Number(r.tcp_flags) : null,
      input_if_index: r.input_if_index !== null ? Number(r.input_if_index) : null,
      output_if_index: r.output_if_index !== null ? Number(r.output_if_index) : null,
      sampling_rate: r.sampling_rate !== null ? Number(r.sampling_rate) : null,
      flow_start: new Date(r.flow_start).toISOString(),
      flow_end: new Date(r.flow_end).toISOString(),
      received_at: new Date(r.received_at).toISOString(),
    })),
  };
}

module.exports = {
  TemplateLruCache,
  decodeNetflowV5,
  decodeNetflowV9,
  decodeIpfix,
  decodeSflowV5,
  decodeFlowPacket,
  startFlowServer,
  ingestFlowBatch,
  getNetflowDiagnostics,
};
