'use strict';

/**
 * M-013 (ordered as 0005-system.js so NotificationChannels exists prior to AlertEvents FK in P1):
 * Creates SystemSettings, NotificationChannels, and CollectorSources (SCHEMA §8).
 */

const { grantAppTable } = require('../src/config/database');

async function tableExists(qi, name) {
  const tables = await qi.showAllTables();
  const normalized = tables.map((t) => (typeof t === 'string' ? t : Object.values(t)[0]));
  return normalized.some((t) => t.toLowerCase() === name.toLowerCase());
}

async function ensureIndex(qi, table, fields, name, opts = {}) {
  const existing = await qi.showIndex(table);
  if (!existing.some((idx) => idx.name === name)) {
    await qi.addIndex(table, fields, { name, ...opts });
  }
}

module.exports = {
  async up(qi, Sequelize) {
    if (!(await tableExists(qi, 'SystemSettings'))) {
      await qi.createTable(
        'SystemSettings',
        {
          setting_key: {
            type: Sequelize.STRING(64),
            primaryKey: true,
            allowNull: false,
          },
          value: {
            type: Sequelize.JSON,
            allowNull: false,
          },
          schema_version: {
            type: Sequelize.SMALLINT,
            allowNull: false,
            defaultValue: 1,
          },
          updated_by: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Users', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          updated_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
    }

    if (!(await tableExists(qi, 'NotificationChannels'))) {
      await qi.createTable(
        'NotificationChannels',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          type: {
            type: Sequelize.ENUM('email', 'slack', 'pagerduty', 'webhook'),
            allowNull: false,
          },
          name: {
            type: Sequelize.STRING(120),
            allowNull: false,
            unique: true,
          },
          is_enabled: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: false,
          },
          display_target: {
            type: Sequelize.STRING(255),
            allowNull: false,
          },
          config_enc: {
            type: Sequelize.TEXT,
            allowNull: true,
          },
          severities: {
            type: Sequelize.JSON,
            allowNull: false,
          },
          is_escalation_target: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: false,
          },
          last_status: {
            type: Sequelize.ENUM('unknown', 'connected', 'error'),
            allowNull: false,
            defaultValue: 'unknown',
          },
          last_checked_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
          },
          last_error: {
            type: Sequelize.STRING(255),
            allowNull: true,
          },
          created_by: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Users', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          created_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          updated_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
      await ensureIndex(qi, 'NotificationChannels', ['type'], 'idx_channels_type');
    }

    if (!(await tableExists(qi, 'CollectorSources'))) {
      await qi.createTable(
        'CollectorSources',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          collector_type: {
            type: Sequelize.ENUM('icmp', 'snmp', 'syslog', 'netflow', 'ipfix', 'sflow', 'topology'),
            allowNull: false,
          },
          instance_id: {
            type: Sequelize.STRING(64),
            allowNull: false,
          },
          is_enabled: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: true,
          },
          config: {
            type: Sequelize.JSON,
            allowNull: true,
          },
          status: {
            type: Sequelize.ENUM('running', 'stale', 'disconnected', 'error', 'not_configured'),
            allowNull: false,
            defaultValue: 'not_configured',
          },
          last_heartbeat_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
          },
          last_data_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
          },
          last_error: {
            type: Sequelize.STRING(255),
            allowNull: true,
          },
          stats: {
            type: Sequelize.JSON,
            allowNull: true,
          },
          updated_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
    }
    await ensureIndex(
      qi,
      'CollectorSources',
      ['collector_type', 'instance_id'],
      'uniq_collector_type_instance',
      { unique: true }
    );

    for (const tbl of ['SystemSettings', 'NotificationChannels', 'CollectorSources']) {
      await grantAppTable(qi, tbl, 'INSERT, UPDATE, DELETE');
    }
  },

  async down(qi) {
    for (const t of ['CollectorSources', 'NotificationChannels', 'SystemSettings']) {
      if (await tableExists(qi, t)) await qi.dropTable(t);
    }
  },
};
