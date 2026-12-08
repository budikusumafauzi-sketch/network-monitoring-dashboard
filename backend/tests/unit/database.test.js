'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseEnv } = require('../../src/config/env');
const { buildSequelizeOptions, isRetryableDbError, withTxRetry } = require('../../src/config/database');

const validKey = crypto.randomBytes(32).toString('base64');

function sampleEnv(overrides = {}) {
  return parseEnv({
    NODE_ENV: 'production',
    DATA_MODE: 'demo',
    DB_HOST: 'mysql',
    DB_NAME: 'noc_live',
    DB_NAME_DEMO: 'noc_demo',
    DB_USER: 'noc_app',
    DB_PASSWORD: 'StrongPassword!123',
    DB_MIGRATE_USER: 'noc_migrator',
    DB_MIGRATE_PASSWORD: 'StrongMigrator!123',
    DB_POOL_MAX: '20',
    DB_POOL_MIN: '3',
    REDIS_URL: 'redis://redis:6379',
    JWT_SECRET: 'x'.repeat(48),
    APP_ENCRYPTION_KEY: `k1:${validKey}`,
    LOG_ANON_SALT: 'salt-1234567890123456',
    CORS_ORIGINS: 'https://localhost',
    ...overrides,
  });
}

describe('config/database options & retry helpers', () => {
  it('selects demo vs live DB, UTC timezone, utf8mb4, and configured pool', () => {
    const demoCfg = buildSequelizeOptions(sampleEnv({ DATA_MODE: 'demo' }));
    expect(demoCfg.database).toBe('noc_demo');
    expect(demoCfg.username).toBe('noc_app');
    expect(demoCfg.timezone).toBe('+00:00');
    expect(demoCfg.pool.max).toBe(20);
    expect(demoCfg.pool.min).toBe(3);
    expect(demoCfg.define.charset).toBe('utf8mb4');
    expect(demoCfg.define.underscored).toBe(true);

    const liveCfg = buildSequelizeOptions(sampleEnv({ DATA_MODE: 'live' }));
    expect(liveCfg.database).toBe('noc_live');
    expect(liveCfg.username).toBe('noc_app');
  });

  it('uses migrator account and small pool when forMigration=true', () => {
    const migCfg = buildSequelizeOptions(sampleEnv(), { forMigration: true, modeOverride: 'live' });
    expect(migCfg.database).toBe('noc_live');
    expect(migCfg.username).toBe('noc_migrator');
    expect(migCfg.pool.max).toBe(2);
  });

  it('enables TLS ssl options when DB_SSL=true and scopes allowPublicKeyRetrieval to local/private hosts (R-SEC-14)', () => {
    const sslCfg = buildSequelizeOptions(sampleEnv({ DB_SSL: 'true' }));
    expect(sslCfg.dialectOptions.ssl).toEqual({ rejectUnauthorized: true });
    expect(sslCfg.dialectOptions.allowPublicKeyRetrieval).toBeUndefined();

    const dockerCfg = buildSequelizeOptions(sampleEnv({ DB_SSL: 'false', DB_HOST: 'mysql' }));
    expect(dockerCfg.dialectOptions.allowPublicKeyRetrieval).toBe(true);

    const loopCfg = buildSequelizeOptions(sampleEnv({ DB_SSL: 'false', DB_HOST: '127.0.0.1' }));
    expect(loopCfg.dialectOptions.allowPublicKeyRetrieval).toBe(true);

    const remoteCfg = buildSequelizeOptions(sampleEnv({ DB_SSL: 'false', DB_HOST: 'db.prod.example' }));
    expect(remoteCfg.dialectOptions.allowPublicKeyRetrieval).toBeUndefined();
  });

  it('retries deadlock and duplicate-entry errors in a new transaction (R-DB-06)', async () => {
    expect(isRetryableDbError({ code: 'ER_LOCK_DEADLOCK' })).toBe(true);
    expect(isRetryableDbError({ original: { code: 'ER_DUP_ENTRY' } })).toBe(true);
    expect(isRetryableDbError({ code: 'ER_PARSE_ERROR' })).toBe(false);

    let calls = 0;
    const fakeSeq = {
      async transaction(_opts, fn) {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' });
        return fn({ id: calls });
      },
    };
    const result = await withTxRetry(async (t) => t.id, { sequelize: fakeSeq, baseDelayMs: 1 });
    expect(result).toBe(3);
    expect(calls).toBe(3);
  });

  it('never calls sequelize.sync() anywhere in backend/src (R-DB-01)', () => {
    const srcDir = path.resolve(__dirname, '../../src');
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.js')) {
          if (/\.sync\s*\(/.test(fs.readFileSync(full, 'utf8'))) hits.push(full);
        }
      }
    };
    walk(srcDir);
    expect(hits).toEqual([]);
  });
});
