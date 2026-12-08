'use strict';

/**
 * M-009: TrafficFlows table for NetFlow v5/v9, IPFIX, and sFlow v5 telemetry (SCHEMA §6).
 * Unique `dedup_hash BINARY(16)` prevents duplicate flow records on retry.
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
    if (!(await tableExists(qi, 'TrafficFlows'))) {
      await qi.createTable(
        'TrafficFlows',
        {
          id: {
            type: Sequelize.BIGINT.UNSIGNED,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          exporter_ip: {
            type: Sequelize.STRING(45),
            allowNull: false,
          },
          exporter_device_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          flow_type: {
            type: Sequelize.ENUM('netflow_v5', 'netflow_v9', 'ipfix', 'sflow'),
            allowNull: false,
          },
          src_ip: {
            type: Sequelize.STRING(45),
            allowNull: false,
          },
          dst_ip: {
            type: Sequelize.STRING(45),
            allowNull: false,
          },
          src_port: {
            type: Sequelize.INTEGER.UNSIGNED,
            allowNull: false,
            defaultValue: 0,
          },
          dst_port: {
            type: Sequelize.INTEGER.UNSIGNED,
            allowNull: false,
            defaultValue: 0,
          },
          protocol: {
            type: Sequelize.TINYINT.UNSIGNED,
            allowNull: false,
            defaultValue: 0,
          },
          bytes: {
            type: Sequelize.BIGINT.UNSIGNED,
            allowNull: false,
            defaultValue: 0,
          },
          packets: {
            type: Sequelize.BIGINT.UNSIGNED,
            allowNull: false,
            defaultValue: 0,
          },
          tcp_flags: {
            type: Sequelize.TINYINT.UNSIGNED,
            allowNull: true,
          },
          input_if_index: {
            type: Sequelize.INTEGER,
            allowNull: true,
          },
          output_if_index: {
            type: Sequelize.INTEGER,
            allowNull: true,
          },
          sampling_rate: {
            type: Sequelize.INTEGER,
            allowNull: true,
          },
          flow_start: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          flow_end: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          received_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
            defaultValue: Sequelize.literal('CURRENT_TIMESTAMP(3)'),
          },
          dedup_hash: {
            type: 'BINARY(16)',
            allowNull: false,
          },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }

    await ensureIndex(qi, 'TrafficFlows', ['dedup_hash'], 'uq_traffic_flows_dedup', { unique: true });
    await ensureIndex(qi, 'TrafficFlows', ['flow_start'], 'idx_traffic_flows_start');
    await ensureIndex(qi, 'TrafficFlows', ['exporter_device_id', 'flow_start'], 'idx_traffic_flows_exporter');
    await ensureIndex(qi, 'TrafficFlows', ['src_ip'], 'idx_traffic_flows_src');
    await ensureIndex(qi, 'TrafficFlows', ['dst_ip'], 'idx_traffic_flows_dst');

    await grantAppTable(qi, 'TrafficFlows');
  },

  async down(qi) {
    if (await tableExists(qi, 'TrafficFlows')) {
      await qi.dropTable('TrafficFlows');
    }
  },
};
