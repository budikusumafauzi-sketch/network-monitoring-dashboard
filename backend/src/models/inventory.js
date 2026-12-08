'use strict';
// @ts-check

const { DataTypes } = require('sequelize');

/**
 * Define inventory models: DeviceGroup, MonitoredSubnet, CredentialProfile, Device (SCHEMA §4).
 * Default `toJSON` strips encrypted secret columns (`auth_key_enc`, `priv_key_enc`, R-API-12).
 * @param {import('sequelize').Sequelize} sequelize
 */
function defineInventoryModels(sequelize) {
  const DeviceGroup = sequelize.define(
    'DeviceGroup',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      name: {
        type: DataTypes.STRING(80),
        allowNull: false,
        unique: true,
      },
      kind: {
        type: DataTypes.ENUM('layer', 'cluster'),
        allowNull: false,
        defaultValue: 'layer',
      },
      label: {
        type: DataTypes.STRING(120),
        allowNull: false,
      },
      sort_order: {
        type: DataTypes.SMALLINT,
        allowNull: false,
        defaultValue: 0,
      },
      meta: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      created_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      tableName: 'DeviceGroups',
      timestamps: false,
      underscored: true,
    }
  );

  const MonitoredSubnet = sequelize.define(
    'MonitoredSubnet',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      cidr: {
        type: DataTypes.STRING(43),
        allowNull: false,
        unique: true,
      },
      label: {
        type: DataTypes.STRING(120),
        allowNull: false,
      },
      is_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      discovery_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      authorized_by: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      authorized_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
      authorization_note: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      credential_profile_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      last_scan_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      last_sweep_summary: {
        type: DataTypes.JSON,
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
      tableName: 'MonitoredSubnets',
      timestamps: true,
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      underscored: true,
    }
  );

  const CredentialProfile = sequelize.define(
    'CredentialProfile',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      name: {
        type: DataTypes.STRING(120),
        allowNull: false,
        unique: true,
      },
      type: {
        type: DataTypes.ENUM('snmpv3'),
        allowNull: false,
        defaultValue: 'snmpv3',
      },
      username: {
        type: DataTypes.STRING(64),
        allowNull: false,
      },
      security_level: {
        type: DataTypes.ENUM('authPriv', 'authNoPriv'),
        allowNull: false,
        defaultValue: 'authPriv',
      },
      auth_protocol: {
        type: DataTypes.ENUM('sha', 'sha224', 'sha256', 'sha384', 'sha512'),
        allowNull: false,
        defaultValue: 'sha256',
      },
      auth_key_enc: {
        type: DataTypes.TEXT,
        allowNull: false,
      },
      priv_protocol: {
        type: DataTypes.ENUM('aes', 'aes256b', 'aes256r'),
        allowNull: true,
      },
      priv_key_enc: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      context_name: {
        type: DataTypes.STRING(64),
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
      tableName: 'CredentialProfiles',
      timestamps: true,
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      underscored: true,
    }
  );

  CredentialProfile.prototype.toJSON = function toJSON() {
    const v = { ...this.get() };
    delete v.auth_key_enc;
    delete v.priv_key_enc;
    return v;
  };

  const Device = sequelize.define(
    'Device',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      name: {
        type: DataTypes.STRING(120),
        allowNull: false,
      },
      hostname: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      ip_address: {
        type: DataTypes.STRING(45),
        allowNull: false,
        unique: true,
      },
      description: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      device_type: {
        type: DataTypes.ENUM('router', 'switch', 'firewall', 'access_point', 'server'),
        allowNull: false,
        defaultValue: 'server',
      },
      device_subtype: {
        type: DataTypes.ENUM('storage', 'database', 'application'),
        allowNull: true,
      },
      vendor: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      model: {
        type: DataTypes.STRING(96),
        allowNull: true,
      },
      firmware_version: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      serial_number: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      mac_address: {
        type: DataTypes.CHAR(17),
        allowNull: true,
      },
      location: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      group_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      subnet_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      is_key_device: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      is_monitored: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      icmp_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      snmp_enabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      snmp_port: {
        type: DataTypes.SMALLINT.UNSIGNED,
        allowNull: false,
        defaultValue: 161,
      },
      credential_profile_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      polling_interval_sec: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      impact_note: {
        type: DataTypes.STRING(500),
        allowNull: true,
      },
      topology_meta: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      discovery_source: {
        type: DataTypes.ENUM('manual', 'discovered', 'seed'),
        allowNull: false,
        defaultValue: 'manual',
      },
      first_seen_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      last_seen_at: {
        type: DataTypes.DATE(3),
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
      tableName: 'Devices',
      timestamps: true,
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      underscored: true,
    }
  );

  return { DeviceGroup, MonitoredSubnet, CredentialProfile, Device };
}

module.exports = { defineInventoryModels };
