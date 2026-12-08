'use strict';

/**
 * M-005: DeviceStates (hot 1:1 status table) and DeviceInterfaces (SCHEMA §4).
 * Isolates frequently updated telemetry state from static inventory rows.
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
    if (!(await tableExists(qi, 'DeviceStates'))) {
      await qi.createTable(
        'DeviceStates',
        {
          device_id: {
            type: Sequelize.INTEGER,
            primaryKey: true,
            allowNull: false,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          status: {
            type: Sequelize.ENUM('unknown', 'up', 'down', 'warning'),
            allowNull: false,
            defaultValue: 'unknown',
          },
          status_since: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          last_check_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
          },
          last_success_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
          },
          last_rtt_ms: {
            type: Sequelize.FLOAT,
            allowNull: true,
          },
          last_jitter_ms: {
            type: Sequelize.FLOAT,
            allowNull: true,
          },
          last_loss_pct: {
            type: Sequelize.FLOAT,
            allowNull: true,
          },
          consecutive_failures: {
            type: Sequelize.SMALLINT,
            allowNull: false,
            defaultValue: 0,
          },
          error_code: {
            type: Sequelize.STRING(32),
            allowNull: true,
          },
          uptime_seconds: {
            type: Sequelize.BIGINT,
            allowNull: true,
          },
          uptime_sampled_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
          },
          cpu_pct: {
            type: Sequelize.FLOAT,
            allowNull: true,
          },
          mem_pct: {
            type: Sequelize.FLOAT,
            allowNull: true,
          },
          capabilities: {
            type: Sequelize.JSON,
            allowNull: true,
          },
          data_source: {
            type: Sequelize.ENUM(...DATA_SOURCE_ENUM),
            allowNull: false,
            defaultValue: 'system',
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
    await ensureIndex(qi, 'DeviceStates', ['status'], 'idx_device_states_status');
    await ensureIndex(qi, 'DeviceStates', ['status_since'], 'idx_device_states_status_since');

    // Backfill default 'unknown' state for any existing Devices row (idempotent)
    await qi.sequelize.query(`
      INSERT IGNORE INTO \`DeviceStates\` (device_id, status, status_since, consecutive_failures, data_source, updated_at)
      SELECT id, 'unknown', COALESCE(created_at, UTC_TIMESTAMP(3)), 0, 'system', UTC_TIMESTAMP(3)
      FROM \`Devices\`
    `);

    if (!(await tableExists(qi, 'DeviceInterfaces'))) {
      await qi.createTable(
        'DeviceInterfaces',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          device_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          if_index: {
            type: Sequelize.INTEGER,
            allowNull: false,
          },
          if_name: {
            type: Sequelize.STRING(64),
            allowNull: false,
          },
          if_alias: {
            type: Sequelize.STRING(128),
            allowNull: true,
          },
          if_type: {
            type: Sequelize.SMALLINT,
            allowNull: true,
          },
          speed_bps: {
            type: Sequelize.BIGINT.UNSIGNED,
            allowNull: true,
          },
          mac_address: {
            type: Sequelize.CHAR(17),
            allowNull: true,
          },
          admin_status: {
            type: Sequelize.ENUM('up', 'down', 'testing', 'unknown'),
            allowNull: false,
            defaultValue: 'unknown',
          },
          oper_status: {
            type: Sequelize.ENUM('up', 'down', 'testing', 'unknown'),
            allowNull: false,
            defaultValue: 'unknown',
          },
          is_uplink: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: false,
          },
          poll_class: {
            type: Sequelize.ENUM('fast', 'normal', 'off'),
            allowNull: false,
            defaultValue: 'normal',
          },
          counter_bits: {
            type: Sequelize.TINYINT,
            allowNull: false,
            defaultValue: 64,
          },
          last_change_at: {
            type: Sequelize.DATE(3),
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
    await ensureIndex(qi, 'DeviceInterfaces', ['device_id', 'if_index'], 'uniq_dev_if_index', {
      unique: true,
    });
    await ensureIndex(qi, 'DeviceInterfaces', ['device_id', 'poll_class'], 'idx_dev_if_poll_class');

    for (const tbl of ['DeviceStates', 'DeviceInterfaces']) {
      await grantAppTable(qi, tbl, 'INSERT, UPDATE, DELETE');
    }
  },

  async down(qi) {
    for (const t of ['DeviceInterfaces', 'DeviceStates']) {
      if (await tableExists(qi, t)) await qi.dropTable(t);
    }
  },
};
