'use strict';
// @ts-check

/**
 * Startup mode-isolation integrity guards (R-DATA-01..04, R-SEC-24, ADR-02, ARCH §5).
 * - In `DATA_MODE=demo`: refuses to start unless `SystemSettings['meta.data_mode'] === 'demo'`.
 * - In `DATA_MODE=live`: refuses to start if `meta.data_mode === 'demo'`, if ANY `@noc.demo` user
 *   exists, if ANY `Devices.discovery_source = 'seed'` exists, or if ANY table containing a
 *   `data_source` column (or `NetworkLinks.source`) holds rows equal to `'seed'`.
 */

const SAFE_IDENT = /^[a-zA-Z0-9_]+$/;

/**
 * Verify database matches the configured deployment `DATA_MODE`. Throws on violation.
 * @param {{ env: { DATA_MODE: 'demo' | 'live', activeDbName?: string }, sequelize: import('sequelize').Sequelize, models: any, log?: any }} deps
 */
async function assertModeIntegrity({ env, sequelize, models, log }) {
  const modeRow = await models.SystemSetting.findByPk('meta.data_mode');
  const marker = modeRow ? modeRow.value : null;

  if (env.DATA_MODE === 'demo') {
    if (marker !== 'demo') {
      throw new Error(
        `FATAL MODE GUARD (R-DATA-04): DATA_MODE=demo requires SystemSettings['meta.data_mode']='demo' in database "${env.activeDbName || 'current'}" (found ${JSON.stringify(marker)}). Run "npm run db:seed:demo" first.`
      );
    }
    if (log) log.info({ mode: 'demo', db: env.activeDbName }, 'Mode integrity guard passed');
    return { ok: true, mode: 'demo' };
  }

  // DATA_MODE === 'live'
  /** @type {string[]} */
  const violations = [];

  if (marker === 'demo') {
    violations.push(`SystemSettings['meta.data_mode'] is 'demo' (expected 'live' or unset)`);
  }

  const [[demoUsers]] = await sequelize.query(
    "SELECT COUNT(*) AS cnt FROM `Users` WHERE LOWER(`email`) LIKE '%@noc.demo'"
  );
  if (Number(demoUsers && demoUsers.cnt) > 0) {
    violations.push(`Found ${demoUsers.cnt} @noc.demo account(s) in LIVE Users table`);
  }

  const [[seedDevices]] = await sequelize.query(
    "SELECT COUNT(*) AS cnt FROM `Devices` WHERE `discovery_source` = 'seed'"
  );
  if (Number(seedDevices && seedDevices.cnt) > 0) {
    violations.push(`Found ${seedDevices.cnt} discovery_source='seed' row(s) in LIVE Devices table`);
  }

  // Dynamically scan all tables with a `data_source` column (plus NetworkLinks.source)
  const [dsCols] = await sequelize.query(
    `SELECT TABLE_NAME, COLUMN_NAME
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND (COLUMN_NAME = 'data_source' OR (TABLE_NAME = 'NetworkLinks' AND COLUMN_NAME = 'source'))`
  );
  for (const col of /** @type {Array<{ TABLE_NAME: string, COLUMN_NAME: string }>} */ (dsCols)) {
    if (!SAFE_IDENT.test(col.TABLE_NAME) || !SAFE_IDENT.test(col.COLUMN_NAME)) continue;
    const [[row]] = await sequelize.query(
      `SELECT COUNT(*) AS cnt FROM \`${col.TABLE_NAME}\` WHERE \`${col.COLUMN_NAME}\` = 'seed'`
    );
    if (Number(row && row.cnt) > 0) {
      violations.push(
        `Found ${row.cnt} ${col.COLUMN_NAME}='seed' row(s) in LIVE ${col.TABLE_NAME} table`
      );
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `FATAL MODE GUARD (R-DATA-04): Refusing to start DATA_MODE=live against contaminated database "${env.activeDbName || 'current'}": ${violations.join('; ')}`
    );
  }

  if (log) log.info({ mode: 'live', db: env.activeDbName }, 'Mode integrity guard passed');
  return { ok: true, mode: 'live' };
}

module.exports = { assertModeIntegrity };
