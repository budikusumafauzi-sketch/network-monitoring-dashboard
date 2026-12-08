'use strict';

/**
 * M-004: Inventory tables (DeviceGroups, MonitoredSubnets, CredentialProfiles)
 * and Devices table alteration (replaces cascading `userId` with nullable `created_by` SET NULL, D-14).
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

async function dropForeignKeysOnColumn(qi, table, column) {
  const [rows] = await qi.sequelize.query(
    `SELECT CONSTRAINT_NAME AS name
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = :table
        AND COLUMN_NAME = :column
        AND REFERENCED_TABLE_NAME IS NOT NULL`,
    { replacements: { table, column } }
  );
  for (const row of rows) {
    await qi.removeConstraint(table, row.name);
  }
}

async function hasForeignKeyOnColumn(qi, table, column) {
  const [rows] = await qi.sequelize.query(
    `SELECT CONSTRAINT_NAME AS name
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = :table
        AND COLUMN_NAME = :column
        AND REFERENCED_TABLE_NAME IS NOT NULL`,
    { replacements: { table, column } }
  );
  return rows.length > 0;
}

module.exports = {
  async up(qi, Sequelize) {
    if (!(await tableExists(qi, 'DeviceGroups'))) {
      await qi.createTable(
        'DeviceGroups',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          name: {
            type: Sequelize.STRING(80),
            allowNull: false,
            unique: true,
          },
          kind: {
            type: Sequelize.ENUM('layer', 'cluster'),
            allowNull: false,
            defaultValue: 'layer',
          },
          label: {
            type: Sequelize.STRING(120),
            allowNull: false,
          },
          sort_order: {
            type: Sequelize.SMALLINT,
            allowNull: false,
            defaultValue: 0,
          },
          meta: {
            type: Sequelize.JSON,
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

    if (!(await tableExists(qi, 'MonitoredSubnets'))) {
      await qi.createTable(
        'MonitoredSubnets',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          cidr: {
            type: Sequelize.STRING(43),
            allowNull: false,
            unique: true,
          },
          label: {
            type: Sequelize.STRING(120),
            allowNull: false,
          },
          is_enabled: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: true,
          },
          discovery_enabled: {
            type: Sequelize.BOOLEAN,
            allowNull: false,
            defaultValue: true,
          },
          authorized_by: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Users', key: 'id' },
            onDelete: 'RESTRICT',
            onUpdate: 'CASCADE',
          },
          authorized_at: {
            type: Sequelize.DATE(3),
            allowNull: false,
          },
          authorization_note: {
            type: Sequelize.STRING(255),
            allowNull: true,
          },
          last_scan_at: {
            type: Sequelize.DATE(3),
            allowNull: true,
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
    }

    if (!(await tableExists(qi, 'CredentialProfiles'))) {
      await qi.createTable(
        'CredentialProfiles',
        {
          id: {
            type: Sequelize.INTEGER,
            autoIncrement: true,
            primaryKey: true,
            allowNull: false,
          },
          name: {
            type: Sequelize.STRING(120),
            allowNull: false,
            unique: true,
          },
          type: {
            type: Sequelize.ENUM('snmpv3'),
            allowNull: false,
            defaultValue: 'snmpv3',
          },
          username: {
            type: Sequelize.STRING(64),
            allowNull: false,
          },
          security_level: {
            type: Sequelize.ENUM('authPriv', 'authNoPriv'),
            allowNull: false,
            defaultValue: 'authPriv',
          },
          auth_protocol: {
            type: Sequelize.ENUM('sha', 'sha224', 'sha256', 'sha384', 'sha512'),
            allowNull: false,
            defaultValue: 'sha256',
          },
          auth_key_enc: {
            type: Sequelize.TEXT,
            allowNull: false,
          },
          priv_protocol: {
            type: Sequelize.ENUM('aes', 'aes256b', 'aes256r'),
            allowNull: true,
          },
          priv_key_enc: {
            type: Sequelize.TEXT,
            allowNull: true,
          },
          context_name: {
            type: Sequelize.STRING(64),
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
    }

    // Alter Devices (SCHEMA §4, fixes D-14)
    let cols = await qi.describeTable('Devices');

    if (cols.userId && !cols.created_by) {
      await dropForeignKeysOnColumn(qi, 'Devices', 'userId');
      const idx = await qi.showIndex('Devices');
      if (idx.some((i) => i.name === 'idx_devices_userId')) {
        await qi.removeIndex('Devices', 'idx_devices_userId');
      }
      await qi.renameColumn('Devices', 'userId', 'created_by');
    }

    if (cols.createdAt && !cols.created_at) {
      await qi.renameColumn('Devices', 'createdAt', 'created_at');
    }
    if (cols.updatedAt && !cols.updated_at) {
      await qi.renameColumn('Devices', 'updatedAt', 'updated_at');
    }

    await qi.changeColumn('Devices', 'created_by', {
      type: Sequelize.INTEGER,
      allowNull: true,
    });
    if (!(await hasForeignKeyOnColumn(qi, 'Devices', 'created_by'))) {
      await qi.addConstraint('Devices', {
        fields: ['created_by'],
        type: 'foreign key',
        name: 'fk_devices_created_by',
        references: { table: 'Users', field: 'id' },
        onDelete: 'SET NULL',
        onUpdate: 'CASCADE',
      });
    }

    await qi.changeColumn('Devices', 'name', {
      type: Sequelize.STRING(120),
      allowNull: false,
    });
    await qi.changeColumn('Devices', 'ip_address', {
      type: Sequelize.STRING(45),
      allowNull: false,
    });
    await qi.changeColumn('Devices', 'created_at', {
      type: Sequelize.DATE(3),
      allowNull: false,
    });
    await qi.changeColumn('Devices', 'updated_at', {
      type: Sequelize.DATE(3),
      allowNull: false,
    });

    cols = await qi.describeTable('Devices');

    const newColumns = {
      hostname: { type: Sequelize.STRING(255), allowNull: true },
      device_type: {
        type: Sequelize.ENUM('router', 'switch', 'firewall', 'access_point', 'server'),
        allowNull: false,
        defaultValue: 'server',
      },
      device_subtype: {
        type: Sequelize.ENUM('storage', 'database', 'application'),
        allowNull: true,
      },
      vendor: { type: Sequelize.STRING(64), allowNull: true },
      model: { type: Sequelize.STRING(96), allowNull: true },
      firmware_version: { type: Sequelize.STRING(64), allowNull: true },
      serial_number: { type: Sequelize.STRING(64), allowNull: true },
      mac_address: { type: Sequelize.CHAR(17), allowNull: true },
      location: { type: Sequelize.STRING(64), allowNull: true },
      group_id: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: { model: 'DeviceGroups', key: 'id' },
        onDelete: 'SET NULL',
        onUpdate: 'CASCADE',
      },
      subnet_id: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: { model: 'MonitoredSubnets', key: 'id' },
        onDelete: 'SET NULL',
        onUpdate: 'CASCADE',
      },
      is_key_device: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      is_monitored: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      icmp_enabled: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
      snmp_enabled: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: false },
      snmp_port: { type: Sequelize.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 161 },
      credential_profile_id: {
        type: Sequelize.INTEGER,
        allowNull: true,
        references: { model: 'CredentialProfiles', key: 'id' },
        onDelete: 'SET NULL',
        onUpdate: 'CASCADE',
      },
      polling_interval_sec: { type: Sequelize.INTEGER, allowNull: true },
      impact_note: { type: Sequelize.STRING(500), allowNull: true },
      topology_meta: { type: Sequelize.JSON, allowNull: true },
      discovery_source: {
        type: Sequelize.ENUM('manual', 'discovered', 'seed'),
        allowNull: false,
        defaultValue: 'manual',
      },
      first_seen_at: { type: Sequelize.DATE(3), allowNull: true },
      last_seen_at: { type: Sequelize.DATE(3), allowNull: true },
    };

    for (const [colName, def] of Object.entries(newColumns)) {
      if (!cols[colName]) {
        await qi.addColumn('Devices', colName, def);
      }
    }

    await ensureIndex(qi, 'Devices', ['device_type'], 'idx_devices_device_type');
    await ensureIndex(qi, 'Devices', ['group_id'], 'idx_devices_group_id');
    await ensureIndex(qi, 'Devices', ['subnet_id'], 'idx_devices_subnet_id');
    await ensureIndex(qi, 'Devices', ['is_key_device'], 'idx_devices_is_key_device');
    await ensureIndex(qi, 'Devices', ['name'], 'idx_devices_name');

    for (const tbl of ['DeviceGroups', 'MonitoredSubnets', 'CredentialProfiles']) {
      await grantAppTable(qi, tbl, 'INSERT, UPDATE, DELETE');
    }
  },

  async down(qi, Sequelize) {
    const cols = await qi.describeTable('Devices');

    for (const fkCol of ['group_id', 'subnet_id', 'credential_profile_id']) {
      if (cols[fkCol]) await dropForeignKeysOnColumn(qi, 'Devices', fkCol);
    }

    const idx = await qi.showIndex('Devices');
    for (const idxName of [
      'idx_devices_device_type',
      'idx_devices_group_id',
      'idx_devices_subnet_id',
      'idx_devices_is_key_device',
      'idx_devices_name',
    ]) {
      if (idx.some((i) => i.name === idxName)) {
        await qi.removeIndex('Devices', idxName);
      }
    }

    for (const colName of [
      'last_seen_at',
      'first_seen_at',
      'discovery_source',
      'topology_meta',
      'impact_note',
      'polling_interval_sec',
      'credential_profile_id',
      'snmp_port',
      'snmp_enabled',
      'icmp_enabled',
      'is_monitored',
      'is_key_device',
      'subnet_id',
      'group_id',
      'location',
      'mac_address',
      'serial_number',
      'firmware_version',
      'model',
      'vendor',
      'device_subtype',
      'device_type',
      'hostname',
    ]) {
      if (cols[colName]) await qi.removeColumn('Devices', colName);
    }

    await qi.changeColumn('Devices', 'name', { type: Sequelize.STRING(255), allowNull: false });
    await qi.changeColumn('Devices', 'ip_address', { type: Sequelize.STRING(255), allowNull: false });

    if (cols.created_by && !cols.userId) {
      await dropForeignKeysOnColumn(qi, 'Devices', 'created_by');
      await qi.renameColumn('Devices', 'created_by', 'userId');
      // Only restore FK as nullable if orphaned devices exist
      await qi.addConstraint('Devices', {
        fields: ['userId'],
        type: 'foreign key',
        name: 'fk_devices_legacy_user',
        references: { table: 'Users', field: 'id' },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      });
      await ensureIndex(qi, 'Devices', ['userId'], 'idx_devices_userId');
    }

    if (cols.created_at && !cols.createdAt) {
      await qi.changeColumn('Devices', 'created_at', { type: Sequelize.DATE, allowNull: false });
      await qi.renameColumn('Devices', 'created_at', 'createdAt');
    }
    if (cols.updated_at && !cols.updatedAt) {
      await qi.changeColumn('Devices', 'updated_at', { type: Sequelize.DATE, allowNull: false });
      await qi.renameColumn('Devices', 'updated_at', 'updatedAt');
    }

    for (const t of ['CredentialProfiles', 'MonitoredSubnets', 'DeviceGroups']) {
      if (await tableExists(qi, t)) await qi.dropTable(t);
    }
  },
};
