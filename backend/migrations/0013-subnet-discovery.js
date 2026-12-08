'use strict';

/**
 * T-121: Add `credential_profile_id` (nullable FK -> CredentialProfiles.id, ON DELETE SET NULL)
 * and `last_sweep_summary` (JSON NULL) to `MonitoredSubnets` (owner G0 FEEDBACK).
 * Uses a single ALTER TABLE statement for fast InnoDB metadata execution.
 */

module.exports = {
  async up(qi) {
    const desc = await qi.describeTable('MonitoredSubnets');
    const clauses = [];
    if (!desc.credential_profile_id) {
      clauses.push('ADD COLUMN `credential_profile_id` INT NULL AFTER `authorization_note`');
    }
    if (!desc.last_sweep_summary) {
      clauses.push('ADD COLUMN `last_sweep_summary` JSON NULL AFTER `last_scan_at`');
    }
    if (clauses.length > 0) {
      await qi.sequelize.query(`ALTER TABLE \`MonitoredSubnets\` ${clauses.join(', ')}`);
    }

    const fks = await qi.getForeignKeyReferencesForTable('MonitoredSubnets');
    const hasFk = fks.some(
      (f) => f.columnName === 'credential_profile_id' && f.referencedTableName === 'CredentialProfiles'
    );
    if (!hasFk) {
      await qi.sequelize.query(
        'ALTER TABLE `MonitoredSubnets` ADD CONSTRAINT `fk_monitored_subnets_cred` FOREIGN KEY (`credential_profile_id`) REFERENCES `CredentialProfiles`(`id`) ON DELETE SET NULL ON UPDATE CASCADE'
      );
    }
  },

  async down(qi) {
    const fks = await qi.getForeignKeyReferencesForTable('MonitoredSubnets');
    const fk = fks.find((f) => f.columnName === 'credential_profile_id');
    if (fk && fk.constraintName) {
      await qi.sequelize.query(
        `ALTER TABLE \`MonitoredSubnets\` DROP FOREIGN KEY \`${fk.constraintName}\``
      );
    }
    const desc = await qi.describeTable('MonitoredSubnets');
    const clauses = [];
    if (desc.credential_profile_id) clauses.push('DROP COLUMN `credential_profile_id`');
    if (desc.last_sweep_summary) clauses.push('DROP COLUMN `last_sweep_summary`');
    if (clauses.length > 0) {
      await qi.sequelize.query(`ALTER TABLE \`MonitoredSubnets\` ${clauses.join(', ')}`);
    }
  },
};
