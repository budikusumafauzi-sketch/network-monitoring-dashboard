'use strict';
// @ts-check

const express = require('express');
const { query } = require('express-validator');
const { authorize } = require('../middleware/auth');
const { paginationQuery, checkRequest } = require('../middleware/validate');
const { createSettingsController } = require('../controllers/settings');

/**
 * Settings & Audit Trail router (`/api/v1/settings`).
 * @param {{ models: any, redis: any, env: any, authenticate: import('express').RequestHandler, limiters?: any, getRealtime?: () => any }} deps
 */
function createSettingsRouter(deps) {
  const router = express.Router();
  const ctrl = createSettingsController(deps);
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;
  const writeLim = (deps.limiters && deps.limiters.settingsWrite) || noop;

  router.use(deps.authenticate, authLim);

  router.get('/', authorize('view'), ctrl.get);
  router.get('/defaults', authorize('view'), ctrl.defaults);
  router.put('/', writeLim, authorize('settings:write'), ctrl.update);
  router.post('/reset', writeLim, authorize('settings:write'), ctrl.reset);
  router.get(
    '/audit',
    authorize('audit:read'),
    paginationQuery({ defaultLimit: 50, maxLimit: 200 }),
    query('action').optional().isString().trim().isLength({ max: 64 }),
    query('entity_type').optional().isString().trim().isLength({ max: 32 }),
    checkRequest,
    ctrl.audit
  );

  return router;
}

module.exports = { createSettingsRouter };
