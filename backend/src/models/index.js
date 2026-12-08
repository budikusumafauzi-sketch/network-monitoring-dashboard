'use strict';
// @ts-check

const { getSequelize } = require('../config/database');
const { defineAuthModels } = require('./auth');
const { defineInventoryModels } = require('./inventory');
const { defineSystemModels } = require('./system');
const { defineTelemetryModels } = require('./telemetry');

/** @type {WeakMap<import('sequelize').Sequelize, ReturnType<typeof initModels>>} */
const cache = new WeakMap();

/**
 * Initialize all Sequelize models and explicit associations on a Sequelize instance.
 * Telemetry (`telemetry.js`) and events/alerts (`events.js`) join here in P1 (T-102..T-109).
 * @param {import('sequelize').Sequelize} sequelize
 */
function initModels(sequelize) {
  const existing = cache.get(sequelize);
  if (existing) return existing;

  const auth = defineAuthModels(sequelize);
  const inventory = defineInventoryModels(sequelize);
  const system = defineSystemModels(sequelize);
  const telemetry = defineTelemetryModels(sequelize);

  const { User, RefreshToken, AuditLog } = auth;
  const { DeviceGroup, MonitoredSubnet, CredentialProfile, Device } = inventory;
  const { SystemSetting, NotificationChannel, CollectorSource } = system;
  const { DeviceState, DeviceInterface, MonitoringCheck, DeviceMetric, InterfaceMetric } = telemetry;

  // Auth & audit associations
  User.hasMany(RefreshToken, { foreignKey: 'user_id', as: 'refreshTokens', onDelete: 'CASCADE' });
  RefreshToken.belongsTo(User, { foreignKey: 'user_id', as: 'user', onDelete: 'CASCADE' });

  User.hasMany(AuditLog, { foreignKey: 'user_id', as: 'auditLogs', onDelete: 'SET NULL' });
  AuditLog.belongsTo(User, { foreignKey: 'user_id', as: 'user', onDelete: 'SET NULL' });

  // Inventory associations (never cascade from Users into Devices — fixes D-14)
  User.hasMany(Device, { foreignKey: 'created_by', as: 'createdDevices', onDelete: 'SET NULL' });
  Device.belongsTo(User, { foreignKey: 'created_by', as: 'creator', onDelete: 'SET NULL' });

  User.hasMany(MonitoredSubnet, {
    foreignKey: 'authorized_by',
    as: 'authorizedSubnets',
    onDelete: 'RESTRICT',
  });
  MonitoredSubnet.belongsTo(User, {
    foreignKey: 'authorized_by',
    as: 'authorizer',
    onDelete: 'RESTRICT',
  });

  User.hasMany(CredentialProfile, {
    foreignKey: 'created_by',
    as: 'credentialProfiles',
    onDelete: 'SET NULL',
  });
  CredentialProfile.belongsTo(User, {
    foreignKey: 'created_by',
    as: 'creator',
    onDelete: 'SET NULL',
  });

  DeviceGroup.hasMany(Device, { foreignKey: 'group_id', as: 'devices', onDelete: 'SET NULL' });
  Device.belongsTo(DeviceGroup, { foreignKey: 'group_id', as: 'group', onDelete: 'SET NULL' });

  MonitoredSubnet.hasMany(Device, { foreignKey: 'subnet_id', as: 'devices', onDelete: 'SET NULL' });
  Device.belongsTo(MonitoredSubnet, { foreignKey: 'subnet_id', as: 'subnet', onDelete: 'SET NULL' });

  CredentialProfile.hasMany(Device, {
    foreignKey: 'credential_profile_id',
    as: 'devices',
    onDelete: 'SET NULL',
  });
  Device.belongsTo(CredentialProfile, {
    foreignKey: 'credential_profile_id',
    as: 'credentialProfile',
    onDelete: 'SET NULL',
  });

  // System associations
  User.hasMany(SystemSetting, {
    foreignKey: 'updated_by',
    as: 'updatedSettings',
    onDelete: 'SET NULL',
  });
  SystemSetting.belongsTo(User, { foreignKey: 'updated_by', as: 'updater', onDelete: 'SET NULL' });

  User.hasMany(NotificationChannel, {
    foreignKey: 'created_by',
    as: 'notificationChannels',
    onDelete: 'SET NULL',
  });
  NotificationChannel.belongsTo(User, {
    foreignKey: 'created_by',
    as: 'creator',
    onDelete: 'SET NULL',
  });

  // Telemetry state & interface associations (M-005)
  Device.hasOne(DeviceState, { foreignKey: 'device_id', as: 'state', onDelete: 'CASCADE' });
  DeviceState.belongsTo(Device, { foreignKey: 'device_id', as: 'device', onDelete: 'CASCADE' });

  Device.hasMany(DeviceInterface, { foreignKey: 'device_id', as: 'interfaces', onDelete: 'CASCADE' });
  DeviceInterface.belongsTo(Device, { foreignKey: 'device_id', as: 'device', onDelete: 'CASCADE' });

  Device.hasMany(MonitoringCheck, { foreignKey: 'device_id', as: 'checks', onDelete: 'CASCADE' });
  MonitoringCheck.belongsTo(Device, { foreignKey: 'device_id', as: 'device', onDelete: 'CASCADE' });

  Device.hasMany(DeviceMetric, { foreignKey: 'device_id', as: 'metrics', onDelete: 'CASCADE' });
  DeviceMetric.belongsTo(Device, { foreignKey: 'device_id', as: 'device', onDelete: 'CASCADE' });

  DeviceInterface.hasMany(InterfaceMetric, { foreignKey: 'interface_id', as: 'metrics', onDelete: 'CASCADE' });
  InterfaceMetric.belongsTo(DeviceInterface, { foreignKey: 'interface_id', as: 'interface', onDelete: 'CASCADE' });

  const models = {
    sequelize,
    User,
    RefreshToken,
    AuditLog,
    DeviceGroup,
    MonitoredSubnet,
    CredentialProfile,
    Device,
    DeviceState,
    DeviceInterface,
    MonitoringCheck,
    DeviceMetric,
    InterfaceMetric,
    SystemSetting,
    NotificationChannel,
    CollectorSource,
  };
  cache.set(sequelize, models);
  return models;
}

/**
 * Return initialized models bound to the singleton Sequelize instance (or provided instance).
 * @param {import('sequelize').Sequelize} [sequelize]
 */
function getModels(sequelize) {
  return initModels(sequelize || getSequelize());
}

// Presentation-layer domain codes derived from numeric PKs (R-CODE-08, SCHEMA §2)
const formatDeviceCode = (id) => `DEV-${String(id).padStart(3, '0')}`;
const formatAlertCode = (id) => `ALT-${id}`;
const formatEventCode = (id) => `EVT-${id}`;

const plain = (row) => (row && typeof row.get === 'function' ? row.get({ plain: true }) : row);

// Explicit field-allowlist serializers (R-API-12: never leak password_hash, token_hash, *_enc)
function serializeUser(row) {
  const u = plain(row);
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    role: u.role,
    display_name: u.display_name,
    job_title: u.job_title ?? null,
    is_active: Boolean(u.is_active),
    last_login_at: u.last_login_at ? new Date(u.last_login_at).toISOString() : null,
    password_changed_at: u.password_changed_at ? new Date(u.password_changed_at).toISOString() : null,
    created_at: u.created_at ? new Date(u.created_at).toISOString() : null,
    updated_at: u.updated_at ? new Date(u.updated_at).toISOString() : null,
  };
}

function serializeDeviceState(row) {
  const s = plain(row);
  if (!s) return null;
  return {
    device_id: s.device_id,
    status: s.status,
    status_since: s.status_since ? new Date(s.status_since).toISOString() : null,
    last_check_at: s.last_check_at ? new Date(s.last_check_at).toISOString() : null,
    last_success_at: s.last_success_at ? new Date(s.last_success_at).toISOString() : null,
    last_rtt_ms: s.last_rtt_ms ?? null,
    last_jitter_ms: s.last_jitter_ms ?? null,
    last_loss_pct: s.last_loss_pct ?? null,
    consecutive_failures: s.consecutive_failures ?? 0,
    error_code: s.error_code ?? null,
    uptime_seconds: s.uptime_seconds !== null && s.uptime_seconds !== undefined ? Number(s.uptime_seconds) : null,
    uptime_sampled_at: s.uptime_sampled_at ? new Date(s.uptime_sampled_at).toISOString() : null,
    cpu_pct: s.cpu_pct ?? null,
    mem_pct: s.mem_pct ?? null,
    capabilities: s.capabilities ?? null,
    data_source: s.data_source,
    updated_at: s.updated_at ? new Date(s.updated_at).toISOString() : null,
  };
}

function serializeInterface(row) {
  const i = plain(row);
  if (!i) return null;
  return {
    id: i.id,
    device_id: i.device_id,
    if_index: i.if_index,
    if_name: i.if_name,
    if_alias: i.if_alias ?? null,
    if_type: i.if_type ?? null,
    speed_bps: i.speed_bps !== null && i.speed_bps !== undefined ? Number(i.speed_bps) : null,
    mac_address: i.mac_address ?? null,
    admin_status: i.admin_status,
    oper_status: i.oper_status,
    is_uplink: Boolean(i.is_uplink),
    poll_class: i.poll_class,
    counter_bits: i.counter_bits,
    last_change_at: i.last_change_at ? new Date(i.last_change_at).toISOString() : null,
    updated_at: i.updated_at ? new Date(i.updated_at).toISOString() : null,
  };
}

function serializeDevice(row) {
  const d = plain(row);
  if (!d) return null;
  const out = {
    id: d.id,
    code: formatDeviceCode(d.id),
    name: d.name,
    hostname: d.hostname ?? null,
    ip_address: d.ip_address,
    description: d.description ?? null,
    device_type: d.device_type,
    device_subtype: d.device_subtype ?? null,
    vendor: d.vendor ?? null,
    model: d.model ?? null,
    firmware_version: d.firmware_version ?? null,
    serial_number: d.serial_number ?? null,
    mac_address: d.mac_address ?? null,
    location: d.location ?? null,
    group_id: d.group_id ?? null,
    subnet_id: d.subnet_id ?? null,
    is_key_device: Boolean(d.is_key_device),
    is_monitored: Boolean(d.is_monitored),
    icmp_enabled: Boolean(d.icmp_enabled),
    snmp_enabled: Boolean(d.snmp_enabled),
    snmp_port: d.snmp_port,
    credential_profile_id: d.credential_profile_id ?? null,
    polling_interval_sec: d.polling_interval_sec ?? null,
    impact_note: d.impact_note ?? null,
    topology_meta: d.topology_meta ?? null,
    discovery_source: d.discovery_source,
    first_seen_at: d.first_seen_at ? new Date(d.first_seen_at).toISOString() : null,
    last_seen_at: d.last_seen_at ? new Date(d.last_seen_at).toISOString() : null,
    created_by: d.created_by ?? null,
    created_at: d.created_at ? new Date(d.created_at).toISOString() : null,
    updated_at: d.updated_at ? new Date(d.updated_at).toISOString() : null,
  };
  if (d.state !== undefined) out.state = serializeDeviceState(d.state);
  if (d.subnet !== undefined) out.subnet = d.subnet ? { id: d.subnet.id, cidr: d.subnet.cidr, label: d.subnet.label } : null;
  if (d.group !== undefined) out.group = d.group ? { id: d.group.id, name: d.group.name, kind: d.group.kind, label: d.group.label } : null;
  if (d.credentialProfile !== undefined) out.credential_profile = serializeCredentialProfile(d.credentialProfile);
  if (Array.isArray(d.interfaces)) out.interfaces = d.interfaces.map(serializeInterface);
  return out;
}

function serializeSubnet(row) {
  const s = plain(row);
  if (!s) return null;
  return {
    id: s.id,
    cidr: s.cidr,
    label: s.label,
    is_enabled: Boolean(s.is_enabled),
    discovery_enabled: Boolean(s.discovery_enabled),
    authorized_by: s.authorized_by,
    authorized_at: s.authorized_at ? new Date(s.authorized_at).toISOString() : null,
    authorization_note: s.authorization_note ?? null,
    last_scan_at: s.last_scan_at ? new Date(s.last_scan_at).toISOString() : null,
    created_at: s.created_at ? new Date(s.created_at).toISOString() : null,
    updated_at: s.updated_at ? new Date(s.updated_at).toISOString() : null,
  };
}

function serializeCredentialProfile(row) {
  const c = plain(row);
  if (!c) return null;
  return {
    id: c.id,
    name: c.name,
    type: c.type,
    username: c.username,
    security_level: c.security_level,
    auth_protocol: c.auth_protocol,
    priv_protocol: c.priv_protocol ?? null,
    context_name: c.context_name ?? null,
    has_auth_key: Boolean(c.auth_key_enc),
    has_priv_key: Boolean(c.priv_key_enc),
    created_by: c.created_by ?? null,
    created_at: c.created_at ? new Date(c.created_at).toISOString() : null,
    updated_at: c.updated_at ? new Date(c.updated_at).toISOString() : null,
  };
}

function serializeChannel(row) {
  const ch = plain(row);
  if (!ch) return null;
  return {
    id: ch.id,
    type: ch.type,
    name: ch.name,
    is_enabled: Boolean(ch.is_enabled),
    display_target: ch.display_target,
    configured: Boolean(ch.config_enc),
    severities: ch.severities || [],
    is_escalation_target: Boolean(ch.is_escalation_target),
    last_status: ch.last_status,
    last_checked_at: ch.last_checked_at ? new Date(ch.last_checked_at).toISOString() : null,
    last_error: ch.last_error ?? null,
    created_by: ch.created_by ?? null,
    created_at: ch.created_at ? new Date(ch.created_at).toISOString() : null,
    updated_at: ch.updated_at ? new Date(ch.updated_at).toISOString() : null,
  };
}

function serializeAuditLog(row) {
  const a = plain(row);
  if (!a) return null;
  return {
    id: Number(a.id),
    user_id: a.user_id ?? null,
    actor_label: a.actor_label,
    action: a.action,
    entity_type: a.entity_type,
    entity_id: a.entity_id ?? null,
    before_json: a.before_json ?? null,
    after_json: a.after_json ?? null,
    ip: a.ip ?? null,
    user_agent: a.user_agent ?? null,
    request_id: a.request_id ?? null,
    created_at: a.created_at ? new Date(a.created_at).toISOString() : null,
  };
}

module.exports = {
  initModels,
  getModels,
  formatDeviceCode,
  formatAlertCode,
  formatEventCode,
  serializeUser,
  serializeDevice,
  serializeDeviceState,
  serializeInterface,
  serializeSubnet,
  serializeCredentialProfile,
  serializeChannel,
  serializeAuditLog,
};
