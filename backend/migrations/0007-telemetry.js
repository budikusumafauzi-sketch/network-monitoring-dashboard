'use strict';

/**
 * M-007: Rename MonitoringLogs -> MonitoringChecks (and extend columns/unique key)
 * and create DeviceMetrics + InterfaceMetrics (SCHEMA §6, incl. in_pps/out_pps).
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
const DS_SQL = DATA_SOURCE_ENUM.map((v) => `'${v}'`).join(',');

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
    const hasLegacy = await tableExists(qi, 'MonitoringLogs');
    const hasNew = await tableExists(qi, 'MonitoringChecks');

    if (hasLegacy && !hasNew) {
      await qi.renameTable('MonitoringLogs', 'MonitoringChecks');
    }

    if (!(await tableExists(qi, 'MonitoringChecks'))) {
      await qi.createTable(
        'MonitoringChecks',
        {
          id: { type: Sequelize.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true, allowNull: false },
          device_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          check_type: { type: Sequelize.ENUM('icmp', 'snmp', 'tcp'), allowNull: false, defaultValue: 'icmp' },
          status: { type: Sequelize.ENUM('up', 'down', 'error'), allowNull: false },
          latency_ms: { type: Sequelize.FLOAT, allowNull: true },
          jitter_ms: { type: Sequelize.FLOAT, allowNull: true },
          packet_loss_pct: { type: Sequelize.FLOAT, allowNull: true },
          probes_sent: { type: Sequelize.TINYINT.UNSIGNED, allowNull: false, defaultValue: 3 },
          probes_lost: { type: Sequelize.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
          error_code: { type: Sequelize.STRING(32), allowNull: true },
          collected_at: { type: Sequelize.DATE(3), allowNull: false },
          ingested_at: { type: Sequelize.DATE(3), allowNull: false },
          collector_id: { type: Sequelize.STRING(64), allowNull: false, defaultValue: 'worker' },
          data_source: { type: Sequelize.ENUM(...DATA_SOURCE_ENUM), allowNull: false, defaultValue: 'icmp' },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    } else {
      const desc = await qi.describeTable('MonitoringChecks');
      const clauses = [];
      if (!String(desc.id.type).toLowerCase().includes('bigint')) {
        clauses.push('MODIFY COLUMN `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT');
      }
      if (!desc.check_type) {
        clauses.push("ADD COLUMN `check_type` ENUM('icmp','snmp','tcp') NOT NULL DEFAULT 'icmp' AFTER `device_id`");
      }
      if (!String(desc.status.type).includes('error')) {
        clauses.push("MODIFY COLUMN `status` ENUM('up','down','error') NOT NULL");
      }
      if (desc.latency && !desc.latency_ms) {
        clauses.push('CHANGE COLUMN `latency` `latency_ms` FLOAT NULL');
      } else if (!desc.latency_ms) {
        clauses.push('ADD COLUMN `latency_ms` FLOAT NULL AFTER `status`');
      }
      if (!desc.jitter_ms) {
        clauses.push('ADD COLUMN `jitter_ms` FLOAT NULL AFTER `latency_ms`');
      }
      if (desc.packet_loss && !desc.packet_loss_pct) {
        clauses.push('CHANGE COLUMN `packet_loss` `packet_loss_pct` FLOAT NULL');
      } else if (!desc.packet_loss_pct) {
        clauses.push('ADD COLUMN `packet_loss_pct` FLOAT NULL AFTER `jitter_ms`');
      }
      if (!desc.probes_sent) {
        clauses.push('ADD COLUMN `probes_sent` TINYINT UNSIGNED NOT NULL DEFAULT 3');
      }
      if (!desc.probes_lost) {
        clauses.push('ADD COLUMN `probes_lost` TINYINT UNSIGNED NOT NULL DEFAULT 0');
      }
      if (!desc.error_code) {
        clauses.push('ADD COLUMN `error_code` VARCHAR(32) NULL');
      }
      if (desc.timestamp && !desc.collected_at) {
        clauses.push('CHANGE COLUMN `timestamp` `collected_at` DATETIME(3) NOT NULL');
      } else if (!desc.collected_at) {
        clauses.push('ADD COLUMN `collected_at` DATETIME(3) NOT NULL');
      }
      if (!desc.ingested_at) {
        clauses.push('ADD COLUMN `ingested_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)');
      }
      if (!desc.collector_id) {
        clauses.push("ADD COLUMN `collector_id` VARCHAR(64) NOT NULL DEFAULT 'worker'");
      }
      if (!desc.data_source) {
        clauses.push(`ADD COLUMN \`data_source\` ENUM(${DS_SQL}) NOT NULL DEFAULT 'icmp'`);
      }
      if (clauses.length > 0) {
        await qi.sequelize.query(`ALTER TABLE \`MonitoringChecks\` ${clauses.join(', ')}`);
      }
    }

    await ensureIndex(
      qi,
      'MonitoringChecks',
      ['device_id', 'check_type', 'collected_at'],
      'uniq_checks_dev_type_ts',
      { unique: true }
    );
    await ensureIndex(qi, 'MonitoringChecks', ['collected_at'], 'idx_checks_collected_at');

    if (!(await tableExists(qi, 'DeviceMetrics'))) {
      await qi.createTable(
        'DeviceMetrics',
        {
          id: { type: Sequelize.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true, allowNull: false },
          device_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Devices', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          metric: { type: Sequelize.STRING(32), allowNull: false },
          value: { type: Sequelize.DOUBLE, allowNull: false },
          unit: { type: Sequelize.STRING(16), allowNull: false },
          collected_at: { type: Sequelize.DATE(3), allowNull: false },
          data_source: { type: Sequelize.ENUM(...DATA_SOURCE_ENUM), allowNull: false, defaultValue: 'snmp' },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }
    await ensureIndex(
      qi,
      'DeviceMetrics',
      ['device_id', 'metric', 'collected_at'],
      'uniq_dev_metrics_key',
      { unique: true }
    );
    await ensureIndex(qi, 'DeviceMetrics', ['collected_at'], 'idx_dev_metrics_collected_at');

    if (!(await tableExists(qi, 'InterfaceMetrics'))) {
      await qi.createTable(
        'InterfaceMetrics',
        {
          id: { type: Sequelize.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true, allowNull: false },
          interface_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'DeviceInterfaces', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          in_bps: { type: Sequelize.BIGINT.UNSIGNED, allowNull: false },
          out_bps: { type: Sequelize.BIGINT.UNSIGNED, allowNull: false },
          in_pps: { type: Sequelize.BIGINT.UNSIGNED, allowNull: true },
          out_pps: { type: Sequelize.BIGINT.UNSIGNED, allowNull: true },
          in_errors: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
          out_errors: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
          in_discards: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
          out_discards: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
          oper_status: {
            type: Sequelize.ENUM('up', 'down', 'testing', 'unknown'),
            allowNull: false,
            defaultValue: 'unknown',
          },
          interval_ms: { type: Sequelize.INTEGER, allowNull: false },
          collected_at: { type: Sequelize.DATE(3), allowNull: false },
          data_source: { type: Sequelize.ENUM(...DATA_SOURCE_ENUM), allowNull: false, defaultValue: 'snmp' },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }
    await ensureIndex(
      qi,
      'InterfaceMetrics',
      ['interface_id', 'collected_at'],
      'uniq_if_metrics_ts',
      { unique: true }
    );
    await ensureIndex(qi, 'InterfaceMetrics', ['collected_at'], 'idx_if_metrics_collected_at');

    for (const tbl of ['MonitoringChecks', 'DeviceMetrics', 'InterfaceMetrics']) {
      await grantAppTable(qi, tbl, 'INSERT, UPDATE, DELETE');
    }
  },

  async down(qi) {
    for (const t of ['InterfaceMetrics', 'DeviceMetrics']) {
      if (await tableExists(qi, t)) await qi.dropTable(t);
    }
    if ((await tableExists(qi, 'MonitoringChecks')) && !(await tableExists(qi, 'MonitoringLogs'))) {
      const idx = await qi.showIndex('MonitoringChecks');
      if (idx.some((i) => i.name === 'uniq_checks_dev_type_ts')) {
        await qi.removeIndex('MonitoringChecks', 'uniq_checks_dev_type_ts');
      }
      if (idx.some((i) => i.name === 'idx_checks_collected_at')) {
        await qi.removeIndex('MonitoringChecks', 'idx_checks_collected_at');
      }
      const desc = await qi.describeTable('MonitoringChecks');
      const drops = [];
      for (const col of ['check_type', 'jitter_ms', 'probes_sent', 'probes_lost', 'error_code', 'ingested_at', 'collector_id', 'data_source']) {
        if (desc[col]) drops.push(`DROP COLUMN \`${col}\``);
      }
      if (desc.latency_ms) drops.push('CHANGE COLUMN `latency_ms` `latency` FLOAT NULL');
      if (desc.packet_loss_pct) drops.push('CHANGE COLUMN `packet_loss_pct` `packet_loss` FLOAT NULL');
      if (desc.collected_at) drops.push('CHANGE COLUMN `collected_at` `timestamp` DATETIME NOT NULL');
      drops.push("MODIFY COLUMN `status` ENUM('up','down') NOT NULL");
      drops.push('MODIFY COLUMN `id` INT NOT NULL AUTO_INCREMENT');
      await qi.sequelize.query(`DELETE FROM \`MonitoringChecks\` WHERE status = 'error'`);
      await qi.sequelize.query(`ALTER TABLE \`MonitoringChecks\` ${drops.join(', ')}`);
      await qi.renameTable('MonitoringChecks', 'MonitoringLogs');
      await grantAppTable(qi, 'MonitoringLogs', 'INSERT, UPDATE, DELETE');
    }
  },
};
