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

  return { DeviceState, DeviceInterface };
}

module.exports = { defineTelemetryModels, DATA_SOURCE_VALUES };
