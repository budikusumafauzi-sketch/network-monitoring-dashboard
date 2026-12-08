'use strict';
// @ts-check

const fs = require('fs');
const path = require('path');
const { Sequelize } = require('sequelize');
const { getEnv } = require('../src/config/env');
const { getSequelize, closeSequelize, buildSequelizeOptions } = require('../src/config/database');
const { getModels } = require('../src/models');
const { createLogger } = require('../src/utils/logger');
const { seedInitial } = require('./initial');
const { seedDemo } = require('./demo');

async function runPendingMigrations(env, log) {
  const cfg = buildSequelizeOptions(env, { forMigration: true });
  const seq = new Sequelize(cfg.database, cfg.username, cfg.password, {
    host: cfg.host,
    port: cfg.port,
    dialect: 'mysql',
    timezone: '+00:00',
    logging: false,
    dialectOptions: cfg.dialectOptions,
  });
  try {
    const qi = seq.getQueryInterface();
    await seq.query(
      'CREATE TABLE IF NOT EXISTS `SequelizeMeta` (`name` VARCHAR(255) NOT NULL PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci'
    );
    const [doneRows] = await seq.query('SELECT `name` FROM `SequelizeMeta`');
    const done = new Set(/** @type {Array<{ name: string }>} */ (doneRows).map((r) => r.name));
    const migDir = path.resolve(__dirname, '../migrations');
    const files = fs
      .readdirSync(migDir)
      .filter((f) => f.endsWith('.js'))
      .sort();
    const applied = [];
    for (const file of files) {
      if (done.has(file)) continue;
      const mod = require(path.join(migDir, file));
      await mod.up(qi, Sequelize);
      await seq.query('INSERT INTO `SequelizeMeta` (`name`) VALUES (:name)', {
        replacements: { name: file },
      });
      applied.push(file);
      log.info({ migration: file, db: cfg.database }, 'Applied migration');
    }
    return { database: cfg.database, applied };
  } finally {
    await seq.close();
  }
}

async function main() {
  const kind = process.argv[2];
  if (kind !== 'init' && kind !== 'demo' && kind !== 'migrate') {
    process.stderr.write('Usage: node seeders/run.js <migrate|init|demo>\n');
    process.exit(1);
  }

  const env = getEnv();
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: kind === 'migrate' ? 'noc-migrate' : 'noc-seeder',
    nodeEnv: env.NODE_ENV,
  });

  if (kind === 'migrate') {
    try {
      const result = await runPendingMigrations(env, log);
      process.stdout.write(`${JSON.stringify({ ok: true, action: 'migrate', ...result })}\n`);
    } catch (err) {
      log.error({ err: err && err.message }, 'Migration failed');
      process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
      process.exitCode = 1;
    }
    return;
  }

  const sequelize = getSequelize(env);
  const models = getModels(sequelize);

  try {
    const result =
      kind === 'init'
        ? await seedInitial({ env, sequelize, models, log })
        : await seedDemo({ env, sequelize, models, log });
    process.stdout.write(`${JSON.stringify({ ok: true, seeder: kind, ...result })}\n`);
  } catch (err) {
    log.error({ err: err && err.message, seeder: kind }, 'Seeder failed');
    process.stderr.write(`${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  } finally {
    await closeSequelize();
  }
}

if (require.main === module) {
  main();
}

module.exports = { main };
