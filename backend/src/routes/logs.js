'use strict';
// @ts-check

const express = require('express');
const { query, param } = require('express-validator');
const { z } = require('zod');
const { authorize } = require('../middleware/auth');
const { validateBody, checkRequest } = require('../middleware/validate');
const {
  listLogs,
  getLogStats,
  getLogDetail,
  acknowledgeLogEvent,
  escalateLogEvent,
  exportLogs,
} = require('../services/logs');

const noteSchema = z
  .object({
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .optional()
  .default({});

/**
 * Live Logs & Event Sources router (`/api/v1/logs`, FR-LG, DM LG-01…16).
 * @param {{ models: any, env: any, redis: any, authenticate: import('express').RequestHandler, limiters?: any }} deps
 */
function createLogsRouter(deps) {
  const { models, env, redis } = deps;
  const router = express.Router();
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;

  router.use(deps.authenticate, authLim);

  router.get(
    '/',
    authorize('view'),
    [
      query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
      query('device_id').optional().isInt({ min: 1 }).toInt(),
      query('q').optional().isString().isLength({ max: 256 }),
      query('cursor').optional().isString().isLength({ max: 256 }),
      query('severity').optional().isString().isLength({ max: 64 }),
      query('source_type').optional().isIn(['syslog', 'application', 'monitor', 'alert_engine', 'system', 'topology']),
      query('event_class').optional().isString().isLength({ max: 32 }),
      query('regex').optional().isIn(['true', 'false', '1', '0']),
      query('range').optional().isIn(['15m', '1h', '6h', '24h', '7d']),
      query('from').optional().isISO8601(),
      query('to').optional().isISO8601(),
    ],
    checkRequest,
    async (req, res, next) => {
      try {
        const data = await listLogs({ sequelize: models.sequelize, models, env, query: req.query });
        res.json(data);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/stats',
    authorize('view'),
    [
      query('hours').optional().isInt({ min: 1, max: 168 }).toInt(),
      query('range').optional().isIn(['15m', '1h', '6h', '24h', '7d']),
    ],
    checkRequest,
    async (req, res, next) => {
      try {
        const hours = req.query.hours ? Number(req.query.hours) : 24;
        const range = typeof req.query.range === 'string' ? req.query.range : undefined;
        const data = await getLogStats({ sequelize: models.sequelize, models, redis, env, hours, range });
        res.json(data);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/export',
    authorize('export:read'),
    [
      query('format').optional().isIn(['csv', 'json']),
      query('device_id').optional().isInt({ min: 1 }).toInt(),
      query('q').optional().isString().isLength({ max: 256 }),
      query('severity').optional().isString().isLength({ max: 64 }),
      query('source_type').optional().isIn(['syslog', 'application', 'monitor', 'alert_engine', 'system', 'topology']),
      query('event_class').optional().isString().isLength({ max: 32 }),
      query('regex').optional().isIn(['true', 'false', '1', '0']),
      query('range').optional().isIn(['15m', '1h', '6h', '24h', '7d']),
      query('from').optional().isISO8601(),
      query('to').optional().isISO8601(),
    ],
    checkRequest,
    async (req, res, next) => {
      try {
        const format = req.query.format === 'json' ? 'json' : 'csv';
        const out = await exportLogs({ sequelize: models.sequelize, models, env, query: req.query, format });
        res.setHeader('Content-Type', out.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
        res.setHeader('X-Log-Anonymized', String(out.anonymized));
        res.setHeader('X-Export-Count', String(out.count));
        res.send(out.body);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/:id',
    authorize('view'),
    [param('id').isInt({ min: 1 }).toInt()],
    checkRequest,
    async (req, res, next) => {
      try {
        const item = await getLogDetail({ models, env, id: Number(req.params.id) });
        res.json({ meta: { data_mode: env.DATA_MODE, as_of: new Date().toISOString(), freshness: 'fresh' }, item });
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/:id/ack',
    authorize('alerts:ack'),
    [param('id').isInt({ min: 1 }).toInt()],
    checkRequest,
    validateBody(noteSchema),
    async (req, res, next) => {
      try {
        const out = await acknowledgeLogEvent({
          models,
          redis,
          env,
          id: Number(req.params.id),
          actor: req.user,
          ip: req.ip || null,
          requestId: req.id ? String(req.id).slice(0, 36) : null,
          note: req.body?.note,
        });
        res.json(out);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    '/:id/escalate',
    authorize('alerts:escalate'),
    [param('id').isInt({ min: 1 }).toInt()],
    checkRequest,
    validateBody(noteSchema),
    async (req, res, next) => {
      try {
        const out = await escalateLogEvent({
          models,
          redis,
          env,
          id: Number(req.params.id),
          actor: req.user,
          ip: req.ip || null,
          requestId: req.id ? String(req.id).slice(0, 36) : null,
          note: req.body?.note,
        });
        res.json(out);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}

module.exports = { createLogsRouter };
