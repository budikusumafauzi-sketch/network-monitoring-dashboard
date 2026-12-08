'use strict';

/**
 * M-010: EventLogs unified syslog + monitor + application + alert + topology event store (SCHEMA §7).
 * Includes cursor index `(occurred_at, id)`, severity/device/alert indexes, FULLTEXT(message),
 * and unique `dedup_hash BINARY(16)` for idempotent ingestion (ADR-18, ADR-24).
 */

const { grantAppTable } = require('../src/config/database');

const DATA_SOURCE_ENUM = [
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
    if (!(await tableExists(qi, 'EventLogs'))) {
      await qi.createTable(
        'EventLogs',
        {
          id: {
            type: Sequelize.BIGINT.UNSIGNED,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          device_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          source_type: {
            type: Sequelize.ENUM('syslog', 'application', 'monitor', 'alert_engine', 'system', 'topology'),
            allowNull: false,
            defaultValue: 'system',
          },
          severity: {
            type: Sequelize.ENUM('critical', 'warning', 'info'),
            allowNull: false,
            defaultValue: 'info',
          },
          syslog_facility: {
            type: Sequelize.TINYINT,
            allowNull: true,
          },
          syslog_severity: {
            type: Sequelize.TINYINT,
            allowNull: true,
          },
          hostname: {
            type: Sequelize.STRING(255),
            allowNull: true,
          },
          source_ip: {
            type: Sequelize.STRING(45),
            allowNull: true,
          },
          app_name: {
            type: Sequelize.STRING(64),
            allowNull: true,
          },
          event_class: {
            type: Sequelize.STRING(32),
            allowNull: false,
            defaultValue: 'system',
          },
          message: {
            type: Sequelize.TEXT,
            allowNull: false,
          },
          raw_payload: {
            type: Sequelize.JSON,
            allowNull: true,
          },
          trace_id: {
            type: Sequelize.CHAR(32),
            allowNull: true,
          },
          alert_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Alerts', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          occurrence_count: {
            type: Sequelize.INTEGER.UNSIGNED,
            allowNull: false,
            defaultValue: 1,
          },
          occurred_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          ingested_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
            defaultValue: Sequelize.literal('CURRENT_TIMESTAMP(3)'),
          },
          dedup_hash: {
            type: 'BINARY(16)',
            allowNull: false,
          },
          data_source: {
            type: Sequelize.ENUM(...DATA_SOURCE_ENUM),
            allowNull: false,
            defaultValue: 'system',
          },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }

    await ensureIndex(qi, 'EventLogs', ['dedup_hash'], 'uq_event_logs_dedup', { unique: true });
    await ensureIndex(qi, 'EventLogs', ['occurred_at', 'id'], 'idx_event_logs_cursor');
    await ensureIndex(qi, 'EventLogs', ['severity', 'occurred_at'], 'idx_event_logs_sev_time');
    await ensureIndex(qi, 'EventLogs', ['device_id', 'occurred_at'], 'idx_event_logs_dev_time');
    await ensureIndex(qi, 'EventLogs', ['alert_id'], 'idx_event_logs_alert');
    await ensureIndex(qi, 'EventLogs', ['source_type', 'occurred_at'], 'idx_event_logs_src_time');
    await ensureIndex(qi, 'EventLogs', ['message'], 'ft_event_logs_message', { type: 'FULLTEXT' });

    await grantAppTable(qi, 'EventLogs');
  },

  async down(qi) {
    if (await tableExists(qi, 'EventLogs')) {
      await qi.dropTable('EventLogs');
    }
  },
};
