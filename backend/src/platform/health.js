'use strict';
// @ts-check

const { pingDb, getPoolStats } = require('../config/database');
const { pingRedis, modeKey } = require('../config/redis');
const { getRateLimitDegradedStats } = require('../middleware/security');
const pkg = require('../../package.json');

/**
 * Inspect worker & collector heartbeat keys from Redis (`{mode}:collector:{type}:{instance}`).
 * @param {import('ioredis').Redis} redis
 * @param {'demo' | 'live'} mode
 */
async function inspectHeartbeats(redis, mode) {
  const pattern = modeKey(mode, 'collector', '*');
  const keys = await redis.keys(pattern);
  const items = [];
  for (const key of keys.slice(0, 50)) {
    const hash = await redis.hgetall(key);
    items.push({ key, ...hash });
  }
  return items;
}

/**
 * Evaluate full platform readiness for `GET /health/ready` and `GET /api/v1/platform/status` (R-REL-13).
 * - `DOWN`: MySQL database unavailable.
 * - `DEGRADED`: DB up, but Redis, queue ping, or an enabled LIVE collector/worker is down/stale.
 * - `NOMINAL`: All required dependencies healthy.
 * @param {{ env: any, sequelize: any, models?: any, redis: any, checkQueue?: () => Promise<{ ok: boolean, error?: string }>, getRealtimeState?: () => { ok: boolean, connections: number } }} deps
 */
async function evaluateReadiness(deps) {
  const { env, sequelize, models, redis, checkQueue, getRealtimeState } = deps;
  const asOf = new Date().toISOString();
  /** @type {string[]} */
  const reasons = [];

  const [db, rd] = await Promise.all([pingDb(sequelize), pingRedis(redis)]);
  const pool = getPoolStats(sequelize);

  if (!db.ok) reasons.push('mysql unavailable');
  if (!rd.ok) reasons.push('redis unavailable');

  let queue = { ok: rd.ok, status: rd.ok ? 'ok' : 'unavailable' };
  if (checkQueue) {
    try {
      const qr = await checkQueue();
      queue = { ok: Boolean(qr.ok), status: qr.ok ? 'ok' : 'error', ...(qr.error ? { error: qr.error } : {}) };
    } catch (err) {
      queue = { ok: false, status: 'error', error: err instanceof Error ? err.message : 'queue check failed' };
    }
    if (!queue.ok) reasons.push('queue unavailable');
  }

  const websocket = getRealtimeState
    ? getRealtimeState()
    : { ok: true, connections: 0 };
  if (!websocket.ok) reasons.push('websocket gateway unavailable');

  /** @type {Record<string, any>} */
  let collectors = { mode: env.DATA_MODE, status: env.DATA_MODE === 'demo' ? 'disabled_in_demo' : 'ok', active: 0, stale: 0 };
  /** @type {Record<string, any>} */
  let worker = { active: 0, status: 'idle' };

  if (rd.ok) {
    try {
      const hbs = await inspectHeartbeats(redis, env.DATA_MODE);
      const workerHbs = hbs.filter((h) => h.type === 'worker' || h.key.includes(':collector:worker:'));
      const colHbs = hbs.filter((h) => h.type !== 'worker' && !h.key.includes(':collector:worker:'));
      worker = { active: workerHbs.length, status: workerHbs.length > 0 ? 'running' : 'no_heartbeat' };
      collectors.active = colHbs.length;
    } catch (_err) {
      // Non-fatal; Redis ping already succeeded
    }
  }

  if (env.DATA_MODE === 'live' && db.ok && models && models.CollectorSource) {
    try {
      const enabled = await models.CollectorSource.findAll({ where: { is_enabled: true } });
      const disconnected = enabled.filter((c) => c.status === 'disconnected' || c.status === 'error');
      const stale = enabled.filter((c) => c.status === 'stale');
      collectors = {
        mode: 'live',
        enabled: enabled.length,
        active: enabled.filter((c) => c.status === 'running').length,
        stale: stale.length,
        disconnected: disconnected.length,
        status: disconnected.length > 0 ? 'degraded' : stale.length > 0 ? 'stale' : 'ok',
      };
      for (const c of disconnected) {
        reasons.push(`collector ${c.collector_type} ${c.status}`);
      }
      for (const c of stale) {
        reasons.push(`collector ${c.collector_type} stale`);
      }
    } catch (_err) {
      // Ignore if CollectorSources table not yet queried
    }
  }

  const ready = Boolean(db.ok && rd.ok && queue.ok && websocket.ok);
  /** @type {'NOMINAL' | 'DEGRADED' | 'DOWN'} */
  const status = !db.ok ? 'DOWN' : !ready || reasons.length > 0 ? 'DEGRADED' : 'NOMINAL';

  return {
    ready,
    status,
    data_mode: env.DATA_MODE,
    as_of: asOf,
    reasons,
    components: {
      mysql: { ...db, pool },
      redis: { ...rd, rate_limit_degraded_total: getRateLimitDegradedStats().total },
      queue,
      worker,
      collectors,
      websocket,
    },
  };
}

/**
 * Return public application metadata for `GET /api/meta` (ARCH §5, R-SEC-02).
 * @param {{ env: any, models?: any }} deps
 */
async function readMeta({ env, models }) {
  let revision = 1;
  if (models && models.SystemSetting) {
    try {
      const row = await models.SystemSetting.findByPk('config.revision');
      if (row && Number.isFinite(Number(row.value))) {
        revision = Number(row.value);
      }
    } catch (_err) {
      // Keep default 1 if DB temporarily down
    }
  }
  return {
    data_mode: env.DATA_MODE,
    version: pkg.version,
    revision,
    server_time: new Date().toISOString(),
  };
}

/**
 * Install idempotent graceful shutdown handlers for SIGTERM and SIGINT (R-REL-08, SKILL P-28).
 * Stops accepting requests, drains running jobs (up to `graceMs`), closes Socket.IO, DB, and Redis.
 * @param {{
 *   server?: import('http').Server | null,
 *   io?: { close: () => Promise<void> | void } | null,
 *   workers?: Array<{ close: () => Promise<void> }>,
 *   queues?: Array<{ close: () => Promise<void> }>,
 *   onBeforeClose?: Array<() => Promise<void> | void>,
 *   sequelize?: { close: () => Promise<void> } | null,
 *   redisClients?: Array<{ quit: () => Promise<any>, disconnect?: () => void }>,
 *   timers?: NodeJS.Timeout[],
 *   log: any,
 *   graceMs?: number,
 *   exit?: (code: number) => void,
 * }} opts
 */
function installShutdown(opts) {
  const {
    server = null,
    io = null,
    workers = [],
    queues = [],
    onBeforeClose = [],
    sequelize = null,
    redisClients = [],
    timers = [],
    log,
    graceMs = 25000,
    exit = (code) => process.exit(code),
  } = opts;

  let closing = false;

  const stop = async (signal) => {
    if (closing) return;
    closing = true;
    log.info({ signal, graceMs }, 'Graceful shutdown initiated');

    const forceTimer = setTimeout(() => {
      log.error({ signal }, 'Graceful shutdown deadline exceeded; forcing exit');
      exit(1);
    }, graceMs + 3000);
    forceTimer.unref();

    try {
      for (const t of timers) clearInterval(t);

      for (const hook of onBeforeClose) {
        await hook();
      }

      if (server && server.listening) {
        await new Promise((resolve) => server.close(() => resolve(undefined)));
      }
      if (io) {
        await Promise.resolve(io.close());
      }
      if (workers.length > 0) {
        await Promise.all(workers.map((w) => w.close()));
      }
      if (queues.length > 0) {
        await Promise.all(queues.map((q) => q.close()));
      }
      if (sequelize) {
        await sequelize.close();
      }
      for (const client of redisClients) {
        if (!client) continue;
        try {
          await Promise.race([
            client.quit(),
            new Promise((resolve) =>
              setTimeout(() => {
                if (typeof client.disconnect === 'function') client.disconnect();
                resolve(undefined);
              }, 3000).unref()
            ),
          ]);
        } catch (_err) {
          if (typeof client.disconnect === 'function') client.disconnect();
        }
      }

      clearTimeout(forceTimer);
      log.info({ signal }, 'Graceful shutdown complete');
      exit(0);
    } catch (err) {
      clearTimeout(forceTimer);
      log.error({ err, signal }, 'Error during graceful shutdown');
      exit(1);
    }
  };

  const onSigterm = () => {
    stop('SIGTERM');
  };
  const onSigint = () => {
    stop('SIGINT');
  };
  process.once('SIGTERM', onSigterm);
  process.once('SIGINT', onSigint);

  return {
    stop,
    uninstall() {
      process.removeListener('SIGTERM', onSigterm);
      process.removeListener('SIGINT', onSigint);
    },
  };
}

module.exports = {
  evaluateReadiness,
  readMeta,
  installShutdown,
};
