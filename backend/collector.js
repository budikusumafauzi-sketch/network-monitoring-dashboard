'use strict';
// @ts-check

const os = require('os');
const { getEnv } = require('./src/config/env');

const env = getEnv();

const { createLogger } = require('./src/utils/logger');
const { getSequelize, closeSequelize } = require('./src/config/database');
const { createRedisClient, modeKey } = require('./src/config/redis');
const { getModels } = require('./src/models');
const { createQueueRegistry } = require('./src/queue/queues');
const { installShutdown } = require('./src/platform/health');
const { startMetricsServer, recordIngest, recordUdpBufferStatus } = require('./src/platform/metrics');
const { recordCollectorHeartbeat } = require('./src/collectors/icmp');
const { startSyslogServer, loadKnownDeviceIpMap } = require('./src/collectors/syslog');
const { startFlowServer } = require('./src/collectors/decoders');
const { installApplicationLogSink } = require('./src/services/logs');

/**
 * Dedicated passive telemetry collector entrypoint (Syslog UDP/TCP; NetFlow/IPFIX/sFlow added in T-108).
 * Strictly disabled in DEMO mode so zero network packets are accepted into `noc_demo` (R-DATA-04).
 */
async function startCollector() {
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: 'noc-collector',
    nodeEnv: env.NODE_ENV,
  });

  const instanceId = process.env.COLLECTOR_INSTANCE_ID || `${os.hostname()}-${process.pid}`;

  if (env.DATA_MODE !== 'live') {
    log.info({ mode: env.DATA_MODE }, 'Collector stays idle in DEMO mode (R-DATA-04)');
    const keep = setInterval(() => {}, 60000);
    process.on('SIGTERM', () => { clearInterval(keep); process.exit(0); });
    process.on('SIGINT', () => { clearInterval(keep); process.exit(0); });
    return;
  }

  const sequelize = getSequelize(env);
  const models = getModels(sequelize);

  try {
    const { assertModeIntegrity } = require('./src/services/modeGuard');
    await assertModeIntegrity({ env, sequelize, models, log });
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') throw err;
  }

  const bullConn = createRedisClient(env, { forBullMq: true, role: 'collector-bullmq' });
  const stateRedis = createRedisClient(env, { role: 'collector-state' });
  const queues = createQueueRegistry({ env, connection: bullConn });
  const ingestEventsQueue = queues.get('ingest-events');
  const ingestFlowsQueue = queues.get('ingest-flows');
  const appLogSink =
    env.NODE_ENV !== 'test' && process.env.DEMO_FREEZE !== '1'
      ? installApplicationLogSink({ models, redis: stateRedis, env })
      : null;

  let knownIps = await loadKnownDeviceIpMap(models);
  const refreshTimer = setInterval(async () => {
    try {
      knownIps = await loadKnownDeviceIpMap(models);
    } catch (err) {
      log.warn({ err: err.message }, 'Failed to refresh known device IP allowlist');
    }
  }, 30000);
  refreshTimer.unref();

  const syslogUdpPort = Number(env.SYSLOG_UDP_PORT || process.env.SYSLOG_UDP_PORT || 5514);
  const syslogTcpPort = process.env.SYSLOG_TCP_PORT ? Number(process.env.SYSLOG_TCP_PORT) : null;
  const maxQueue = Number(process.env.SYSLOG_MAX_QUEUE || 50000);

  const syslogServer = await startSyslogServer({
    udpPort: syslogUdpPort,
    tcpPort: syslogTcpPort,
    host: process.env.SYSLOG_BIND_HOST || '0.0.0.0',
    maxQueue,
    batchSize: Number(process.env.SYSLOG_BATCH_SIZE || 1000),
    flushMs: Number(process.env.SYSLOG_FLUSH_MS || 500),
    maxPerSourcePerSec: Number(process.env.SYSLOG_MAX_PER_SOURCE_PER_SEC || 5000),
    isKnownSource: (ip) => knownIps.has(ip),
    log,
    onDrop: (_reason, count) => recordIngest('syslog', 'dropped', count),
    onBatch: async (batch) => {
      recordIngest('syslog', 'ok', Array.isArray(batch) ? batch.length : 1);
      await ingestEventsQueue.add('syslog-batch', { batch });
    },
    onError: (err) => log.warn({ err: err.message }, 'Syslog listener error'),
  });
  recordUdpBufferStatus(
    'syslog',
    syslogServer.udpRecvBuffer.requestedBytes,
    syslogServer.udpRecvBuffer.grantedBytes
  );

  const flowServer = await startFlowServer({
    netflowPort: Number(process.env.NETFLOW_UDP_PORT || 2055),
    ipfixPort: Number(process.env.IPFIX_UDP_PORT || 4739),
    sflowPort: Number(process.env.SFLOW_UDP_PORT || 6343),
    host: process.env.FLOW_BIND_HOST || '0.0.0.0',
    maxQueue: Number(process.env.FLOW_MAX_QUEUE || 50000),
    batchSize: Number(process.env.FLOW_BATCH_SIZE || 500),
    flushMs: Number(process.env.FLOW_FLUSH_MS || 100),
    maxFlowsPerExporterPerSec: Number(process.env.FLOW_MAX_PER_EXPORTER_PER_SEC || 10000),
    isKnownExporter: (ip) => knownIps.has(ip),
    log,
    onDrop: (source, _reason, count) => recordIngest(source === 'sflow' ? 'sflow' : 'netflow', 'dropped', count),
    onBatch: async (batch) => {
      recordIngest('netflow', 'ok', Array.isArray(batch) ? batch.length : 1);
      await ingestFlowsQueue.add('flow-batch', { batch });
    },
    onError: (err) => log.warn({ err: err.message }, 'Flow listener error'),
  });
  for (const [src, bufInfo] of Object.entries(flowServer.udpRecvBuffers || {})) {
    recordUdpBufferStatus(src, bufInfo.requestedBytes, bufInfo.grantedBytes);
  }

  const writeHb = async () => {
    const st = syslogServer.stats();
    await recordCollectorHeartbeat({
      models,
      collectorType: 'syslog',
      instanceId,
      status: 'running',
      lastDataAt: st.acceptedTotal > 0 ? new Date() : undefined,
      config: { udp_port: syslogServer.udpPort, tcp_port: syslogServer.tcpPort, allowlist_size: knownIps.size },
      stats: st,
    }).catch(() => {});
    const fst = flowServer.stats();
    await recordCollectorHeartbeat({
      models,
      collectorType: 'netflow',
      instanceId,
      status: 'running',
      lastDataAt: fst.flowsAccepted > 0 ? new Date() : undefined,
      config: { ports: flowServer.ports, allowlist_size: knownIps.size },
      stats: fst,
    }).catch(() => {});
    const hbKey = modeKey(env.DATA_MODE, 'collector', 'syslog', instanceId);
    await stateRedis
      .hset(hbKey, {
        type: 'syslog',
        instance_id: instanceId,
        buffer_pct: String(st.bufferPct),
        raw_rate: String(st.rawIngestRatePerSec),
        queued: String(st.queued),
        updated_at: new Date().toISOString(),
      })
      .then(() => stateRedis.expire(hbKey, 30))
      .catch(() => {});
  };
  await writeHb();
  const hbTimer = setInterval(() => {
    writeHb().catch(() => {});
  }, 5000);
  hbTimer.unref();

  const metricsServer = await startMetricsServer({
    port: Number(process.env.METRICS_PORT || env.METRICS_PORT || 9103),
    processName: 'collector',
    sequelize,
    models,
    log,
  });

  installShutdown({
    queues: queues.list(),
    onBeforeClose: [
      () => metricsServer.close(),
      () => { if (appLogSink) appLogSink.uninstall(); },
      () => syslogServer.close(),
      () => flowServer.close(),
      () => queues.closeAll(),
    ],
    timers: [refreshTimer, hbTimer],
    sequelize: { close: closeSequelize },
    redisClients: [stateRedis, bullConn],
    log,
    graceMs: 15000,
  });

  log.info(
    { instanceId, udpPort: syslogServer.udpPort, tcpPort: syslogServer.tcpPort, allowlist: knownIps.size },
    'NOC collector process started'
  );
}

startCollector().catch((err) => {
  process.stderr.write(`FATAL: Collector failed to start: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
