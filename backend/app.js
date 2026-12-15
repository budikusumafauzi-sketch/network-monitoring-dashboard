'use strict';
// @ts-check

const express = require('express');
const cookieParser = require('cookie-parser');
const { createHttpLogger, createLogger } = require('./src/utils/logger');
const { metricsMiddleware } = require('./src/platform/metrics');
const {
  buildHelmet,
  buildCors,
  requestTimeout,
  checkJsonDepth,
  createRateLimiters,
} = require('./src/middleware/security');
const { authenticate } = require('./src/middleware/auth');
const { errorHandler, notFoundHandler } = require('./src/middleware/errorHandler');
const { createAuthRouter } = require('./src/routes/auth');
const { createSystemRouter } = require('./src/routes/system');
const { createSettingsRouter } = require('./src/routes/settings');
const { createInventoryRouters } = require('./src/routes/inventory');
const { createMonitoringRouter } = require('./src/routes/monitoring');
const { createAlertsRouters } = require('./src/routes/alerts');
const { createLogsRouter } = require('./src/routes/logs');
const { createTopologyRouter } = require('./src/routes/topology');
const { createOverviewRouters } = require('./src/routes/overview');
const { createUsersRouter } = require('./src/routes/users');
const { enqueueSubnetSweep } = require('./src/services/discovery');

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
  app.use(metricsMiddleware);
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

  // Inventory APIs: Devices, Subnets, CredentialProfiles, DeviceGroups (T-101)
  const { devicesRouter, credentialsRouter, subnetsRouter, groupsRouter } = createInventoryRouters({
    models,
    env,
    redis,
    queues: deps.queues,
    authenticate: authMw,
    limiters,
    onSubnetEnabled:
      deps.onSubnetEnabled ||
      ((subnetId, reason) =>
        enqueueSubnetSweep({ queues: deps.queues, env, subnetId, reason }).catch(() => {})),
  });
  app.use('/api/v1/devices', devicesRouter);
  app.use('/api/v1/subnets', subnetsRouter);
  app.use('/api/v1/credentials', credentialsRouter);
  app.use('/api/v1/groups', groupsRouter);

  // Monitoring operations (`POST /api/v1/monitoring/poll-now`, `GET /collectors`, T-102)
  app.use(
    '/api/v1/monitoring',
    createMonitoringRouter({
      models,
      env,
      redis,
      queues: deps.queues,
      authenticate: authMw,
      limiters,
    })
  );

  // Alerts, AlertRules (Thresholds drawer), and NotificationChannels APIs (T-103)
  const { alertsRouter, rulesRouter, channelsRouter } = createAlertsRouters({
    models,
    env,
    redis,
    authenticate: authMw,
    limiters,
    notifierOpts: deps.notifierOpts,
  });
  app.use('/api/v1/alerts', alertsRouter);
  app.use('/api/v1/alert-rules', rulesRouter);
  app.use('/api/v1/channels', channelsRouter);
  app.use('/api/v1/logs', createLogsRouter({ models, env, redis, authenticate: authMw, limiters }));
  app.use(
    '/api/v1/topology',
    createTopologyRouter({ models, env, redis, queues: deps.queues, authenticate: authMw, limiters })
  );
  const { overviewRouter, reportsRouter, searchRouter } = createOverviewRouters({
    models,
    env,
    redis,
    authenticate: authMw,
    limiters,
  });
  app.use('/api/v1/overview', overviewRouter);
  app.use('/api/v1/reports', reportsRouter);
  app.use('/api/v1/search', searchRouter);
  app.use('/api/v1/users', createUsersRouter({ models, env, redis, authenticate: authMw, limiters }));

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
