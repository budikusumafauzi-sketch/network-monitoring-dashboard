'use strict';
// @ts-check

const inv = require('../services/inventory');

function actorFrom(req) {
  return {
    user_id: req.user?.id ?? null,
    actor_label: req.user?.username || req.user?.email || 'system',
    ip: req.ip || null,
    user_agent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 255) : null,
    request_id: req.id ? String(req.id).slice(0, 36) : null,
  };
}

/**
 * Create Express request handlers for Devices, Subnets, CredentialProfiles, and DeviceGroups.
 * @param {{ models: any, env: any, redis?: any, onSubnetEnabled?: (id: number, reason: string) => Promise<void> }} deps
 */
function createInventoryController(deps) {
  return {
    async listDevices(req, res, next) {
      try {
        const result = await inv.listDevices(deps, req.query);
        res.json(result);
      } catch (err) {
        next(err);
      }
    },

    async summary(req, res, next) {
      try {
        const result = await inv.getDevicesSummary(deps);
        res.json(result);
      } catch (err) {
        next(err);
      }
    },

    async getDevice(req, res, next) {
      try {
        const result = await inv.getDeviceDetails(deps, Number(req.params.id));
        res.json(result);
      } catch (err) {
        next(err);
      }
    },

    async createDevice(req, res, next) {
      try {
        const device = await inv.createDevice(deps, req.body, actorFrom(req));
        res.status(201).json({ success: true, device });
      } catch (err) {
        next(err);
      }
    },

    async updateDevice(req, res, next) {
      try {
        const device = await inv.updateDevice(deps, Number(req.params.id), req.body, actorFrom(req));
        res.json({ success: true, device });
      } catch (err) {
        next(err);
      }
    },

    async deleteDevice(req, res, next) {
      try {
        const out = await inv.deleteDevice(deps, Number(req.params.id), actorFrom(req));
        res.json({ success: true, ...out });
      } catch (err) {
        next(err);
      }
    },

    async exportDevices(req, res, next) {
      try {
        const fmt = req.query.format === 'json' ? 'json' : 'csv';
        await inv.streamDevicesExport(deps, res, fmt, actorFrom(req));
      } catch (err) {
        if (!res.headersSent) next(err);
      }
    },

    async listCredentials(_req, res, next) {
      try {
        res.json(await inv.listCredentials(deps));
      } catch (err) {
        next(err);
      }
    },

    async createCredential(req, res, next) {
      try {
        const profile = await inv.createCredential(deps, req.body, actorFrom(req));
        res.status(201).json({ success: true, credential: profile });
      } catch (err) {
        next(err);
      }
    },

    async updateCredential(req, res, next) {
      try {
        const profile = await inv.updateCredential(deps, Number(req.params.id), req.body, actorFrom(req));
        res.json({ success: true, credential: profile });
      } catch (err) {
        next(err);
      }
    },

    async deleteCredential(req, res, next) {
      try {
        const out = await inv.deleteCredential(deps, Number(req.params.id), actorFrom(req));
        res.json({ success: true, ...out });
      } catch (err) {
        next(err);
      }
    },

    async listSubnets(_req, res, next) {
      try {
        res.json(await inv.listSubnets(deps));
      } catch (err) {
        next(err);
      }
    },

    async createSubnet(req, res, next) {
      try {
        const subnet = await inv.createSubnet(deps, req.body, actorFrom(req));
        res.status(201).json({ success: true, subnet });
      } catch (err) {
        next(err);
      }
    },

    async updateSubnet(req, res, next) {
      try {
        const subnet = await inv.updateSubnet(deps, Number(req.params.id), req.body, actorFrom(req));
        res.json({ success: true, subnet });
      } catch (err) {
        next(err);
      }
    },

    async deleteSubnet(req, res, next) {
      try {
        const out = await inv.deleteSubnet(deps, Number(req.params.id), actorFrom(req));
        res.json({ success: true, ...out });
      } catch (err) {
        next(err);
      }
    },

    async listGroups(_req, res, next) {
      try {
        res.json(await inv.listGroups(deps));
      } catch (err) {
        next(err);
      }
    },
  };
}

module.exports = { createInventoryController };
