'use strict';

/**
 * M-003: RefreshTokens (rotating session families) and AuditLogs (append-only, R-SEC-20).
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
    if (!(await tableExists(qi, 'RefreshTokens'))) {
      await qi.createTable(
        'RefreshTokens',
        {
          id: {
            type: Sequelize.BIGINT.UNSIGNED,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          user_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Users', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          family_id: {
            type: Sequelize.CHAR(36),
            allowNull: false,
          },
          token_hash: {
            type: Sequelize.CHAR(64),
            allowNull: false,
            unique: true,
          },
          created_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          last_used_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          expires_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          revoked_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
          },
          revoked_reason: {
            type: Sequelize.STRING(32),
            allowNull: true,
          },
          replaced_by_id: {
            type: Sequelize.BIGINT.UNSIGNED,
            allowNull: true,
          },
          ip: {
            type: Sequelize.STRING(45),
            allowNull: true,
          },
          user_agent: {
            type: Sequelize.STRING(255),
            allowNull: true,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
    }
    await ensureIndex(qi, 'RefreshTokens', ['user_id'], 'idx_rt_user_id');
    await ensureIndex(qi, 'RefreshTokens', ['family_id'], 'idx_rt_family_id');
    await ensureIndex(qi, 'RefreshTokens', ['expires_at'], 'idx_rt_expires_at');

    if (!(await tableExists(qi, 'AuditLogs'))) {
      await qi.createTable(
        'AuditLogs',
        {
          id: {
            type: Sequelize.BIGINT.UNSIGNED,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          user_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Users', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          actor_label: {
            type: Sequelize.STRING(120),
            allowNull: false,
          },
          action: {
            type: Sequelize.STRING(64),
            allowNull: false,
          },
          entity_type: {
            type: Sequelize.STRING(32),
            allowNull: false,
          },
          entity_id: {
            type: Sequelize.STRING(64),
            allowNull: true,
          },
          before_json: {
            type: Sequelize.JSON,
            allowNull: true,
          },
          after_json: {
            type: Sequelize.JSON,
            allowNull: true,
          },
          ip: {
            type: Sequelize.STRING(45),
            allowNull: true,
          },
          user_agent: {
            type: Sequelize.STRING(255),
            allowNull: true,
          },
          request_id: {
            type: Sequelize.CHAR(36),
            allowNull: true,
          },
          created_at: {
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
    await ensureIndex(qi, 'AuditLogs', ['created_at'], 'idx_audit_created_at');
    await ensureIndex(qi, 'AuditLogs', ['user_id', 'created_at'], 'idx_audit_user_created');
    await ensureIndex(qi, 'AuditLogs', ['entity_type', 'entity_id'], 'idx_audit_entity');

    await grantAppTable(qi, 'RefreshTokens', 'INSERT, UPDATE, DELETE');
    // Append-only: app user gets SELECT (from DB grant) + INSERT only on AuditLogs (R-SEC-20)
    await grantAppTable(qi, 'AuditLogs', 'INSERT');
  },

  async down(qi) {
    if (await tableExists(qi, 'AuditLogs')) await qi.dropTable('AuditLogs');
    if (await tableExists(qi, 'RefreshTokens')) await qi.dropTable('RefreshTokens');
  },
};
