'use strict';
// @ts-check

const http = require('http');
const { getEnv } = require('./src/config/env');

const env = getEnv();

const { createLogger } = require('./src/utils/logger');
const { getSequelize, closeSequelize } = require('./src/config/database');
const { getRedis, createRedisClient, closeRedis, modeKey } = require('./src/config/redis');
const { getModels } = require('./src/models');
const { createQueueRegistry } = require('./src/queue/queues');
const { createRealtime } = require('./src/realtime/socket');
const { installShutdown } = require('./src/platform/health');
const { startMetricsServer } = require('./src/platform/metrics');
const { installApplicationLogSink } = require('./src/services/logs');
const { createApp } = require('./app');

async function start() {
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: env.SERVICE_NAME || 'noc-api',
    nodeEnv: env.NODE_ENV,
  });

  const sequelize = getSequelize(env);
  const models = getModels(sequelize);

  // Mode startup guard hooked cleanly once T-018 module exists
  try {
    const { assertModeIntegrity } = require('./src/services/modeGuard');
    await assertModeIntegrity({ env, sequelize, models, log });
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') throw err;
  }

  const redis = getRedis(env);
  const bullConn = createRedisClient(env, { forBullMq: true, role: 'api-bullmq' });
  const queues = createQueueRegistry({ env, connection: bullConn });
  const redisPub = createRedisClient(env, { role: 'sio-pub' });
  const redisSub = createRedisClient(env, { role: 'sio-sub' });
  const configSub = createRedisClient(env, { role: 'api-config-sub' });
  const appLogSink =
    env.NODE_ENV !== 'test' && !env.DEMO_FREEZE && process.env.DEMO_FREEZE !== '1'
      ? installApplicationLogSink({ models, redis, env })
      : null;

  /** @type {ReturnType<typeof createRealtime> | null} */
  let realtime = null;

  const app = createApp({
    env,
    models,
    redis,
    queues,
    log,
    checkQueue: () => queues.pingQueues(),
    getRealtime: () => realtime,
    getRealtimeState: () => (realtime ? realtime.getState() : { ok: false, connections: 0 }),
  });

  const server = http.createServer(app);
  server.requestTimeout = env.REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  realtime = createRealtime(server, {
    env,
    models,
    redis,
    redisPub,
    redisSub,
    log,
    flushMs: env.WS_FLUSH_MS,
  });

  // React to settings revision & worker realtime pub/sub broadcasts across replicas
  const configChannel = modeKey(env.DATA_MODE, 'config');
  const realtimeChannel = modeKey(env.DATA_MODE, 'realtime');
  await configSub.subscribe(configChannel, realtimeChannel).catch((err) => {
    log.warn({ err: err.message }, 'Failed to subscribe to pub/sub channels');
  });
  configSub.on('message', (channel, message) => {
    if (!realtime) return;
    try {
      const payload = JSON.parse(message);
      if (channel === configChannel) {
        if (payload.flush_ms) realtime.setFlushInterval(payload.flush_ms);
      } else if (channel === realtimeChannel && payload && payload.event) {
        const rooms = Array.isArray(payload.rooms)
          ? payload.rooms
          : payload.room
            ? [payload.room]
            : ['page:overview'];
        const key = String(payload.coalesceKey || payload.event);
        const body = payload.payload !== undefined ? payload.payload : payload.data;
        for (const room of rooms) {
          // Redis Pub/Sub already fans out to every API replica; emit locally to avoid N× duplicate delivery (T-301)
          realtime.emitBatched(room, payload.event, key, body, { localOnly: true });
        }
      }
    } catch (_err) {
      // ignore malformed pub/sub message
    }
  });

  const metricsServer = await startMetricsServer({
    port: Number(process.env.METRICS_PORT || env.METRICS_PORT || 9101),
    processName: 'api',
    sequelize,
    queues,
    models,
    tlsCertPath: env.TLS_CERT_PATH,
    getWsConnections: () => (realtime ? realtime.getState().connections : 0),
    log,
  });

  installShutdown({
    server,
    io: realtime,
    queues: queues.list(),
    onBeforeClose: [
      () => metricsServer.close(),
      () => { if (appLogSink) appLogSink.uninstall(); },
      async () => {
        await configSub.unsubscribe(configChannel, realtimeChannel).catch(() => {});
      },
      () => queues.closeAll(),
    ],
    sequelize: { close: closeSequelize },
    redisClients: [configSub, redisSub, redisPub, bullConn, { quit: closeRedis }],
    log,
    graceMs: 25000,
  });

  await new Promise((resolve) => server.listen(env.PORT, '0.0.0.0', () => resolve(undefined)));
  log.info({ port: env.PORT, mode: env.DATA_MODE }, 'NOC API server listening');
}

start().catch((err) => {
  process.stderr.write(`FATAL: API server failed to start: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
