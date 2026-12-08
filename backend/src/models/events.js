'use strict';
// @ts-check

const { DataTypes } = require('sequelize');
const { DATA_SOURCE_VALUES } = require('./telemetry');

const RULE_TYPE_VALUES = [
  'device_down',
  'high_latency',
  'packet_loss',
  'interface_down',
  'interface_utilization',
  'interface_errors',
  'cpu_high',
  'memory_high',
  'bgp_peer_down',
  'ospf_neighbor_down',
  'syslog_pattern',
  'flapping',
  'probe_failure',
];

/**
 * Define grouped event & alert models (SCHEMA §7).
 * `EventLog` joins this module in T-106 (M-010).
 * @param {import('sequelize').Sequelize} sequelize
 */
function defineEventModels(sequelize) {
  const AlertRule = sequelize.define(
    'AlertRule',
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      name: { type: DataTypes.STRING(120), allowNull: false, unique: true },
      rule_type: { type: DataTypes.ENUM(...RULE_TYPE_VALUES), allowNull: false },
      scope: { type: DataTypes.ENUM('all', 'key', 'group', 'device'), allowNull: false, defaultValue: 'all' },
      scope_id: { type: DataTypes.INTEGER, allowNull: true },
      severity: { type: DataTypes.ENUM('critical', 'warning', 'info'), allowNull: false, defaultValue: 'warning' },
      priority: { type: DataTypes.ENUM('P1', 'P2', 'P3'), allowNull: false, defaultValue: 'P2' },
      params: { type: DataTypes.JSON, allowNull: false },
      is_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      impact_note: { type: DataTypes.STRING(500), allowNull: true },
      created_by: { type: DataTypes.INTEGER, allowNull: true },
      created_at: { type: DataTypes.DATE(3), allowNull: false },
      updated_at: { type: DataTypes.DATE(3), allowNull: false },
    },
    { tableName: 'AlertRules', timestamps: true, createdAt: 'created_at', updatedAt: 'updated_at', underscored: true }
  );

  const Alert = sequelize.define(
    'Alert',
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      rule_id: { type: DataTypes.INTEGER, allowNull: true },
      device_id: { type: DataTypes.INTEGER, allowNull: false },
      interface_id: { type: DataTypes.INTEGER, allowNull: true },
      severity: { type: DataTypes.ENUM('critical', 'warning', 'info'), allowNull: false, defaultValue: 'warning' },
      priority: { type: DataTypes.ENUM('P1', 'P2', 'P3'), allowNull: false, defaultValue: 'P2' },
      title: { type: DataTypes.STRING(160), allowNull: false, defaultValue: 'Alert' },
      message: { type: DataTypes.STRING(500), allowNull: false },
      status: { type: DataTypes.ENUM('open', 'acknowledged', 'resolved'), allowNull: false, defaultValue: 'open' },
      escalated: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      escalation_level: { type: DataTypes.TINYINT, allowNull: false, defaultValue: 0 },
      assigned_to: { type: DataTypes.INTEGER, allowNull: true },
      acknowledged_by: { type: DataTypes.INTEGER, allowNull: true },
      acknowledged_at: { type: DataTypes.DATE(3), allowNull: true },
      resolved_by: { type: DataTypes.INTEGER, allowNull: true },
      resolved_at: { type: DataTypes.DATE(3), allowNull: true },
      triggered_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
      last_seen_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
      occurrence_count: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
      dedup_key: { type: DataTypes.STRING(128), allowNull: false },
      active_key: { type: DataTypes.STRING(128), allowNull: true, unique: true },
      probes: { type: DataTypes.JSON, allowNull: true },
      topology_parent: { type: DataTypes.JSON, allowNull: true },
      service_scope: { type: DataTypes.STRING(120), allowNull: true },
      sla_due_at: { type: DataTypes.DATE(3), allowNull: true },
      escalated_at: { type: DataTypes.DATE(3), allowNull: true },
      resolved: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      created_at: { type: DataTypes.DATE(3), allowNull: false },
      updated_at: { type: DataTypes.DATE(3), allowNull: false },
    },
    { tableName: 'Alerts', timestamps: true, createdAt: 'created_at', updatedAt: 'updated_at', underscored: true }
  );

  const AlertEvent = sequelize.define(
    'AlertEvent',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      alert_id: { type: DataTypes.INTEGER, allowNull: false },
      event_type: {
        type: DataTypes.ENUM(
          'detected',
          'notified',
          'acknowledged',
          'assigned',
          'escalated',
          'resolved',
          'reopened',
          'comment',
          'suppressed'
        ),
        allowNull: false,
      },
      actor_user_id: { type: DataTypes.INTEGER, allowNull: true },
      channel_id: { type: DataTypes.INTEGER, allowNull: true },
      detail: { type: DataTypes.JSON, allowNull: true },
      delivery_key: { type: DataTypes.STRING(128), allowNull: true, unique: true },
      created_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
    },
    { tableName: 'AlertEvents', timestamps: false, underscored: true }
  );

  const OutboxEvent = sequelize.define(
    'OutboxEvent',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      aggregate_type: { type: DataTypes.STRING(32), allowNull: false },
      aggregate_id: { type: DataTypes.STRING(64), allowNull: false },
      event_type: { type: DataTypes.STRING(48), allowNull: false },
      payload: { type: DataTypes.JSON, allowNull: false },
      status: { type: DataTypes.ENUM('pending', 'published', 'failed'), allowNull: false, defaultValue: 'pending' },
      attempts: { type: DataTypes.SMALLINT, allowNull: false, defaultValue: 0 },
      available_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
      published_at: { type: DataTypes.DATE(3), allowNull: true },
      created_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
    },
    { tableName: 'OutboxEvents', timestamps: false, underscored: true }
  );

  const EventLog = sequelize.define(
    'EventLog',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      device_id: { type: DataTypes.INTEGER, allowNull: true },
      source_type: {
        type: DataTypes.ENUM('syslog', 'application', 'monitor', 'alert_engine', 'system', 'topology'),
        allowNull: false,
        defaultValue: 'system',
      },
      severity: {
        type: DataTypes.ENUM('critical', 'warning', 'info'),
        allowNull: false,
        defaultValue: 'info',
      },
      syslog_facility: { type: DataTypes.TINYINT, allowNull: true },
      syslog_severity: { type: DataTypes.TINYINT, allowNull: true },
      hostname: { type: DataTypes.STRING(255), allowNull: true },
      source_ip: { type: DataTypes.STRING(45), allowNull: true },
      app_name: { type: DataTypes.STRING(64), allowNull: true },
      event_class: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'system' },
      message: { type: DataTypes.TEXT, allowNull: false },
      raw_payload: { type: DataTypes.JSON, allowNull: true },
      trace_id: { type: DataTypes.CHAR(32), allowNull: true },
      alert_id: { type: DataTypes.INTEGER, allowNull: true },
      occurrence_count: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
      occurred_at: { type: DataTypes.DATE(3), allowNull: false },
      ingested_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
      dedup_hash: { type: DataTypes.STRING.BINARY, allowNull: false, unique: true },
      data_source: {
        type: DataTypes.ENUM(...DATA_SOURCE_VALUES),
        allowNull: false,
        defaultValue: 'system',
      },
    },
    { tableName: 'EventLogs', timestamps: false, underscored: true }
  );

  return { AlertRule, Alert, AlertEvent, OutboxEvent, EventLog };
}

module.exports = { defineEventModels, RULE_TYPE_VALUES };
