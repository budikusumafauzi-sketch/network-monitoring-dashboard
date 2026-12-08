---
name: noc-engineering
description: Step-by-step engineering playbooks for the Network Monitoring Dashboard (NOC) project. Use when implementing or reviewing collectors (ICMP, SNMPv3, syslog, NetFlow/IPFIX/sFlow, LLDP/CDP), the alert engine, auth/JWT, Socket.IO, BullMQ jobs, Redis caching, Sequelize migrations and deterministic seeders, React charts and topology, Docker/Nginx/CI, OpenTelemetry/Prometheus, and the verification procedures (visual fidelity, load, real-device tests).
---

# SKILL — NOC Engineering Playbooks

> Load only the playbook you need (AGENTS §5). Every playbook states its **rules**, **steps**, a **reference snippet**, and **verification**. Snippets are reference skeletons: re-verify library APIs against `node_modules/<pkg>` before relying on them (AGENTS §9). You never ask the owner (AGENTS §0); decide, log, continue.

Index: P-01 migration · P-02 endpoint · P-03 queue job · P-04 ICMP · P-05 SNMPv3 · P-06 bandwidth · P-07 syslog · P-08 NetFlow/IPFIX/sFlow · P-09 topology discovery · P-10 alert engine · P-11 Socket.IO · P-12 cache · P-13 rate limit · P-14 JWT/refresh · P-15 secrets crypto · P-16 seeder · P-17 React data flow · P-18 Chart.js · P-19 topology UI · P-20 Docker/Nginx · P-21 CI · P-22 OpenTelemetry · P-23 Prometheus · P-24 SQL tuning · P-25 visual QA · P-26 real-device test · P-27 load/soak · P-28 graceful shutdown · P-29 backup · P-30 capability probe.

---

## P-01 Sequelize migration (rules R-DB-01…04)

Steps: name `NNNN-description.js` (SCHEMA §11 id) → guard every DDL with `describeTable`/`showIndex` (MySQL DDL is not transactional) → write `down` → run up/down/up on a scratch DB.

```js
'use strict';
/** M-004 (excerpt): add Devices columns idempotently. */
module.exports = {
  async up(qi, Sequelize) {
    const cols = await qi.describeTable('Devices');
    if (!cols.device_type) {
      await qi.addColumn('Devices', 'device_type', {
        type: Sequelize.ENUM('router', 'switch', 'firewall', 'access_point', 'server'),
        allowNull: false,
        defaultValue: 'server',
      });
    }
    const idx = await qi.showIndex('Devices');
    if (!idx.some((i) => i.name === 'devices_device_type')) {
      await qi.addIndex('Devices', ['device_type'], { name: 'devices_device_type' });
    }
  },
  async down(qi) {
    const idx = await qi.showIndex('Devices');
    if (idx.some((i) => i.name === 'devices_device_type')) await qi.removeIndex('Devices', 'devices_device_type');
    const cols = await qi.describeTable('Devices');
    if (cols.device_type) await qi.removeColumn('Devices', 'device_type');
  },
};
```

Verify: `npm run db:migrate && npm run db:migrate:undo:all && npm run db:migrate` succeeds; `DESCRIBE <table>` matches SCHEMA.

## P-02 Endpoint: route → validate → controller → service (R-API-02, R-SEC-03, R-CODE-07, ADR-04)

Boundary: **Zod** validates the JSON body (and env, socket payloads, frontend data); **express-validator** (retained core technology) validates params, query, and headers. No field is validated twice. Steps: validators → `authorize(permission)` → thin controller → service (DB) → explicit serializer (R-API-12) → tests (success, 400, 401, 403, 429).

```js
// middleware/validate.js
const { validationResult } = require('express-validator');

/** Zod for the JSON body. */
const validateBody = (schema) => (req, _res, next) => {
  try {
    req.body = schema.parse(req.body);
    next();
  } catch (err) {
    next(err); // ZodError -> errorHandler -> 400 VALIDATION_ERROR
  }
};

/** express-validator results for params/query/headers: put the chains before this checker. */
const checkRequest = (req, _res, next) => {
  const result = validationResult(req);
  if (result.isEmpty()) return next();
  return next(Object.assign(new Error('Invalid request'), {
    status: 400,
    code: 'VALIDATION_ERROR',
    details: result.array().map((e) => ({ path: e.path, message: e.msg })),
  }));
};

// routes/devices.js (excerpt)
//   const { param } = require('express-validator');
//   router.put('/:id', authorize('devices:write'),
//     param('id').isInt({ min: 1 }).toInt(), checkRequest, validateBody(DeviceUpdate), controller.update);

// middleware/errorHandler.js (excerpt)
const { ZodError } = require('zod');
function errorHandler(err, req, res, _next) {
  if (err instanceof ZodError) {
    return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Invalid request', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  }
  const status = err.status || 500;
  if (status >= 500 && req.log) req.log.error({ err }, 'unhandled error');
  return res.status(status).json({ success: false, code: err.code || 'INTERNAL', message: status < 500 ? err.message : 'Internal server error', details: status < 500 ? err.details : undefined });
}

module.exports = { validateBody, checkRequest, errorHandler };
```

Zod 4 note (verified on 4.6.7): string-format helpers are top-level (`z.ipv4()`, `z.ipv6()`, `z.email()`, `z.url()`); `z.string().ip()` no longer exists. `.strict()` on an object rejects unknown keys such as a forged `role`.

Express note: the project stays on **Express 4** (R-GOV-05; verified on 4.22.3, where express-validator sanitizers such as `.toInt()` write back to `req.params`/`req.query`). On Express 5 `req.query` is read-only, so sanitized values must be read with `matchedData(req)`; an Express 5 upgrade is an explicit task, never incidental.

Verified end to end (Express 4.22.3 + Zod 4.6.7 + express-validator): valid request → 200 with `id` sanitized to a number; bad param, bad body (including a forged `role`), and bad query → 400 `VALIDATION_ERROR` with `details`; a thrown 5xx → generic message with no leaked text.

Verify: table-driven endpoint tests; a bad `:id`, a bad body, and a bad query all return the same `VALIDATION_ERROR` shape; responses never contain `password_hash`, `*_enc`, or stack traces.

## P-03 BullMQ queue and worker with idempotency, jittered backoff (R-REL-02/04/05)

Steps: shared Redis options (`maxRetriesPerRequest: null`) → deterministic `jobId` → custom backoff with jitter → bounded retention → worker with concurrency, error logging, metrics → scheduler via `upsertJobScheduler` (verify name in the installed BullMQ docs).

```js
const { Queue, Worker } = require('bullmq');
const IORedis = require('ioredis');

const mode = process.env.DATA_MODE;
const connection = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
const prefix = `bull-${mode}`;

const jitter = (ms) => Math.round(ms * (0.5 + Math.random())); // 0.5x..1.5x
const defaultJobOptions = {
  attempts: 3,
  backoff: { type: 'custom', delay: 2000 },
  removeOnComplete: 1000,
  removeOnFail: 5000,
};

const icmpQueue = new Queue('icmp-probe', { connection, prefix, defaultJobOptions: { ...defaultJobOptions, attempts: 1 } });

async function enqueueIcmp(deviceId, intervalSec) {
  const bucket = Math.floor(Date.now() / (intervalSec * 1000));
  // same jobId in the same bucket => BullMQ ignores the duplicate (idempotent)
  return icmpQueue.add('probe', { deviceId }, { jobId: `icmp:${deviceId}:${bucket}` });
}

function startIcmpWorker(processor) {
  const worker = new Worker('icmp-probe', processor, {
    connection,
    prefix,
    concurrency: 20,
    settings: {
      backoffStrategy: (attemptsMade, _type, _err, job) => {
        const base = (job && job.opts && job.opts.backoff && job.opts.backoff.delay) || 2000;
        return jitter(Math.min(60000, base * 2 ** (attemptsMade - 1)));
      },
    },
  });
  worker.on('failed', (job, err) => console.error('job failed', job && job.id, err.message)); // use Pino in real code
  return worker;
}

module.exports = { enqueueIcmp, startIcmpWorker };
```

Verify: enqueue the same `(deviceId,bucket)` twice → one job; kill worker mid-job → job retried; failed jobs visible in metrics (`noc_queue_jobs{state="failed"}`).

Verified in BullMQ 6.7: `Queue.upsertJobScheduler`, `Worker` option `settings.backoffStrategy`, and a **built-in** `jitter` fraction on `BackoffOptions` all exist. Prefer the built-in form `backoff: { type: 'exponential', delay: 2000, jitter: 0.5 }` and keep the custom strategy only if you need a cap (the 60 s cap above).

Behavior to design around (observed in the test): while a completed job is still retained (`removeOnComplete: 1000`), adding the same `jobId` is ignored. That is exactly what bucketed ids want (one probe per device per bucket). A user-triggered `poll-now` must **not** reuse the bucket id; give it its own id from the request's `Idempotency-Key` (`icmp:{deviceId}:now:{key}`) so it runs once per key but is never swallowed by the scheduled job.

## P-04 ICMP probe with `ping` (R-DATA-11, R-REL-01)

Steps: probe 3× with 0.2 s spacing and a hard timeout → derive RTT list (use `res.times` if present, else parse `res.output`) → compute `rtt`, `jitter`, `loss` → map failures to `ERR_TIMEOUT`/`UNREACHABLE`. Docker needs `iputils` and the `ping_group_range` sysctl (R-INF-04). Verify the result fields in `node_modules/ping/lib` first.

```js
const ping = require('ping');

function parseTimes(output) {
  const out = [];
  const re = /time[=<]\s*([\d.]+)\s*ms/gi;
  let m;
  while ((m = re.exec(output || '')) !== null) out.push(parseFloat(m[1]));
  return out;
}

function summarize(times, sent) {
  const ok = times.length;
  const rtt = ok ? times.reduce((a, b) => a + b, 0) / ok : null;
  let jitter = null;
  if (ok >= 2) {
    let s = 0;
    for (let i = 1; i < ok; i += 1) s += Math.abs(times[i] - times[i - 1]);
    jitter = s / (ok - 1);
  }
  return { sent, lost: sent - ok, loss_pct: ((sent - ok) / sent) * 100, rtt_ms: rtt, jitter_ms: jitter, status: ok > 0 ? 'up' : 'down' };
}

async function probeIcmp(host, { probes = 3, timeoutSec = 2, pinger = ping } = {}) {
  // `pinger` is injectable so the "down" paths can be tested deterministically (see Verify)
  const res = await pinger.promise.probe(host, { timeout: timeoutSec, min_reply: probes, extra: ['-i', '0.2'] });
  const times = Array.isArray(res.times) ? res.times.map(Number) : parseTimes(res.output);
  const s = summarize(times, probes);
  if (s.status === 'down') s.error_code = /unreachable/i.test(res.output || '') ? 'UNREACHABLE' : 'ERR_TIMEOUT';
  return s;
}

module.exports = { probeIcmp, summarize, parseTimes };
```

Verified against `ping` 0.4.4 on Linux: the result object has `alive`, `output`, `times[]` (numbers, ms), `avg`, `packetLoss` (string), and `-c`/`-W` come from `min_reply`/`timeout`. Verify: unit-test `summarize` (0, 1, 3 replies; loss; jitter). Integration: loopback `127.0.0.1` → up with 3 replies. **Do not use reserved/unroutable addresses (e.g. TEST-NET `192.0.2.1`) as "down" targets** — some networks and proxies answer them (observed: it replied in the build sandbox). For the down path inject a fake `pinger` (`{ promise: { probe: async () => ({ alive: false, times: [], output: 'Destination Host Unreachable' }) } }` → `UNREACHABLE`; empty output → `ERR_TIMEOUT`) or put a fake `ping` script first in `PATH` for the container-level test.

## P-05 SNMPv3 with `net-snmp` (R-SEC-09, R-REL-06)

Steps: decrypt profile (P-15) → `createV3Session` with timeout/retries → request OIDs → convert values (Counter64 arrives as a Buffer) → **always** `session.close()` in `finally`.

```js
const snmp = require('net-snmp');

function openSession(device, cred) {
  const user = {
    name: cred.username,
    level: cred.security_level === 'authPriv' ? snmp.SecurityLevel.authPriv : snmp.SecurityLevel.authNoPriv,
    authProtocol: snmp.AuthProtocols[cred.auth_protocol],
    authKey: cred.authKey,
    privProtocol: cred.priv_protocol ? snmp.PrivProtocols[cred.priv_protocol] : undefined,
    privKey: cred.privKey,
  };
  return snmp.createV3Session(device.ip_address, user, { port: device.snmp_port || 161, timeout: 3000, retries: 1, version: snmp.Version3 });
}

const getAsync = (session, oids) =>
  new Promise((resolve, reject) => session.get(oids, (err, varbinds) => (err ? reject(err) : resolve(varbinds))));

function toBigInt(v) {
  if (Buffer.isBuffer(v)) return v.length ? BigInt('0x' + v.toString('hex')) : 0n;
  return BigInt(v);
}

async function readIdentity(device, cred) {
  const session = openSession(device, cred);
  try {
    const vbs = await getAsync(session, ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.3.0', '1.3.6.1.2.1.1.5.0']);
    const bad = vbs.find((vb) => snmp.isVarbindError(vb));
    if (bad) throw new Error(snmp.varbindError(bad));
    return { sysDescr: String(vbs[0].value), sysUpTimeTicks: Number(vbs[1].value), sysName: String(vbs[2].value) };
  } finally {
    session.close();
  }
}

module.exports = { openSession, getAsync, toBigInt, readIdentity };
```

Reference OIDs (verify each with `snmpwalk` on the target — R-DATA-12): sysDescr `1.3.6.1.2.1.1.1.0`, sysUpTime `…1.3.0`, sysName `…1.5.0`; ifTable `1.3.6.1.2.1.2.2.1` (ifDescr .2, ifSpeed .5, ifPhysAddress .6, ifAdminStatus .7, ifOperStatus .8, ifInDiscards .13, ifInErrors .14, ifOutDiscards .19, ifOutErrors .20); ifXTable `1.3.6.1.2.1.31.1.1.1` (ifName .1, ifHCInOctets .6, ifHCInUcastPkts .7, ifHCOutOctets .10, ifHCOutUcastPkts .11, ifHighSpeed .15, ifAlias .18); hrProcessorLoad `1.3.6.1.2.1.25.3.3.1.2`; hrStorage `1.3.6.1.2.1.25.2.3.1`; tcpOutSegs `1.3.6.1.2.1.6.11.0`, tcpRetransSegs `1.3.6.1.2.1.6.12.0`; BGP4-MIB bgpPeerState `1.3.6.1.2.1.15.3.1.2` (6 = established); OSPF ospfNbrState `1.3.6.1.2.1.14.10.1.6` (8 = full); ENTITY-MIB entPhysicalSoftwareRev `1.3.6.1.2.1.47.1.1.1.1.10`, entPhysicalModelName `…1.13`. Vendor CPU OIDs (Cisco/Juniper/Fortinet) are **capability-probed** (P-30); absent → `unsupported`.

Verify: integration against an `snmpd` v3 container (R-TEST-04); wrong key → error surfaced, session closed (no leaked sockets: `lsof`/handle count stable over 1,000 calls).

## P-06 Bandwidth from counters (R-DATA-10)

```js
const TWO32 = 2n ** 32n;

/**
 * @param {{octets: bigint, ts: number}} prev
 * @param {{octets: bigint, ts: number}} curr  ts in ms (real collection time)
 * @param {{bits?: 32|64, speedBps?: number}} opt
 * @returns {number|null} bits per second, or null when the sample must be dropped
 */
function rateBps(prev, curr, { bits = 64, speedBps } = {}) {
  const dt = (curr.ts - prev.ts) / 1000;
  if (!(dt > 0)) return null;
  let delta = curr.octets - prev.octets;
  if (delta < 0n) {
    if (bits === 32) delta += TWO32; // wrap
    else return null; // 64-bit decrease = counter reset
  }
  const bps = (Number(delta) * 8) / dt;
  if (speedBps && bps > speedBps * 1.1) return null; // impossible rate
  return bps;
}

module.exports = { rateBps };
```

Tests (table-driven): normal; 32-bit wrap; 64-bit reset → null; `dt = 0` → null; rate above 110% of speed → null; first sample (no prev) → null.

## P-07 Syslog: parse RFC 5424 / RFC 3164 and a bounded UDP listener (R-REL-07, ADR-18)

```js
const dgram = require('dgram');

// groups: 1 PRI, 2 VERSION, 3 TIMESTAMP, 4 HOSTNAME, 5 APP-NAME, 6 PROCID, 7 MSGID, 8 STRUCTURED-DATA ('-' or [..][..]), 9 MSG
const RFC5424 = /^<(\d{1,3})>(\d)\s(\S+)\s(\S+)\s(\S+)\s(\S+)\s(\S+)\s(-|(?:\[(?:[^\]\\]|\\.)*\])+)\s?([\s\S]*)$/;
const RFC3164 = /^<(\d{1,3})>([A-Z][a-z]{2}\s+\d{1,2}\s\d{2}:\d{2}:\d{2})\s(\S+)\s([\s\S]*)$/;

function parseSyslog(raw) {
  let m = RFC5424.exec(raw);
  if (m) {
    const pri = Number(m[1]);
    return { facility: pri >> 3, severity: pri & 7, timestamp: m[3], hostname: m[4], app: m[5], msgid: m[7], structured_data: m[8] === '-' ? null : m[8], message: m[9].replace(/^\uFEFF/, '').trim(), format: '5424' };
  }
  m = RFC3164.exec(raw);
  if (m) {
    const pri = Number(m[1]);
    return { facility: pri >> 3, severity: pri & 7, timestamp: m[2], hostname: m[3], app: null, message: m[4].trim(), format: '3164' };
  }
  return null; // counted as parse_error
}

function startSyslogServer({ port, maxQueue = 20000, onBatch, isKnownSource }) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const queue = [];
  let dropped = 0;
  sock.on('message', (buf, rinfo) => {
    if (!isKnownSource(rinfo.address)) { dropped += 1; return; }
    if (queue.length >= maxQueue) { dropped += 1; return; } // drop-newest under overload, counted
    queue.push({ raw: buf.toString('utf8', 0, 4096), source_ip: rinfo.address, received_at: Date.now() });
  });
  const timer = setInterval(() => {
    if (queue.length) onBatch(queue.splice(0, 500));
  }, 200);
  sock.bind(port);
  return {
    stats: () => ({ queued: queue.length, dropped }),
    close: () => { clearInterval(timer); sock.close(); },
  };
}

module.exports = { parseSyslog, startSyslogServer };
```

Rules: collapse identical `(device, normalized message)` within 60 s (`occurrence_count`); drop severity 7 by default; map severity via `logs.severity_map`; keep original in `raw_payload`; `dedup_hash` over `(source_ip, timestamp, message)`.

Verify: unit tests with real sample lines for both formats; `echo "<34>1 2026-12-03T14:28:42.108Z backup-nas-01 daemon - - - Connection timeout" | nc -u -w1 127.0.0.1 5514` creates one `EventLogs` row (R-DATA-16).

## P-08 NetFlow v5/v9/IPFIX and sFlow (ADR-08, R-DATA-13)

**License:** never use GPL packages (`node-netflowv9` rejected). Write the decoder in `collectors/decoders.js`.

NetFlow v5 is fixed-format: header 24 bytes (version u16, count u16, sysUptime u32, unixSecs u32, unixNsecs u32, flowSequence u32, engineType u8, engineId u8, samplingInterval u16), then `count` records of 48 bytes.

```js
function decodeNetflowV5(buf) {
  if (buf.length < 24 || buf.readUInt16BE(0) !== 5) return null;
  const count = buf.readUInt16BE(2);
  if (buf.length < 24 + count * 48) return null;
  const sysUptime = buf.readUInt32BE(4);
  const unixSecs = buf.readUInt32BE(8);
  const ip = (o) => `${buf[o]}.${buf[o + 1]}.${buf[o + 2]}.${buf[o + 3]}`;
  const flows = [];
  for (let i = 0; i < count; i += 1) {
    const o = 24 + i * 48;
    const first = buf.readUInt32BE(o + 24);
    const last = buf.readUInt32BE(o + 28);
    const base = unixSecs * 1000 - sysUptime;
    flows.push({
      src_ip: ip(o), dst_ip: ip(o + 4),
      input_if_index: buf.readUInt16BE(o + 12), output_if_index: buf.readUInt16BE(o + 14),
      packets: buf.readUInt32BE(o + 16), bytes: buf.readUInt32BE(o + 20),
      flow_start: new Date(base + first), flow_end: new Date(base + last),
      src_port: buf.readUInt16BE(o + 32), dst_port: buf.readUInt16BE(o + 34),
      tcp_flags: buf[o + 37], protocol: buf[o + 38],
    });
  }
  return { version: 5, flows };
}

module.exports = { decodeNetflowV5 };
```

NetFlow v9 (version 9) and IPFIX (version 10) are template-based: parse template sets (v9 FlowSet id 0; IPFIX set id 2), cache templates keyed by `(exporterIP, observationDomainId or sourceId, templateId)` with a **bounded** LRU (max 1,000 templates, TTL 30 min), decode data sets (id ≥ 256) with the cached template. Field ids used (identical in NetFlow v9 and IPFIX IANA registry): 1 bytes, 2 packets, 4 protocol, 6 tcp flags, 7 src port, 8 src IPv4, 10 ingress ifIndex, 11 dst port, 12 dst IPv4, 14 egress ifIndex, 21 last-switched, 22 first-switched, 27 src IPv6, 28 dst IPv6. Unknown template → drop and count (`noc_ingest_messages_total{outcome="no_template"}`). Reject exporters not registered as devices (R-DATA-13). Enforce per-exporter 5,000 flows/s.

sFlow v5: evaluate `sflow` (MIT) with `npm view` + source review; if unsuitable, decode datagram header and `FLOW_SAMPLE`/`EXPANDED_FLOW_SAMPLE` records minimally (sampled packet header → IPs/ports/protocol, scale by sampling rate).

Verify: fixtures with captured packets (commit small `.bin` fixtures); a generator script sends v5/v9/IPFIX packets to the collector; row appears in `TrafficFlows` with expected bytes/packets.

## P-09 Topology discovery via LLDP/CDP (R-DATA-12, R-SEC-18)

Steps: for each device whose capability probe says `lldp`/`cdp` is `ok`, walk `lldpRemTable` (`1.0.8802.1.1.2.1.4.1.1`: chassisId .5, portId .7, portDesc .8, sysName .9) and/or the CDP cache (`1.3.6.1.4.1.9.9.23.1.2.1.1`: address .4, deviceId .6, devicePort .7, platform .8) → resolve the neighbor to a known device by chassis MAC / management IP / name → upsert link; mark links not seen for 3 cycles as `down`; write a topology `EventLogs` row on add/remove/change.

```js
const crypto = require('crypto');

/** Stable key so A<->B and B<->A are the same link. */
function linkKey(a, b) {
  const [x, y] = [`${a.deviceId}:${a.ifIndex || 0}`, `${b.deviceId}:${b.ifIndex || 0}`].sort();
  return crypto.createHash('sha256').update(`${x}|${y}`).digest('hex');
}

module.exports = { linkKey };
```

Verify: `lldpd` container fixture → link appears with `source='lldp'`; unplug (stop container) → link `down` after 3 cycles; "Last Auto-Discovery" age updates.

## P-10 Alert engine: dedup, flap damping, SLA, outbox (R-DB-06/07, R-REL-15, ADR-15)

Steps: on each state change/sweep → evaluate rule (consecutive failures from `DeviceStates`) → open alert atomically using the unique `active_key` → write `AlertEvents` + `OutboxEvents` in the same transaction → dispatcher publishes after commit. Flap damping: suppress open/close pairs shorter than `alerting.flap_damping_sec` via a Redis key with TTL (history still recorded).

```js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set(['ER_LOCK_DEADLOCK', 'ER_DUP_ENTRY']);
const isRetryable = (e) =>
  !!e && (e.name === 'SequelizeUniqueConstraintError' || (e.parent && RETRYABLE.has(e.parent.code)) || (e.original && RETRYABLE.has(e.original.code)));

/**
 * Pattern proven under 20 concurrent transactions (a naive "INSERT, on duplicate UPDATE in the same
 * transaction" deadlocks in InnoDB because the failed INSERT keeps a shared lock):
 * 1) UPDATE the open alert first (direct exclusive lock), 2) INSERT only if nothing was updated,
 * 3) on duplicate/deadlock roll back and retry with a NEW transaction (R-DB-06, max 4 attempts, jittered).
 */
async function openAlert(deps, data, attempt = 1) {
  const { sequelize, models } = deps;
  try {
    return await sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (t) => {
      const [bumped] = await models.Alert.update(
        { occurrence_count: sequelize.literal('occurrence_count + 1'), last_seen_at: new Date() },
        { where: { active_key: data.dedup_key }, transaction: t },
      );
      if (bumped > 0) return { created: false };
      const alert = await models.Alert.create({ ...data, status: 'open', active_key: data.dedup_key }, { transaction: t });
      await models.AlertEvent.create({ alert_id: alert.id, event_type: 'detected', detail: { rule_id: data.rule_id } }, { transaction: t });
      await models.OutboxEvent.create({ aggregate_type: 'alert', aggregate_id: String(alert.id), event_type: 'alert.created', payload: { id: alert.id }, status: 'pending', available_at: new Date() }, { transaction: t });
      return { alert, created: true };
    });
  } catch (err) {
    if (attempt < 4 && isRetryable(err)) {
      await sleep(Math.round(10 * attempt * (0.5 + Math.random())));
      return openAlert(deps, data, attempt + 1);
    }
    throw err;
  }
}

async function resolveAlert({ sequelize, models }, id, userId) {
  return sequelize.transaction(async (t) => {
    const alert = await models.Alert.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
    if (!alert || alert.status === 'resolved') return alert;
    await alert.update({ status: 'resolved', resolved_by: userId, resolved_at: new Date(), active_key: null }, { transaction: t });
    await models.AlertEvent.create({ alert_id: id, event_type: 'resolved', actor_user_id: userId }, { transaction: t });
    await models.OutboxEvent.create({ aggregate_type: 'alert', aggregate_id: String(id), event_type: 'alert.resolved', payload: { id }, status: 'pending', available_at: new Date() }, { transaction: t });
    return alert;
  });
}

module.exports = { openAlert, resolveAlert };
```

SLA/escalation sweep (every 5 s, `alert-eval`): select `status='open' AND sla_due_at < NOW() AND escalated=0` with `FOR UPDATE SKIP LOCKED` (MySQL 8) → set `escalated=1`, `escalation_level+1` → `AlertEvents('escalated')` → outbox. Notification delivery uses `delivery_key` unique to stay idempotent across retries.

Verify (proven in the build sandbox against a MySQL-compatible server): 20 concurrent `openAlert` calls for one target → exactly 1 alert row, `occurrence_count = 20`, 1 `detected` event, 1 outbox row; double `resolveAlert` → one `resolved` event, `active_key` NULL; the same target can re-open as a new row after resolution. Also: run two workers against one failing device → exactly one alert row; kill the process between commit and publish → outbox dispatcher still publishes once; flapping device (down/up/down within 60 s) → one alert, no storm.

## P-11 Socket.IO: auth, rooms, batching, Redis adapter (R-API-05, R-REL-12)

```js
const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');

const ROOM_PERMS = { 'page:overview': 'view', 'page:devices': 'view', 'page:topology': 'view', 'page:logs': 'view', 'page:alerts': 'view' };

function createRealtime(httpServer, { verifyToken, redisPub, redisSub, corsOrigins, flushMs = 1000 }) {
  const io = new Server(httpServer, {
    transports: ['websocket'],
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 10000,
    pingTimeout: 20000,
    cors: { origin: corsOrigins },
  });
  io.adapter(createAdapter(redisPub, redisSub));

  io.use(async (socket, next) => {
    try {
      socket.data.user = await verifyToken(socket.handshake.auth && socket.handshake.auth.token);
      next();
    } catch (_e) {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    let tokens = 20; // simple per-connection inbound limiter
    const refill = setInterval(() => { tokens = 20; }, 1000);
    socket.on('v1:subscribe', (payload, ack) => {
      if (tokens-- <= 0) return;
      const rooms = Array.isArray(payload && payload.rooms) ? payload.rooms.slice(0, 20) : [];
      for (const r of rooms) if (ROOM_PERMS[r] || /^device:\d+$/.test(r)) socket.join(r);
      if (typeof ack === 'function') ack({ ok: true });
    });
    socket.on('v1:rtt.ping', (_p, ack) => { if (typeof ack === 'function') ack(Date.now()); });
    socket.on('disconnect', () => clearInterval(refill));
  });

  // batching: coalesce by key, flush periodically; latest value wins (drops stale updates)
  const pending = new Map();
  const emitBatched = (room, event, key, value) => pending.set(`${room}|${event}|${key}`, { room, event, value });
  const timer = setInterval(() => {
    const byTarget = new Map();
    for (const { room, event, value } of pending.values()) {
      const k = `${room}|${event}`;
      if (!byTarget.has(k)) byTarget.set(k, { room, event, items: [] });
      byTarget.get(k).items.push(value);
    }
    pending.clear();
    for (const { room, event, items } of byTarget.values()) io.to(room).emit(event, items.slice(0, 200));
  }, flushMs);

  return { io, emitBatched, close: () => { clearInterval(timer); return io.close(); } };
}

module.exports = { createRealtime };
```

Verify: unauthenticated connect rejected; a client cannot join unauthorized rooms; two api replicas + Redis adapter deliver one event to a client connected to the other replica; flood test (R-REL-12) does not grow memory.

## P-12 Redis cache with stampede protection (ARCH §6)

```js
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cached(redis, key, ttlSec, loader) {
  const hit = await redis.get(key);
  if (hit) return JSON.parse(hit);
  const lockKey = `${key}:lock`;
  const gotLock = await redis.set(lockKey, '1', 'EX', 5, 'NX');
  if (!gotLock) {
    for (let i = 0; i < 10; i += 1) { // wait for the winner (max ~500 ms)
      await sleep(50);
      const v = await redis.get(key);
      if (v) return JSON.parse(v);
    }
  }
  try {
    const value = await loader();
    await redis.set(key, JSON.stringify(value), 'EX', ttlSec);
    return value;
  } finally {
    if (gotLock) await redis.del(lockKey);
  }
}

module.exports = { cached };
```

Keys follow ARCH §6.1 and always include the mode prefix. Verify: 100 concurrent requests → loader runs once per TTL window.

## P-13 Rate limiting with a Redis store (R-SEC-15)

```js
const { rateLimit } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');

function makeLimiter(redis, mode, { name, windowMs, limit, keyGenerator }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    store: new RedisStore({ sendCommand: (...args) => redis.call(...args), prefix: `${mode}:rl:${name}:` }),
    handler: (_req, res) => res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many requests' }),
  });
}

module.exports = { makeLimiter };
```

Note: when you supply a custom `keyGenerator` that uses the client IP, use the IPv6-safe helper exported by the installed `express-rate-limit` version (check its README) and set Express `trust proxy` correctly behind Nginx. Limits per ARCH §8. Verify: the N+1-th request gets 429 with a `RateLimit` header; counters survive an api restart (Redis).

## P-14 JWT access token + rotating refresh token (R-SEC-04)

```js
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function signAccess(user, sid, env) {
  return jwt.sign({ sid }, env.JWT_SECRET, { algorithm: 'HS256', expiresIn: `${env.ACCESS_TTL_MIN}m`, subject: String(user.id), issuer: env.JWT_ISSUER, audience: env.JWT_AUDIENCE, jwtid: crypto.randomUUID() });
}

function verifyAccess(token, env) {
  return jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'], issuer: env.JWT_ISSUER, audience: env.JWT_AUDIENCE });
}

const newRefreshToken = () => crypto.randomBytes(32).toString('base64url');

/** Rotation with reuse detection. Returns { token, userId } or throws. */
async function rotateRefresh({ sequelize, models }, presented, ttlDays) {
  return sequelize.transaction(async (t) => {
    const row = await models.RefreshToken.findOne({ where: { token_hash: sha256(presented) }, transaction: t, lock: t.LOCK.UPDATE });
    if (!row) throw Object.assign(new Error('invalid refresh token'), { status: 401 });
    if (row.revoked_at) {
      // a rotated/revoked token was presented again => assume theft, revoke the whole family
      await models.RefreshToken.update({ revoked_at: new Date(), revoked_reason: 'reuse_detected' }, { where: { family_id: row.family_id, revoked_at: null }, transaction: t });
      throw Object.assign(new Error('refresh token reuse'), { status: 401 });
    }
    if (row.expires_at < new Date()) throw Object.assign(new Error('refresh token expired'), { status: 401 });
    const token = newRefreshToken();
    const next = await models.RefreshToken.create({
      user_id: row.user_id, family_id: row.family_id, token_hash: sha256(token),
      created_at: new Date(), last_used_at: new Date(), expires_at: new Date(Date.now() + ttlDays * 86400000),
    }, { transaction: t });
    await row.update({ revoked_at: new Date(), revoked_reason: 'rotated', replaced_by_id: next.id }, { transaction: t });
    return { token, userId: row.user_id };
  });
}

module.exports = { signAccess, verifyAccess, newRefreshToken, rotateRefresh, sha256 };
```

Cookie: `res.cookie('rt', token, { httpOnly: true, secure: true, sameSite: 'strict', path: '/api/auth', maxAge })`. Require header `X-Requested-With: noc` on refresh/logout. Verify: tampered `alg:none` token rejected; reused refresh revokes the family; expired token rejected; role change takes effect within the permission-cache TTL (30 s).

## P-15 Secret encryption (R-SEC-08, ADR-09)

```js
const crypto = require('crypto');

/** keyring: { k1: Buffer(32), k2: Buffer(32) }, activeKid: 'k1' */
function encrypt(plain, keyring, activeKid) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyring[activeKid], iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['enc', 'v1', activeKid, iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

function decrypt(blob, keyring) {
  const [tag, ver, kid, iv, authTag, ct] = blob.split(':');
  if (tag !== 'enc' || ver !== 'v1' || !keyring[kid]) throw new Error('unsupported ciphertext');
  const d = crypto.createDecipheriv('aes-256-gcm', keyring[kid], Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(authTag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
```

Rotation: add `k2`, set active to `k2`, re-encrypt rows in a job, then retire `k1`. Verify: round-trip test; tamper one byte → throws; DB column never contains plaintext (SQL `LIKE` check).

## P-16 Deterministic seeder (R-DATA-03, SCHEMA §10)

```js
/** mulberry32: small deterministic PRNG. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const anchorTime = (now = Date.now()) => Math.floor(now / 300000) * 300000; // floor to 5 minutes

module.exports = { mulberry32, anchorTime };
```

Steps: refuse unless `DATA_MODE=demo` → read/record `DEMO_ANCHOR` → insert in dependency order inside transactions → explicit ids for named rows → generate the rest from `mulberry32(0x4E4F43)` → set `data_source='seed'` → assert expected counts (SCHEMA §10 last paragraph) → re-run must produce identical row counts (idempotent: delete-by-marker then insert).

## P-17 React data flow: REST first, socket patches the cache (ARCH §6.2)

```ts
// lib/socket.ts + a page hook (TypeScript)
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../lib/api';
import { useSocket } from '../app/providers';

const DeviceState = z.object({ id: z.number(), status: z.enum(['up', 'down', 'warning', 'unknown']), rtt_ms: z.number().nullable() });
type DeviceState = z.infer<typeof DeviceState>;

export function useDevices(params: Record<string, string>) {
  const qc = useQueryClient();
  const socket = useSocket();
  const q = useQuery({ queryKey: ['devices', params], queryFn: () => api.get('/api/v1/devices', { params }).then((r) => r.data) });

  useEffect(() => {
    if (!socket) return;
    socket.emit('v1:subscribe', { rooms: ['page:devices'] });
    const onState = (items: unknown[]) => {
      const parsed = items.map((i) => DeviceState.safeParse(i)).filter((p) => p.success).map((p) => (p as { data: DeviceState }).data);
      qc.setQueriesData({ queryKey: ['devices'] }, (old: any) => {
        if (!old) return old;
        const byId = new Map(parsed.map((p) => [p.id, p]));
        return { ...old, items: old.items.map((d: any) => (byId.has(d.id) ? { ...d, ...byId.get(d.id) } : d)) };
      });
    };
    socket.on('v1:device.state', onState);
    socket.on('connect', () => qc.invalidateQueries({ queryKey: ['devices'] })); // refetch after reconnect
    return () => { socket.off('v1:device.state', onState); };
  }, [socket, qc]);

  return q;
}
```

Rules: validate every socket payload with Zod (R-CODE-07); access token lives in memory (R-SEC-05); show `DataStateChip` from `meta.freshness`. Verify: component test with a mocked socket; kill the API → chip shows `Offline`/`stale`, UI does not crash.

## P-18 Chart.js real-time area chart (DESIGN OV-18, AL-19)

```ts
import type { ChartOptions, ChartData } from 'chart.js';

export function bandwidthData(points: { ts: number; in_bps: number; out_bps: number }[]): ChartData<'line'> {
  return {
    datasets: [
      { label: 'DL', data: points.map((p) => ({ x: p.ts, y: p.in_bps })), borderColor: '#00E5FF', backgroundColor: 'rgba(0,229,255,0.25)', fill: true, pointRadius: 0, borderWidth: 2, cubicInterpolationMode: 'monotone' },
      { label: 'UL', data: points.map((p) => ({ x: p.ts, y: p.out_bps })), borderColor: '#A2EEFF', backgroundColor: 'rgba(162,238,255,0.12)', fill: true, pointRadius: 0, borderWidth: 2, cubicInterpolationMode: 'monotone' },
    ],
  };
}

export const bandwidthOptions: ChartOptions<'line'> = {
  responsive: true,
  maintainAspectRatio: false,
  parsing: false,
  normalized: true,
  animation: { duration: 250 },
  interaction: { mode: 'index', intersect: false },
  plugins: { legend: { display: false }, decimation: { enabled: true, algorithm: 'lttb', samples: 600 } },
  scales: {
    x: { type: 'time', grid: { color: 'rgba(255,255,255,0.04)' }, ticks: { color: '#849396', maxTicksLimit: 8 } },
    y: { min: 0, grid: { color: 'rgba(255,255,255,0.06)' }, ticks: { color: '#849396' } },
  },
};
```

Note: the `time` scale needs a date adapter (`chartjs-adapter-date-fns` or similar — verify license/engines with `npm view` and register it), or use category labels. Register only the Chart.js components you use. The PEAK marker and the spike-curve tooltip are small custom plugins. Verify: 7-day range (≤ 600 points after decimation) renders < 100 ms; y never below 0.

## P-19 Topology UI with `@xyflow/react` (DESIGN §6.2)

Rules: define `nodeTypes`/`edgeTypes` **outside** components (stable references), memoize node components, `onlyRenderVisibleElements`, positions from `topology_meta` else a deterministic layered layout (group order → rows), no layout work in render.

```ts
import { memo } from 'react';
import { ReactFlow, Handle, Position, type NodeProps, type EdgeProps, BaseEdge, getStraightPath } from '@xyflow/react';

const DeviceNode = memo(({ data }: NodeProps) => (
  <div className={`noc-node ${data.status === 'down' ? 'is-down' : ''}`}>
    <Handle type="target" position={Position.Top} />
    <div className="noc-node__icon" />
    <div className="noc-node__name">{data.label}</div>
    <div className="noc-node__sub">{data.ip} • {data.rtt ?? '—'}</div>
    <Handle type="source" position={Position.Bottom} />
  </div>
));

const LinkEdge = memo((p: EdgeProps) => {
  const [path] = getStraightPath(p);
  return (
    <>
      <BaseEdge path={path} style={{ stroke: p.data?.down ? '#FFB4AB' : '#00E5FF', strokeWidth: p.data?.class === 'backbone_100g' ? 3 : 1.5, strokeDasharray: p.data?.redundant ? '6 4' : undefined }} />
      {p.data?.particles && !p.data?.reducedMotion && (
        <circle r="2.5" fill="#C3F5FF"><animateMotion dur={`${p.data.durationSec}s`} repeatCount="indefinite" path={path} /></circle>
      )}
    </>
  );
});

const nodeTypes = { device: DeviceNode };
const edgeTypes = { link: LinkEdge };
export const Topology = (props: any) => <ReactFlow nodeTypes={nodeTypes} edgeTypes={edgeTypes} onlyRenderVisibleElements {...props} />;
```

Particles: ≤ 6 per link, ≤ 300 total, speed ∝ utilization, off under `prefers-reduced-motion`. Verify: 58 nodes / 74 links hold 60 fps on a mid laptop; zoom controls map to viewport zoom 1.0 = 100%.

## P-20 Docker, Compose, Nginx (R-INF-01…06)

Backend Dockerfile skeleton (one image, three commands):

```dockerfile
FROM node:22-alpine AS deps
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
RUN apk add --no-cache iputils tini
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY backend/ ./
USER node
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:5000/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini","--"]
CMD ["node","--max-old-space-size=384","server.js"]
```

Compose rules: `worker` adds `sysctls: ["net.ipv4.ping_group_range=0 2147483647"]`; `mysql` command flags `--character-set-server=utf8mb4 --slow_query_log=1 --long_query_time=0.5`; **do not set `MYSQL_USER=root`** (use a non-root app user created via `MYSQL_USER`/`MYSQL_PASSWORD` + root password in a separate secret); healthchecks with `depends_on: condition: service_healthy`; `stop_grace_period: 30s`; limits via `deploy.resources.limits`.

Nginx essentials:

```nginx
limit_req_zone $binary_remote_addr zone=api:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=auth:10m rate=5r/s;
limit_conn_zone $binary_remote_addr zone=conn:10m;
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
  listen 443 ssl http2;
  ssl_protocols TLSv1.2 TLSv1.3;
  client_max_body_size 1m;
  limit_conn conn 30;
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  add_header Content-Security-Policy "default-src 'self'; connect-src 'self' wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'" always;

  location /api/auth/ { limit_req zone=auth burst=10 nodelay; proxy_pass http://api:5000; }
  location /api/      { limit_req zone=api burst=40 nodelay;  proxy_pass http://api:5000; proxy_read_timeout 60s; }
  location /socket.io/ {
    proxy_pass http://api:5000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 3600s;
  }
  location / { root /usr/share/nginx/html; try_files $uri /index.html; }
}
```

Verify: `docker compose config` valid; `docker compose up` → all healthchecks green; `curl -k https://localhost/health/ready`; WebSocket upgrade works; burst requests return 429/503 from Nginx; Trivy scan has no unaddressed critical findings.

## P-21 CI pipeline skeleton (R-INF-08)

```yaml
name: ci
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    services:
      mysql:
        image: mysql:8.0
        env: { MYSQL_ROOT_PASSWORD: ci-root, MYSQL_DATABASE: noc_test }
        ports: ['3306:3306']
        options: >-
          --health-cmd="mysqladmin ping -h 127.0.0.1 -pci-root" --health-interval=5s --health-timeout=5s --health-retries=20
      redis:
        image: redis:7-alpine
        ports: ['6379:6379']
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm, cache-dependency-path: '**/package-lock.json' }
      - run: npm ci --prefix backend && npm ci --prefix frontend
      - run: npm run lint --prefix backend && npm run lint --prefix frontend
      - run: npm test --prefix backend
        env: { DATA_MODE: demo, DB_HOST: 127.0.0.1, DB_NAME_DEMO: noc_test, DB_USER: root, DB_PASSWORD: ci-root, REDIS_URL: 'redis://127.0.0.1:6379' }
      - run: npm test --prefix frontend && npm run build --prefix frontend
      - run: npm audit --omit=dev --audit-level=high --prefix backend
```

Add: migration up/down/up step, seeder test step, secret scan (gitleaks or GitHub secret scanning), image build + Trivy. Verify: a deliberately failing test turns the pipeline red (then revert).

## P-22 OpenTelemetry bootstrap (R-OBS-02)

```js
// src/platform/otel.js — load first: node --require ./src/platform/otel.js server.js
const { NodeSDK } = require('@opentelemetry/sdk-node');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');

if (process.env.OTEL_SDK_DISABLED !== 'true') {
  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || 'noc-api',
    traceExporter: new OTLPTraceExporter({ url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT }),
    instrumentations: [getNodeAutoInstrumentations({ '@opentelemetry/instrumentation-fs': { enabled: false } })],
  });
  sdk.start();
  process.on('SIGTERM', () => { sdk.shutdown().catch(() => {}); });
}
```

Add `trace_id` from `trace.getActiveSpan()?.spanContext().traceId` to Pino logs (mixin) and into `EventLogs.trace_id`. Packages require Node ≥ 22.15 (verify engines). Verify: a request produces a trace in Tempo; the Logs Inspector shows the same `trace_id`.

## P-23 Prometheus metrics (R-OBS-03)

```js
const client = require('prom-client');

const register = new client.Registry();
client.collectDefaultMetrics({ register });

const httpDuration = new client.Histogram({
  name: 'noc_http_request_duration_seconds', help: 'API latency', labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5], registers: [register],
});
const ingest = new client.Counter({ name: 'noc_ingest_messages_total', help: 'Ingested messages', labelNames: ['source', 'outcome'], registers: [register] });

function metricsMiddleware(req, res, next) {
  const end = httpDuration.startTimer();
  res.on('finish', () => end({ method: req.method, route: (req.route && req.route.path) || 'unmatched', status: res.statusCode }));
  next();
}

module.exports = { register, httpDuration, ingest, metricsMiddleware };
```

Expose `register.metrics()` on the internal metrics port only (R-OBS-03). Keep label cardinality bounded (route templates, never raw URLs). Verify: `curl 127.0.0.1:9101/metrics` lists every metric in ARCH §11.

## P-24 SQL tuning procedure (R-DB-08/09)

1. Enable slow log (`long_query_time=0.5`). 2. For each query in SCHEMA §13 run `EXPLAIN ANALYZE <query>` (MySQL 8). 3. Reject `type=ALL`, filesort on large sets, rows examined ≫ rows returned. 4. Add/adjust a composite index (equality columns first, then range/sort) in a migration. 5. Count queries per request in tests (Sequelize `logging` counter) to catch N+1. 6. Fragmentation: `SELECT table_name, data_free/data_length FROM information_schema.tables WHERE table_schema=DATABASE()`; act only above 30%. Record before/after timings as evidence.

## P-25 Visual fidelity QA (R-TEST-07, DESIGN §11)

```js
// scripts/visual-diff.js — dev dependency: puppeteer-core (system Chromium) or Playwright, pngjs, pixelmatch
const fs = require('fs');
const { PNG } = require('pngjs');

async function diff(actualPath, expectedPath, maskBoxes, threshold = 0.1) {
  const { default: pixelmatch } = await import('pixelmatch'); // ESM-only package
  const a = PNG.sync.read(fs.readFileSync(actualPath));
  const e = PNG.sync.read(fs.readFileSync(expectedPath));
  const w = Math.min(a.width, e.width);
  const h = Math.min(a.height, e.height);
  for (const img of [a, e]) for (const m of maskBoxes) for (let y = m.y; y < Math.min(h, m.y + m.h); y += 1) for (let x = m.x; x < Math.min(w, m.x + m.w); x += 1) {
    const i = (y * img.width + x) * 4; img.data[i] = img.data[i + 1] = img.data[i + 2] = 0; img.data[i + 3] = 255;
  }
  const out = new PNG({ width: w, height: h });
  const bad = pixelmatch(a.data, e.data, out.data, w, h, { threshold });
  return { ratio: bad / (w * h), diffPng: PNG.sync.write(out) };
}

module.exports = { diff };
```

Procedure: start DEMO with `DEMO_FREEZE=1` → log in as the demo admin → for each page open at 1292 px, wait for network idle + fonts, screenshot → mask dynamic regions → fail if `ratio > 0.08` → save diff PNGs → also re-sample token colors from `DESIGN MASTER` with Pillow/`sharp` and update DESIGN §2 where estimates were used (R-GOV-06 correction). Evidence goes to `DOKUMEN INFORMASI/_evidence/visual/`.

## P-26 Real-device integration test (owner network; R-SEC-18, R-TEST-04)

Prerequisites (document as `BLOCKED-EXTERNAL` if missing — never ask): a Linux host on the device LAN, device with SNMPv3 user, syslog/NetFlow export pointing to the collector, DNS/IP reachability.

1. ICMP: `ping -c 3 <ip>` from the host, then confirm the UI RTT within ±1 ms of the shell result.
2. SNMPv3: `snmpwalk -v3 -l authPriv -u <user> -a SHA -A <auth> -x AES -X <priv> <ip> 1.3.6.1.2.1.1` → matches `Devices` identity; `ifHCInOctets` delta ×8/Δt matches UI bandwidth within 5%.
3. Syslog: on the device `logger`-equivalent or config change → row in `EventLogs` within 5 s.
4. NetFlow/IPFIX/sFlow: generate traffic (`iperf3`) → `TrafficFlows` bytes ≈ iperf3 bytes (sampling-adjusted).
5. LLDP/CDP: link appears in Topology with the correct ports; unplug cable → link `down`, alert, notification.
6. Failure drill: power off/disable device interface → status `down` after the configured consecutive failures, alert `ALT-…` with timeline and notification; restore → auto-resolve.
Capture each command output and the matching UI screenshot as evidence. Unsupported protocols are recorded as `Unsupported` in the device capability record and in `DOKUMEN INFORMASI/10-…` (R-DATA-12).

## P-27 Load, soak, and leak testing (R-TEST-08, R-REL-06/09/10)

Commands (examples): `npx autocannon -c 100 -d 60 -H "Authorization: Bearer $TOKEN" https://localhost/api/v1/overview` (target p95 ≤ 300 ms, 0 errors); a Node script opening 500 Socket.IO clients subscribing to `page:overview` for 30 min; syslog flood `2,000 msg/s` for 10 min via a UDP generator; flow flood `5,000 flows/s`. Watch: `process_resident_memory_bytes`, heap used trend (must plateau), `nodejs_eventloop_lag_seconds`, DB pool in-use, queue backlog, MySQL `Threads_connected`, Redis memory, `node_sockstat_TCP_tw` (TIME_WAIT), disk write latency. Leak hunt: `node --heapsnapshot-signal=SIGUSR2` (compare two snapshots), `--max-old-space-size` set; kill Redis and MySQL mid-test and confirm recovery without duplicates. Record graphs/numbers in the task report.

## P-28 Graceful shutdown (R-REL-08)

```js
function installShutdown({ server, io, workers = [], queues = [], sequelize, redis, log, graceMs = 25000 }) {
  let closing = false;
  const stop = async (signal) => {
    if (closing) return;
    closing = true;
    log.info({ signal }, 'shutting down');
    const force = setTimeout(() => { log.error('forced exit'); process.exit(1); }, graceMs + 3000);
    force.unref();
    try {
      await new Promise((resolve) => server.close(resolve)); // stop accepting
      if (io) await io.close();
      await Promise.all(workers.map((w) => w.close())); // waits for running jobs
      await Promise.all(queues.map((q) => q.close()));
      await sequelize.close();
      await redis.quit();
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'shutdown error');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

module.exports = { installShutdown };
```

Verify: `docker compose stop` exits within the grace period, no job is lost (it is retried), exit code 0.

## P-29 Backup and restore (R-DB-12, SCHEMA §15)

Backup script core: `mysqldump --single-transaction --routines --triggers -h "$DB_HOST" -u "$BACKUP_USER" -p"$BACKUP_PASSWORD" "$DB_NAME" | gzip > "backups/${DB_NAME}-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"`. Restore into an empty scratch database, run SCHEMA §14 integrity queries, compare row counts, record the timing (RTO evidence). Never print passwords; read from env.

## P-30 Capability probe (R-DATA-05/12, AGENTS §9)

Run on device add and every 300 s. For each capability issue a minimal read and classify: `ok` (valid value), `unsupported` (`noSuchObject`/`noSuchInstance`/`endOfMibView`/timeout on that OID only), `not_configured` (needs credentials/exporter that is absent), `error` (transport failure). Store the object in `DeviceStates.capabilities` with a timestamp; UI elements read it (DESIGN §4.4). Probes: ICMP echo; SNMP `sysDescr`; CPU (`hrProcessorLoad` walk, then vendor OIDs by `sysObjectID` prefix); memory (`hrStorage` RAM row); LLDP (`lldpRemTable` first row), CDP (`cdpCacheTable` first row); BGP (`bgpPeerState` walk); OSPF (`ospfNbrState` walk); TCP (`tcpOutSegs` get); flows (exporter packets seen in the last 5 min from the device IP). Never assume: absence of evidence is `unsupported` or `not_configured`, shown honestly.

---

## Verification log (executed 3 Dec 2026 in the document-build sandbox; re-run in CI)

| Playbook | What was executed | Result |
|---|---|---|
| P-02 | Express 4.22.3 + Zod 4.6.7 + express-validator: valid, bad param, bad body (+ forged `role`), bad query, generic 5xx | pass (on Express 5 query sanitizers do not write back, see P-02 note) |
| P-03 | BullMQ 6.7.12 + real Redis: same `(device,bucket)` enqueued twice | 1 job processed; `upsertJobScheduler`, `settings.backoffStrategy`, built-in `backoff.jitter` exist |
| P-04 | `ping` 0.4.4 with real `ping`: loopback; fake pinger for unreachable/timeout/partial loss | `times[]`, `packetLoss` present; all paths correct |
| P-05 | `net-snmp` 3.29.3 API surface only (no SNMP agent available) | `createV3Session`, `SecurityLevel`, `AuthProtocols` (`sha`…`sha512`), `PrivProtocols` (`aes`, `aes256b`, `aes256r`) match SCHEMA §4; **agent-level test still required (T-104)** |
| P-06 | 5 table cases (normal, 32-bit wrap, 64-bit reset, `Δt=0`, impossible rate) | pass |
| P-07 | RFC 5424 (nil and real structured data, BOM) and RFC 3164 | pass after fix (see TODO §Document Corrections) |
| P-08 | synthetic NetFlow v5 packet | decodes IPs, ports, counters, flags, duration |
| P-09 | `linkKey` symmetry and port sensitivity | pass |
| P-10 | 20 concurrent transactions on MariaDB 10.11 (MySQL-compatible), resolve, re-open, `FOR UPDATE SKIP LOCKED` | pass after fix; **must be re-run on MySQL 8 in CI (T-021)** |
| P-11 | Socket.IO 4.8.4 + Redis adapter 8.3.0: bad token, room authorization, batching, RTT ack, cross-instance delivery | pass |
| P-12 | 50 concurrent `cached()` calls (fake Redis with `SET NX`) | loader ran once |
| P-13 | `express-rate-limit` 8.7.5 + `rate-limit-redis` 6.0.2 + real Redis | 200,200,200,429,429; `ipKeyGenerator` helper exists |
| P-14 | sign/verify, wrong audience, `alg:none`, refresh token shape | pass; `rotateRefresh` DB path **not executed** (T-010) |
| P-15 | round trip, key rotation, tamper detection, no plaintext | pass |
| P-16 | PRNG determinism over 1,000 draws | pass |
| P-17–P-19, P-25 | TypeScript/JS syntax only | UI behavior to be tested in T-110…T-118 |
| P-20–P-22, P-24, P-26–P-29 | not executed (need the full stack) | covered by gates G0/G2 |

