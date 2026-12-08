'use strict';

const crypto = require('crypto');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const {
  getModels,
  formatDeviceCode,
  formatAlertCode,
  formatEventCode,
  serializeUser,
  serializeCredentialProfile,
  serializeChannel,
} = require('../../src/models');

/**
 * Normalize a Sequelize DataType instance into a canonical MySQL column-type signature
 * so we can assert model definitions match the migrated MySQL 8 database (R-DB-01).
 */
function expectedMysqlBaseType(attr) {
  const key = attr.type.key;
  if (key === 'INTEGER') return 'int';
  if (key === 'BIGINT') return attr.type._unsigned ? 'bigint unsigned' : 'bigint';
  if (key === 'SMALLINT') return attr.type._unsigned ? 'smallint unsigned' : 'smallint';
  if (key === 'BOOLEAN') return 'tinyint(1)';
  if (key === 'STRING') return `varchar(${attr.type._length || 255})`;
  if (key === 'CHAR') return `char(${attr.type._length || 255})`;
  if (key === 'TEXT') return 'text';
  if (key === 'DATE') return attr.type._length === 3 ? 'datetime(3)' : 'datetime';
  if (key === 'JSON') return 'json';
  if (key === 'ENUM') return `enum(${attr.type.values.map((v) => `'${v}'`).join(',')})`;
  return key.toLowerCase();
}

describe('integration: grouped Sequelize models, associations, redaction & schema match (T-008, R-DB-01)', () => {
  let models;
  let seq;

  beforeAll(() => {
    resetEnvCache();
    seq = getSequelize(getEnv());
    models = getModels(seq);
  });

  afterAll(async () => {
    await closeSequelize();
    resetEnvCache();
  });

  it('matches every Sequelize model table, column, type, and nullability against migrated MySQL 8 (R-DB-01)', async () => {
    const modelList = [
      models.User,
      models.RefreshToken,
      models.AuditLog,
      models.DeviceGroup,
      models.MonitoredSubnet,
      models.CredentialProfile,
      models.Device,
      models.SystemSetting,
      models.NotificationChannel,
      models.CollectorSource,
    ];

    for (const model of modelList) {
      const tableName = model.getTableName();
      const [dbCols] = await seq.query(
        `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName`,
        { replacements: { tableName } }
      );
      const dbMap = new Map(dbCols.map((c) => [c.COLUMN_NAME, c]));
      const attrs = model.rawAttributes;

      // Every model column exists in DB with matching type and nullability
      expect(new Set(Object.keys(attrs))).toEqual(new Set(dbMap.keys()));

      for (const [colName, attr] of Object.entries(attrs)) {
        const dbCol = dbMap.get(colName);
        expect(dbCol, `${tableName}.${colName} missing in DB`).toBeDefined();
        expect(dbCol.COLUMN_TYPE.toLowerCase(), `${tableName}.${colName} type mismatch`).toBe(
          expectedMysqlBaseType(attr).toLowerCase()
        );
        const modelNullable = attr.primaryKey ? false : attr.allowNull !== false;
        expect(dbCol.IS_NULLABLE === 'YES', `${tableName}.${colName} nullability mismatch`).toBe(
          modelNullable
        );
      }
    }
  });

  it('verifies associations, safe ON DELETE rules, and strips secrets from toJSON & serializers', async () => {
    const suffix = Date.now();
    const user = await models.User.create({
      username: `u_${suffix}`,
      email: `u_${suffix}@example.test`,
      password_hash: '$2b$12$fakehashplaceholdervalue000000000000000000000000000000',
      role: 'operator',
      display_name: 'Test Operator',
      job_title: 'Senior Operator',
    });

    const rt = await models.RefreshToken.create({
      user_id: user.id,
      family_id: crypto.randomUUID(),
      token_hash: crypto.createHash('sha256').update(`rt_${suffix}`).digest('hex'),
      created_at: new Date(),
      last_used_at: new Date(),
      expires_at: new Date(Date.now() + 3600_000),
    });

    const group = await models.DeviceGroup.create({
      name: `grp_${suffix}`,
      kind: 'layer',
      label: 'CORE LAYER',
      sort_order: 1,
      meta: { mtu: 9216 },
    });

    const subnet = await models.MonitoredSubnet.create({
      cidr: `10.88.${suffix % 250}.0/24`,
      label: 'Test Subnet',
      authorized_by: user.id,
      authorized_at: new Date(),
      authorization_note: 'unit test',
    });

    const cred = await models.CredentialProfile.create({
      name: `cred_${suffix}`,
      username: 'snmpuser',
      security_level: 'authPriv',
      auth_protocol: 'sha256',
      auth_key_enc: 'enc:v1:k1:iv:tag:secret_auth',
      priv_protocol: 'aes',
      priv_key_enc: 'enc:v1:k1:iv:tag:secret_priv',
      created_by: user.id,
    });

    const channel = await models.NotificationChannel.create({
      type: 'slack',
      name: `slack_${suffix}`,
      display_target: '#noc-alerts',
      config_enc: 'enc:v1:k1:iv:tag:secret_webhook',
      severities: ['critical'],
      created_by: user.id,
    });

    const device = await models.Device.create({
      name: `Rtr-${suffix}`,
      ip_address: `10.88.${suffix % 250}.1`,
      device_type: 'router',
      group_id: group.id,
      subnet_id: subnet.id,
      credential_profile_id: cred.id,
      created_by: user.id,
    });

    // Default toJSON strips all sensitive fields
    expect(JSON.stringify(user)).not.toContain('password_hash');
    expect(JSON.stringify(rt)).not.toContain('token_hash');
    expect(JSON.stringify(cred)).not.toContain('auth_key_enc');
    expect(JSON.stringify(cred)).not.toContain('priv_key_enc');
    expect(JSON.stringify(channel)).not.toContain('config_enc');

    // Explicit allowlist serializers
    expect(serializeUser(user).password_hash).toBeUndefined();
    expect(serializeCredentialProfile(cred)).toMatchObject({
      has_auth_key: true,
      has_priv_key: true,
    });
    expect(serializeCredentialProfile(cred).auth_key_enc).toBeUndefined();
    expect(serializeChannel(channel).configured).toBe(true);
    expect(serializeChannel(channel).config_enc).toBeUndefined();

    // Eager include works
    const loaded = await models.Device.findByPk(device.id, {
      include: [
        { model: models.DeviceGroup, as: 'group' },
        { model: models.MonitoredSubnet, as: 'subnet' },
        { model: models.CredentialProfile, as: 'credentialProfile' },
        { model: models.User, as: 'creator' },
      ],
    });
    expect(loaded.group.name).toBe(`grp_${suffix}`);
    expect(loaded.subnet.cidr).toBe(subnet.cidr);
    expect(loaded.credentialProfile.username).toBe('snmpuser');
    expect(loaded.creator.username).toBe(user.username);

    // AuditLog ORM append-only guard
    const audit = await models.AuditLog.create({
      user_id: user.id,
      actor_label: user.username,
      action: 'test.model',
      entity_type: 'device',
      entity_id: String(device.id),
    });
    await expect(audit.update({ action: 'tamper' })).rejects.toThrow(/append-only/i);
    await expect(audit.destroy()).rejects.toThrow(/append-only/i);

    // MonitoredSubnet.authorized_by RESTRICT prevents deleting authorizer user
    await expect(user.destroy()).rejects.toThrow();

    // Once subnet is deleted, deleting user cascades RefreshToken & SET NULLs Device.created_by
    await subnet.destroy();
    await user.destroy();
    expect(await models.RefreshToken.findByPk(rt.id)).toBeNull();
    const survivingDevice = await models.Device.findByPk(device.id);
    expect(survivingDevice).not.toBeNull();
    expect(survivingDevice.created_by).toBeNull();

    // Cleanup remaining test rows
    await survivingDevice.destroy();
    await cred.destroy();
    await channel.destroy();
    await group.destroy();
  });

  it('formats derived domain IDs in the presentation layer (R-CODE-08)', () => {
    expect(formatDeviceCode(1)).toBe('DEV-001');
    expect(formatDeviceCode(58)).toBe('DEV-058');
    expect(formatDeviceCode(1234)).toBe('DEV-1234');
    expect(formatAlertCode(4019)).toBe('ALT-4019');
    expect(formatEventCode(9042)).toBe('EVT-9042');
  });
});
