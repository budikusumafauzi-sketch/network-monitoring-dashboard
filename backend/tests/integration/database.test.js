'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize, pingDb, getPoolStats } = require('../../src/config/database');

const BACKEND_DIR = path.resolve(__dirname, '../..');
const SEQUELIZE_CLI = path.join(BACKEND_DIR, 'node_modules/sequelize-cli/lib/sequelize');

function runSequelize(args, extraEnv = {}) {
  return execFileSync(process.execPath, [SEQUELIZE_CLI, ...args], {
    cwd: BACKEND_DIR,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
  });
}

describe('integration: database layer & M-001 (R-DB-01..05, R-DB-11)', () => {
  afterAll(async () => {
    await closeSequelize();
    resetEnvCache();
  });

  it('connects as non-root app user with UTC session timezone and pool stats', async () => {
    resetEnvCache();
    const env = getEnv();
    expect(env.DB_USER.toLowerCase()).not.toBe('root');

    const seq = getSequelize(env);
    const res = await pingDb(seq);
    expect(res.ok).toBe(true);
    expect(res.timezone).toBe('+00:00');

    const [grantsRows] = await seq.query('SHOW GRANTS FOR CURRENT_USER()');
    const grantsText = JSON.stringify(grantsRows);
    expect(grantsText).toContain(env.DB_USER);
    expect(grantsText).not.toMatch(/GRANT ALL PRIVILEGES ON \*\.\*/i);
    expect(grantsText).not.toMatch(/\bSUPER\b/i);
    expect(grantsText).not.toMatch(/\bDROP\b/i);
    expect(grantsText).not.toMatch(/\bALTER\b/i);

    const stats = getPoolStats(seq);
    expect(stats.max).toBe(env.DB_POOL_MAX);
    expect(stats.size).toBeGreaterThanOrEqual(1);
  });

  it('runs migrations up -> down:all -> up cleanly on both demo and live databases', () => {
    for (const mode of ['demo', 'live']) {
      runSequelize(['db:migrate', '--env', mode]);
      runSequelize(['db:migrate:undo:all', '--env', mode]);
      const out = runSequelize(['db:migrate', '--env', mode]);
      expect(out).toContain('0001-baseline: migrated');
    }
  });
});
