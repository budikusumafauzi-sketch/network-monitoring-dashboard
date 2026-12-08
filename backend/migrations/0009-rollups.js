'use strict';

/**
 * M-008: MetricRollups generic aggregation table (SCHEMA §6).
 * Unique `(scope, scope_id, metric, resolution, bucket_start)` enables idempotent
 * `INSERT ... ON DUPLICATE KEY UPDATE` upserts across 1m / 5m / 1h / 1d resolutions.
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
    if (!(await tableExists(qi, 'MetricRollups'))) {
      await qi.createTable(
        'MetricRollups',
        {
          id: {
            type: Sequelize.BIGINT.UNSIGNED,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          scope: {
            type: Sequelize.ENUM('network', 'device', 'interface', 'link', 'events', 'alerts'),
            allowNull: false,
          },
          scope_id: {
            type: Sequelize.INTEGER.UNSIGNED,
            allowNull: false,
            defaultValue: 0,
          },
          metric: {
            type: Sequelize.STRING(48),
            allowNull: false,
          },
          resolution: {
            type: Sequelize.ENUM('1m', '5m', '1h', '1d'),
            allowNull: false,
          },
          bucket_start: {
            type: Sequelize.DATE,
            allowNull: false,
          },
          avg: {
            type: Sequelize.DOUBLE,
            allowNull: false,
          },
          min: {
            type: Sequelize.DOUBLE,
            allowNull: false,
          },
          max: {
            type: Sequelize.DOUBLE,
            allowNull: false,
          },
          p95: {
            type: Sequelize.DOUBLE,
            allowNull: true,
          },
          sum: {
            type: Sequelize.DOUBLE,
            allowNull: false,
          },
          count: {
            type: Sequelize.INTEGER.UNSIGNED,
            allowNull: false,
            defaultValue: 0,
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

    await ensureIndex(
      qi,
      'MetricRollups',
      ['scope', 'scope_id', 'metric', 'resolution', 'bucket_start'],
      'uq_metric_rollups_key',
      { unique: true }
    );
    await ensureIndex(
      qi,
      'MetricRollups',
      ['metric', 'resolution', 'bucket_start'],
      'idx_metric_rollups_lookup'
    );
    await ensureIndex(
      qi,
      'MetricRollups',
      ['resolution', 'bucket_start'],
      'idx_metric_rollups_retention'
    );

    await grantAppTable(qi, 'MetricRollups');
  },

  async down(qi) {
    if (await tableExists(qi, 'MetricRollups')) {
      await qi.dropTable('MetricRollups');
    }
  },
};
