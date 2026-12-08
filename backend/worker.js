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
const { createOutboxDispatcher } = require('./src/queue/outbox');
const { installShutdown } = require('./src/platform/health');

async function startWorker() {
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: 'noc-worker',
    nodeEnv: env.NODE_ENV,
  });

  const instanceId = process.env.WORKER_INSTANCE_ID || `${os.hostname()}-${process.pid}`;
  const sequelize = getSequelize(env);
  const models = getModels(sequelize);

  // Mode startup guard hooked cleanly once T-018 module exists
  try {
    const { assertModeIntegrity } = require('./src/services/modeGuard');
    await assertModeIntegrity({ env, sequelize, models, log });
  } catch (err) {
    if (err && err.code !== 'MODULE_NOT_FOUND') throw err;
  }

  const bullConn = createRedisClient(env, { forBullMq: true, role: 'worker-bullmq' });
  const stateRedis = createRedisClient(env, { role: 'worker-state' });
  const subRedis = createRedisClient(env, { role: 'worker-config-sub' });

  const queues = createQueueRegistry({ env, connection: bullConn });
  let currentRevision = 1;

  async function syncRevisionFromDb() {
    try {
      const row = await models.SystemSetting.findByPk('config.revision');
      if (row && Number.isFinite(Number(row.value))) {
        currentRevision = Number(row.value);
      }
    } catch (_err) {
      // Keep last known revision if DB transiently unreachable
    }
  }

  async function writeHeartbeat() {
    const hbKey = modeKey(env.DATA_MODE, 'collector', 'worker', instanceId);
    try {
      await stateRedis.hset(hbKey, {
        type: 'worker',
        instance_id: instanceId,
        mode: env.DATA_MODE,
        revision: String(currentRevision),
        updated_at: new Date().toISOString(),
      });
      await stateRedis.expire(hbKey, 30);
    } catch (err) {
      log.warn({ err: err.message }, 'Failed to publish worker heartbeat');
    }
  }

  await syncRevisionFromDb();
  await writeHeartbeat();

  // Subscribe to settings config revision broadcasts (ST-01 SYNCED within <= 10s)
  const configChannel = modeKey(env.DATA_MODE, 'config');
  await subRedis.subscribe(configChannel);
  subRedis.on('message', async (channel, message) => {
    if (channel !== configChannel) return;
    try {
      const payload = JSON.parse(message);
      if (Number.isFinite(Number(payload.revision))) {
        currentRevision = Number(payload.revision);
        await writeHeartbeat();
        log.info({ revision: currentRevision }, 'Worker applied new config revision');
      }
    } catch (_err) {
      await syncRevisionFromDb();
      await writeHeartbeat();
    }
  });

  const hbTimer = setInterval(() => {
    writeHeartbeat().catch(() => {});
  }, 5000);
  hbTimer.unref();

  // Transactional outbox dispatcher (ADR-15; idles harmlessly until P1 M-012 adds OutboxEvents)
  const outbox = createOutboxDispatcher({ sequelize, log, pollMs: 1000 });
  outbox.start();

  // Real collectors & pollers stay disabled in DEMO mode (R-DATA-04); P1 registers workers here.
  /** @type {import('bullmq').Worker[]} */
  const workers = [];

  installShutdown({
    workers,
    queues: queues.list(),
    onBeforeClose: [
      () => outbox.stop(),
      async () => {
        await subRedis.unsubscribe(configChannel).catch(() => {});
      },
      () => queues.closeAll(),
    ],
    timers: [hbTimer],
    sequelize: { close: closeSequelize },
    redisClients: [subRedis, stateRedis, bullConn],
    log,
    graceMs: 25000,
  });

  log.info(
    { instanceId, mode: env.DATA_MODE, revision: currentRevision },
    'NOC worker process started'
  );
}

startWorker().catch((err) => {
  process.stderr.write(`FATAL: Worker failed to start: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
