'use strict';
// @ts-check

const alertsSvc = require('../services/alerts');
const notifier = require('../services/notifier');

function actorFrom(req) {
  return {
    user_id: req.user?.id ?? null,
    actor_label: req.user?.username || req.user?.email || 'system',
    ip: req.ip || null,
    request_id: req.id ? String(req.id).slice(0, 36) : null,
  };
}

function createAlertsController(deps) {
  return {
    async listAlerts(req, res, next) {
      try {
        res.json(await alertsSvc.listAlerts(deps, req.query));
      } catch (err) {
        next(err);
      }
    },
    async summary(_req, res, next) {
      try {
        res.json(await alertsSvc.getAlertsSummary(deps));
      } catch (err) {
        next(err);
      }
    },
    async assignees(_req, res, next) {
      try {
        const rows = await deps.models.User.findAll({
          where: { is_active: true, role: ['admin', 'operator', 'triage'] },
          attributes: ['id', 'username', 'display_name', 'role', 'job_title'],
          order: [['id', 'ASC']],
        });
        res.json({ items: rows.map((r) => r.get({ plain: true })) });
      } catch (err) {
        next(err);
      }
    },
    async getAlert(req, res, next) {
      try {
        res.json(await alertsSvc.getAlertDetail(deps, Number(req.params.id)));
      } catch (err) {
        next(err);
      }
    },
    async ack(req, res, next) {
      try {
        const alert = await alertsSvc.mutateAlertState(deps, Number(req.params.id), 'ack', actorFrom(req), req.body || {});
        res.json({ success: true, alert });
      } catch (err) {
        next(err);
      }
    },
    async assign(req, res, next) {
      try {
        const alert = await alertsSvc.mutateAlertState(deps, Number(req.params.id), 'assign', actorFrom(req), req.body);
        res.json({ success: true, alert });
      } catch (err) {
        next(err);
      }
    },
    async escalate(req, res, next) {
      try {
        const alert = await alertsSvc.mutateAlertState(deps, Number(req.params.id), 'escalate', actorFrom(req), req.body || {});
        res.json({ success: true, alert });
      } catch (err) {
        next(err);
      }
    },
    async resolve(req, res, next) {
      try {
        const alert = await alertsSvc.mutateAlertState(deps, Number(req.params.id), 'resolve', actorFrom(req), req.body || {});
        res.json({ success: true, alert });
      } catch (err) {
        next(err);
      }
    },
    async ackWarnings(req, res, next) {
      try {
        const out = await alertsSvc.ackWarningsBulk(deps, actorFrom(req));
        res.json({ success: true, ...out });
      } catch (err) {
        next(err);
      }
    },
    async listRules(_req, res, next) {
      try {
        res.json(await alertsSvc.listAlertRules(deps));
      } catch (err) {
        next(err);
      }
    },
    async createRule(req, res, next) {
      try {
        const rule = await alertsSvc.createAlertRule(deps, req.body, actorFrom(req));
        res.status(201).json({ success: true, rule });
      } catch (err) {
        next(err);
      }
    },
    async updateRule(req, res, next) {
      try {
        const rule = await alertsSvc.updateAlertRule(deps, Number(req.params.id), req.body, actorFrom(req));
        res.json({ success: true, rule });
      } catch (err) {
        next(err);
      }
    },
    async deleteRule(req, res, next) {
      try {
        const out = await alertsSvc.deleteAlertRule(deps, Number(req.params.id), actorFrom(req));
        res.json({ success: true, ...out });
      } catch (err) {
        next(err);
      }
    },
    async listChannels(_req, res, next) {
      try {
        res.json(await notifier.listChannels(deps));
      } catch (err) {
        next(err);
      }
    },
    async createChannel(req, res, next) {
      try {
        const channel = await notifier.createChannel(deps, req.body, actorFrom(req));
        res.status(201).json({ success: true, channel });
      } catch (err) {
        next(err);
      }
    },
    async updateChannel(req, res, next) {
      try {
        const channel = await notifier.updateChannel(deps, Number(req.params.id), req.body, actorFrom(req));
        res.json({ success: true, channel });
      } catch (err) {
        next(err);
      }
    },
    async deleteChannel(req, res, next) {
      try {
        const out = await notifier.deleteChannel(deps, Number(req.params.id), actorFrom(req));
        res.json({ success: true, ...out });
      } catch (err) {
        next(err);
      }
    },
    async testChannel(req, res, next) {
      try {
        const out = await notifier.testChannel(deps, Number(req.params.id), actorFrom(req), deps.notifierOpts);
        res.json({ success: true, ...out });
      } catch (err) {
        next(err);
      }
    },
  };
}

module.exports = { createAlertsController };
