'use strict';
// @ts-check

const { DataTypes } = require('sequelize');

/**
 * Define system models: SystemSetting, NotificationChannel, CollectorSource (SCHEMA §8).
 * Default `toJSON` strips `config_enc` on NotificationChannel (R-API-12).
 * @param {import('sequelize').Sequelize} sequelize
 */
function defineSystemModels(sequelize) {
  const SystemSetting = sequelize.define(
    'SystemSetting',
    {
      setting_key: {
        type: DataTypes.STRING(64),
        primaryKey: true,
        allowNull: false,
      },
      value: {
        type: DataTypes.JSON,
        allowNull: false,
      },
      schema_version: {
        type: DataTypes.SMALLINT,
        allowNull: false,
        defaultValue: 1,
      },
      updated_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      updated_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      tableName: 'SystemSettings',
      timestamps: false,
      underscored: true,
    }
  );

  const NotificationChannel = sequelize.define(
    'NotificationChannel',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      type: {
        type: DataTypes.ENUM('email', 'slack', 'pagerduty', 'webhook'),
        allowNull: false,
      },
      name: {
        type: DataTypes.STRING(120),
        allowNull: false,
        unique: true,
      },
      is_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      display_target: {
        type: DataTypes.STRING(255),
        allowNull: false,
      },
      config_enc: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      severities: {
        type: DataTypes.JSON,
        allowNull: false,
      },
      is_escalation_target: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      last_status: {
        type: DataTypes.ENUM('unknown', 'connected', 'error'),
        allowNull: false,
        defaultValue: 'unknown',
      },
      last_checked_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      last_error: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      created_by: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      created_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
      updated_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
    },
    {
      tableName: 'NotificationChannels',
      timestamps: true,
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      underscored: true,
    }
  );

  NotificationChannel.prototype.toJSON = function toJSON() {
    const v = { ...this.get() };
    delete v.config_enc;
    return v;
  };

  const CollectorSource = sequelize.define(
    'CollectorSource',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      collector_type: {
        type: DataTypes.ENUM('icmp', 'snmp', 'syslog', 'netflow', 'ipfix', 'sflow', 'topology'),
        allowNull: false,
      },
      instance_id: {
        type: DataTypes.STRING(64),
        allowNull: false,
      },
      is_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      config: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      status: {
        type: DataTypes.ENUM('running', 'stale', 'disconnected', 'error', 'not_configured'),
        allowNull: false,
        defaultValue: 'not_configured',
      },
      last_heartbeat_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      last_data_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      last_error: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      stats: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      updated_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      tableName: 'CollectorSources',
      timestamps: false,
      underscored: true,
    }
  );

  return { SystemSetting, NotificationChannel, CollectorSource };
}

module.exports = { defineSystemModels };
