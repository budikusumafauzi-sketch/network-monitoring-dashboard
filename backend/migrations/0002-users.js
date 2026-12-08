'use strict';

/**
 * M-002: Users table modernization (SCHEMA §3, §11, OQ-15, R-SEC-01).
 * - Renames `password` -> `password_hash` (VARCHAR(100)), `createdAt/updatedAt` -> `created_at/updated_at` (DATETIME(3)).
 * - Extends `role` ENUM to ('admin','operator','triage','user') default 'user' WITHOUT remapping legacy 'user' rows.
 * - Adds `display_name`, `job_title`, `is_active`, `last_login_at`, `password_changed_at`.
 */

module.exports = {
  async up(qi, Sequelize) {
    let cols = await qi.describeTable('Users');

    if (cols.password && !cols.password_hash) {
      await qi.renameColumn('Users', 'password', 'password_hash');
    }
    if (cols.createdAt && !cols.created_at) {
      await qi.renameColumn('Users', 'createdAt', 'created_at');
    }
    if (cols.updatedAt && !cols.updated_at) {
      await qi.renameColumn('Users', 'updatedAt', 'updated_at');
    }

    cols = await qi.describeTable('Users');

    await qi.changeColumn('Users', 'username', {
      type: Sequelize.STRING(64),
      allowNull: false,
    });
    await qi.changeColumn('Users', 'email', {
      type: Sequelize.STRING(255),
      allowNull: false,
    });
    await qi.changeColumn('Users', 'password_hash', {
      type: Sequelize.STRING(100),
      allowNull: false,
    });
    await qi.changeColumn('Users', 'role', {
      type: Sequelize.ENUM('admin', 'operator', 'triage', 'user'),
      allowNull: false,
      defaultValue: 'user',
    });
    await qi.changeColumn('Users', 'created_at', {
      type: Sequelize.DATE(3),
      allowNull: false,
    });
    await qi.changeColumn('Users', 'updated_at', {
      type: Sequelize.DATE(3),
      allowNull: false,
    });

    if (!cols.display_name) {
      // Backfill legacy rows from username before enforcing NOT NULL
      await qi.addColumn('Users', 'display_name', {
        type: Sequelize.STRING(120),
        allowNull: true,
      });
      await qi.sequelize.query(
        "UPDATE `Users` SET `display_name` = LEFT(`username`, 120) WHERE `display_name` IS NULL OR `display_name` = ''"
      );
      await qi.changeColumn('Users', 'display_name', {
        type: Sequelize.STRING(120),
        allowNull: false,
      });
    }

    if (!cols.job_title) {
      await qi.addColumn('Users', 'job_title', {
        type: Sequelize.STRING(120),
        allowNull: true,
      });
    }

    if (!cols.is_active) {
      await qi.addColumn('Users', 'is_active', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      });
    }

    if (!cols.last_login_at) {
      await qi.addColumn('Users', 'last_login_at', {
        type: Sequelize.DATE(3),
        allowNull: true,
      });
    }

    if (!cols.password_changed_at) {
      await qi.addColumn('Users', 'password_changed_at', {
        type: Sequelize.DATE(3),
        allowNull: true,
      });
    }
  },

  async down(qi, Sequelize) {
    const cols = await qi.describeTable('Users');

    for (const col of [
      'password_changed_at',
      'last_login_at',
      'is_active',
      'job_title',
      'display_name',
    ]) {
      if (cols[col]) await qi.removeColumn('Users', col);
    }

    // Safely narrow ENUM back to legacy ('user','admin')
    await qi.sequelize.query(
      "UPDATE `Users` SET `role` = 'user' WHERE `role` IN ('operator', 'triage')"
    );
    await qi.changeColumn('Users', 'role', {
      type: Sequelize.ENUM('user', 'admin'),
      allowNull: false,
      defaultValue: 'user',
    });
    await qi.changeColumn('Users', 'username', {
      type: Sequelize.STRING(255),
      allowNull: false,
    });
    if (cols.password_hash && !cols.password) {
      await qi.changeColumn('Users', 'password_hash', {
        type: Sequelize.STRING(255),
        allowNull: false,
      });
      await qi.renameColumn('Users', 'password_hash', 'password');
    }
    if (cols.created_at && !cols.createdAt) {
      await qi.changeColumn('Users', 'created_at', {
        type: Sequelize.DATE,
        allowNull: false,
      });
      await qi.renameColumn('Users', 'created_at', 'createdAt');
    }
    if (cols.updated_at && !cols.updatedAt) {
      await qi.changeColumn('Users', 'updated_at', {
        type: Sequelize.DATE,
        allowNull: false,
      });
      await qi.renameColumn('Users', 'updated_at', 'updatedAt');
    }
  },
};
