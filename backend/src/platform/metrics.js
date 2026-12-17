'use strict';
// @ts-check

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const client = require('prom-client');
const { evaluateCollectorFreshness } = require('../utils/metrics');
const { onRateLimitRedisDegraded } = require('../middleware/security');

const register = new client.Registry();
client.collectDefaultMetrics({ register });

const httpRequestDuration = new client.Histogram({
  name: 'noc_http_request_duration_seconds',
  help: 'HTTP API request latency in seconds',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
  registers: [register],
});

const dbPoolSize = new client.Gauge({
  name: 'noc_db_pool_size',
  help: 'Current Sequelize DB connection pool size',
  labelNames: ['process'],
  registers: [register],
});

const dbPoolInUse = new client.Gauge({
  name: 'noc_db_pool_in_use',
  help: 'Sequelize DB connections currently in use',
  labelNames: ['process'],
  registers: [register],
});

const dbPoolWaiting = new client.Gauge({
  name: 'noc_db_pool_waiting',
  help: 'Requests waiting for a Sequelize DB connection',
  labelNames: ['process'],
  registers: [register],
});

const queueJobs = new client.Gauge({
  name: 'noc_queue_jobs',
  help: 'BullMQ job counts by queue and state',
  labelNames: ['queue', 'state'],
  registers: [register],
});

const pollDuration = new client.Histogram({
  name: 'noc_poll_duration_seconds',
  help: 'Collector/poller cycle duration in seconds',
  labelNames: ['type'],
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30],
  registers: [register],
});

const pollFailures = new client.Counter({
  name: 'noc_poll_failures_total',
  help: 'Total failed polling cycles by type',
  labelNames: ['type'],
  registers: [register],
});

const ingestMessages = new client.Counter({
  name: 'noc_ingest_messages_total',
  help: 'Passive telemetry ingested messages by source and outcome',
  labelNames: ['source', 'outcome'],
  registers: [register],
});

const collectorUp = new client.Gauge({
  name: 'noc_collector_up',
  help: 'Collector heartbeat status (1=fresh, 0=stale/down)',
  labelNames: ['type'],
  registers: [register],
});

const wsConnections = new client.Gauge({
  name: 'noc_ws_connections',
  help: 'Current active Socket.IO WebSocket connections',
  registers: [register],
});

const tlsCertExpirySeconds = new client.Gauge({
  name: 'noc_tls_cert_expiry_seconds',
  help: 'Seconds remaining until configured TLS server certificate expires (negative if expired)',
  labelNames: ['host'],
  registers: [register],
});

const rateLimitRedisDegraded = new client.Counter({
  name: 'noc_rate_limit_redis_degraded_total',
  help: 'Count of safe read requests degraded to Nginx edge rate limits while Redis was unavailable',
  labelNames: ['limiter', 'method'],
  registers: [register],
});

const udpRecvBufferBytes = new client.Gauge({
  name: 'noc_udp_recv_buffer_bytes',
  help: 'UDP receive buffer size requested vs kernel-granted bytes per collector listener (T-fix-18)',
  labelNames: ['source', 'kind'],
  registers: [register],
});

const udpRecvBufferShortfall = new client.Gauge({
  name: 'noc_udp_recv_buffer_shortfall',
  help: '1 when OS kernel capped UDP receive buffer below requested size (raise net.core.rmem_max), else 0',
  labelNames: ['source'],
  registers: [register],
});

// Wire T-fix-8 Redis-down rate-limit degradation hook automatically into Prometheus counter
onRateLimitRedisDegraded(({ limiter, method }) => {
  rateLimitRedisDegraded.inc({
    limiter: String(limiter || 'unknown'),
    method: String(method || 'GET').toUpperCase(),
  });
});

// Seed baseline zero labels so Prometheus always sees the full catalog on first scrape (ARCH §11)
for (const type of ['icmp', 'snmp', 'syslog', 'netflow', 'discovery']) {
  pollFailures.inc({ type }, 0);
}
for (const source of ['syslog', 'netflow', 'sflow', 'application']) {
  for (const outcome of ['ok', 'dropped', 'parse_error']) {
    ingestMessages.inc({ source, outcome }, 0);
  }
}
for (const source of ['syslog', 'netflow', 'ipfix', 'sflow']) {
  udpRecvBufferBytes.set({ source, kind: 'requested' }, 0);
  udpRecvBufferBytes.set({ source, kind: 'granted' }, 0);
  udpRecvBufferShortfall.set({ source }, 0);
}
wsConnections.set(0);

/**
 * Derive a strictly bounded route template label (never raw URLs or entity IDs, R-OBS-03).
 * @param {import('express').Request} req
 * @returns {string}
 */
function normalizeRouteTemplate(req) {
  if (req && req.route && typeof req.route.path === 'string') {
    const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
    return `${base}${req.route.path}` || '/';
  }
  return 'unmatched';
}

/**
 * Express middleware recording bounded HTTP request duration histogram (`noc_http_request_duration_seconds`).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function metricsMiddleware(req, res, next) {
  const end = httpRequestDuration.startTimer();
  res.on('finish', () => {
    end({
      method: String(req.method || 'GET').toUpperCase(),
      route: normalizeRouteTemplate(req),
      status: String(res.statusCode || 0),
    });
  });
  next();
}

/**
 * Record one polling cycle result (`icmp`, `snmp`, `discovery`, `rollup`, etc.).
 * @param {string} type
 * @param {number} durationSec
 * @param {boolean} [ok]
 */
function recordPollResult(type, durationSec, ok = true) {
  const label = String(type || 'unknown');
  if (Number.isFinite(durationSec) && durationSec >= 0) {
    pollDuration.observe({ type: label }, durationSec);
  }
  if (!ok) {
    pollFailures.inc({ type: label }, 1);
  }
}

/**
 * Record passive telemetry ingest messages (`source`, `outcome` in ok|dropped|parse_error).
 * @param {string} source
 * @param {'ok'|'dropped'|'parse_error'} outcome
 * @param {number} [count]
 */
function recordIngest(source, outcome, count = 1) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return;
  ingestMessages.inc({ source: String(source || 'unknown'), outcome: String(outcome || 'ok') }, n);
}

/**
 * Record requested vs OS-granted UDP SO_RCVBUF size for a passive collector socket (T-fix-18).
 * Sets `noc_udp_recv_buffer_shortfall{source}=1` whenever kernel `net.core.rmem_max` caps the buffer.
 * @param {string} source
 * @param {number} requestedBytes
 * @param {number} grantedBytes
 */
function recordUdpBufferStatus(source, requestedBytes, grantedBytes) {
  const label = String(source || 'unknown');
  const req = Math.max(0, Number(requestedBytes) || 0);
  const granted = Math.max(0, Number(grantedBytes) || 0);
  udpRecvBufferBytes.set({ source: label, kind: 'requested' }, req);
  udpRecvBufferBytes.set({ source: label, kind: 'granted' }, granted);
  udpRecvBufferShortfall.set({ source: label }, req > 0 && granted < req ? 1 : 0);
}

/**
 * Update Socket.IO active connection gauge.
 * @param {number} count
 */
function setWsConnections(count) {
  const n = Number(count);
  if (Number.isFinite(n) && n >= 0) {
    wsConnections.set(n);
  }
}

/**
 * Refresh Sequelize connection pool saturation gauges for the given process name.
 * @param {any} sequelize
 * @param {string} processName
 */
function updateDbPoolMetrics(sequelize, processName = 'api') {
  const pool = sequelize && sequelize.connectionManager && sequelize.connectionManager.pool;
  if (!pool) return;
  const size = typeof pool.size === 'number' ? pool.size : 0;
  const using = typeof pool.using === 'number' ? pool.using : 0;
  const waiting = typeof pool.waiting === 'number' ? pool.waiting : 0;
  dbPoolSize.set({ process: processName }, size);
  dbPoolInUse.set({ process: processName }, using);
  dbPoolWaiting.set({ process: processName }, waiting);
}

/**
 * Refresh BullMQ queue job count gauges (`waiting`, `active`, `delayed`, `failed`, `completed`).
 * Non-fatal when Redis is temporarily disconnected.
 * @param {{ getQueueCounts?: () => Promise<Record<string, Record<string, number>>> } | null | undefined} queues
 */
async function updateQueueMetrics(queues) {
  if (!queues || typeof queues.getQueueCounts !== 'function') return;
  try {
    const counts = await queues.getQueueCounts();
    for (const [queueName, states] of Object.entries(counts || {})) {
      for (const state of ['waiting', 'active', 'delayed', 'failed', 'completed']) {
        const val = Number(states && states[state]);
        queueJobs.set({ queue: queueName, state }, Number.isFinite(val) ? val : 0);
      }
    }
  } catch (_err) {
    // Keep last observed values when Redis is degraded
  }
}

/**
 * Refresh `noc_collector_up{type}` gauge from `CollectorSources` heartbeats (90s TTL window).
 * @param {any} models
 */
async function updateCollectorMetrics(models) {
  if (!models || !models.CollectorSource) return;
  try {
    const rows = await models.CollectorSource.findAll({ raw: true });
    const nowMs = Date.now();
    const byType = new Map();
    for (const row of rows) {
      const f = evaluateCollectorFreshness(row, nowMs, 30);
      const isUp = f.state === 'live' ? 1 : 0;
      const prev = byType.get(row.collector_type);
      byType.set(row.collector_type, prev === 1 ? 1 : isUp);
    }
    for (const [type, up] of byType.entries()) {
      collectorUp.set({ type }, up);
    }
  } catch (_err) {
    // Non-fatal if DB temporarily unreachable
  }
}

/**
 * Inspect an X.509 PEM certificate file using Node built-in `crypto.X509Certificate` (R-SEC-14, T-210)
 * and update `noc_tls_cert_expiry_seconds{host}`.
 * @param {string | undefined | null} certPath
 * @param {number} [nowMs]
 * @returns {{ ok: boolean, host: string, validTo?: string, secondsRemaining?: number, error?: string }}
 */
function inspectTlsCertExpiry(certPath, nowMs = Date.now()) {
  if (!certPath || typeof certPath !== 'string') {
    return { ok: false, host: 'unconfigured', error: 'TLS_CERT_PATH not configured' };
  }
  try {
    const pem = fs.readFileSync(certPath, 'utf8');
    const cert = new crypto.X509Certificate(pem);
    const validToMs = Date.parse(cert.validTo);
    const cnMatch = /CN=([^,\n/]+)/.exec(String(cert.subject || ''));
    const host = (cnMatch && cnMatch[1] ? cnMatch[1].trim() : 'localhost').slice(0, 120);
    if (!Number.isFinite(validToMs)) {
      return { ok: false, host, error: 'Unparseable validTo date' };
    }
    const secondsRemaining = Math.floor((validToMs - nowMs) / 1000);
    tlsCertExpirySeconds.set({ host }, secondsRemaining);
    return { ok: true, host, validTo: new Date(validToMs).toISOString(), secondsRemaining };
  } catch (err) {
    return {
      ok: false,
      host: 'unreadable',
      error: err instanceof Error ? err.message : 'Unable to read TLS certificate',
    };
  }
}

/**
 * Start a dedicated internal-only HTTP metrics server serving `GET /metrics` (R-OBS-03).
 * Never exposed through Nginx or the public API port.
 * @param {{
 *   port: number,
 *   host?: string,
 *   processName?: string,
 *   sequelize?: any,
 *   queues?: any,
 *   models?: any,
 *   tlsCertPath?: string,
 *   getWsConnections?: () => number,
 *   onScrape?: () => Promise<void> | void,
 *   log?: any,
 * }} opts
 */
function startMetricsServer(opts) {
  const host = opts.host || '0.0.0.0';
  const port = Number(opts.port);
  const processName = opts.processName || 'api';
  const log = opts.log;

  const refreshGauges = async () => {
    updateDbPoolMetrics(opts.sequelize, processName);
    if (typeof opts.getWsConnections === 'function') {
      setWsConnections(opts.getWsConnections());
    }
    if (opts.tlsCertPath) {
      inspectTlsCertExpiry(opts.tlsCertPath);
    }
    const tasks = [];
    if (opts.queues) tasks.push(updateQueueMetrics(opts.queues));
    if (opts.models) tasks.push(updateCollectorMetrics(opts.models));
    if (typeof opts.onScrape === 'function') tasks.push(Promise.resolve(opts.onScrape()));
    if (tasks.length > 0) {
      let timer;
      await Promise.race([
        Promise.allSettled(tasks),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 1500);
          timer.unref();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && (req.url === '/metrics' || req.url === '/metrics/')) {
      try {
        await refreshGauges();
        const body = await register.metrics();
        res.statusCode = 200;
        res.setHeader('Content-Type', register.contentType);
        res.setHeader('Cache-Control', 'no-store');
        res.end(body);
      } catch (_err) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('metrics collection error\n');
      }
      return;
    }
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('not found\n');
  });

  server.keepAliveTimeout = 15000;
  server.requestTimeout = 5000;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const addr = /** @type {import('net').AddressInfo} */ (server.address());
      if (log) {
        log.info({ host, port: addr.port, process: processName }, 'Internal Prometheus metrics server listening');
      }
      resolve({
        server,
        port: addr.port,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

module.exports = {
  register,
  httpRequestDuration,
  dbPoolSize,
  dbPoolInUse,
  dbPoolWaiting,
  queueJobs,
  pollDuration,
  pollFailures,
  ingestMessages,
  collectorUp,
  wsConnections,
  tlsCertExpirySeconds,
  rateLimitRedisDegraded,
  udpRecvBufferBytes,
  udpRecvBufferShortfall,
  normalizeRouteTemplate,
  metricsMiddleware,
  recordPollResult,
  recordIngest,
  recordUdpBufferStatus,
  setWsConnections,
  updateDbPoolMetrics,
  updateQueueMetrics,
  updateCollectorMetrics,
  inspectTlsCertExpiry,
  startMetricsServer,
};
