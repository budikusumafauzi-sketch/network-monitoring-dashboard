'use strict';
// @ts-check

const { modeKey, isRedisDisconnected } = require('../config/redis');
const { PERMISSIONS, hasPermission } = require('../config/permissions');
const { verifyAccessToken, isSessionRevoked } = require('../services/auth');
const { logger } = require('../utils/logger');

const PERM_CACHE_TTL_SEC = 30; // ARCH §6.1 `{mode}:perm:user:{id}`

function permCacheKey(mode, userId) {
  return modeKey(mode, 'perm', 'user', userId);
}

/**
 * Evict a user's cached role/active entry immediately after admin role or status change.
 * @param {import('ioredis').Redis | null} redis
 * @param {'demo' | 'live'} mode
 * @param {number} userId
 */
async function invalidateUserPermCache(redis, mode, userId) {
  if (!redis) return;
  try {
    await redis.del(permCacheKey(mode, userId));
  } catch (_err) {
    // Cache expires naturally within 30 s
  }
}

/**
 * Resolve current user identity, role, and active flag from Redis cache (30 s TTL) or MySQL.
 * Roles are NEVER trusted from the JWT payload (R-SEC-04).
 * @param {{ models: any, redis: any, env: any }} deps
 * @param {number} userId
 */
async function loadAuthUser({ models, redis, env }, userId) {
  if (!Number.isInteger(userId) || userId <= 0) return null;

  const key = permCacheKey(env.DATA_MODE, userId);
  if (redis && !isRedisDisconnected(redis)) {
    try {
      const hit = await redis.get(key);
      if (hit) {
        const parsed = JSON.parse(hit);
        return parsed.missing ? null : parsed;
      }
    } catch (_err) {
      // Fall back directly to MySQL if Redis is down (R-REL-14)
    }
  }

  const row = await models.User.findByPk(userId, {
    attributes: ['id', 'username', 'email', 'role', 'display_name', 'job_title', 'is_active'],
  });
  if (!row) {
    if (redis && !isRedisDisconnected(redis)) {
      redis.set(key, JSON.stringify({ missing: true }), 'EX', 5).catch(() => {});
    }
    return null;
  }

  const snapshot = {
    id: row.id,
    username: row.username,
    email: row.email,
    role: row.role,
    display_name: row.display_name,
    job_title: row.job_title ?? null,
    is_active: Boolean(row.is_active),
  };

  if (redis && !isRedisDisconnected(redis)) {
    redis.set(key, JSON.stringify(snapshot), 'EX', PERM_CACHE_TTL_SEC).catch(() => {});
  }
  return snapshot;
}

/**
 * Shared token verifier used by both REST middleware and Socket.IO handshake (R-API-05, R-SEC-04).
 * @param {{ models: any, redis: any, env: any }} deps
 * @param {string | undefined} token
 */
async function verifyAndLoadUser(deps, token) {
  if (typeof token !== 'string' || !token.trim()) {
    throw Object.assign(new Error('Authentication required'), {
      status: 401,
      code: 'UNAUTHORIZED',
    });
  }

  let claims;
  try {
    claims = verifyAccessToken(token.trim(), deps.env);
  } catch (_err) {
    throw Object.assign(new Error('Invalid or expired token'), {
      status: 401,
      code: 'UNAUTHORIZED',
    });
  }

  if (await isSessionRevoked(deps.redis, deps.env, claims.sid, deps.models)) {
    throw Object.assign(new Error('Session has been revoked'), {
      status: 401,
      code: 'UNAUTHORIZED',
    });
  }

  const user = await loadAuthUser(deps, Number(claims.sub));
  if (!user || !user.is_active) {
    throw Object.assign(new Error('User not found or inactive'), {
      status: 401,
      code: 'UNAUTHORIZED',
    });
  }

  return { user, sid: claims.sid, jti: claims.jti };
}

/**
 * Express authentication middleware.
 * Reads ONLY the `Authorization: Bearer <token>` header — query-string tokens are rejected (R-SEC-05).
 * Never logs the token or header (closes D-07).
 * @param {{ models: any, redis: any, env: any }} deps
 * @returns {import('express').RequestHandler}
 */
function authenticate(deps) {
  return async (req, _res, next) => {
    try {
      const authHeader = req.headers.authorization;
      if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
        return next(
          Object.assign(new Error('Authentication required'), {
            status: 401,
            code: 'UNAUTHORIZED',
          })
        );
      }
      const token = authHeader.slice(7);
      const { user, sid } = await verifyAndLoadUser(deps, token);
      /** @type {any} */ (req).user = user;
      /** @type {any} */ (req).authSid = sid;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Express RBAC authorization middleware driven by `config/permissions.js` (R-SEC-03).
 * Throws immediately at boot if given an unknown permission string.
 * @param {string} permission
 * @returns {import('express').RequestHandler}
 */
function authorize(permission) {
  if (!Object.prototype.hasOwnProperty.call(PERMISSIONS, permission)) {
    throw new Error(`Unknown RBAC permission "${permission}"`);
  }
  return (req, _res, next) => {
    const user = /** @type {any} */ (req).user;
    if (!user) {
      return next(
        Object.assign(new Error('Authentication required'), {
          status: 401,
          code: 'UNAUTHORIZED',
        })
      );
    }
    if (!hasPermission(user.role, permission)) {
      const log = /** @type {any} */ (req).log || logger;
      log.warn({ userId: user.id, role: user.role, permission }, 'Forbidden route access denied');
      return next(
        Object.assign(new Error('Insufficient permissions'), {
          status: 403,
          code: 'FORBIDDEN',
        })
      );
    }
    return next();
  };
}

module.exports = {
  PERM_CACHE_TTL_SEC,
  invalidateUserPermCache,
  loadAuthUser,
  verifyAndLoadUser,
  authenticate,
  authorize,
};
