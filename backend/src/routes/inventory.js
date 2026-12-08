'use strict';
// @ts-check

const express = require('express');
const { query } = require('express-validator');
const { authorize } = require('../middleware/auth');
const { idempotency } = require('../middleware/security');
const {
  validateBody,
  checkRequest,
  idParam,
  paginationQuery,
  sortQuery,
  searchQuery,
} = require('../middleware/validate');
const {
  DEVICE_TYPES,
  DEVICE_SORT_KEYS,
  createDeviceSchema,
  updateDeviceSchema,
  createSubnetSchema,
  updateSubnetSchema,
  createCredentialSchema,
  updateCredentialSchema,
} = require('../services/inventory');
const { createInventoryController } = require('../controllers/inventory');

const CHIPS = ['all', 'router', 'routers', 'switch', 'switches', 'server', 'servers', 'access_point', 'access_points', 'up', 'down', 'warning', 'critical'];
const STATUSES = ['unknown', 'up', 'down', 'warning'];

/**
 * Inventory routers: `/api/v1/devices`, `/api/v1/subnets`, `/api/v1/credentials`, `/api/v1/groups`.
 * Boundary: express-validator validates params/query; Zod validates JSON bodies (R-CODE-07, ADR-04).
 * @param {{ models: any, env: any, redis: any, authenticate: import('express').RequestHandler, limiters?: any, onSubnetEnabled?: (id: number, reason: string) => Promise<void> }} deps
 */
function createInventoryRouters(deps) {
  const ctrl = createInventoryController(deps);
  const noop = (_req, _res, next) => next();
  const authLim = (deps.limiters && deps.limiters.authUser) || noop;
  const exportLim = (deps.limiters && deps.limiters.exportData) || noop;
  const idemDevices = deps.redis ? idempotency(deps.redis, deps.env.DATA_MODE, { scope: 'devices:create' }) : noop;
  const idemSubnets = deps.redis ? idempotency(deps.redis, deps.env.DATA_MODE, { scope: 'subnets:create' }) : noop;

  const devicesRouter = express.Router();
  devicesRouter.use(deps.authenticate, authLim);

  devicesRouter.get(
    '/',
    authorize('view'),
    paginationQuery({ defaultLimit: 50, maxLimit: 200 }),
    sortQuery(DEVICE_SORT_KEYS),
    searchQuery('q', 120),
    query('device_type').optional().isIn([...DEVICE_TYPES]).withMessage('Invalid device_type'),
    query('chip').optional().isIn(CHIPS).withMessage('Invalid chip filter'),
    query('status').optional().isIn(STATUSES).withMessage('Invalid status filter'),
    query('group_id').optional().isInt({ min: 1, max: 2147483647 }).toInt(),
    query('subnet_id').optional().isInt({ min: 1, max: 2147483647 }).toInt(),
    query('is_key_device').optional().isIn(['true', 'false', '1', '0']),
    query('is_monitored').optional().isIn(['true', 'false', '1', '0']),
    checkRequest,
    ctrl.listDevices
  );

  devicesRouter.get('/summary', authorize('view'), ctrl.summary);

  devicesRouter.get(
    '/export',
    exportLim,
    authorize('export:read'),
    query('format').optional().isIn(['csv', 'json']).withMessage('format must be csv or json'),
    checkRequest,
    ctrl.exportDevices
  );

  devicesRouter.get('/:id', authorize('view'), idParam('id'), checkRequest, ctrl.getDevice);

  devicesRouter.post(
    '/',
    authorize('devices:write'),
    idemDevices,
    validateBody(createDeviceSchema),
    ctrl.createDevice
  );

  devicesRouter.patch(
    '/:id',
    authorize('devices:write'),
    idParam('id'),
    checkRequest,
    validateBody(updateDeviceSchema),
    ctrl.updateDevice
  );

  devicesRouter.put(
    '/:id',
    authorize('devices:write'),
    idParam('id'),
    checkRequest,
    validateBody(updateDeviceSchema),
    ctrl.updateDevice
  );

  devicesRouter.delete('/:id', authorize('devices:write'), idParam('id'), checkRequest, ctrl.deleteDevice);

  const credentialsRouter = express.Router();
  credentialsRouter.use(deps.authenticate, authLim);
  credentialsRouter.get('/', authorize('view'), ctrl.listCredentials);
  credentialsRouter.post('/', authorize('credentials:write'), validateBody(createCredentialSchema), ctrl.createCredential);
  credentialsRouter.patch('/:id', authorize('credentials:write'), idParam('id'), checkRequest, validateBody(updateCredentialSchema), ctrl.updateCredential);
  credentialsRouter.delete('/:id', authorize('credentials:write'), idParam('id'), checkRequest, ctrl.deleteCredential);

  const subnetsRouter = express.Router();
  subnetsRouter.use(deps.authenticate, authLim);
  subnetsRouter.get('/', authorize('view'), ctrl.listSubnets);
  subnetsRouter.post('/', authorize('subnets:write'), idemSubnets, validateBody(createSubnetSchema), ctrl.createSubnet);
  subnetsRouter.patch('/:id', authorize('subnets:write'), idParam('id'), checkRequest, validateBody(updateSubnetSchema), ctrl.updateSubnet);
  subnetsRouter.delete('/:id', authorize('subnets:write'), idParam('id'), checkRequest, ctrl.deleteSubnet);

  const groupsRouter = express.Router();
  groupsRouter.use(deps.authenticate, authLim);
  groupsRouter.get('/', authorize('view'), ctrl.listGroups);

  return { devicesRouter, credentialsRouter, subnetsRouter, groupsRouter };
}

module.exports = { createInventoryRouters };
