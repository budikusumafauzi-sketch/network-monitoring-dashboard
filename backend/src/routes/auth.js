'use strict';
// @ts-check

const express = require('express');
const {
  createAuthController,
  loginSchema,
  registerSchema,
  mfaRegisterVerifySchema,
  mfaAuthVerifySchema,
} = require('../controllers/auth');
const { validateBody, checkRequest, idParam } = require('../middleware/validate');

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

  // T-208 FIDO2 WebAuthn MFA ceremonies (OQ-10, ST-18)
  router.get('/mfa/credentials', deps.authenticate, ctrl.mfaListCredentials);
  router.post('/mfa/register/options', deps.authenticate, ctrl.mfaRegisterOptions);
  router.post('/mfa/register/verify', deps.authenticate, validateBody(mfaRegisterVerifySchema), ctrl.mfaRegisterVerify);
  router.delete('/mfa/credentials/:id', deps.authenticate, idParam('id'), checkRequest, ctrl.mfaDeleteCredential);
  router.post('/mfa/authenticate/verify', loginLim, validateBody(mfaAuthVerifySchema), ctrl.mfaAuthVerify);

  return router;
}

module.exports = { createAuthRouter };
