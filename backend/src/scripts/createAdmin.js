'use strict';
// @ts-check

const { getEnv } = require('../config/env');
const { getSequelize, closeSequelize } = require('../config/database');
const { getModels } = require('../models');
const { bootstrapAdmin } = require('../services/auth');
const { createLogger } = require('../utils/logger');

async function main() {
  const env = getEnv();
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: 'noc-cli',
    nodeEnv: env.NODE_ENV,
  });
  const ifMissing = process.argv.includes('--if-missing');

  try {
    const seq = getSequelize(env);
    const models = getModels(seq);
    const user = await bootstrapAdmin(
      { models },
      {
        email: env.BOOTSTRAP_ADMIN_EMAIL,
        password: env.BOOTSTRAP_ADMIN_PASSWORD,
        username: process.env.BOOTSTRAP_ADMIN_USERNAME,
        displayName: process.env.BOOTSTRAP_ADMIN_NAME,
      }
    );
    log.info({ userId: user.id, email: user.email, role: user.role }, 'Initial admin account created');
  } catch (err) {
    if (ifMissing && err && err.code === 'ADMIN_EXISTS') {
      log.info('Admin account already exists (--if-missing); skipping bootstrap');
      return;
    }
    log.error({ code: err && err.code, message: err && err.message }, 'Admin bootstrap failed');
    process.exitCode = 1;
  } finally {
    await closeSequelize();
  }
}

if (require.main === module) {
  main();
}

module.exports = { main };
