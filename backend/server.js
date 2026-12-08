'use strict';
// @ts-check

const http = require('http');
const { getEnv } = require('./src/config/env');

const env = getEnv();

const { createLogger } = require('./src/utils/logger');
const { getSequelize, closeSequelize } = require('./src/config/database');
const { getRedis, closeRedis } = require('./src/config/redis');
const { getModels } = require('./src/models');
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
  const redis = getRedis(env);

  const app = createApp({ env, models, redis, log });
  const server = http.createServer(app);
  server.requestTimeout = env.REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  installShutdown({
    server,
    sequelize: { close: closeSequelize },
    redisClients: [{ quit: closeRedis }],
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
