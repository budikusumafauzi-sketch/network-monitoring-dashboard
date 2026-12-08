'use strict';

/**
 * M-006: NetworkLinks topology table (SCHEMA §5).
 * Unique `link_key CHAR(64)` (SHA-256 of sorted `device:interface` pair) keeps A<->B and B<->A identical.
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
    if (!(await tableExists(qi, 'NetworkLinks'))) {
      await qi.createTable(
        'NetworkLinks',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          link_key: {
            type: Sequelize.CHAR(64),
            allowNull: false,
          },
          a_device_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          b_device_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          a_interface_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'DeviceInterfaces', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          b_interface_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'DeviceInterfaces', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          link_class: {
            type: Sequelize.ENUM('backbone_100g', 'distribution_10g', 'access', 'redundant'),
            allowNull: false,
            defaultValue: 'access',
          },
          speed_bps: {
            type: Sequelize.BIGINT.UNSIGNED,
            allowNull: true,
          },
          is_redundant: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: false,
          },
          vlan: {
            type: Sequelize.STRING(32),
            allowNull: true,
          },
          status: {
            type: Sequelize.ENUM('up', 'down', 'degraded', 'unknown'),
            allowNull: false,
            defaultValue: 'unknown',
          },
          source: {
            type: Sequelize.ENUM('lldp', 'cdp', 'snmp', 'manual', 'seed'),
            allowNull: false,
            defaultValue: 'lldp',
          },
          first_seen_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
            defaultValue: Sequelize.literal('CURRENT_TIMESTAMP(3)'),
          },
          last_seen_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
            defaultValue: Sequelize.literal('CURRENT_TIMESTAMP(3)'),
          },
          created_by: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Users', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          updated_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
            defaultValue: Sequelize.literal('CURRENT_TIMESTAMP(3)'),
          },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }

    await ensureIndex(qi, 'NetworkLinks', ['link_key'], 'uq_network_links_key', { unique: true });
    await ensureIndex(qi, 'NetworkLinks', ['a_device_id'], 'idx_network_links_a');
    await ensureIndex(qi, 'NetworkLinks', ['b_device_id'], 'idx_network_links_b');
    await ensureIndex(qi, 'NetworkLinks', ['status'], 'idx_network_links_status');

    await grantAppTable(qi, 'NetworkLinks');
  },

  async down(qi) {
    if (await tableExists(qi, 'NetworkLinks')) {
      await qi.dropTable('NetworkLinks');
    }
  },
};
