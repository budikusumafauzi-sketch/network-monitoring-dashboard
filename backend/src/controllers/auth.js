'use strict';
// @ts-check

const { z } = require('zod');
const authService = require('../services/auth');
const webauthnService = require('../services/webauthn');
const { serializeUser } = require('../models');

const mfaRegisterVerifySchema = z
  .object({
    challenge_token: z.string().min(12).max(128),
    label: z.string().trim().min(1).max(120).optional(),
    response: z.record(z.string(), z.unknown()),
  })
  .strict();

const mfaAuthVerifySchema = z
  .object({
    challenge_token: z.string().min(12).max(128),
    response: z.record(z.string(), z.unknown()),
  })
  .strict();

const loginSchema = z
  .object({
    email: z.email().max(255),
    password: z.string().min(1).max(128),
  })
  .strict();

// Note: `.strip()` (Zod default) intentionally drops any client-supplied `role` field so
// `POST /api/auth/register` with `{ role: "admin" }` creates a read-only `user` (T-010 AC, R-SEC-01).
const registerSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Username may contain only letters, digits, ., _, -'),
  email: z.email().max(255),
  password: z.string().min(12).max(128),
  display_name: z.string().trim().min(1).max(120).optional(),
});

function requireCsrfHeader(req) {
  const hdr = req.headers['x-requested-with'];
  const val = Array.isArray(hdr) ? hdr[0] : hdr;
  if (val !== 'noc') {
    throw Object.assign(new Error('Missing or invalid X-Requested-With header'), {
      status: 403,
      code: 'CSRF_REQUIRED',
    });
  }
}

function reqMeta(req) {
  return {
    ip: req.ip || null,
    userAgent: req.headers['user-agent'] || null,
    requestId: req.id ? String(req.id) : null,
  };
}

/**
 * Create thin auth controller bound to runtime dependencies.
 * @param {{ models: any, redis: any, env: any }} deps
 */
function createAuthController(deps) {
  return {
    async login(req, res, next) {
      try {
        const result = await authService.login(deps, {
          email: req.body.email,
          password: req.body.password,
          ...reqMeta(req),
        });
        if (result.mfa_required) {
          res.status(200).json({
            mfa_required: true,
            challenge_token: result.challenge_token,
            options: result.options,
          });
          return;
        }
        res.cookie(
          authService.REFRESH_COOKIE_NAME,
          result.refresh_token,
          authService.refreshCookieOptions(deps.env)
        );
        res.status(200).json({
          access_token: result.access_token,
          token_type: result.token_type,
          expires_in: result.expires_in,
          user: result.user,
        });
      } catch (err) {
        next(err);
      }
    },

    async register(req, res, next) {
      try {
        const user = await authService.registerPublic(deps, {
          username: req.body.username,
          email: req.body.email,
          password: req.body.password,
          display_name: req.body.display_name,
          ...reqMeta(req),
        });
        res.status(201).json({ user });
      } catch (err) {
        next(err);
      }
    },

    async refresh(req, res, next) {
      try {
        requireCsrfHeader(req);
        const presentedToken = req.cookies && req.cookies[authService.REFRESH_COOKIE_NAME];
        const result = await authService.rotateRefresh(deps, {
          presentedToken,
          ...reqMeta(req),
        });
        res.cookie(
          authService.REFRESH_COOKIE_NAME,
          result.refresh_token,
          authService.refreshCookieOptions(deps.env)
        );
        res.status(200).json({
          access_token: result.access_token,
          token_type: result.token_type,
          expires_in: result.expires_in,
          user: result.user,
        });
      } catch (err) {
        if (err && err.status === 401) {
          res.clearCookie(authService.REFRESH_COOKIE_NAME, {
            httpOnly: true,
            secure: Boolean(deps.env.COOKIE_SECURE),
            sameSite: 'strict',
            path: '/api/auth',
          });
        }
        next(err);
      }
    },

    async logout(req, res, next) {
      try {
        requireCsrfHeader(req);
        const presentedToken = req.cookies && req.cookies[authService.REFRESH_COOKIE_NAME];
        let sid = req.authSid || null;
        let user = req.user || null;
        // Best-effort decode of bearer token so logout also revokes sid even if cookie was absent
        const authHdr = req.headers.authorization;
        if (!sid && typeof authHdr === 'string' && authHdr.startsWith('Bearer ')) {
          try {
            const claims = authService.verifyAccessToken(authHdr.slice(7).trim(), deps.env);
            sid = claims.sid;
            if (!user) {
              user = await deps.models.User.findByPk(Number(claims.sub));
            }
          } catch (_err) {
            // Proceed with cookie revocation regardless
          }
        }
        await authService.logout(deps, {
          presentedToken,
          sid,
          user,
          ...reqMeta(req),
        });
        res.clearCookie(authService.REFRESH_COOKIE_NAME, {
          httpOnly: true,
          secure: Boolean(deps.env.COOKIE_SECURE),
          sameSite: 'strict',
          path: '/api/auth',
        });
        res.status(200).json({ success: true });
      } catch (err) {
        next(err);
      }
    },

    async me(req, res, next) {
      try {
        const fresh = await deps.models.User.findByPk(req.user.id);
        if (!fresh || !fresh.is_active) {
          throw Object.assign(new Error('Unauthorized'), { status: 401, code: 'UNAUTHORIZED' });
        }
        res.status(200).json({ user: serializeUser(fresh) });
      } catch (err) {
        next(err);
      }
    },

    async mfaListCredentials(req, res, next) {
      try {
        const items = await webauthnService.listUserCredentials(deps, req.user.id);
        res.status(200).json({ items });
      } catch (err) {
        next(err);
      }
    },

    async mfaRegisterOptions(req, res, next) {
      try {
        const out = await webauthnService.beginRegistration(deps, req.user);
        res.status(200).json(out);
      } catch (err) {
        next(err);
      }
    },

    async mfaRegisterVerify(req, res, next) {
      try {
        const credential = await webauthnService.finishRegistration(deps, req.user, req.body, reqMeta(req));
        res.status(201).json({ credential });
      } catch (err) {
        next(err);
      }
    },

    async mfaAuthVerify(req, res, next) {
      try {
        const { user } = await webauthnService.verifyAuthentication(deps, req.body, reqMeta(req));
        const session = await authService.issueSessionForUser(deps, user, reqMeta(req));
        res.cookie(
          authService.REFRESH_COOKIE_NAME,
          session.refresh_token,
          authService.refreshCookieOptions(deps.env)
        );
        res.status(200).json({
          access_token: session.access_token,
          token_type: session.token_type,
          expires_in: session.expires_in,
          user: session.user,
        });
      } catch (err) {
        next(err);
      }
    },

    async mfaDeleteCredential(req, res, next) {
      try {
        const out = await webauthnService.deleteUserCredential(deps, req.user, Number(req.params.id), reqMeta(req));
        res.status(200).json(out);
      } catch (err) {
        next(err);
      }
    },
  };
}

module.exports = {
  createAuthController,
  loginSchema,
  registerSchema,
  mfaRegisterVerifySchema,
  mfaAuthVerifySchema,
};
