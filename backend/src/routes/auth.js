'use strict';
// @ts-check

const express = require('express');
const { createAuthController, loginSchema, registerSchema } = require('../controllers/auth');
const { validateBody } = require('../middleware/validate');

/**
 * Auth router (`/api/auth`).
 * @param {{ models: any, redis: any, env: any, authenticate: import('express').RequestHandler, limiters?: any }} deps
 */
function createAuthRouter(deps) {
  const router = express.Router();
  const ctrl = createAuthController(deps);
  const noop = (_req, _res, next) => next();
  const loginLim = (deps.limiters && deps.limiters.login) || noop;
  const refreshLim = (deps.limiters && deps.limiters.refresh) || noop;

  router.post('/login', loginLim, validateBody(loginSchema), ctrl.login);
  router.post('/register', loginLim, validateBody(registerSchema), ctrl.register);
  router.post('/refresh', refreshLim, ctrl.refresh);
  router.post('/logout', ctrl.logout);
  router.get('/me', deps.authenticate, ctrl.me);

  return router;
}

module.exports = { createAuthRouter };
