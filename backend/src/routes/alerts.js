'use strict';
// @ts-check

const express = require('express');
const { query } = require('express-validator');
const { authorize } = require('../middleware/auth');
const { validateBody, checkRequest, idParam, paginationQuery, sortQuery, searchQuery } = require('../middleware/validate');
const { createRuleSchema, updateRuleSchema, assignSchema, actionNoteSchema } = require('../services/alerts');
const { createChannelSchema, updateChannelSchema } = require('../services/notifier');
const { createAlertsController } = require('../controllers/alerts');

/**
 * Alerts, AlertRules (OV-30 / UA-14), and NotificationChannels routers (T-103).
 */
function createAlertsRouters(deps) {
  const ctrl = createAlertsController(deps);
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;

  const alertsRouter = express.Router();
  alertsRouter.use(deps.authenticate, authLim);

  alertsRouter.get(
    '/',
    authorize('view'),
    paginationQuery({ defaultLimit: 50, maxLimit: 200 }),
    sortQuery(['severity', 'triggered_at', 'target', 'status', 'occurrence_count']),
    searchQuery('q', 120),
    query('view').optional().isIn(['active', 'history', 'all']),
    query('scope').optional().isIn(['active', 'history', 'all']),
    query('severity').optional().isIn(['critical', 'warning', 'info']),
    query('priority').optional().isIn(['P1', 'P2', 'P3']),
    query('status').optional().isIn(['open', 'acknowledged', 'resolved']),
    query('device_id').optional().isInt({ min: 1, max: 2147483647 }).toInt(),
    query('escalated').optional().isIn(['true', 'false', '1', '0']),
    checkRequest,
    ctrl.listAlerts
  );
  alertsRouter.get('/summary', authorize('view'), ctrl.summary);
  alertsRouter.get('/assignees', authorize('view'), ctrl.assignees);
  alertsRouter.post('/ack-warnings', authorize('alerts:ack_warnings'), ctrl.ackWarnings);
  alertsRouter.get('/:id', authorize('view'), idParam('id'), checkRequest, ctrl.getAlert);
  alertsRouter.post('/:id/ack', authorize('alerts:ack'), idParam('id'), checkRequest, validateBody(actionNoteSchema), ctrl.ack);
  alertsRouter.post('/:id/assign', authorize('alerts:assign'), idParam('id'), checkRequest, validateBody(assignSchema), ctrl.assign);
  alertsRouter.post('/:id/escalate', authorize('alerts:escalate'), idParam('id'), checkRequest, validateBody(actionNoteSchema), ctrl.escalate);
  alertsRouter.post('/:id/resolve', authorize('alerts:resolve'), idParam('id'), checkRequest, validateBody(actionNoteSchema), ctrl.resolve);

  const rulesRouter = express.Router();
  rulesRouter.use(deps.authenticate, authLim);
  rulesRouter.get('/', authorize('alert_rules:read'), ctrl.listRules);
  rulesRouter.post('/', authorize('alert_rules:write'), validateBody(createRuleSchema), ctrl.createRule);
  rulesRouter.put('/:id', authorize('alert_rules:write'), idParam('id'), checkRequest, validateBody(updateRuleSchema), ctrl.updateRule);
  rulesRouter.patch('/:id', authorize('alert_rules:write'), idParam('id'), checkRequest, validateBody(updateRuleSchema), ctrl.updateRule);
  rulesRouter.delete('/:id', authorize('alert_rules:write'), idParam('id'), checkRequest, ctrl.deleteRule);

  const channelsRouter = express.Router();
  channelsRouter.use(deps.authenticate, authLim);
  channelsRouter.get('/', authorize('view'), ctrl.listChannels);
  channelsRouter.post('/', authorize('channels:write'), validateBody(createChannelSchema), ctrl.createChannel);
  channelsRouter.patch('/:id', authorize('channels:write'), idParam('id'), checkRequest, validateBody(updateChannelSchema), ctrl.updateChannel);
  channelsRouter.delete('/:id', authorize('channels:write'), idParam('id'), checkRequest, ctrl.deleteChannel);
  channelsRouter.post('/:id/test', authorize('channels:write'), idParam('id'), checkRequest, ctrl.testChannel);

  return { alertsRouter, rulesRouter, channelsRouter };
}

module.exports = { createAlertsRouters };
