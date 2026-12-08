'use strict';
// @ts-check

const {
  getDefaultSettings,
  computePolicyChecksum,
  upsertSettingRow,
  DEFAULT_ALERT_RULES,
} = require('../src/services/settings');

/**
 * Idempotent initial seeder for BOTH `demo` and `live` databases (T-017, SCHEMA §9).
 * - Sets `meta.data_mode` if absent (refuses to overwrite mismatched mode marker, R-DATA-04).
 * - Inserts missing `SystemSettings` catalog defaults without overwriting existing admin edits.
 * - Computes & stores `meta.policy_checksum` (HMAC-SHA256) if absent or when defaults were added.
 * - Inserts default `AlertRules` once `AlertRules` table exists (P1 M-011).
 *
 * @param {{ env: any, sequelize: import('sequelize').Sequelize, models: any, log?: any }} deps
 */
async function seedInitial({ env, sequelize, models, log }) {
  const now = new Date();
  const defaults = getDefaultSettings();

  const summary = await sequelize.transaction(async (t) => {
    const existingRows = await models.SystemSetting.findAll({ transaction: t, lock: t.LOCK.UPDATE });
    const map = new Map(existingRows.map((r) => [r.setting_key, r.value]));

    const existingMode = map.get('meta.data_mode');
    if (existingMode && existingMode !== env.DATA_MODE) {
      throw new Error(
        `Refusing initial seed: database marker meta.data_mode="${existingMode}" conflicts with DATA_MODE="${env.DATA_MODE}" (R-DATA-02/04)`
      );
    }

    let inserted = 0;
    if (!existingMode) {
      await upsertSettingRow(sequelize, { key: 'meta.data_mode', value: env.DATA_MODE, updatedAt: now }, t);
      inserted += 1;
    }

    let revision = Number(map.get('config.revision'));
    if (!Number.isFinite(revision) || revision < 1) {
      revision = 1;
      await upsertSettingRow(sequelize, { key: 'config.revision', value: revision, updatedAt: now }, t);
      inserted += 1;
    }

    /** @type {Record<string, any>} */
    const effective = {};
    for (const [key, defVal] of Object.entries(defaults)) {
      if (map.has(key)) {
        effective[key] = map.get(key);
      } else {
        await upsertSettingRow(sequelize, { key, value: defVal, updatedAt: now }, t);
        effective[key] = defVal;
        inserted += 1;
      }
    }

    if (!map.has('meta.policy_checksum') || inserted > 0) {
      const checksum = computePolicyChecksum(env, revision, effective);
      await upsertSettingRow(sequelize, { key: 'meta.policy_checksum', value: checksum, updatedAt: now }, t);
    }

    // Seed default AlertRules if table already exists (created in P1 M-011 / T-103)
    let rulesInserted = 0;
    const [tables] = await sequelize.query(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'AlertRules'",
      { transaction: t }
    );
    if (Array.isArray(tables) && tables.length > 0) {
      for (const rule of DEFAULT_ALERT_RULES) {
        const [found] = await sequelize.query(
          'SELECT id FROM `AlertRules` WHERE name = :name LIMIT 1',
          { replacements: { name: rule.name }, transaction: t }
        );
        if (!Array.isArray(found) || found.length === 0) {
          await sequelize.query(
            `INSERT INTO \`AlertRules\` (name, rule_type, scope, severity, priority, params, is_enabled, impact_note, created_at, updated_at)
             VALUES (:name, :rule_type, :scope, :severity, :priority, :params, :is_enabled, :impact_note, :now, :now)`,
            {
              replacements: {
                ...rule,
                params: JSON.stringify(rule.params),
                is_enabled: rule.is_enabled ? 1 : 0,
                now,
              },
              transaction: t,
            }
          );
          rulesInserted += 1;
        }
      }
    }

    return { mode: env.DATA_MODE, revision, settings_inserted: inserted, rules_inserted: rulesInserted };
  });

  if (log) log.info(summary, 'Initial seed complete');
  return summary;
}

module.exports = { seedInitial };
