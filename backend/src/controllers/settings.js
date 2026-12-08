'use strict';
// @ts-check

const settingsService = require('../services/settings');

function actorFromReq(req) {
  return {
    userId: req.user ? req.user.id : null,
    actorLabel: req.user ? req.user.username : 'system',
    ip: req.ip || null,
    userAgent: req.headers['user-agent'] || null,
    requestId: req.id ? String(req.id) : null,
  };
}

/**
 * Thin settings controller (GET/PUT `/api/v1/settings`, defaults, reset, audit).
 * @param {{ models: any, redis: any, env: any, getRealtime?: () => any }} deps
 */
function createSettingsController(deps) {
  const resolveRealtime = () => (typeof deps.getRealtime === 'function' ? deps.getRealtime() : null);

  return {
    async get(_req, res, next) {
      try {
        const data = await settingsService.getSettings({
          models: deps.models,
          redis: deps.redis,
          env: deps.env,
        });
        res.status(200).json(data);
      } catch (err) {
        next(err);
      }
    },

    async defaults(_req, res) {
      res.status(200).json({
        defaults: settingsService.getDefaultSettings(),
        sensitivity_presets: settingsService.SENSITIVITY_PRESETS,
      });
    },

    async update(req, res, next) {
      try {
        const data = await settingsService.updateSettings(
          {
            models: deps.models,
            redis: deps.redis,
            env: deps.env,
            realtime: resolveRealtime(),
          },
          req.body,
          actorFromReq(req)
        );
        res.status(200).json(data);
      } catch (err) {
        next(err);
      }
    },

    async reset(req, res, next) {
      try {
        const data = await settingsService.resetSettings(
          {
            models: deps.models,
            redis: deps.redis,
            env: deps.env,
            realtime: resolveRealtime(),
          },
          actorFromReq(req)
        );
        res.status(200).json(data);
      } catch (err) {
        next(err);
      }
    },

    async audit(req, res, next) {
      try {
        const page = Number(req.query.page) || 1;
        const limit = Number(req.query.limit) || 50;
        const action = typeof req.query.action === 'string' && req.query.action ? req.query.action : undefined;
        const entityType =
          typeof req.query.entity_type === 'string' && req.query.entity_type
            ? req.query.entity_type
            : undefined;
        const data = await settingsService.listAuditLogs(
          { models: deps.models },
          { page, limit, action, entityType }
        );
        res.status(200).json({
          meta: {
            data_mode: deps.env.DATA_MODE,
            as_of: new Date().toISOString(),
            freshness: 'fresh',
            source: 'mysql',
          },
          ...data,
        });
      } catch (err) {
        next(err);
      }
    },
  };
}

module.exports = { createSettingsController };
