'use strict';
// @ts-check

const fs = require('fs');
const { Sequelize, Transaction } = require('sequelize');
const { getEnv } = require('./env');
const { logger } = require('../utils/logger');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LOCAL_PRIVATE_DB_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', 'mysql']);

/**
 * Determine if a MySQL/Sequelize error is retryable in a new transaction (R-DB-06).
 * Matches InnoDB deadlock (1213 / ER_LOCK_DEADLOCK), lock wait timeout (1205),
 * and unique constraint race (1062 / ER_DUP_ENTRY).
 * @param {any} err
 * @returns {boolean}
 */
function isRetryableDbError(err) {
  if (!err) return false;
  const code = err.code || (err.original && err.original.code) || (err.parent && err.parent.code);
  const errno = err.errno || (err.original && err.original.errno) || (err.parent && err.parent.errno);
  return (
    code === 'ER_LOCK_DEADLOCK' ||
    code === 'ER_DUP_ENTRY' ||
    code === 'ER_LOCK_WAIT_TIMEOUT' ||
    errno === 1213 ||
    errno === 1062 ||
    errno === 1205 ||
    err.name === 'SequelizeUniqueConstraintError'
  );
}

/**
 * Build Sequelize connection options from validated env (R-DB-04, R-DB-05, R-SEC-14, ADR-02).
 * @param {ReturnType<import('./env').parseEnv>} env
 * @param {{ forMigration?: boolean, modeOverride?: 'demo' | 'live' }} [opts]
 */
function buildSequelizeOptions(env, opts = {}) {
  const mode = opts.modeOverride || env.DATA_MODE;
  const database = mode === 'demo' ? env.DB_NAME_DEMO : env.DB_NAME;
  if (!database) {
    throw new Error(`Database name is not configured for mode="${mode}"`);
  }

  const useMigrator = Boolean(opts.forMigration && env.DB_MIGRATE_USER);
  const username = useMigrator ? /** @type {string} */ (env.DB_MIGRATE_USER) : env.DB_USER;
  const password = useMigrator ? env.DB_MIGRATE_PASSWORD || '' : env.DB_PASSWORD;

  /** @type {Record<string, any>} */
  const dialectOptions = {
    connectTimeout: env.DB_CONNECT_TIMEOUT_MS,
    charset: 'utf8mb4',
    decimalNumbers: true,
  };

  if (env.DB_SSL) {
    dialectOptions.ssl = env.DB_SSL_CA
      ? { rejectUnauthorized: true, ca: fs.readFileSync(env.DB_SSL_CA, 'utf8') }
      : { rejectUnauthorized: true };
  } else if (LOCAL_PRIVATE_DB_HOSTS.has(String(env.DB_HOST).toLowerCase())) {
    // mysql2 >=3.26 disables non-TLS RSA key retrieval by default; allow only on loopback
    // or the private Docker `backend` network service `mysql` (R-SEC-14). Remote hosts must enable DB_SSL=true.
    dialectOptions.allowPublicKeyRetrieval = true;
  }

  return {
    database,
    username,
    password,
    host: env.DB_HOST,
    port: env.DB_PORT,
    dialect: 'mysql',
    timezone: '+00:00',
    logging: false,
    pool: {
      max: opts.forMigration ? 2 : env.DB_POOL_MAX,
      min: opts.forMigration ? 0 : env.DB_POOL_MIN,
      acquire: env.DB_POOL_ACQUIRE_MS,
      idle: env.DB_POOL_IDLE_MS,
      evict: env.DB_POOL_EVICT_MS,
    },
    dialectOptions,
    define: {
      charset: 'utf8mb4',
      collate: 'utf8mb4_0900_ai_ci',
      underscored: true,
    },
    migrationStorage: 'sequelize',
    migrationStorageTableName: 'SequelizeMeta',
    seederStorage: 'sequelize',
    seederStorageTableName: 'SequelizeData',
    hooks: {
      async afterConnect(connection) {
        const execQuery = (sql) =>
          new Promise((resolve, reject) => {
            connection.query(sql, (err) => (err ? reject(err) : resolve(undefined)));
          });
        await execQuery("SET time_zone = '+00:00'");
        if (!opts.forMigration && env.DB_QUERY_TIMEOUT_MS > 0) {
          await execQuery(`SET SESSION max_execution_time = ${Number(env.DB_QUERY_TIMEOUT_MS)}`);
        }
      },
    },
  };
}

/** @type {Sequelize | null} */
let singleton = null;

/**
 * Return the single process-wide Sequelize instance (R-DB-05).
 * @param {ReturnType<import('./env').parseEnv>} [envOverride]
 * @returns {Sequelize}
 */
function getSequelize(envOverride) {
  if (singleton) return singleton;
  const env = envOverride || getEnv();
  const cfg = buildSequelizeOptions(env);
  singleton = new Sequelize(cfg.database, cfg.username, cfg.password, {
    host: cfg.host,
    port: cfg.port,
    dialect: 'mysql',
    timezone: cfg.timezone,
    logging: cfg.logging,
    pool: cfg.pool,
    dialectOptions: cfg.dialectOptions,
    define: cfg.define,
    hooks: cfg.hooks,
  });
  return singleton;
}

/**
 * Close and clear the singleton Sequelize pool (used during graceful shutdown & tests).
 */
async function closeSequelize() {
  if (!singleton) return;
  const inst = singleton;
  singleton = null;
  await inst.close();
}

/**
 * Check DB connectivity and verify UTC session timezone (R-REL-13, R-DB-04).
 * @param {Sequelize} [seq]
 */
async function pingDb(seq) {
  const instance = seq || getSequelize();
  const start = Date.now();
  let timer;
  try {
    const [rows] = await Promise.race([
      instance.query('SELECT 1 AS ok, @@session.time_zone AS tz'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('db ping timeout')), 2000);
        timer.unref();
      }),
    ]);
    const row = Array.isArray(rows) && rows.length > 0 ? /** @type {any} */ (rows[0]) : {};
    return {
      ok: Number(row.ok) === 1,
      latency_ms: Date.now() - start,
      timezone: row.tz || null,
    };
  } catch (err) {
    return {
      ok: false,
      latency_ms: Date.now() - start,
      timezone: null,
      error: err instanceof Error ? err.message : 'db ping failed',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Inspect live connection pool counters for Prometheus gauges (R-DB-05, R-OBS-03).
 * @param {Sequelize} [seq]
 */
function getPoolStats(seq) {
  const instance = seq || singleton;
  if (!instance) return { size: 0, available: 0, in_use: 0, waiting: 0, max: 0 };
  /** @type {any} */
  const cm = instance.connectionManager;
  const pool = cm && cm.pool;
  const max = (instance.options && instance.options.pool && instance.options.pool.max) || 0;
  if (!pool) return { size: 0, available: 0, in_use: 0, waiting: 0, max };
  return {
    size: Number(pool.size || 0),
    available: Number(pool.available || 0),
    in_use: Number(pool.using || 0),
    waiting: Number(pool.waiting || 0),
    max,
  };
}

/**
 * Run a Sequelize transaction with READ COMMITTED isolation and jittered retry on
 * deadlock / duplicate-key races in a fresh transaction (R-DB-06).
 * @template T
 * @param {(t: import('sequelize').Transaction) => Promise<T>} fn
 * @param {{ sequelize?: Sequelize, maxRetries?: number, baseDelayMs?: number, isolationLevel?: any }} [opts]
 * @returns {Promise<T>}
 */
async function withTxRetry(fn, opts = {}) {
  const seq = opts.sequelize || getSequelize();
  const maxRetries = opts.maxRetries !== undefined ? opts.maxRetries : 3;
  const baseDelayMs = opts.baseDelayMs !== undefined ? opts.baseDelayMs : 15;
  const isolationLevel = opts.isolationLevel || Transaction.ISOLATION_LEVELS.READ_COMMITTED;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await seq.transaction({ isolationLevel }, fn);
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableDbError(err)) {
        throw err;
      }
      const delay = Math.round(baseDelayMs * 2 ** attempt * (0.5 + Math.random()));
      logger.warn({ attempt: attempt + 1, delay, code: err.code || err.name }, 'Retrying DB transaction');
      await sleep(delay);
    }
  }
  throw new Error('withTxRetry exhausted');
}

const SAFE_SQL_IDENT = /^[a-zA-Z0-9_]+$/;
const SAFE_PRIV_LIST = /^(SELECT|INSERT|UPDATE|DELETE)(,\s*(SELECT|INSERT|UPDATE|DELETE))*$/;

/**
 * Grant table-level DML privileges to the least-privilege app account during migrations.
 * Ensures `AuditLogs` only ever receives `SELECT, INSERT` (R-SEC-20) without requiring SUPER.
 * No-op when running with a single account (e.g., CI root user).
 * @param {import('sequelize').QueryInterface} qi
 * @param {string} table
 * @param {string} [privs]
 */
async function grantAppTable(qi, table, privs = 'INSERT, UPDATE, DELETE') {
  const appUser = process.env.DB_USER;
  const migUser = process.env.DB_MIGRATE_USER;
  if (!appUser || !migUser || appUser === migUser || appUser.toLowerCase() === 'root') {
    return;
  }
  if (!SAFE_SQL_IDENT.test(table) || !SAFE_SQL_IDENT.test(appUser) || !SAFE_PRIV_LIST.test(privs)) {
    throw new Error(`Unsafe grant arguments for table=${table}`);
  }
  await qi.sequelize.query(`GRANT ${privs} ON \`${table}\` TO '${appUser}'@'%'`);
}

const exportsObj = {
  getSequelize,
  closeSequelize,
  buildSequelizeOptions,
  pingDb,
  getPoolStats,
  withTxRetry,
  isRetryableDbError,
  grantAppTable,
};

// Lazy getters for sequelize-cli (supports `--env demo`, `--env live`, or default NODE_ENV).
for (const envKey of ['development', 'test', 'staging', 'production', 'demo', 'live']) {
  Object.defineProperty(exportsObj, envKey, {
    enumerable: true,
    get() {
      const env = getEnv();
      const modeOverride = envKey === 'demo' || envKey === 'live' ? envKey : undefined;
      return buildSequelizeOptions(env, { forMigration: true, modeOverride });
    },
  });
}

module.exports = exportsObj;
