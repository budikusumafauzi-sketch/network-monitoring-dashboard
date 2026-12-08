'use strict';
// @ts-check

const http = require('http');
const { getEnv } = require('./src/config/env');

const env = getEnv();

const { createLogger } = require('./src/utils/logger');
const { getSequelize, closeSequelize } = require('./src/config/database');
const { getRedis, createRedisClient, closeRedis, modeKey } = require('./src/config/redis');
const { getModels } = require('./src/models');
const { createRealtime } = require('./src/realtime/socket');
const { installShutdown } = require('./src/platform/health');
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
  const redisPub = createRedisClient(env, { role: 'sio-pub' });
  const redisSub = createRedisClient(env, { role: 'sio-sub' });
  const configSub = createRedisClient(env, { role: 'api-config-sub' });

  /** @type {ReturnType<typeof createRealtime> | null} */
  let realtime = null;

  const app = createApp({
    env,
    models,
    redis,
    log,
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

  // React to settings revision events published from any replica (e.g. update flushMs & notify clients)
  const configChannel = modeKey(env.DATA_MODE, 'config');
  await configSub.subscribe(configChannel).catch((err) => {
    log.warn({ err: err.message }, 'Failed to subscribe to config pub/sub channel');
  });
  configSub.on('message', (channel, message) => {
    if (channel !== configChannel || !realtime) return;
    try {
      const payload = JSON.parse(message);
      if (payload.flush_ms) realtime.setFlushInterval(payload.flush_ms);
    } catch (_err) {
      // ignore malformed pub/sub message
    }
  });

  installShutdown({
    server,
    io: realtime,
    onBeforeClose: [
      async () => {
        await configSub.unsubscribe(configChannel).catch(() => {});
      },
    ],
    sequelize: { close: closeSequelize },
    redisClients: [configSub, redisSub, redisPub, { quit: closeRedis }],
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
