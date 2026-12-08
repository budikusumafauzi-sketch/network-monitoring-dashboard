'use strict';
// @ts-check

const express = require('express');
const { createAuthController, loginSchema, registerSchema } = require('../controllers/auth');

function parseBody(schema) {
  return (req, _res, next) => {
    try {
      req.body = schema.parse(req.body);
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Auth router (`/api/auth`).
 * @param {{ models: any, redis: any, env: any, authenticate: import('express').RequestHandler, limiters?: any, validateBody?: (s: any) => import('express').RequestHandler }} deps
 */
function createAuthRouter(deps) {
  const router = express.Router();
  const ctrl = createAuthController(deps);
  const validate = deps.validateBody || parseBody;
  const noop = (_req, _res, next) => next();
  const loginLim = (deps.limiters && deps.limiters.login) || noop;
  const refreshLim = (deps.limiters && deps.limiters.refresh) || noop;

  router.post('/login', loginLim, validate(loginSchema), ctrl.login);
  router.post('/register', loginLim, validate(registerSchema), ctrl.register);
  router.post('/refresh', refreshLim, ctrl.refresh);
  router.post('/logout', ctrl.logout);
  router.get('/me', deps.authenticate, ctrl.me);

  return router;
}

module.exports = { createAuthRouter };
