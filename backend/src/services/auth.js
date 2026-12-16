'use strict';
// @ts-check

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { modeKey, isRedisDisconnected } = require('../config/redis');
const { sha256Hex } = require('../utils/crypto');
const { serializeUser } = require('../models');

const BCRYPT_COST = 12;
const REFRESH_COOKIE_NAME = 'rt';
// Valid pre-computed bcrypt(12) hash used to equalize timing on unknown-user / locked login attempts
const DUMMY_BCRYPT_HASH = '$2b$12$C6UzMDM.H6dfI/f/IKcEeO1r7yC6x5aV8zT6q9w0m2n4p6r8s0u2W';

const SENSITIVE_KEY_RE = /(password|token|secret|auth_key|priv_key|config_enc|routing_?key|webhook_?url|api_?key)/i;

/**
 * Recursively redact sensitive keys before writing JSON snapshots into AuditLogs (R-SEC-20, R-CODE-14).
 * @param {unknown} val
 * @param {number} [depth]
 * @returns {any}
 */
function redactForAudit(val, depth = 0) {
  if (val === null || val === undefined || depth > 8) return val ?? null;
  if (Array.isArray(val)) return val.map((item) => redactForAudit(item, depth + 1));
  if (typeof val === 'object') {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactForAudit(v, depth + 1);
    }
    return out;
  }
  return val;
}

/**
 * Enforce R-SEC-06 password policy: >=12 chars, upper+lower+digit+symbol, not equal to email/username.
 * @param {string} password
 * @param {{ email?: string, username?: string }} [ctx]
 * @returns {{ ok: boolean, errors: string[] }}
 */
function validatePasswordPolicy(password, ctx = {}) {
  const errors = [];
  if (typeof password !== 'string' || password.length < 12) {
    errors.push('Password must be at least 12 characters long');
  }
  if (typeof password === 'string' && password.length > 128) {
    errors.push('Password must be at most 128 characters long');
  }
  if (typeof password === 'string') {
    if (!/[a-z]/.test(password)) errors.push('Password must include a lowercase letter');
    if (!/[A-Z]/.test(password)) errors.push('Password must include an uppercase letter');
    if (!/[0-9]/.test(password)) errors.push('Password must include a digit');
    if (!/[^A-Za-z0-9]/.test(password)) errors.push('Password must include a special character');
    const lower = password.toLowerCase();
    if (ctx.email && lower === String(ctx.email).trim().toLowerCase()) {
      errors.push('Password must not match email address');
    }
    if (ctx.username && lower === String(ctx.username).trim().toLowerCase()) {
      errors.push('Password must not match username');
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Hash a password with bcrypt cost >= 12 (R-SEC-06).
 * @param {string} password
 * @returns {Promise<string>}
 */
function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_COST);
}

/**
 * Sign a short-lived HS256 access token without embedding role (R-SEC-04).
 * Role is always resolved from DB/cache on verification.
 * @param {{ id: number }} user
 * @param {string} sid
 * @param {ReturnType<import('../config/env').parseEnv>} env
 */
function signAccessToken(user, sid, env) {
  return jwt.sign({ sid }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: `${env.ACCESS_TTL_MIN}m`,
    subject: String(user.id),
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    jwtid: crypto.randomUUID(),
  });
}

/**
 * Verify an access JWT with pinned HS256 algorithm, issuer, and audience (R-SEC-04).
 * Rejects `alg:none` and mismatched algorithms.
 * @param {string} token
 * @param {ReturnType<import('../config/env').parseEnv>} env
 * @returns {{ sub: string, sid: string, jti: string, iat: number, exp: number }}
 */
function verifyAccessToken(token, env) {
  if (typeof token !== 'string' || !token) {
    throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
  }
  const payload = jwt.verify(token, env.JWT_SECRET, {
    algorithms: ['HS256'],
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
  });
  if (!payload || typeof payload !== 'object' || !payload.sub || !payload.sid) {
    throw Object.assign(new Error('Invalid token claims'), { status: 401, code: 'UNAUTHORIZED' });
  }
  return /** @type {any} */ (payload);
}

function newRefreshToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Cookie attributes for the opaque refresh token (R-SEC-04).
 * @param {ReturnType<import('../config/env').parseEnv>} env
 */
function refreshCookieOptions(env) {
  return {
    httpOnly: true,
    secure: Boolean(env.COOKIE_SECURE),
    sameSite: /** @type {'strict'} */ ('strict'),
    path: '/api/auth',
    maxAge: env.REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000,
  };
}

/**
 * Append a redacted entry to append-only `AuditLogs` (R-SEC-20).
 * @param {ReturnType<import('../models').getModels>} models
 * @param {{ userId?: number | null, actorLabel: string, action: string, entityType: string, entityId?: string | null, before?: unknown, after?: unknown, ip?: string | null, userAgent?: string | null, requestId?: string | null }} entry
 * @param {import('sequelize').Transaction} [transaction]
 */
async function writeAudit(models, entry, transaction) {
  await models.AuditLog.create(
    {
      user_id: entry.userId ?? null,
      actor_label: String(entry.actorLabel || 'system').slice(0, 120),
      action: String(entry.action).slice(0, 64),
      entity_type: String(entry.entityType).slice(0, 32),
      entity_id: entry.entityId !== undefined && entry.entityId !== null ? String(entry.entityId).slice(0, 64) : null,
      before_json: entry.before !== undefined ? redactForAudit(entry.before) : null,
      after_json: entry.after !== undefined ? redactForAudit(entry.after) : null,
      ip: entry.ip ? String(entry.ip).slice(0, 45) : null,
      user_agent: entry.userAgent ? String(entry.userAgent).slice(0, 255) : null,
      request_id: entry.requestId ? String(entry.requestId).slice(0, 36) : null,
      created_at: new Date(),
    },
    transaction ? { transaction } : undefined
  );
}

async function readSettingValue(models, key, fallback) {
  const row = await models.SystemSetting.findByPk(key);
  if (!row) return fallback;
  return row.value;
}

function lockoutKey(env, email) {
  return modeKey(env.DATA_MODE, 'rl', 'lockout', sha256Hex(email.trim().toLowerCase()));
}

function revokedSessionKey(env, sid) {
  return modeKey(env.DATA_MODE, 'sess', 'revoked', sid);
}

function redisUnavailableAuthError() {
  return Object.assign(new Error('Authentication state store temporarily unavailable'), {
    status: 503,
    code: 'SERVICE_UNAVAILABLE',
  });
}

async function assertRedisForAuth(redis) {
  if (!redis || isRedisDisconnected(redis)) {
    throw redisUnavailableAuthError();
  }
  try {
    if (typeof redis.ping === 'function') {
      const pong = await redis.ping();
      if (pong !== 'PONG') throw redisUnavailableAuthError();
    } else if (typeof redis.get === 'function') {
      await redis.get('noc:auth:health');
    } else {
      throw redisUnavailableAuthError();
    }
  } catch (err) {
    if (err && err.status === 503) throw err;
    throw redisUnavailableAuthError();
  }
}

async function markSessionRevoked(redis, env, sid) {
  if (!redis || !sid || isRedisDisconnected(redis)) return;
  try {
    await redis.set(revokedSessionKey(env, sid), '1', 'EX', env.ACCESS_TTL_MIN * 60 + 30);
  } catch (_err) {
    // Graceful degradation if Redis is temporarily down; MySQL RefreshTokens already holds revoked_at
  }
}

/**
 * Check whether a session (`sid` = `RefreshTokens.family_id`) has been revoked (R-SEC-04).
 * Uses Redis fast-path when available; when Redis is down, falls back to MySQL `RefreshTokens`
 * so logged-out or reuse-revoked sessions are NEVER accepted during a Redis outage (T-fix-8).
 */
async function isSessionRevoked(redis, env, sid, models) {
  if (!sid) return false;
  if (redis && !isRedisDisconnected(redis)) {
    try {
      return (await redis.exists(revokedSessionKey(env, sid))) === 1;
    } catch (_err) {
      // Fall through to MySQL revocation check when Redis command fails
    }
  }
  if (!models || !models.RefreshToken) {
    // No DB handle available to verify revocation while Redis is down -> fail closed
    throw redisUnavailableAuthError();
  }
  try {
    const rows = await models.RefreshToken.findAll({
      where: { family_id: sid },
      attributes: ['id', 'revoked_at'],
    });
    if (rows.length === 0) return false;
    return !rows.some((r) => r.revoked_at === null);
  } catch (_err) {
    throw redisUnavailableAuthError();
  }
}

async function incrementLockout(redis, env, email) {
  if (!redis || isRedisDisconnected(redis)) {
    throw redisUnavailableAuthError();
  }
  const key = lockoutKey(env, email);
  try {
    const count = await redis.incr(key);
    await redis.expire(key, env.RATE_LIMIT_LOCKOUT_MIN * 60);
    return count;
  } catch (_err) {
    throw redisUnavailableAuthError();
  }
}

async function getLockoutCount(redis, env, email) {
  if (!redis || isRedisDisconnected(redis)) {
    throw redisUnavailableAuthError();
  }
  try {
    const val = await redis.get(lockoutKey(env, email));
    return val ? Number(val) : 0;
  } catch (_err) {
    throw redisUnavailableAuthError();
  }
}

async function clearLockout(redis, env, email) {
  if (!redis) return;
  try {
    await redis.del(lockoutKey(env, email));
  } catch (_err) {
    // ignore
  }
}

const genericAuthError = () =>
  Object.assign(new Error('Invalid credentials'), { status: 401, code: 'INVALID_CREDENTIALS' });

/**
 * Authenticate a user by email & password with Redis lockout and generic errors (R-SEC-06).
 */
async function login({ models, redis, env }, { email, password, ip, userAgent, requestId }) {
  const normalizedEmail = String(email).trim().toLowerCase();
  const attempts = await getLockoutCount(redis, env, normalizedEmail);

  if (attempts >= env.RATE_LIMIT_LOCKOUT_ATTEMPTS) {
    await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
    await writeAudit(models, {
      actorLabel: normalizedEmail,
      action: 'auth.login_locked',
      entityType: 'auth',
      after: { attempts },
      ip,
      userAgent,
      requestId,
    });
    throw genericAuthError();
  }

  const user = await models.User.findOne({ where: { email: normalizedEmail } });
  if (!user || !user.is_active) {
    await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
    await incrementLockout(redis, env, normalizedEmail);
    await writeAudit(models, {
      userId: user ? user.id : null,
      actorLabel: user ? user.username : normalizedEmail,
      action: 'auth.login_failed',
      entityType: 'auth',
      entityId: user ? String(user.id) : null,
      after: { reason: user ? 'inactive' : 'unknown_account' },
      ip,
      userAgent,
      requestId,
    });
    throw genericAuthError();
  }

  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) {
    const failCount = await incrementLockout(redis, env, normalizedEmail);
    await writeAudit(models, {
      userId: user.id,
      actorLabel: user.username,
      action: failCount >= env.RATE_LIMIT_LOCKOUT_ATTEMPTS ? 'auth.account_locked' : 'auth.login_failed',
      entityType: 'user',
      entityId: String(user.id),
      after: { consecutive_failures: failCount },
      ip,
      userAgent,
      requestId,
    });
    throw genericAuthError();
  }

  await clearLockout(redis, env, normalizedEmail);

  // T-208 FIDO2 MFA enforcement: if `security.mfa_enforced=true` and user has enrolled WebAuthn keys,
  // issue a short-lived WebAuthn challenge instead of an access/refresh session until assertion succeeds.
  const webauthn = require('./webauthn');
  if (await webauthn.isMfaChallengeRequired({ models }, user.id)) {
    const challenge = await webauthn.beginAuthentication({ models, redis, env }, user);
    return {
      mfa_required: true,
      challenge_token: challenge.challenge_token,
      options: challenge.options,
    };
  }

  return issueSessionForUser({ models, env }, user, { ip, userAgent, requestId });
}

/**
 * Issue a fresh access JWT + opaque rotating refresh token family for a verified user.
 * Shared by standard password login and FIDO2 WebAuthn MFA verification (T-208).
 */
async function issueSessionForUser({ models, env }, user, { ip, userAgent, requestId } = {}) {
  const now = new Date();
  const familyId = crypto.randomUUID();
  const refreshToken = newRefreshToken();
  const expiresAt = new Date(now.getTime() + env.REFRESH_TTL_DAYS * 86400 * 1000);

  await models.sequelize.transaction(async (t) => {
    await user.update({ last_login_at: now }, { transaction: t });
    await models.RefreshToken.create(
      {
        user_id: user.id,
        family_id: familyId,
        token_hash: sha256Hex(refreshToken),
        created_at: now,
        last_used_at: now,
        expires_at: expiresAt,
        ip: ip ? String(ip).slice(0, 45) : null,
        user_agent: userAgent ? String(userAgent).slice(0, 255) : null,
      },
      { transaction: t }
    );
    await writeAudit(
      models,
      {
        userId: user.id,
        actorLabel: user.username,
        action: 'auth.login',
        entityType: 'user',
        entityId: String(user.id),
        ip,
        userAgent,
        requestId,
      },
      t
    );
  });

  const accessToken = signAccessToken(user, familyId, env);
  return {
    mfa_required: false,
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: env.ACCESS_TTL_MIN * 60,
    refresh_token: refreshToken,
    sid: familyId,
    user: serializeUser(user),
  };
}

/**
 * Rotate an opaque refresh token with reuse detection and idle timeout enforcement (R-SEC-04, ARCH §7).
 * Commits family revocation BEFORE throwing on reuse so InnoDB never rolls back the revocation.
 */
async function rotateRefresh({ models, redis, env }, { presentedToken, ip, userAgent, requestId }) {
  // Fail closed when Redis is unavailable so refresh rate-limiting & revocation cache cannot be bypassed (T-fix-8)
  await assertRedisForAuth(redis);
  if (!presentedToken || typeof presentedToken !== 'string') {
    throw Object.assign(new Error('Refresh token missing'), { status: 401, code: 'UNAUTHORIZED' });
  }

  const idleTimeoutMin = Number(await readSettingValue(models, 'security.session_timeout_min', 30)) || 30;
  const presentedHash = sha256Hex(presentedToken);
  const now = new Date();

  const outcome = await models.sequelize.transaction(async (t) => {
    const row = await models.RefreshToken.findOne({
      where: { token_hash: presentedHash },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (!row) {
      return { ok: false, reason: 'invalid' };
    }

    if (row.revoked_at) {
      // Reuse of a rotated/revoked token -> assume token theft; revoke entire family
      await models.RefreshToken.update(
        { revoked_at: now, revoked_reason: 'reuse_detected' },
        { where: { family_id: row.family_id, revoked_at: null }, transaction: t }
      );
      await writeAudit(
        models,
        {
          userId: row.user_id,
          actorLabel: `user:${row.user_id}`,
          action: 'auth.refresh_reuse_detected',
          entityType: 'session',
          entityId: row.family_id,
          ip,
          userAgent,
          requestId,
        },
        t
      );
      return { ok: false, reason: 'reuse_detected', familyId: row.family_id };
    }

    const idleExpired = now.getTime() - new Date(row.last_used_at).getTime() > idleTimeoutMin * 60 * 1000;
    if (new Date(row.expires_at) <= now || idleExpired) {
      await row.update(
        { revoked_at: now, revoked_reason: idleExpired ? 'idle_timeout' : 'expired' },
        { transaction: t }
      );
      return { ok: false, reason: idleExpired ? 'idle_timeout' : 'expired', familyId: row.family_id };
    }

    const user = await models.User.findByPk(row.user_id, { transaction: t });
    if (!user || !user.is_active) {
      await models.RefreshToken.update(
        { revoked_at: now, revoked_reason: 'user_inactive' },
        { where: { family_id: row.family_id, revoked_at: null }, transaction: t }
      );
      return { ok: false, reason: 'user_inactive', familyId: row.family_id };
    }

    const nextToken = newRefreshToken();
    const nextExpires = new Date(now.getTime() + env.REFRESH_TTL_DAYS * 86400 * 1000);
    const nextRow = await models.RefreshToken.create(
      {
        user_id: user.id,
        family_id: row.family_id,
        token_hash: sha256Hex(nextToken),
        created_at: now,
        last_used_at: now,
        expires_at: nextExpires,
        ip: ip ? String(ip).slice(0, 45) : null,
        user_agent: userAgent ? String(userAgent).slice(0, 255) : null,
      },
      { transaction: t }
    );
    await row.update(
      { revoked_at: now, revoked_reason: 'rotated', replaced_by_id: nextRow.id },
      { transaction: t }
    );

    return { ok: true, user, nextToken, familyId: row.family_id };
  });

  if (!outcome.ok) {
    if (outcome.familyId) {
      await markSessionRevoked(redis, env, outcome.familyId);
    }
    const code =
      outcome.reason === 'idle_timeout' || outcome.reason === 'expired'
        ? 'SESSION_EXPIRED'
        : 'UNAUTHORIZED';
    throw Object.assign(new Error('Session invalid or expired'), { status: 401, code });
  }

  const accessToken = signAccessToken(outcome.user, outcome.familyId, env);
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: env.ACCESS_TTL_MIN * 60,
    refresh_token: outcome.nextToken,
    sid: outcome.familyId,
    user: serializeUser(outcome.user),
  };
}

/**
 * Revoke the caller's refresh token family and mark the session id revoked in Redis.
 */
async function logout({ models, redis, env }, { presentedToken, sid, user, ip, userAgent, requestId }) {
  const now = new Date();
  let familyId = sid || null;
  let userId = user ? user.id : null;
  const actorLabel = user ? user.username : 'anonymous';

  if (presentedToken && typeof presentedToken === 'string') {
    const row = await models.RefreshToken.findOne({ where: { token_hash: sha256Hex(presentedToken) } });
    if (row) {
      familyId = familyId || row.family_id;
      userId = userId || row.user_id;
    }
  }

  if (familyId) {
    await models.RefreshToken.update(
      { revoked_at: now, revoked_reason: 'logout' },
      { where: { family_id: familyId, revoked_at: null } }
    );
    await markSessionRevoked(redis, env, familyId);
  }

  await writeAudit(models, {
    userId,
    actorLabel,
    action: 'auth.logout',
    entityType: 'session',
    entityId: familyId,
    ip,
    userAgent,
    requestId,
  });
}

/**
 * Public self-registration — disabled by default (`security.allow_public_registration=false`).
 * Always forces `role='user'` (read-only), ignoring any `role` in the request payload (R-SEC-01, D-06, OQ-15).
 */
async function registerPublic({ models }, { username, email, password, display_name, ip, userAgent, requestId }) {
  const allowed = await readSettingValue(models, 'security.allow_public_registration', false);
  if (allowed !== true) {
    throw Object.assign(new Error('Public registration is disabled'), {
      status: 403,
      code: 'REGISTRATION_DISABLED',
    });
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const cleanUsername = String(username).trim();
  const policy = validatePasswordPolicy(password, { email: normalizedEmail, username: cleanUsername });
  if (!policy.ok) {
    throw Object.assign(new Error('Password does not meet complexity requirements'), {
      status: 400,
      code: 'VALIDATION_ERROR',
      details: policy.errors.map((message) => ({ path: 'password', message })),
    });
  }

  const passwordHash = await hashPassword(password);

  const created = await models.sequelize.transaction(async (t) => {
    const user = await models.User.create(
      {
        username: cleanUsername,
        email: normalizedEmail,
        password_hash: passwordHash,
        role: 'user', // Hard-forced read-only default; payload role is never accepted (R-SEC-01)
        display_name: (display_name ? String(display_name).trim() : cleanUsername).slice(0, 120),
        is_active: true,
        password_changed_at: new Date(),
      },
      { transaction: t }
    );
    await writeAudit(
      models,
      {
        userId: user.id,
        actorLabel: user.username,
        action: 'auth.register',
        entityType: 'user',
        entityId: String(user.id),
        after: { role: 'user', email: normalizedEmail },
        ip,
        userAgent,
        requestId,
      },
      t
    );
    return user;
  });

  return serializeUser(created);
}

/**
 * Bootstrap the initial admin account from CLI environment variables (R-SEC-01).
 * Refuses to run twice once an admin account already exists.
 */
async function bootstrapAdmin({ models }, { email, password, username, displayName }) {
  const existingAdmin = await models.User.findOne({ where: { role: 'admin' } });
  if (existingAdmin) {
    throw Object.assign(new Error('An admin user already exists; bootstrap is one-time only'), {
      status: 409,
      code: 'ADMIN_EXISTS',
    });
  }

  if (!email || !password) {
    throw Object.assign(
      new Error('BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD must be set'),
      { status: 400, code: 'VALIDATION_ERROR' }
    );
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw Object.assign(new Error('Invalid BOOTSTRAP_ADMIN_EMAIL format'), {
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const cleanUsername = (username || normalizedEmail.split('@')[0] || 'admin')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 64);

  const policy = validatePasswordPolicy(password, {
    email: normalizedEmail,
    username: cleanUsername,
  });
  if (!policy.ok) {
    throw Object.assign(
      new Error(`Weak bootstrap password: ${policy.errors.join('; ')}`),
      { status: 400, code: 'VALIDATION_ERROR' }
    );
  }

  const passwordHash = await hashPassword(password);
  const user = await models.sequelize.transaction(async (t) => {
    const created = await models.User.create(
      {
        username: cleanUsername,
        email: normalizedEmail,
        password_hash: passwordHash,
        role: 'admin',
        display_name: (displayName || 'NOC Administrator').slice(0, 120),
        job_title: 'NOC Lead',
        is_active: true,
        password_changed_at: new Date(),
      },
      { transaction: t }
    );
    await writeAudit(
      models,
      {
        userId: created.id,
        actorLabel: 'cli:admin-create',
        action: 'auth.admin_bootstrap',
        entityType: 'user',
        entityId: String(created.id),
        after: { email: normalizedEmail, username: cleanUsername, role: 'admin' },
      },
      t
    );
    return created;
  });

  return serializeUser(user);
}

/**
 * Revoke all active refresh sessions for a user (used when admin disables user or changes role).
 */
async function revokeUserSessions({ models, redis, env }, userId, reason = 'admin') {
  const activeRows = await models.RefreshToken.findAll({
    where: { user_id: userId, revoked_at: null },
    attributes: ['family_id'],
  });
  if (activeRows.length === 0) return;
  await models.RefreshToken.update(
    { revoked_at: new Date(), revoked_reason: reason },
    { where: { user_id: userId, revoked_at: null } }
  );
  const families = new Set(activeRows.map((r) => r.family_id));
  await Promise.all([...families].map((sid) => markSessionRevoked(redis, env, sid)));
}

module.exports = {
  BCRYPT_COST,
  REFRESH_COOKIE_NAME,
  redactForAudit,
  validatePasswordPolicy,
  hashPassword,
  signAccessToken,
  verifyAccessToken,
  newRefreshToken,
  refreshCookieOptions,
  writeAudit,
  markSessionRevoked,
  isSessionRevoked,
  getLockoutCount,
  incrementLockout,
  clearLockout,
  login,
  issueSessionForUser,
  rotateRefresh,
  logout,
  registerPublic,
  bootstrapAdmin,
  revokeUserSessions,
};
