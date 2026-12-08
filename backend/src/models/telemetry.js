'use strict';
// @ts-check

const { DataTypes } = require('sequelize');

const DATA_SOURCE_VALUES = [
  'icmp',
  'snmp',
  'netflow',
  'ipfix',
  'sflow',
  'syslog',
  'system',
  'manual',
  'seed',
];

/**
 * Define telemetry & state models (SCHEMA §4–§6).
 * Expanded in T-102..T-109 (MonitoringCheck, DeviceMetric, InterfaceMetric, MetricRollup, TrafficFlow, NetworkLink).
 * @param {import('sequelize').Sequelize} sequelize
 */
function defineTelemetryModels(sequelize) {
  const DeviceState = sequelize.define(
    'DeviceState',
    {
      device_id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        allowNull: false,
      },
      status: {
        type: DataTypes.ENUM('unknown', 'up', 'down', 'warning'),
        allowNull: false,
        defaultValue: 'unknown',
      },
      status_since: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      last_check_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      last_success_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      last_rtt_ms: {
        type: DataTypes.FLOAT,
        allowNull: true,
      },
      last_jitter_ms: {
        type: DataTypes.FLOAT,
        allowNull: true,
      },
      last_loss_pct: {
        type: DataTypes.FLOAT,
        allowNull: true,
      },
      consecutive_failures: {
        type: DataTypes.SMALLINT,
        allowNull: false,
        defaultValue: 0,
      },
      error_code: {
        type: DataTypes.STRING(32),
        allowNull: true,
      },
      uptime_seconds: {
        type: DataTypes.BIGINT,
        allowNull: true,
      },
      uptime_sampled_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      cpu_pct: {
        type: DataTypes.FLOAT,
        allowNull: true,
      },
      mem_pct: {
        type: DataTypes.FLOAT,
        allowNull: true,
      },
      capabilities: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      data_source: {
        type: DataTypes.ENUM(...DATA_SOURCE_VALUES),
        allowNull: false,
        defaultValue: 'system',
      },
      updated_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      tableName: 'DeviceStates',
      timestamps: false,
      underscored: true,
    }
  );

  const DeviceInterface = sequelize.define(
    'DeviceInterface',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      device_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      if_index: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      if_name: {
        type: DataTypes.STRING(64),
        allowNull: false,
      },
      if_alias: {
        type: DataTypes.STRING(128),
        allowNull: true,
      },
      if_type: {
        type: DataTypes.SMALLINT,
        allowNull: true,
      },
      speed_bps: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: true,
      },
      mac_address: {
        type: DataTypes.CHAR(17),
        allowNull: true,
      },
      admin_status: {
        type: DataTypes.ENUM('up', 'down', 'testing', 'unknown'),
        allowNull: false,
        defaultValue: 'unknown',
      },
      oper_status: {
        type: DataTypes.ENUM('up', 'down', 'testing', 'unknown'),
        allowNull: false,
        defaultValue: 'unknown',
      },
      is_uplink: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      poll_class: {
        type: DataTypes.ENUM('fast', 'normal', 'off'),
        allowNull: false,
        defaultValue: 'normal',
      },
      counter_bits: {
        type: DataTypes.TINYINT,
        allowNull: false,
        defaultValue: 64,
      },
      last_change_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      updated_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      tableName: 'DeviceInterfaces',
      timestamps: false,
      underscored: true,
    }
  );

  const MonitoringCheck = sequelize.define(
    'MonitoringCheck',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      device_id: { type: DataTypes.INTEGER, allowNull: false },
      check_type: { type: DataTypes.ENUM('icmp', 'snmp', 'tcp'), allowNull: false, defaultValue: 'icmp' },
      status: { type: DataTypes.ENUM('up', 'down', 'error'), allowNull: false },
      latency_ms: { type: DataTypes.FLOAT, allowNull: true },
      jitter_ms: { type: DataTypes.FLOAT, allowNull: true },
      packet_loss_pct: { type: DataTypes.FLOAT, allowNull: true },
      probes_sent: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 3 },
      probes_lost: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
      error_code: { type: DataTypes.STRING(32), allowNull: true },
      collected_at: { type: DataTypes.DATE(3), allowNull: false },
      ingested_at: { type: DataTypes.DATE(3), allowNull: false },
      collector_id: { type: DataTypes.STRING(64), allowNull: false, defaultValue: 'worker' },
      data_source: { type: DataTypes.ENUM(...DATA_SOURCE_VALUES), allowNull: false, defaultValue: 'icmp' },
    },
    { tableName: 'MonitoringChecks', timestamps: false, underscored: true }
  );

  const DeviceMetric = sequelize.define(
    'DeviceMetric',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      device_id: { type: DataTypes.INTEGER, allowNull: false },
      metric: { type: DataTypes.STRING(32), allowNull: false },
      value: { type: DataTypes.DOUBLE, allowNull: false },
      unit: { type: DataTypes.STRING(16), allowNull: false },
      collected_at: { type: DataTypes.DATE(3), allowNull: false },
      data_source: { type: DataTypes.ENUM(...DATA_SOURCE_VALUES), allowNull: false, defaultValue: 'snmp' },
    },
    { tableName: 'DeviceMetrics', timestamps: false, underscored: true }
  );

  const InterfaceMetric = sequelize.define(
    'InterfaceMetric',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      interface_id: { type: DataTypes.INTEGER, allowNull: false },
      in_bps: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      out_bps: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false },
      in_pps: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      out_pps: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      in_errors: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      out_errors: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      in_discards: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      out_discards: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      oper_status: {
        type: DataTypes.ENUM('up', 'down', 'testing', 'unknown'),
        allowNull: false,
        defaultValue: 'unknown',
      },
      interval_ms: { type: DataTypes.INTEGER, allowNull: false },
      collected_at: { type: DataTypes.DATE(3), allowNull: false },
      data_source: { type: DataTypes.ENUM(...DATA_SOURCE_VALUES), allowNull: false, defaultValue: 'snmp' },
    },
    { tableName: 'InterfaceMetrics', timestamps: false, underscored: true }
  );

  const MetricRollup = sequelize.define(
    'MetricRollup',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      scope: {
        type: DataTypes.ENUM('network', 'device', 'interface', 'link', 'events', 'alerts'),
        allowNull: false,
      },
      scope_id: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      metric: { type: DataTypes.STRING(48), allowNull: false },
      resolution: { type: DataTypes.ENUM('1m', '5m', '1h', '1d'), allowNull: false },
      bucket_start: { type: DataTypes.DATE, allowNull: false },
      avg: { type: DataTypes.DOUBLE, allowNull: false },
      min: { type: DataTypes.DOUBLE, allowNull: false },
      max: { type: DataTypes.DOUBLE, allowNull: false },
      p95: { type: DataTypes.DOUBLE, allowNull: true },
      sum: { type: DataTypes.DOUBLE, allowNull: false },
      count: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      updated_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
    },
    { tableName: 'MetricRollups', timestamps: false, underscored: true }
  );

  const TrafficFlow = sequelize.define(
    'TrafficFlow',
    {
      id: { type: DataTypes.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true },
      exporter_ip: { type: DataTypes.STRING(45), allowNull: false },
      exporter_device_id: { type: DataTypes.INTEGER, allowNull: true },
      flow_type: {
        type: DataTypes.ENUM('netflow_v5', 'netflow_v9', 'ipfix', 'sflow'),
        allowNull: false,
      },
      src_ip: { type: DataTypes.STRING(45), allowNull: false },
      dst_ip: { type: DataTypes.STRING(45), allowNull: false },
      src_port: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      dst_port: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
      protocol: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
      bytes: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, defaultValue: 0 },
      packets: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, defaultValue: 0 },
      tcp_flags: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true },
      input_if_index: { type: DataTypes.INTEGER, allowNull: true },
      output_if_index: { type: DataTypes.INTEGER, allowNull: true },
      sampling_rate: { type: DataTypes.INTEGER, allowNull: true },
      flow_start: { type: DataTypes.DATE(3), allowNull: false },
      flow_end: { type: DataTypes.DATE(3), allowNull: false },
      received_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
      dedup_hash: { type: DataTypes.STRING.BINARY, allowNull: false, unique: true },
    },
    { tableName: 'TrafficFlows', timestamps: false, underscored: true }
  );

  const NetworkLink = sequelize.define(
    'NetworkLink',
    {
      id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
      link_key: { type: DataTypes.CHAR(64), allowNull: false, unique: true },
      a_device_id: { type: DataTypes.INTEGER, allowNull: false },
      b_device_id: { type: DataTypes.INTEGER, allowNull: false },
      a_interface_id: { type: DataTypes.INTEGER, allowNull: true },
      b_interface_id: { type: DataTypes.INTEGER, allowNull: true },
      link_class: {
        type: DataTypes.ENUM('backbone_100g', 'distribution_10g', 'access', 'redundant'),
        allowNull: false,
        defaultValue: 'access',
      },
      speed_bps: { type: DataTypes.BIGINT.UNSIGNED, allowNull: true },
      is_redundant: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      vlan: { type: DataTypes.STRING(32), allowNull: true },
      status: {
        type: DataTypes.ENUM('up', 'down', 'degraded', 'unknown'),
        allowNull: false,
        defaultValue: 'unknown',
      },
      source: {
        type: DataTypes.ENUM('lldp', 'cdp', 'snmp', 'manual', 'seed'),
        allowNull: false,
        defaultValue: 'lldp',
      },
      first_seen_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
      last_seen_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
      created_by: { type: DataTypes.INTEGER, allowNull: true },
      updated_at: { type: DataTypes.DATE(3), allowNull: false, defaultValue: DataTypes.NOW },
    },
    { tableName: 'NetworkLinks', timestamps: false, underscored: true }
  );

  return { DeviceState, DeviceInterface, MonitoringCheck, DeviceMetric, InterfaceMetric, MetricRollup, TrafficFlow, NetworkLink };
}

module.exports = { defineTelemetryModels, DATA_SOURCE_VALUES };
