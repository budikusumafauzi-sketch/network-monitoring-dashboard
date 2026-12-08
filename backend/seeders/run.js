'use strict';
// @ts-check

const { getEnv } = require('../src/config/env');
const { getSequelize, closeSequelize } = require('../src/config/database');
const { getModels } = require('../src/models');
const { createLogger } = require('../src/utils/logger');
const { seedInitial } = require('./initial');
const { seedDemo } = require('./demo');

async function main() {
  const kind = process.argv[2];
  if (kind !== 'init' && kind !== 'demo') {
    process.stderr.write('Usage: node seeders/run.js <init|demo>\n');
    process.exit(1);
  }

  const env = getEnv();
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: 'noc-seeder',
    nodeEnv: env.NODE_ENV,
  });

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
