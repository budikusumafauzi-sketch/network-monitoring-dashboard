'use strict';
// @ts-check

const { DataTypes } = require('sequelize');

/**
 * Define auth & audit models: User, RefreshToken, AuditLog (SCHEMA §3).
 * Default `toJSON` strips secret hashes (`password_hash`, `token_hash`, R-API-12).
 * @param {import('sequelize').Sequelize} sequelize
 */
function defineAuthModels(sequelize) {
  const User = sequelize.define(
    'User',
    {
      id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
      },
      username: {
        type: DataTypes.STRING(64),
        allowNull: false,
        unique: true,
      },
      email: {
        type: DataTypes.STRING(255),
        allowNull: false,
        unique: true,
      },
      password_hash: {
        type: DataTypes.STRING(100),
        allowNull: false,
      },
      role: {
        type: DataTypes.ENUM('admin', 'operator', 'triage', 'user'),
        allowNull: false,
        defaultValue: 'user',
      },
      display_name: {
        type: DataTypes.STRING(120),
        allowNull: false,
      },
      job_title: {
        type: DataTypes.STRING(120),
        allowNull: true,
      },
      is_active: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
      last_login_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      password_changed_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      created_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
      updated_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
    },
    {
      tableName: 'Users',
      timestamps: true,
      createdAt: 'created_at',
      updatedAt: 'updated_at',
      underscored: true,
    }
  );

  User.prototype.toJSON = function toJSON() {
    const v = { ...this.get() };
    delete v.password_hash;
    return v;
  };

  const RefreshToken = sequelize.define(
    'RefreshToken',
    {
      id: {
        type: DataTypes.BIGINT.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
      },
      user_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      family_id: {
        type: DataTypes.CHAR(36),
        allowNull: false,
      },
      token_hash: {
        type: DataTypes.CHAR(64),
        allowNull: false,
        unique: true,
      },
      created_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
      last_used_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
      expires_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
      revoked_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
      revoked_reason: {
        type: DataTypes.STRING(32),
        allowNull: true,
      },
      replaced_by_id: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: true,
      },
      ip: {
        type: DataTypes.STRING(45),
        allowNull: true,
      },
      user_agent: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
    },
    {
      tableName: 'RefreshTokens',
      timestamps: false,
      underscored: true,
    }
  );

  RefreshToken.prototype.toJSON = function toJSON() {
    const v = { ...this.get() };
    delete v.token_hash;
    return v;
  };

  const rejectAuditMutation = () => {
    throw new Error('AuditLogs is append-only (mutations forbidden, R-SEC-20)');
  };

  const AuditLog = sequelize.define(
    'AuditLog',
    {
      id: {
        type: DataTypes.BIGINT.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
      },
      user_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      actor_label: {
        type: DataTypes.STRING(120),
        allowNull: false,
      },
      action: {
        type: DataTypes.STRING(64),
        allowNull: false,
      },
      entity_type: {
        type: DataTypes.STRING(32),
        allowNull: false,
      },
      entity_id: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      before_json: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      after_json: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      ip: {
        type: DataTypes.STRING(45),
        allowNull: true,
      },
      user_agent: {
        type: DataTypes.STRING(255),
        allowNull: true,
      },
      request_id: {
        type: DataTypes.CHAR(36),
        allowNull: true,
      },
      created_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
    },
    {
      tableName: 'AuditLogs',
      timestamps: false,
      underscored: true,
      hooks: {
        beforeUpdate: rejectAuditMutation,
        beforeBulkUpdate: rejectAuditMutation,
        beforeDestroy: rejectAuditMutation,
        beforeBulkDestroy: rejectAuditMutation,
      },
    }
  );

  const WebAuthnCredential = sequelize.define(
    'WebAuthnCredential',
    {
      id: {
        type: DataTypes.BIGINT.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
      },
      user_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      credential_id: {
        type: DataTypes.BLOB,
        allowNull: false,
        unique: true,
      },
      public_key: {
        type: DataTypes.BLOB,
        allowNull: false,
      },
      counter: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: false,
        defaultValue: 0,
      },
      transports: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      label: {
        type: DataTypes.STRING(120),
        allowNull: false,
        defaultValue: 'Security Key',
      },
      created_at: {
        type: DataTypes.DATE(3),
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      last_used_at: {
        type: DataTypes.DATE(3),
        allowNull: true,
      },
    },
    {
      tableName: 'WebAuthnCredentials',
      timestamps: false,
      underscored: true,
    }
  );

  WebAuthnCredential.prototype.toJSON = function toJSON() {
    const v = { ...this.get() };
    delete v.public_key;
    delete v.credential_id;
    return v;
  };

  return { User, RefreshToken, AuditLog, WebAuthnCredential };
}

module.exports = { defineAuthModels };
