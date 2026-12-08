'use strict';
// @ts-check

/**
 * Single authoritative RBAC permission matrix for the four fixed roles (R-SEC-03, ARCH §7, OQ-15).
 * The UI may hide disabled controls, but the backend enforces every permission from this file.
 */

const ROLES = Object.freeze(/** @type {const} */ (['admin', 'operator', 'triage', 'user']));

/** @type {Readonly<Record<string, ReadonlySet<string>>>} */
const PERMISSIONS = Object.freeze({
  // Read access across all six pages (secrets are never returned)
  view: new Set(['admin', 'operator', 'triage', 'user']),
  'alert_rules:read': new Set(['admin', 'operator', 'triage', 'user']),

  // Alert triage actions
  'alerts:ack': new Set(['admin', 'operator', 'triage']),
  'alerts:escalate': new Set(['admin', 'operator', 'triage']),

  // Operator operational actions
  'monitoring:poll': new Set(['admin', 'operator']),
  'alerts:assign': new Set(['admin', 'operator']),
  'alerts:resolve': new Set(['admin', 'operator']),
  'alerts:ack_warnings': new Set(['admin', 'operator']),
  'export:read': new Set(['admin', 'operator']),

  // Admin-only configuration & mutations
  'alert_rules:write': new Set(['admin']),
  'devices:write': new Set(['admin']),
  'subnets:write': new Set(['admin']),
  'credentials:write': new Set(['admin']),
  'topology:write': new Set(['admin']),
  'discovery:run': new Set(['admin']),
  'settings:write': new Set(['admin']),
  'channels:write': new Set(['admin']),
  'users:write': new Set(['admin']),
  'audit:read': new Set(['admin']),
});

/** @type {Readonly<Record<string, string>>} */
const ROOM_PERMISSIONS = Object.freeze({
  'page:overview': 'view',
  'page:devices': 'view',
  'page:topology': 'view',
  'page:logs': 'view',
  'page:alerts': 'view',
  'page:settings': 'view',
});

/**
 * Return true iff `role` holds `permission`. Unknown permissions always return false.
 * @param {string | undefined | null} role
 * @param {string} permission
 * @returns {boolean}
 */
function hasPermission(role, permission) {
  if (!role || !Object.prototype.hasOwnProperty.call(PERMISSIONS, permission)) {
    return false;
  }
  return PERMISSIONS[permission].has(role);
}

/**
 * Return sorted list of permissions granted to `role`.
 * @param {string} role
 * @returns {string[]}
 */
function getRolePermissions(role) {
  return Object.entries(PERMISSIONS)
    .filter(([, allowed]) => allowed.has(role))
    .map(([perm]) => perm);
}

/**
 * Validate whether `room` is a known Socket.IO room and whether `role` may subscribe (R-API-05).
 * @param {string} role
 * @param {string} room
 * @returns {boolean}
 */
function canJoinRoom(role, room) {
  if (typeof room !== 'string') return false;
  if (Object.prototype.hasOwnProperty.call(ROOM_PERMISSIONS, room)) {
    return hasPermission(role, ROOM_PERMISSIONS[room]);
  }
  if (/^device:[1-9]\d{0,9}$/.test(room)) {
    return hasPermission(role, 'view');
  }
  return false;
}

module.exports = {
  ROLES,
  PERMISSIONS,
  ROOM_PERMISSIONS,
  hasPermission,
  getRolePermissions,
  canJoinRoom,
};
