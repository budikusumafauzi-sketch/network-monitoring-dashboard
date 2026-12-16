'use strict';
// @ts-check

const express = require('express');
const { Op } = require('sequelize');
const { z } = require('zod');
const { authorize, invalidateUserPermCache } = require('../middleware/auth');
const { validateBody, checkRequest, idParam } = require('../middleware/validate');
const { validatePasswordPolicy, hashPassword, writeAudit } = require('../services/auth');
const { assertEnforcedAdminRemains, adminResetUserMfa } = require('../services/webauthn');
const { serializeUser } = require('../models');

const ROLES = /** @type {const} */ (['admin', 'operator', 'triage', 'user']);

const createUserSchema = z
  .object({
    username: z
      .string()
      .trim()
      .min(3)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, 'Username may only contain letters, digits, dots, underscores, and hyphens'),
    email: z.string().trim().email().max(160),
    display_name: z.string().trim().min(1).max(120),
    job_title: z.string().trim().max(120).nullable().optional(),
    role: z.enum(ROLES).default('user'),
    is_active: z.boolean().optional().default(true),
    password: z.string().min(12).max(128),
  })
  .strict();

const updateUserSchema = z
  .object({
    email: z.string().trim().email().max(160).optional(),
    display_name: z.string().trim().min(1).max(120).optional(),
    job_title: z.string().trim().max(120).nullable().optional(),
    role: z.enum(ROLES).optional(),
    is_active: z.boolean().optional(),
    password: z.string().min(12).max(128).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'At least one field must be provided' });

function httpError(status, code, message, details) {
  return Object.assign(new Error(message), { status, code, ...(details ? { details } : {}) });
}

/**
 * RBAC User Management router (`/api/v1/users`, PG-6 ST-16, UA-5, R-SEC-01/03/04/06/20).
 * @param {{ models: any, redis: any, env: any, authenticate: import('express').RequestHandler, limiters?: any }} deps
 */
function createUsersRouter(deps) {
  const { models, redis, env } = deps;
  const router = express.Router();
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;

  router.use(deps.authenticate, authLim);

  // Safe non-secret user roster for PG-6 RBAC panel and operator assignment pickers
  router.get('/', authorize('view'), async (_req, res, next) => {
    try {
      const rows = await models.User.findAll({ order: [['id', 'ASC']] });
      res.json({
        meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh' },
        items: rows.map(serializeUser),
      });
    } catch (err) {
      next(err);
    }
  });

  // Admin: create user with R-SEC-06 password policy enforcement
  router.post('/', authorize('users:write'), validateBody(createUserSchema), async (req, res, next) => {
    try {
      const data = req.body;
      const policy = validatePasswordPolicy(data.password, { email: data.email, username: data.username });
      if (!policy.ok) {
        throw httpError(
          400,
          'WEAK_PASSWORD',
          policy.errors[0],
          policy.errors.map((m) => ({ path: 'password', message: m }))
        );
      }

      const existing = await models.User.findOne({
        where: { [Op.or]: [{ username: data.username }, { email: data.email.toLowerCase() }] },
      });
      if (existing) {
        throw httpError(409, 'CONFLICT', 'A user with that username or email already exists');
      }

      const passwordHash = await hashPassword(data.password);
      const now = new Date();
      const created = await models.sequelize.transaction(async (t) => {
        const row = await models.User.create(
          {
            username: data.username,
            email: data.email.toLowerCase(),
            password_hash: passwordHash,
            role: data.role,
            display_name: data.display_name,
            job_title: data.job_title ?? null,
            is_active: data.is_active !== false,
            password_changed_at: now,
          },
          { transaction: t }
        );
        const safe = serializeUser(row);
        await writeAudit(
          models,
          {
            userId: req.user.id,
            actorLabel: req.user.username || req.user.email,
            action: 'user.create',
            entityType: 'user',
            entityId: String(row.id),
            after: safe,
            ip: req.ip,
            userAgent: req.get('user-agent'),
            requestId: String(req.id || ''),
          },
          t
        );
        return safe;
      });

      res.status(201).json({ success: true, user: created });
    } catch (err) {
      next(err);
    }
  });

  // Admin: update user role / active status / display info / reset password
  router.patch(
    '/:id',
    authorize('users:write'),
    idParam('id'),
    checkRequest,
    validateBody(updateUserSchema),
    async (req, res, next) => {
      try {
        const targetId = Number(req.params.id);
        const patch = req.body;

        const updated = await models.sequelize.transaction(async (t) => {
          const row = await models.User.findByPk(targetId, { transaction: t, lock: t.LOCK.UPDATE });
          if (!row) throw httpError(404, 'NOT_FOUND', `User ${targetId} not found`);

          if (targetId === req.user.id && patch.is_active === false) {
            throw httpError(409, 'SELF_LOCKOUT_FORBIDDEN', 'Cannot deactivate your own active administrator account');
          }

          const losingAdmin =
            row.role === 'admin' &&
            row.is_active &&
            ((patch.role && patch.role !== 'admin') || patch.is_active === false);
          if (losingAdmin) {
            const otherAdmins = await models.User.count({
              where: { role: 'admin', is_active: true, id: { [Op.ne]: targetId } },
              transaction: t,
            });
            if (otherAdmins === 0) {
              throw httpError(409, 'LAST_ADMIN_REQUIRED', 'At least one active administrator account must remain');
            }
            await assertEnforcedAdminRemains({ models, transaction: t, excludeUserId: targetId });
          }

          if (patch.email && patch.email.toLowerCase() !== row.email) {
            const dup = await models.User.findOne({
              where: { email: patch.email.toLowerCase(), id: { [Op.ne]: targetId } },
              transaction: t,
            });
            if (dup) throw httpError(409, 'CONFLICT', 'Email address is already in use');
          }

          /** @type {Record<string, any>} */
          const updates = {};
          if (patch.email !== undefined) updates.email = patch.email.toLowerCase();
          if (patch.display_name !== undefined) updates.display_name = patch.display_name;
          if (patch.job_title !== undefined) updates.job_title = patch.job_title;
          if (patch.role !== undefined) updates.role = patch.role;
          if (patch.is_active !== undefined) updates.is_active = patch.is_active;

          let revokeRefresh = patch.is_active === false;
          if (patch.password !== undefined) {
            const policy = validatePasswordPolicy(patch.password, {
              email: updates.email || row.email,
              username: row.username,
            });
            if (!policy.ok) {
              throw httpError(400, 'WEAK_PASSWORD', policy.errors[0]);
            }
            updates.password_hash = await hashPassword(patch.password);
            updates.password_changed_at = new Date();
            revokeRefresh = true;
          }

          const before = serializeUser(row);
          await row.update(updates, { transaction: t });
          const after = serializeUser(row);

          if (revokeRefresh && models.RefreshToken) {
            await models.RefreshToken.update(
              { revoked_at: new Date() },
              { where: { user_id: targetId, revoked_at: null }, transaction: t }
            );
          }

          await writeAudit(
            models,
            {
              userId: req.user.id,
              actorLabel: req.user.username || req.user.email,
              action: patch.password ? 'user.password_reset' : 'user.update',
              entityType: 'user',
              entityId: String(targetId),
              before,
              after,
              ip: req.ip,
              userAgent: req.get('user-agent'),
              requestId: String(req.id || ''),
            },
            t
          );

          return after;
        });

        await invalidateUserPermCache(redis, env.DATA_MODE, targetId);
        res.json({ success: true, user: updated });
      } catch (err) {
        next(err);
      }
    }
  );

  // Admin: delete user (Devices.created_by has ON DELETE SET NULL — zero inventory cascade, D-14)
  router.delete('/:id', authorize('users:write'), idParam('id'), checkRequest, async (req, res, next) => {
    try {
      const targetId = Number(req.params.id);
      if (targetId === req.user.id) {
        throw httpError(409, 'SELF_LOCKOUT_FORBIDDEN', 'Cannot delete your own active account');
      }

      await models.sequelize.transaction(async (t) => {
        const row = await models.User.findByPk(targetId, { transaction: t, lock: t.LOCK.UPDATE });
        if (!row) throw httpError(404, 'NOT_FOUND', `User ${targetId} not found`);

        if (row.role === 'admin' && row.is_active) {
          const otherAdmins = await models.User.count({
            where: { role: 'admin', is_active: true, id: { [Op.ne]: targetId } },
            transaction: t,
          });
          if (otherAdmins === 0) {
            throw httpError(409, 'LAST_ADMIN_REQUIRED', 'At least one active administrator account must remain');
          }
          await assertEnforcedAdminRemains({ models, transaction: t, excludeUserId: targetId });
        }

        const before = serializeUser(row);
        await row.destroy({ transaction: t });
        await writeAudit(
          models,
          {
            userId: req.user.id,
            actorLabel: req.user.username || req.user.email,
            action: 'user.delete',
            entityType: 'user',
            entityId: String(targetId),
            before,
            ip: req.ip,
            userAgent: req.get('user-agent'),
            requestId: String(req.id || ''),
          },
          t
        );
      });

      await invalidateUserPermCache(redis, env.DATA_MODE, targetId);
      res.json({ success: true, deleted_id: targetId });
    } catch (err) {
      next(err);
    }
  });

  // Admin-assisted MFA recovery for a user who lost their FIDO2 security key (T-fix-13)
  router.delete(
    '/:id/mfa-credentials',
    authorize('users:write'),
    idParam('id'),
    checkRequest,
    async (req, res, next) => {
      try {
        const targetId = Number(req.params.id);
        const result = await adminResetUserMfa(
          { models },
          targetId,
          { id: req.user.id, username: req.user.username, email: req.user.email },
          {
            ip: req.ip,
            userAgent: req.get('user-agent'),
            requestId: String(req.id || ''),
            reason: typeof req.query.reason === 'string' ? req.query.reason : undefined,
          }
        );
        await invalidateUserPermCache(redis, env.DATA_MODE, targetId);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

module.exports = { createUsersRouter };
