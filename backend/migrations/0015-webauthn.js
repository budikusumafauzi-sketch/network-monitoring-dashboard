'use strict';

/**
 * T-208 & SCHEMA §3 / §11 M-014: Create `WebAuthnCredentials` table for FIDO2 MFA.
 */

const { grantAppTable } = require('../src/config/database');

async function tableExists(qi, tableName) {
  const [rows] = await qi.sequelize.query(
    'SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER(?) LIMIT 1',
    { replacements: [tableName] }
  );
  return Array.isArray(rows) && rows.length > 0;
}

module.exports = {
  async up(qi, Sequelize) {
    if (await tableExists(qi, 'WebAuthnCredentials')) return;

    await qi.createTable('WebAuthnCredentials', {
      id: {
        type: Sequelize.BIGINT.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
      },
      user_id: {
        type: Sequelize.INTEGER,
        allowNull: false,
        references: { model: 'Users', key: 'id' },
        onDelete: 'CASCADE',
        onUpdate: 'CASCADE',
      },
      credential_id: {
        type: 'VARBINARY(255)',
        allowNull: false,
      },
      public_key: {
        type: Sequelize.BLOB,
        allowNull: false,
      },
      counter: {
        type: Sequelize.BIGINT.UNSIGNED,
        allowNull: false,
        defaultValue: 0,
      },
      transports: {
        type: Sequelize.JSON,
        allowNull: true,
      },
      label: {
        type: Sequelize.STRING(120),
        allowNull: false,
        defaultValue: 'Security Key',
      },
      created_at: {
        type: Sequelize.DATE(3),
        allowNull: false,
      },
      last_used_at: {
        type: Sequelize.DATE(3),
        allowNull: true,
      },
    });

    await qi.addIndex('WebAuthnCredentials', ['credential_id'], {
      name: 'uq_webauthn_credential_id',
      unique: true,
    });
    await qi.addIndex('WebAuthnCredentials', ['user_id'], {
      name: 'idx_webauthn_user_id',
    });
    await grantAppTable(qi, 'WebAuthnCredentials');
  },

  async down(qi) {
    if (await tableExists(qi, 'WebAuthnCredentials')) {
      await qi.dropTable('WebAuthnCredentials');
    }
  },
};
