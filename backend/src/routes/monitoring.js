'use strict';
// @ts-check

const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');
const { query } = require('express-validator');
const { authorize } = require('../middleware/auth');
const { idempotency } = require('../middleware/security');
const { validateBody, checkRequest } = require('../middleware/validate');
const { jobIds } = require('../queue/queues');
const { getBandwidthSeries, computeCurrentNetworkHealth } = require('../services/aggregation');
const { getNetflowDiagnostics } = require('../collectors/decoders');
const { evaluateCollectorFreshness } = require('../utils/metrics');

const pollNowSchema = z
  .object({
    device_ids: z.array(z.number().int().positive()).max(200).optional(),
  })
  .strict()
  .optional()
  .default({});

/**
 * Monitoring operations router (`/api/v1/monitoring`).
 * - `POST /poll-now`: rate-limited, idempotent immediate ICMP poll trigger (T-102, R-DATA-04).
 * - `GET /collectors`: collector heartbeats & status for UI data-quality chips (R-DATA-07).
 * @param {{ models: any, env: any, redis: any, queues?: any, authenticate: import('express').RequestHandler, limiters?: any }} deps
 */
function createMonitoringRouter(deps) {
  const { models, env, redis, queues } = deps;
  const router = express.Router();
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;
  const pollLim = (deps.limiters && deps.limiters.pollNow) || noop;
  const idemPoll = redis ? idempotency(redis, env.DATA_MODE, { scope: 'monitoring:poll-now' }) : noop;

  router.use(deps.authenticate, authLim);

  router.get(
    '/bandwidth',
    authorize('view'),
    [
      query('range').optional().isIn(['1h', '6h', '24h', '7d', '30d']),
      query('interface_id').optional().isInt({ min: 1 }).toInt(),
    ],
    checkRequest,
    async (req, res, next) => {
      try {
        const range = typeof req.query.range === 'string' ? req.query.range : '1h';
        const interfaceId = req.query.interface_id ? Number(req.query.interface_id) : null;
        const data = await getBandwidthSeries({
          sequelize: models.sequelize,
          models,
          env,
          interfaceId,
          range,
        });
        res.json(data);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/health-metrics', authorize('view'), async (_req, res, next) => {
    try {
      const snap = await computeCurrentNetworkHealth({ sequelize: models.sequelize, models, env });
      res.json({
        meta: { data_mode: env.DATA_MODE, as_of: snap.as_of, freshness: snap.freshness, source: 'mysql' },
        ...snap,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/flows',
    authorize('view'),
    [
      query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
      query('hours').optional().isInt({ min: 1, max: 168 }).toInt(),
      query('device_id').optional().isInt({ min: 1 }).toInt(),
    ],
    checkRequest,
    async (req, res, next) => {
      try {
        const data = await getNetflowDiagnostics({
          sequelize: models.sequelize,
          models,
          env,
          limit: req.query.limit ? Number(req.query.limit) : 50,
          hours: req.query.hours ? Number(req.query.hours) : 1,
          deviceId: req.query.device_id ? Number(req.query.device_id) : null,
        });
        res.json(data);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/collectors', authorize('view'), async (_req, res, next) => {
    try {
      const nowMs = Date.now();
      const rows = await models.CollectorSource.findAll({
        order: [['collector_type', 'ASC'], ['instance_id', 'ASC']],
        raw: true,
      });
      const items = rows.map((r) => {
        const rowState = evaluateCollectorFreshness([r], { nowMs, mode: env.DATA_MODE });
        const effectiveStatus = rowState === 'collector_disconnected' ? 'disconnected' : r.status;
        return {
          id: r.id,
          collector_type: r.collector_type,
          instance_id: r.instance_id,
          is_enabled: Boolean(r.is_enabled),
          status: effectiveStatus,
          freshness: rowState,
          last_heartbeat_at: r.last_heartbeat_at ? new Date(r.last_heartbeat_at).toISOString() : null,
          last_data_at: r.last_data_at ? new Date(r.last_data_at).toISOString() : null,
          last_error: r.last_error ?? null,
          stats: r.stats ?? null,
          updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
        };
      });
      const anyDisc = items.some((i) => i.is_enabled && i.freshness === 'collector_disconnected');
      const overallFreshness =
        rows.length === 0
          ? env.DATA_MODE === 'demo'
            ? 'fresh'
            : 'not_configured'
          : anyDisc
            ? 'collector_disconnected'
            : 'fresh';
      res.json({
        meta: {
          data_mode: env.DATA_MODE,
          as_of: new Date(nowMs).toISOString(),
          freshness: overallFreshness,
          source: 'mysql',
        },
        mode: env.DATA_MODE,
        items,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/poll-now',
    pollLim,
    authorize('monitoring:poll'),
    idemPoll,
    validateBody(pollNowSchema),
    async (req, res, next) => {
      try {
        const body = req.body || {};
        const reqKey = String(req.headers['idempotency-key'] || crypto.randomUUID().slice(0, 12));

        // DEMO mode MUST NOT execute live external ICMP probes (R-DATA-04)
        if (env.DATA_MODE === 'demo') {
          await models.AuditLog.create({
            user_id: req.user?.id ?? null,
            actor_label: req.user?.username || req.user?.email || 'system',
            action: 'monitoring.poll_now',
            entity_type: 'monitoring',
            after_json: { mode: 'demo', simulated: true, requested_ids: body.device_ids || 'all' },
            ip: req.ip || null,
            request_id: req.id ? String(req.id).slice(0, 36) : null,
            created_at: new Date(),
          });
          return res.status(202).json({
            success: true,
            mode: 'demo',
            simulated: true,
            queued: 0,
            as_of: new Date().toISOString(),
            message: 'DEMO mode active: live network collectors are disabled; telemetry stays deterministic.',
          });
        }

        const where = { is_monitored: true, icmp_enabled: true };
        if (Array.isArray(body.device_ids) && body.device_ids.length > 0) {
          where.id = body.device_ids;
        }
        const devices = await models.Device.findAll({
          where,
          attributes: ['id', 'name', 'ip_address'],
          raw: true,
        });

        let queued = 0;
        if (queues && devices.length > 0) {
          const q = queues.get('icmp-probe');
          const jobs = devices.map((d) => ({
            name: 'probe',
            data: { deviceId: d.id, ip: d.ip_address, name: d.name, manual: true, bucketTs: Date.now() },
            opts: { jobId: jobIds.icmpNow(d.id, reqKey) },
          }));
          await q.addBulk(jobs);
          queued = jobs.length;
        }

        await models.AuditLog.create({
          user_id: req.user?.id ?? null,
          actor_label: req.user?.username || req.user?.email || 'system',
          action: 'monitoring.poll_now',
          entity_type: 'monitoring',
          after_json: { mode: 'live', queued, key: reqKey },
          ip: req.ip || null,
          request_id: req.id ? String(req.id).slice(0, 36) : null,
          created_at: new Date(),
        });

        return res.status(202).json({
          success: true,
          mode: 'live',
          simulated: false,
          queued,
          as_of: new Date().toISOString(),
        });
      } catch (err) {
        return next(err);
      }
    }
  );

  return router;
}

module.exports = { createMonitoringRouter };
