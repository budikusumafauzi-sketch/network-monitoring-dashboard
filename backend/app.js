'use strict';
// @ts-check

const express = require('express');
const cookieParser = require('cookie-parser');
const { createHttpLogger, createLogger } = require('./src/utils/logger');
const {
  buildHelmet,
  buildCors,
  requestTimeout,
  checkJsonDepth,
  createRateLimiters,
} = require('./src/middleware/security');
const { authenticate, authorize } = require('./src/middleware/auth');
const { paginationQuery, checkRequest } = require('./src/middleware/validate');
const { errorHandler, notFoundHandler } = require('./src/middleware/errorHandler');
const { createAuthRouter } = require('./src/routes/auth');
const { createSystemRouter } = require('./src/routes/system');
const { createSettingsRouter } = require('./src/routes/settings');
const { serializeDevice } = require('./src/models');

/**
 * Construct the hardened Express application with injected runtime dependencies.
 * Every route except `/api/auth/login`, `/api/auth/register` (gated), `/api/auth/refresh`,
 * `/api/auth/logout`, `/health/*`, and `/api/meta` requires authentication (R-SEC-02).
 * @param {{ env: any, models: any, redis: any, log?: any, queues?: any, extraRouters?: Array<[string, import('express').Router]> }} deps
 */
function createApp(deps) {
  const { env, models, redis } = deps;
  const log =
    deps.log ||
    createLogger({
      level: env.LOG_LEVEL,
      mode: env.DATA_MODE,
      service: env.SERVICE_NAME,
      nodeEnv: env.NODE_ENV,
    });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(createHttpLogger(log));
  app.use(buildHelmet());
  app.use(buildCors(env));
  app.use(requestTimeout(env.REQUEST_TIMEOUT_MS));
  app.use(cookieParser());
  app.use(express.json({ limit: '256kb' }));
  app.use(checkJsonDepth(12));

  const limiters = createRateLimiters(redis, env);
  app.use(limiters.global);

  const authMw = authenticate({ models, redis, env });

  // Health probes (/health/live, /health/ready), /api/meta, and authenticated /api/v1/platform/status
  app.use(
    createSystemRouter({
      env,
      sequelize: models.sequelize,
      models,
      redis,
      authenticate: authMw,
      checkQueue: deps.checkQueue,
      getRealtimeState: deps.getRealtimeState,
    })
  );

  // Public auth endpoints (refresh/logout require X-Requested-With: noc CSRF header)
  app.use('/api/auth', createAuthRouter({ models, redis, env, authenticate: authMw, limiters }));

  // Settings & Audit Trail API (T-017)
  app.use(
    '/api/v1/settings',
    createSettingsRouter({
      models,
      redis,
      env,
      authenticate: authMw,
      limiters,
      getRealtime: deps.getRealtime,
    })
  );

  // Authenticated P0 core routes (expanded in T-014, T-017 and P1 T-101..T-110)
  app.get(
    '/api/v1/devices',
    authMw,
    limiters.authUser,
    authorize('view'),
    paginationQuery({ defaultLimit: 50, maxLimit: 200 }),
    checkRequest,
    async (req, res, next) => {
      try {
        const limit = Number(req.query.limit) || 50;
        const page = Number(req.query.page) || 1;
        const offset = (page - 1) * limit;
        const { rows, count } = await models.Device.findAndCountAll({
          limit,
          offset,
          order: [['id', 'ASC']],
        });
        res.json({
          meta: {
            data_mode: env.DATA_MODE,
            as_of: new Date().toISOString(),
            freshness: count === 0 ? 'no_data' : 'fresh',
            source: 'mysql',
          },
          items: rows.map(serializeDevice),
          page,
          limit,
          total: count,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  if (Array.isArray(deps.extraRouters)) {
    for (const [mountPath, router] of deps.extraRouters) {
      app.use(mountPath, router);
    }
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
