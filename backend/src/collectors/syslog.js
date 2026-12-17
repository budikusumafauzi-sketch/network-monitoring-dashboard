'use strict';
// @ts-check

const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');
const { QueryTypes } = require('sequelize');
const { modeKey } = require('../config/redis');

// Verified RFC 5424 regex with STRUCTURED-DATA group 8 (TODO §6 correction; SKILL P-07)
// groups: 1 PRI, 2 VERSION, 3 TIMESTAMP, 4 HOSTNAME, 5 APP-NAME, 6 PROCID, 7 MSGID, 8 STRUCTURED-DATA, 9 MSG
const RFC5424_RE =
  /^<(\d{1,3})>(\d)\s(\S+)\s(\S+)\s(\S+)\s(\S+)\s(\S+)\s(-|(?:\[(?:[^\]\\]|\\.)*\])+)\s?([\s\S]*)$/;
const RFC3164_RE = /^<(\d{1,3})>([A-Z][a-z]{2}\s+\d{1,2}\s\d{2}:\d{2}:\d{2})\s(\S+)\s([\s\S]*)$/;

const DEFAULT_SEVERITY_MAP = Object.freeze({
  0: 'critical',
  1: 'critical',
  2: 'critical',
  3: 'warning',
  4: 'warning',
  5: 'info',
  6: 'info',
  7: 'info',
});

const MAX_PACKET_BYTES = 4096;
const MAX_TCP_LINE_BYTES = 8192;
const MAX_RATE_TRACKED_SOURCES = 10000;

/**
 * Strip IPv4-mapped IPv6 prefix (`::ffff:1.2.3.4` -> `1.2.3.4`).
 * @param {string} addr
 * @returns {string}
 */
function normalizeIp(addr) {
  const s = String(addr || '').trim();
  return s.startsWith('::ffff:') ? s.slice(7) : s;
}

/**
 * Parse RFC 5424 or RFC 3164 syslog line. Returns null on malformed input.
 * @param {string} raw
 * @param {Date} [now]
 */
function parseSyslog(raw, now = new Date()) {
  if (typeof raw !== 'string') return null;
  const line = raw.replace(/\r?\n$/, '').slice(0, MAX_TCP_LINE_BYTES);
  if (!line || line[0] !== '<') return null;

  let m = RFC5424_RE.exec(line);
  if (m) {
    const pri = Number(m[1]);
    if (!Number.isInteger(pri) || pri < 0 || pri > 191) return null;
    const tsRaw = m[3];
    let occurredAt = now;
    if (tsRaw !== '-') {
      const parsedTs = Date.parse(tsRaw);
      if (Number.isFinite(parsedTs)) occurredAt = new Date(parsedTs);
    }
    return {
      format: '5424',
      facility: pri >> 3,
      severity: pri & 7,
      timestamp: tsRaw === '-' ? null : tsRaw,
      occurredAt,
      hostname: m[4] === '-' ? null : m[4].slice(0, 255),
      app: m[5] === '-' ? null : m[5].slice(0, 64),
      procid: m[6] === '-' ? null : m[6].slice(0, 64),
      msgid: m[7] === '-' ? null : m[7].slice(0, 64),
      structured_data: m[8] === '-' ? null : m[8],
      message: m[9].replace(/^\uFEFF/, '').trim(),
    };
  }

  m = RFC3164_RE.exec(line);
  if (m) {
    const pri = Number(m[1]);
    if (!Number.isInteger(pri) || pri < 0 || pri > 191) return null;
    const year = now.getUTCFullYear();
    const parsedTs = Date.parse(`${m[2]} ${year} UTC`);
    const occurredAt = Number.isFinite(parsedTs) ? new Date(parsedTs) : now;
    let body = m[4].trim();
    let app = null;
    const tagMatch = /^([a-zA-Z0-9._/-]{1,48})(?:\[\d+\])?:\s*([\s\S]*)$/.exec(body);
    if (tagMatch) {
      app = tagMatch[1].slice(0, 64);
      body = tagMatch[2].trim();
    }
    return {
      format: '3164',
      facility: pri >> 3,
      severity: pri & 7,
      timestamp: m[2],
      occurredAt,
      hostname: m[3].slice(0, 255),
      app,
      procid: null,
      msgid: null,
      structured_data: null,
      message: body,
    };
  }

  return null;
}

/**
 * Derive normalized `event_class` (`bgp`, `ospf`, `interface`, `auth`, `probe`, `topology`, `security`, `system`).
 * @param {string | null} appName
 * @param {string} message
 * @param {number | null} [facility]
 * @returns {string}
 */
function classifyEventClass(appName, message, facility = null) {
  const text = `${appName || ''} ${message || ''}`.toLowerCase();
  if (/\bbgp\b|neighbor.*(?:idle|established|reset)|as\d{2,}/.test(text)) return 'bgp';
  if (/\bospf\b|adjchg|lsa\b/.test(text)) return 'ospf';
  if (/\blldp\b|\bcdp\b|topology|spanning[- ]tree|\bstp\b/.test(text)) return 'topology';
  if (/\blink[- ]?(?:up|down)|lineproto|updown|interface\s+\S+|gigabit|hundredgig|sfp|crc error/.test(text)) {
    return 'interface';
  }
  if (facility === 4 || facility === 10 || /\bssh\b|\bsshd\b|auth|login|failed password|pam_|radius|tacacs|sudo/.test(text)) {
    return 'auth';
  }
  if (/\bfirewall\b|acl\s+deny|ddos|threat|ids|ips|drop(?:ped)?\s+packet/.test(text)) return 'security';
  if (/\bicmp\b|\bping\b|heartbeat|probe/.test(text)) return 'probe';
  return 'system';
}

/**
 * Compute deterministic 16-byte SHA-256 prefix for `EventLogs.dedup_hash BINARY(16)`.
 * @param {string[]} parts
 * @returns {Buffer}
 */
function computeDedupHash(parts) {
  return crypto.createHash('sha256').update(parts.join('\x1f')).digest().subarray(0, 16);
}

/**
 * Normalize a message for 60-second duplicate collapse (`ADR-18`).
 * @param {string} msg
 * @returns {string}
 */
function normalizeForCollapse(msg) {
  return String(msg || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 512);
}

/**
 * Bounded per-source 1-second sliding counter (`maxPerSec` per source IP).
 */
class PerSourceRateLimiter {
  /**
   * @param {number} maxPerSec
   */
  constructor(maxPerSec = 500) {
    this.maxPerSec = Math.max(1, maxPerSec);
    /** @type {Map<string, { sec: number, count: number }>} */
    this.buckets = new Map();
  }

  /**
   * @param {string} ip
   * @param {number} [nowMs]
   * @returns {boolean} true if allowed, false if rate-limited
   */
  allow(ip, nowMs = Date.now()) {
    const sec = Math.floor(nowMs / 1000);
    const entry = this.buckets.get(ip);
    if (!entry || entry.sec !== sec) {
      if (this.buckets.size >= MAX_RATE_TRACKED_SOURCES) {
        // Evict oldest key to keep Map strictly bounded
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      this.buckets.set(ip, { sec, count: 1 });
      return true;
    }
    if (entry.count >= this.maxPerSec) return false;
    entry.count += 1;
    return true;
  }
}

/**
 * Start a bounded Syslog UDP (and optional TCP) receiver (SKILL P-07, ADR-18, R-DATA-13, R-REL-07).
 * Rejects unknown source IPs, applies per-source rate limiting, and drops newest under overload.
 * @param {{
 *   udpPort?: number,
 *   tcpPort?: number | null,
 *   host?: string,
 *   maxQueue?: number,
 *   batchSize?: number,
 *   flushMs?: number,
 *   maxPerSourcePerSec?: number,
 *   isKnownSource: (ip: string) => boolean,
 *   onBatch: (items: Array<{ raw: string, source_ip: string, received_at: number, transport: 'udp'|'tcp' }>) => Promise<void> | void,
 *   onError?: (err: Error) => void,
 * }} opts
 */
async function startSyslogServer(opts) {
  const host = opts.host || '0.0.0.0';
  const maxQueue = Math.max(10, Number(opts.maxQueue) || 50000);
  const batchSize = Math.max(1, Math.min(2000, Number(opts.batchSize) || 500));
  const flushMs = Math.max(20, Number(opts.flushMs) || 100);
  const limiter = new PerSourceRateLimiter(opts.maxPerSourcePerSec || 500);

  /** @type {Array<{ raw: string, source_ip: string, received_at: number, transport: 'udp'|'tcp' }>} */
  const queue = [];
  const counters = {
    receivedTotal: 0,
    acceptedTotal: 0,
    flushedTotal: 0,
    droppedUnknown: 0,
    droppedOverload: 0,
    droppedRateLimit: 0,
    flushErrors: 0,
  };

  // Track last 5 one-second buckets for smooth raw ingest msg/s reporting
  /** @type {Map<number, number>} */
  const secCounts = new Map();
  const bumpRate = (nowMs) => {
    const s = Math.floor(nowMs / 1000);
    secCounts.set(s, (secCounts.get(s) || 0) + 1);
    for (const k of secCounts.keys()) {
      if (k < s - 10) secCounts.delete(k);
    }
  };

  const acceptLine = (raw, remoteAddr, transport) => {
    const nowMs = Date.now();
    counters.receivedTotal += 1;
    const ip = normalizeIp(remoteAddr);
    if (!opts.isKnownSource(ip)) {
      counters.droppedUnknown += 1;
      if (opts.onDrop) opts.onDrop('unknown_source', 1);
      return false;
    }
    if (!limiter.allow(ip, nowMs)) {
      counters.droppedRateLimit += 1;
      if (opts.onDrop) opts.onDrop('rate_limit', 1);
      return false;
    }
    if (queue.length >= maxQueue) {
      counters.droppedOverload += 1;
      if (opts.onDrop) opts.onDrop('overload', 1);
      return false;
    }
    bumpRate(nowMs);
    counters.acceptedTotal += 1;
    queue.push({ raw, source_ip: ip, received_at: nowMs, transport });
    if (queue.length >= batchSize && !flushing) {
      setImmediate(() => {
        flushOnce(false).catch(() => {});
      });
    }
    return true;
  };

  const udpSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udpSock.on('error', (err) => {
    if (opts.onError) opts.onError(err);
  });
  udpSock.on('message', (buf, rinfo) => {
    const raw = buf.toString('utf8', 0, Math.min(buf.length, MAX_PACKET_BYTES));
    acceptLine(raw, rinfo.address, 'udp');
  });

  const requestedRecvBytes = Math.max(65536, Number(opts.recvBufferBytes) || 4 * 1024 * 1024);
  let grantedRecvBytes = 0;
  await new Promise((resolve, reject) => {
    udpSock.once('error', reject);
    udpSock.bind(opts.udpPort ?? 5514, host, () => {
      udpSock.removeListener('error', reject);
      try {
        udpSock.setRecvBufferSize(requestedRecvBytes);
      } catch (_err) {
        // OS net.core.rmem_max may cap buffer size; read back actual granted value below
      }
      try {
        grantedRecvBytes = udpSock.getRecvBufferSize();
      } catch (_err) {
        grantedRecvBytes = 0;
      }
      resolve();
    });
  });
  const boundUdpPort = udpSock.address().port;
  const udpRecvBuffer = {
    source: 'syslog',
    requestedBytes: requestedRecvBytes,
    grantedBytes: grantedRecvBytes,
    shortfall: grantedRecvBytes < requestedRecvBytes,
  };
  if (opts.log) {
    if (udpRecvBuffer.shortfall) {
      opts.log.warn(
        {
          event: 'udp_recv_buffer_shortfall',
          source: 'syslog',
          port: boundUdpPort,
          requested_bytes: requestedRecvBytes,
          granted_bytes: grantedRecvBytes,
          hint: 'On Linux hosts set sysctl -w net.core.rmem_max=8388608 to allow 4 MiB SO_RCVBUF',
        },
        'Syslog UDP receive buffer capped below requested size by OS kernel'
      );
    } else {
      opts.log.info(
        {
          event: 'udp_recv_buffer_configured',
          source: 'syslog',
          port: boundUdpPort,
          requested_bytes: requestedRecvBytes,
          granted_bytes: grantedRecvBytes,
        },
        'Syslog UDP receive buffer configured'
      );
    }
  }

  /** @type {net.Server | null} */
  let tcpServer = null;
  let boundTcpPort = null;
  /** @type {Set<net.Socket>} */
  const tcpSockets = new Set();

  if (opts.tcpPort !== undefined && opts.tcpPort !== null) {
    tcpServer = net.createServer((socket) => {
      const ip = normalizeIp(socket.remoteAddress || '');
      if (!opts.isKnownSource(ip)) {
        counters.droppedUnknown += 1;
        socket.destroy();
        return;
      }
      tcpSockets.add(socket);
      let buf = '';
      socket.setEncoding('utf8');
      socket.setTimeout(60000);
      socket.on('timeout', () => socket.destroy());
      socket.on('data', (chunk) => {
        buf += chunk;
        if (buf.length > MAX_TCP_LINE_BYTES * 8) {
          counters.droppedOverload += 1;
          buf = '';
          socket.destroy();
          return;
        }
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, Math.min(nl, MAX_TCP_LINE_BYTES)).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line.length > 0) acceptLine(line, ip, 'tcp');
          nl = buf.indexOf('\n');
        }
      });
      socket.on('close', () => {
        if (buf.trim().length > 0) acceptLine(buf.slice(0, MAX_TCP_LINE_BYTES), ip, 'tcp');
        tcpSockets.delete(socket);
      });
      socket.on('error', () => {
        tcpSockets.delete(socket);
      });
    });

    await new Promise((resolve, reject) => {
      tcpServer.once('error', reject);
      tcpServer.listen(opts.tcpPort, host, () => {
        tcpServer.removeListener('error', reject);
        resolve();
      });
    });
    const addr = tcpServer.address();
    boundTcpPort = typeof addr === 'object' && addr ? addr.port : opts.tcpPort;
  }

  let flushing = false;
  /**
   * Drain queued syslog messages into BullMQ batches.
   * When `drainPartial` is false (size-triggered), drains only full `batchSize` chunks so incoming
   * packets during `await onBatch` do not emit tiny 1-10 row micro-batches that amplify MySQL fsyncs.
   * When `drainPartial` is true (timer/shutdown), drains full chunks plus at most one partial tail.
   */
  const flushOnce = async (drainPartial = true) => {
    if (flushing || queue.length === 0) return;
    flushing = true;
    try {
      let drained = 0;
      let drainedPartial = false;
      while (queue.length > 0 && drained < 20) {
        if (queue.length < batchSize) {
          if (!drainPartial || drainedPartial) break;
          drainedPartial = true;
        }
        const batch = queue.splice(0, batchSize);
        await opts.onBatch(batch);
        counters.flushedTotal += batch.length;
        drained += 1;
      }
    } catch (err) {
      counters.flushErrors += 1;
      if (opts.onError) opts.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      flushing = false;
    }
  };

  const timer = setInterval(() => {
    flushOnce().catch(() => {});
  }, flushMs);
  timer.unref();

  const stats = () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let sum5 = 0;
    for (let s = nowSec - 4; s <= nowSec; s += 1) sum5 += secCounts.get(s) || 0;
    return {
      ...counters,
      queued: queue.length,
      maxQueue,
      bufferPct: Number(((queue.length / maxQueue) * 100).toFixed(2)),
      rawIngestRatePerSec: Number((sum5 / 5).toFixed(2)),
      udpPort: boundUdpPort,
      tcpPort: boundTcpPort,
      udpRecvBuffer,
    };
  };

  const close = async () => {
    clearInterval(timer);
    await flushOnce().catch(() => {});
    await new Promise((resolve) => {
      try {
        udpSock.close(() => resolve());
      } catch (_err) {
        resolve();
      }
    });
    if (tcpServer) {
      for (const s of tcpSockets) s.destroy();
      await new Promise((resolve) => tcpServer.close(() => resolve()));
    }
  };

  return { udpPort: boundUdpPort, tcpPort: boundTcpPort, udpRecvBuffer, stats, flushOnce, close };
}

/**
 * Load known device IP -> `{ id, name, hostname }` allowlist map (R-DATA-13).
 * @param {any} models
 * @returns {Promise<Map<string, { id: number, name: string, hostname: string | null }>>}
 */
async function loadKnownDeviceIpMap(models) {
  const rows = await models.Device.findAll({
    attributes: ['id', 'name', 'hostname', 'ip_address'],
    raw: true,
  });
  const map = new Map();
  for (const r of rows) {
    if (r.ip_address) {
      map.set(normalizeIp(r.ip_address), { id: r.id, name: r.name, hostname: r.hostname || null });
    }
  }
  return map;
}

/**
 * Read `logs.severity_map` and `logs.min_persist_severity` from `SystemSettings`.
 * @param {any} models
 */
async function readLogSettings(models) {
  const rows = await models.SystemSetting.findAll({
    where: { setting_key: ['logs.severity_map', 'logs.min_persist_severity', 'logs.anonymize'] },
    raw: true,
  });
  const map = Object.fromEntries(rows.map((r) => [r.setting_key, r.value]));
  const sevMap = { ...DEFAULT_SEVERITY_MAP, ...(map['logs.severity_map'] || {}) };
  const minPersist = Number.isInteger(Number(map['logs.min_persist_severity']))
    ? Number(map['logs.min_persist_severity'])
    : 6;
  const anonymize = map['logs.anonymize'] !== undefined ? Boolean(map['logs.anonymize']) : true;
  return { severityMap: sevMap, minPersistSeverity: minPersist, anonymize };
}

/**
 * Parse, filter, collapse duplicates (60s window), and persist a batch of raw syslog packets
 * into `EventLogs`, updating raw ingest counters in Redis (`ADR-18`, `I-08`).
 * @param {{
 *   sequelize: import('sequelize').Sequelize,
 *   models: any,
 *   redis?: any,
 *   env: { DATA_MODE: string },
 *   batch: Array<{ raw: string, source_ip: string, received_at?: number, transport?: string }>,
 *   deviceByIp?: Map<string, { id: number, name: string, hostname: string | null }>,
 *   settings?: { severityMap: Record<string, 'critical'|'warning'|'info'>, minPersistSeverity: number },
 *   collapseWindowSec?: number,
 * }} ctx
 */
async function ingestSyslogBatch(ctx) {
  const { sequelize, models, redis, env, batch } = ctx;
  if (!Array.isArray(batch) || batch.length === 0) {
    return { received: 0, inserted: 0, collapsed: 0, filteredDebug: 0, parseErrors: 0, droppedUnknown: 0 };
  }

  const deviceByIp = ctx.deviceByIp || (await loadKnownDeviceIpMap(models));
  const settings = ctx.settings || (await readLogSettings(models));
  const collapseWindowSec = Math.max(5, Number(ctx.collapseWindowSec) || 60);
  const now = new Date();

  let inserted = 0;
  let collapsed = 0;
  let filteredDebug = 0;
  let parseErrors = 0;
  let droppedUnknown = 0;
  const createdForRealtime = [];

  // Record raw ingest rate in Redis per 1-second bucket (separates raw rate from persisted rows, I-08)
  if (redis) {
    const secKey = modeKey(env.DATA_MODE, 'logs', 'raw_ingest', Math.floor(now.getTime() / 1000));
    await redis.incrby(secKey, batch.length).catch(() => {});
    await redis.expire(secKey, 120).catch(() => {});
  }

  // In-batch collapse map before hitting DB/Redis
  /** @type {Map<string, any>} */
  const grouped = new Map();

  for (const item of batch) {
    const ip = normalizeIp(item.source_ip);
    const dev = deviceByIp.get(ip);
    if (!dev) {
      droppedUnknown += 1;
      continue;
    }

    const recvDate = item.received_at ? new Date(item.received_at) : now;
    const parsed = parseSyslog(item.raw, recvDate);
    if (!parsed) {
      parseErrors += 1;
      continue;
    }

    // ADR-18: drop severity > min_persist_severity (e.g. severity 7 debug by default)
    if (parsed.severity > settings.minPersistSeverity) {
      filteredDebug += 1;
      continue;
    }

    const mappedSeverity = settings.severityMap[String(parsed.severity)] || DEFAULT_SEVERITY_MAP[parsed.severity] || 'info';
    const message = parsed.message || '(empty syslog message)';
    const normMsg = normalizeForCollapse(message);
    const collapseBucket = Math.floor(parsed.occurredAt.getTime() / (collapseWindowSec * 1000));
    const collapseKey = `${dev.id}:${mappedSeverity}:${collapseBucket}:${normMsg}`;

    const existing = grouped.get(collapseKey);
    if (existing) {
      existing.occurrence_count += 1;
      collapsed += 1;
      continue;
    }

    const eventClass = classifyEventClass(parsed.app, message, parsed.facility);
    const dedupHash = computeDedupHash([
      'syslog',
      String(dev.id),
      ip,
      String(collapseBucket),
      mappedSeverity,
      normMsg,
    ]);

    grouped.set(collapseKey, {
      collapseKey,
      device_id: dev.id,
      device_name: dev.name,
      source_type: 'syslog',
      severity: mappedSeverity,
      syslog_facility: parsed.facility,
      syslog_severity: parsed.severity,
      hostname: parsed.hostname || dev.hostname || dev.name,
      source_ip: ip,
      app_name: parsed.app,
      event_class: eventClass,
      message,
      raw_payload: {
        format: parsed.format,
        transport: item.transport || 'udp',
        facility: parsed.facility,
        syslog_severity: parsed.severity,
        timestamp: parsed.timestamp,
        procid: parsed.procid,
        msgid: parsed.msgid,
        structured_data: parsed.structured_data,
        raw: item.raw.slice(0, MAX_PACKET_BYTES),
      },
      occurrence_count: 1,
      occurred_at: parsed.occurredAt,
      ingested_at: now,
      dedup_hash: dedupHash,
      data_source: 'syslog',
    });
  }

  // R-DB-06 / T-fix-16: sort rows deterministically by dedup_hash and commit the full batch inside a
  // single READ COMMITTED transaction (<=500 rows/chunk -> 1 ACID fsync per batch instead of 3), with
  // transient ER_LOCK_DEADLOCK / lock-wait retry so full MySQL durability stays intact at p95 <= 2s.
  const rowsToWrite = Array.from(grouped.values()).sort((a, b) => Buffer.compare(a.dedup_hash, b.dedup_hash));
  const CHUNK_SIZE = 500;
  if (rowsToWrite.length > 0) {
    const chunkPayloads = [];
    for (let i = 0; i < rowsToWrite.length; i += CHUNK_SIZE) {
      const chunk = rowsToWrite.slice(i, i + CHUNK_SIZE);
      const ph = chunk.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',');
      const replacements = [];
      for (const row of chunk) {
        const isoOcc = row.occurred_at.toISOString();
        const isoIng = row.ingested_at.toISOString();
        const occStr = `${isoOcc.slice(0, 10)} ${isoOcc.slice(11, 23)}`;
        const ingStr = `${isoIng.slice(0, 10)} ${isoIng.slice(11, 23)}`;
        replacements.push(
          row.device_id,
          row.source_type,
          row.severity,
          row.syslog_facility,
          row.syslog_severity,
          row.hostname,
          row.source_ip,
          row.app_name,
          row.event_class,
          row.message,
          JSON.stringify(row.raw_payload),
          row.occurrence_count,
          occStr,
          ingStr,
          row.dedup_hash,
          row.data_source
        );
      }
      chunkPayloads.push({ chunk, ph, replacements });
    }

    // Multi-row bulk upsert via unique `dedup_hash` (T-fix-11 / T-fix-16).
    // MySQL ON DUPLICATE KEY UPDATE reports affectedRows = freshInserts + 2 * updatedDuplicates.
    let txResults = [];
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        txResults = await sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
          const out = [];
          for (const cp of chunkPayloads) {
            const [firstInsertId, affected] = await sequelize.query(
              `INSERT INTO EventLogs
                (device_id, source_type, severity, syslog_facility, syslog_severity, hostname, source_ip, app_name,
                 event_class, message, raw_payload, occurrence_count, occurred_at, ingested_at, dedup_hash, data_source)
               VALUES ${cp.ph}
               ON DUPLICATE KEY UPDATE
                occurrence_count = occurrence_count + VALUES(occurrence_count),
                ingested_at = VALUES(ingested_at)`,
              {
                replacements: cp.replacements,
                type: QueryTypes.INSERT,
                transaction,
              }
            );
            out.push({ chunk: cp.chunk, firstInsertId, affected });
          }
          return out;
        });
        break;
      } catch (err) {
        const code = err?.original?.code || err?.parent?.code || err?.code || '';
        const isDeadlock = code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT';
        if (!isDeadlock || attempt >= 4) throw err;
        await new Promise((r) => setTimeout(r, 15 * attempt + Math.floor(Math.random() * 25)));
      }
    }

    for (const { chunk, firstInsertId, affected } of txResults) {
      const affectedNum = Number(affected) || 0;
      const chunkDupes = Math.max(0, Math.min(chunk.length, affectedNum - chunk.length));
      const chunkInserted = Math.max(0, chunk.length - chunkDupes);
      collapsed += chunkDupes;
      inserted += chunkInserted;

      if (chunkInserted > 0 && createdForRealtime.length < 25) {
        let nextId = Number(firstInsertId) || 0;
        for (const row of chunk) {
          if (createdForRealtime.length >= 25) break;
          createdForRealtime.push({
            id: nextId,
            code: `EVT-${nextId}`,
            device_id: row.device_id,
            device_name: row.device_name,
            source_type: row.source_type,
            severity: row.severity,
            event_class: row.event_class,
            hostname: row.hostname,
            app_name: row.app_name,
            message: row.message,
            occurrence_count: row.occurrence_count,
            occurred_at: row.occurred_at.toISOString(),
          });
          nextId += 1;
        }
      }
    }
  }

  if (redis && createdForRealtime.length > 0) {
    await redis
      .publish(
        modeKey(env.DATA_MODE, 'realtime'),
        JSON.stringify({
          rooms: ['page:logs', 'page:overview'],
          event: 'v1:log.batch',
          coalesceKey: 'log.batch',
          payload: { items: createdForRealtime.slice(0, 50), as_of: now.toISOString() },
        })
      )
      .catch(() => {});
  }

  return {
    received: batch.length,
    inserted,
    collapsed,
    filteredDebug,
    parseErrors,
    droppedUnknown,
  };
}

module.exports = {
  RFC5424_RE,
  RFC3164_RE,
  DEFAULT_SEVERITY_MAP,
  normalizeIp,
  parseSyslog,
  classifyEventClass,
  computeDedupHash,
  normalizeForCollapse,
  PerSourceRateLimiter,
  startSyslogServer,
  loadKnownDeviceIpMap,
  readLogSettings,
  ingestSyslogBatch,
};
