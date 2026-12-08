'use strict';
// @ts-check

const express = require('express');
const { evaluateReadiness, readMeta } = require('../platform/health');
const { authorize } = require('../middleware/auth');

/**
 * Mount health, public meta, and authenticated platform status routes (R-REL-13, R-SEC-02).
 * @param {{ env: any, sequelize: any, models: any, redis: any, authenticate: import('express').RequestHandler, checkQueue?: any, getRealtimeState?: any }} deps
 */
function createSystemRouter(deps) {
  const router = express.Router();

  // Public liveness probe (process alive)
  router.get('/health/live', (_req, res) => {
    res.status(200).json({
      status: 'alive',
      service: deps.env.SERVICE_NAME,
      data_mode: deps.env.DATA_MODE,
      uptime_s: Math.floor(process.uptime()),
      as_of: new Date().toISOString(),
    });
  });

  // Public readiness probe (200 when ready, 503 when DB/Redis/queue/WS down)
  router.get('/health/ready', async (_req, res, next) => {
    try {
      const report = await evaluateReadiness(deps);
      res.status(report.ready ? 200 : 503).json(report);
    } catch (err) {
      next(err);
    }
  });

  // Public deployment mode & config revision metadata
  router.get('/api/meta', async (_req, res, next) => {
    try {
      const meta = await readMeta({ env: deps.env, models: deps.models });
      res.status(200).json(meta);
    } catch (err) {
      next(err);
    }
  });

  // Authenticated topbar status pill endpoint (SH-7: NOMINAL | DEGRADED | DOWN)
  router.get('/api/v1/platform/status', deps.authenticate, authorize('view'), async (_req, res, next) => {
    try {
      const report = await evaluateReadiness(deps);
      res.status(200).json({
        status: report.status,
        data_mode: report.data_mode,
        as_of: report.as_of,
        reasons: report.reasons,
        components: report.components,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createSystemRouter };
