'use strict';
// @ts-check

const { getEnv } = require('../config/env');
const { getSequelize, closeSequelize } = require('../config/database');
const { getRedis, safeCloseRedis } = require('../config/redis');
const { getModels } = require('../models');
const { updateSettings } = require('../services/settings');
const { adminResetUserMfa } = require('../services/webauthn');
const { createLogger } = require('../utils/logger');

/**
 * Parse CLI arguments (`--email <addr>`, `--disable-enforcement`, `--reason <text>`).
 * @param {string[]} argv
 */
function parseResetMfaArgs(argv) {
  let email = process.env.RESET_MFA_EMAIL || '';
  let disableEnforcement = process.env.RESET_MFA_DISABLE_ENFORCEMENT === 'true';
  let reason = process.env.RESET_MFA_REASON || 'server-side operator MFA recovery';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--email' && argv[i + 1]) {
      email = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--email=')) {
      email = arg.slice('--email='.length);
    } else if (arg === '--disable-enforcement') {
      disableEnforcement = true;
    } else if (arg === '--reason' && argv[i + 1]) {
      reason = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--reason=')) {
      reason = arg.slice('--reason='.length);
    }
  }

  return {
    email: String(email || '').trim().toLowerCase(),
    disableEnforcement,
    reason: String(reason || '').trim().slice(0, 200),
  };
}

/**
 * Server-side break-glass MFA recovery for an administrator or user who lost all FIDO2 keys (T-fix-13).
 * Refuses leaving the system with zero enrolled active admins when `security.mfa_enforced === true`
 * unless `disableEnforcement === true` is explicitly supplied, and records an immutable AuditLog entry.
 * @param {{ models: any, redis?: any, env: any }} deps
 * @param {{ email: string, disableEnforcement?: boolean, reason?: string }} opts
 */
async function resetMfaByCli({ models, redis, env }, { email, disableEnforcement = false, reason = 'cli recovery' }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) {
    throw Object.assign(new Error('Usage: npm run admin:reset-mfa -- --email <user@domain> [--disable-enforcement] [--reason "..."]'), {
      code: 'INVALID_ARGS',
    });
  }

  const target = await models.User.findOne({ where: { email: cleanEmail } });
  if (!target) {
    throw Object.assign(new Error(`User with email "${cleanEmail}" not found`), { code: 'NOT_FOUND' });
  }

  let enforcementDisabled = false;
  if (disableEnforcement) {
    const settingRow = await models.SystemSetting.findByPk('security.mfa_enforced');
    if (settingRow && settingRow.value === true) {
      await updateSettings(
        { models, redis, env, realtime: null },
        { 'security.mfa_enforced': false },
        {
          userId: null,
          actorLabel: 'cli:admin:reset-mfa',
          auditAction: 'auth.mfa.cli_disable_enforcement',
        }
      );
      enforcementDisabled = true;
    }
  }

  const resetRes = await adminResetUserMfa(
    { models },
    target.id,
    { id: null, username: 'cli:admin:reset-mfa' },
    { action: 'auth.mfa.cli_reset', reason }
  );

  return {
    ...resetRes,
    enforcement_disabled: enforcementDisabled,
    reason,
  };
}

async function main(argv = process.argv.slice(2)) {
  const env = getEnv();
  const log = createLogger({
    level: env.LOG_LEVEL,
    mode: env.DATA_MODE,
    service: 'noc-cli',
    nodeEnv: env.NODE_ENV,
  });
  const opts = parseResetMfaArgs(argv);
  let redis = null;

  try {
    const seq = getSequelize(env);
    const models = getModels(seq);
    try {
      redis = getRedis(env);
    } catch (_err) {
      redis = null;
    }
    const result = await resetMfaByCli({ models, redis, env }, opts);
    log.info(result, 'Server-side MFA recovery completed');
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (err) {
    log.error({ code: err && err.code, message: err && err.message }, 'Server-side MFA recovery failed');
    process.stderr.write(`ERROR [${(err && err.code) || 'FAILED'}]: ${(err && err.message) || 'Unknown error'}\n`);
    process.exitCode = 1;
  } finally {
    if (redis) await safeCloseRedis(redis).catch(() => {});
    await closeSequelize();
  }
}

if (require.main === module) {
  main();
}

module.exports = { parseResetMfaArgs, resetMfaByCli, main };
