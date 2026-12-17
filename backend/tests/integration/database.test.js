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

describe('integration: database layer & core migrations M-001..M-004, M-013 (R-DB-01..05, R-DB-11)', () => {
  afterAll(async () => {
    await closeSequelize();
    // Restore deterministic DEMO + LIVE initial seed after destructive undo:all tests so
    // downstream suites never suffer order-dependent empty-DB failures (R-TEST-11).
    execFileSync(process.execPath, [path.join(BACKEND_DIR, 'seeders/run.js'), 'demo'], {
      cwd: BACKEND_DIR,
      env: { ...process.env, DATA_MODE: 'demo' },
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [path.join(BACKEND_DIR, 'seeders/run.js'), 'init'], {
      cwd: BACKEND_DIR,
      env: { ...process.env, DATA_MODE: 'live' },
      stdio: 'pipe',
    });
    resetEnvCache();
  }, 60000);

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

  it('runs all migrations up -> undo:all -> up cleanly on both demo and live databases', () => {
    for (const mode of ['demo', 'live']) {
      runSequelize(['db:migrate', '--env', mode]);
      runSequelize(['db:migrate:undo:all', '--env', mode]);
      const out = runSequelize(['db:migrate', '--env', mode]);
      expect(out).toContain('0001-baseline: migrated');
      expect(out).toContain('0002-users: migrated');
      expect(out).toContain('0003-refresh-tokens-audit-logs: migrated');
      expect(out).toContain('0004-inventory: migrated');
      expect(out).toContain('0005-system: migrated');
    }
  }, 240000);

  it('migrates legacy rows safely (user stays user, device survives user deletion per D-14)', async () => {
    runSequelize(['db:migrate:undo:all', '--env', 'demo']);
    runSequelize(['db:migrate', '--to', '0001-baseline.js', '--env', 'demo']);

    const seq = getSequelize(getEnv());
    await seq.query(
      "INSERT INTO `Users` (username, email, password, role, createdAt, updatedAt) VALUES ('legacy_u', 'legacy_u@example.test', 'hash_u', 'user', NOW(), NOW()), ('legacy_a', 'legacy_a@example.test', 'hash_a', 'admin', NOW(), NOW())"
    );
    const [[uRow]] = await seq.query("SELECT id FROM `Users` WHERE username = 'legacy_u'");
    await seq.query(
      "INSERT INTO `Devices` (name, ip_address, description, userId, createdAt, updatedAt) VALUES ('Legacy-Rtr', '10.99.0.1', 'old', :uid, NOW(), NOW())",
      { replacements: { uid: uRow.id } }
    );

    // Upgrade forward through M-002..M-005
    runSequelize(['db:migrate', '--env', 'demo']);

    const [users] = await seq.query(
      'SELECT username, role, password_hash, display_name, is_active FROM `Users` ORDER BY username'
    );
    expect(users).toEqual([
      { username: 'legacy_a', role: 'admin', password_hash: 'hash_a', display_name: 'legacy_a', is_active: 1 },
      { username: 'legacy_u', role: 'user', password_hash: 'hash_u', display_name: 'legacy_u', is_active: 1 },
    ]);

    // Deleting user sets Devices.created_by = NULL instead of cascading delete (D-14)
    await seq.query("DELETE FROM `Users` WHERE username = 'legacy_u'");
    const [devs] = await seq.query("SELECT name, ip_address, created_by FROM `Devices` WHERE ip_address = '10.99.0.1'");
    expect(devs).toEqual([{ name: 'Legacy-Rtr', ip_address: '10.99.0.1', created_by: null }]);

    // Verify clean undo:all and re-migrate
    runSequelize(['db:migrate:undo:all', '--env', 'demo']);
    runSequelize(['db:migrate', '--env', 'demo']);
  }, 150000);

  it('has matching FK column types (R-DB-03), DATETIME(3), required indexes, and append-only AuditLogs', async () => {
    const seq = getSequelize(getEnv());

    // Every FK column type must match referenced column type identically
    const [fkMismatches] = await seq.query(`
      SELECT kcu.TABLE_NAME, kcu.COLUMN_NAME, c1.COLUMN_TYPE AS fk_type,
             kcu.REFERENCED_TABLE_NAME, kcu.REFERENCED_COLUMN_NAME, c2.COLUMN_TYPE AS ref_type
        FROM information_schema.KEY_COLUMN_USAGE kcu
        JOIN information_schema.COLUMNS c1
          ON c1.TABLE_SCHEMA = kcu.TABLE_SCHEMA AND c1.TABLE_NAME = kcu.TABLE_NAME AND c1.COLUMN_NAME = kcu.COLUMN_NAME
        JOIN information_schema.COLUMNS c2
          ON c2.TABLE_SCHEMA = kcu.REFERENCED_TABLE_SCHEMA AND c2.TABLE_NAME = kcu.REFERENCED_TABLE_NAME AND c2.COLUMN_NAME = kcu.REFERENCED_COLUMN_NAME
       WHERE kcu.TABLE_SCHEMA = DATABASE()
         AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
         AND c1.COLUMN_TYPE <> c2.COLUMN_TYPE
    `);
    expect(fkMismatches).toEqual([]);

    // Required indexes check
    const [idxRows] = await seq.query(`
      SELECT TABLE_NAME, INDEX_NAME
        FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE()
       GROUP BY TABLE_NAME, INDEX_NAME
    `);
    const hasIdx = (table, name) =>
      idxRows.some((r) => r.TABLE_NAME === table && r.INDEX_NAME === name);

    expect(hasIdx('RefreshTokens', 'idx_rt_user_id')).toBe(true);
    expect(hasIdx('RefreshTokens', 'idx_rt_family_id')).toBe(true);
    expect(hasIdx('RefreshTokens', 'idx_rt_expires_at')).toBe(true);
    expect(hasIdx('AuditLogs', 'idx_audit_created_at')).toBe(true);
    expect(hasIdx('AuditLogs', 'idx_audit_user_created')).toBe(true);
    expect(hasIdx('AuditLogs', 'idx_audit_entity')).toBe(true);
    expect(hasIdx('Devices', 'idx_devices_device_type')).toBe(true);
    expect(hasIdx('Devices', 'idx_devices_group_id')).toBe(true);
    expect(hasIdx('Devices', 'idx_devices_subnet_id')).toBe(true);
    expect(hasIdx('Devices', 'idx_devices_is_key_device')).toBe(true);
    expect(hasIdx('Devices', 'idx_devices_name')).toBe(true);
    expect(hasIdx('CollectorSources', 'uniq_collector_type_instance')).toBe(true);

    // DATETIME(3) precision check
    const [dtCols] = await seq.query(`
      SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE
        FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME IN ('Users','RefreshTokens','AuditLogs','Devices','DeviceGroups','MonitoredSubnets','CredentialProfiles','SystemSettings','NotificationChannels','CollectorSources')
         AND COLUMN_NAME = 'created_at'
    `);
    for (const c of dtCols) {
      expect(c.COLUMN_TYPE.toLowerCase()).toBe('datetime(3)');
    }

    // Append-only AuditLogs privilege enforcement for app user (R-SEC-20)
    await seq.query(
      "INSERT INTO `AuditLogs` (actor_label, action, entity_type, created_at) VALUES ('system', 'test.init', 'system', UTC_TIMESTAMP(3))"
    );
    const [[row]] = await seq.query("SELECT id FROM `AuditLogs` WHERE action = 'test.init' LIMIT 1");
    await expect(
      seq.query("UPDATE `AuditLogs` SET action = 'tampered' WHERE id = :id", {
        replacements: { id: row.id },
      })
    ).rejects.toThrow(/denied/i);
    await expect(
      seq.query('DELETE FROM `AuditLogs` WHERE id = :id', {
        replacements: { id: row.id },
      })
    ).rejects.toThrow(/denied/i);

    // Re-clean test row via migration reset
    runSequelize(['db:migrate:undo:all', '--env', 'demo']);
    runSequelize(['db:migrate', '--env', 'demo']);
  }, 150000);
});
