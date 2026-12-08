'use strict';
// @ts-check

const crypto = require('crypto');
const express = require('express');
const { param, query } = require('express-validator');
const { authorize } = require('../middleware/auth');
const { validateBody, checkRequest } = require('../middleware/validate');
const { jobIds } = require('../queue/queues');
const { getNetflowDiagnostics } = require('../collectors/decoders');
const {
  createManualLinkSchema,
  positionSchema,
  batchPositionsSchema,
  createManualLink,
  deleteLink,
  updateNodePositions,
  getTopologyMap,
} = require('../services/topology');

function actorFromReq(req) {
  return {
    user_id: req.user?.id ?? null,
    actor_label: req.user?.username || req.user?.email || 'system',
    ip: req.ip || null,
    request_id: req.id ? String(req.id).slice(0, 36) : null,
  };
}

/**
 * Topology map, manual link CRUD, position save, LLDP/CDP discovery trigger, and Raw NetFlow drawer (`/api/v1/topology`).
 * @param {{ models: any, env: any, redis: any, queues?: any, authenticate: import('express').RequestHandler, limiters?: any }} deps
 */
function createTopologyRouter(deps) {
  const { models, env, redis, queues } = deps;
  const router = express.Router();
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;

  router.use(deps.authenticate, authLim);

  router.get('/', authorize('view'), async (_req, res, next) => {
    try {
      const data = await getTopologyMap({ sequelize: models.sequelize, models, env });
      res.json(data);
    } catch (err) {
      next(err);
    }
  });

  const handleFlows = async (req, res, next) => {
    try {
      const deviceId = req.query.device || req.query.device_id;
      const data = await getNetflowDiagnostics({
        sequelize: models.sequelize,
        models,
        env,
        limit: req.query.limit ? Number(req.query.limit) : 100,
        hours: req.query.hours ? Number(req.query.hours) : 1,
        deviceId: deviceId ? Number(deviceId) : null,
      });
      res.json(data);
    } catch (err) {
      next(err);
    }
  };

  const flowValidators = [
    query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
    query('hours').optional().isInt({ min: 1, max: 168 }).toInt(),
    query('device').optional().isInt({ min: 1 }).toInt(),
    query('device_id').optional().isInt({ min: 1 }).toInt(),
  ];

  router.get('/flows', authorize('view'), flowValidators, checkRequest, handleFlows);
  router.get('/netflow', authorize('view'), flowValidators, checkRequest, handleFlows);

  router.post(
    '/links',
    authorize('topology:write'),
    validateBody(createManualLinkSchema),
    async (req, res, next) => {
      try {
        const link = await createManualLink({ models, redis, env, data: req.body, actor: actorFromReq(req) });
        res.status(201).json({ link });
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    '/links/:id',
    authorize('topology:write'),
    [param('id').isInt({ min: 1 }).toInt()],
    checkRequest,
    async (req, res, next) => {
      try {
        const out = await deleteLink({ models, redis, env, id: Number(req.params.id), actor: actorFromReq(req) });
        res.json(out);
      } catch (err) {
        next(err);
      }
    }
  );

  router.put(
    '/nodes/:id/position',
    authorize('topology:write'),
    [param('id').isInt({ min: 1 }).toInt()],
    checkRequest,
    validateBody(positionSchema),
    async (req, res, next) => {
      try {
        const out = await updateNodePositions({
          models,
          env,
          positions: [{ device_id: Number(req.params.id), x: req.body.x, y: req.body.y }],
          actor: actorFromReq(req),
        });
        res.json(out);
      } catch (err) {
        next(err);
      }
    }
  );

  router.put(
    '/positions',
    authorize('topology:write'),
    validateBody(batchPositionsSchema),
    async (req, res, next) => {
      try {
        const out = await updateNodePositions({
          models,
          env,
          positions: req.body.positions,
          actor: actorFromReq(req),
        });
        res.json(out);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post('/discover', authorize('discovery:run'), async (req, res, next) => {
    try {
      if (env.DATA_MODE === 'demo') {
        return res.status(202).json({
          success: true,
          mode: 'demo',
          simulated: true,
          queued: false,
          message: 'DEMO mode active: live LLDP/CDP discovery is disabled.',
        });
      }
      let queued = false;
      if (queues) {
        const q = queues.get('discovery');
        const key = String(req.headers['idempotency-key'] || crypto.randomUUID().slice(0, 12));
        await q.add('topology-discovery', { manual: true }, { jobId: jobIds.discovery('topo-now', key) });
        queued = true;
      }
      return res.status(202).json({ success: true, mode: 'live', simulated: false, queued });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = { createTopologyRouter };
