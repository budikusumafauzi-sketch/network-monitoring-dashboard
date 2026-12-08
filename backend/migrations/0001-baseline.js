'use strict';

/**
 * M-001: Baseline migration — creates the four legacy tables ONLY if absent.
 * Allows fresh MySQL 8 databases and pre-existing legacy databases to share
 * the exact same forward migration chain (M-002..M-015) per SCHEMA §11.
 */

const { grantAppTable } = require('../src/config/database');

async function tableExists(qi, name) {
  const tables = await qi.showAllTables();
  const normalized = tables.map((t) => (typeof t === 'string' ? t : Object.values(t)[0]));
  return normalized.some((t) => t.toLowerCase() === name.toLowerCase());
}

async function ensureIndex(qi, table, fields, name) {
  const existing = await qi.showIndex(table);
  if (!existing.some((idx) => idx.name === name)) {
    await qi.addIndex(table, fields, { name });
  }
}

module.exports = {
  async up(qi, Sequelize) {
    if (!(await tableExists(qi, 'Users'))) {
      await qi.createTable(
        'Users',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          username: {
            type: Sequelize.STRING(255),
            allowNull: false,
            unique: true,
          },
          email: {
            type: Sequelize.STRING(255),
            allowNull: false,
            unique: true,
          },
          password: {
            type: Sequelize.STRING(255),
            allowNull: false,
          },
          role: {
            type: Sequelize.ENUM('user', 'admin'),
            allowNull: false,
            defaultValue: 'user',
          },
          createdAt: {
            type: Sequelize.DATE,
            allowNull: false,
          },
          updatedAt: {
            type: Sequelize.DATE,
            allowNull: false,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
      await ensureIndex(qi, 'Users', ['email'], 'idx_users_email');
    }

    if (!(await tableExists(qi, 'Devices'))) {
      await qi.createTable(
        'Devices',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          name: {
            type: Sequelize.STRING(255),
            allowNull: false,
          },
          ip_address: {
            type: Sequelize.STRING(255),
            allowNull: false,
            unique: true,
          },
          description: {
            type: Sequelize.STRING(255),
            allowNull: true,
          },
          userId: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Users', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          createdAt: {
            type: Sequelize.DATE,
            allowNull: false,
          },
          updatedAt: {
            type: Sequelize.DATE,
            allowNull: false,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
      await ensureIndex(qi, 'Devices', ['userId'], 'idx_devices_userId');
    }

    if (!(await tableExists(qi, 'MonitoringLogs'))) {
      await qi.createTable(
        'MonitoringLogs',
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
          latency: {
            type: Sequelize.FLOAT,
            allowNull: true,
          },
          status: {
            type: Sequelize.ENUM('up', 'down'),
            allowNull: false,
          },
          packet_loss: {
            type: Sequelize.FLOAT,
            allowNull: true,
          },
          timestamp: {
            type: Sequelize.DATE,
            allowNull: false,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
      await ensureIndex(qi, 'MonitoringLogs', ['device_id'], 'idx_monitoringlogs_device_id');
    }

    if (!(await tableExists(qi, 'Alerts'))) {
      await qi.createTable(
        'Alerts',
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
          message: {
            type: Sequelize.STRING(255),
            allowNull: false,
          },
          resolved: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: false,
          },
          created_at: {
            type: Sequelize.DATE,
            allowNull: false,
          },
        },
        {
          engine: 'InnoDB',
          charset: 'utf8mb4',
          collate: 'utf8mb4_0900_ai_ci',
        }
      );
      await ensureIndex(qi, 'Alerts', ['device_id'], 'idx_alerts_device_id');
    }

    for (const tbl of ['Users', 'Devices', 'MonitoringLogs', 'Alerts']) {
      await grantAppTable(qi, tbl, 'INSERT, UPDATE, DELETE');
    }
  },

  async down(qi) {
    for (const table of ['Alerts', 'MonitoringLogs', 'Devices', 'Users']) {
      if (await tableExists(qi, table)) {
        await qi.dropTable(table);
      }
    }
  },
};
