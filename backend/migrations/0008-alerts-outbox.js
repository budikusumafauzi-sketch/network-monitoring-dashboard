'use strict';

/**
 * M-011 + M-012: AlertRules, additive ALTER of legacy Alerts (backfills status/triggered_at/active_key),
 * AlertEvents (timeline + unique delivery_key), and OutboxEvents (transactional outbox, ADR-15).
 * Legacy `Alerts.resolved` is preserved until P2 M-015 (R-GOV-11).
 */

const { grantAppTable } = require('../src/config/database');

const RULE_TYPES = [
  'device_down',
  'high_latency',
  'packet_loss',
  'interface_down',
  'interface_utilization',
  'interface_errors',
  'cpu_high',
  'memory_high',
  'bgp_peer_down',
  'ospf_neighbor_down',
  'syslog_pattern',
  'flapping',
  'probe_failure',
];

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

async function ensureFk(qi, table, constraintName, sql) {
  const [rows] = await qi.sequelize.query(
    `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table AND CONSTRAINT_NAME = :name`,
    { replacements: { table, name: constraintName } }
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    await qi.sequelize.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${constraintName}\` ${sql}`);
  }
}

module.exports = {
  async up(qi, Sequelize) {
    if (!(await tableExists(qi, 'AlertRules'))) {
      await qi.createTable(
        'AlertRules',
        {
          id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true, allowNull: false },
          name: { type: Sequelize.STRING(120), allowNull: false, unique: true },
          rule_type: { type: Sequelize.ENUM(...RULE_TYPES), allowNull: false },
          scope: { type: Sequelize.ENUM('all', 'key', 'group', 'device'), allowNull: false, defaultValue: 'all' },
          scope_id: { type: Sequelize.INTEGER, allowNull: true },
          severity: { type: Sequelize.ENUM('critical', 'warning', 'info'), allowNull: false, defaultValue: 'warning' },
          priority: { type: Sequelize.ENUM('P1', 'P2', 'P3'), allowNull: false, defaultValue: 'P2' },
          params: { type: Sequelize.JSON, allowNull: false },
          is_enabled: { type: Sequelize.BOOLEAN, allowNull: false, defaultValue: true },
          impact_note: { type: Sequelize.STRING(500), allowNull: true },
          created_by: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Users', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          created_at: { type: Sequelize.DATE(3), allowNull: false },
          updated_at: { type: Sequelize.DATE(3), allowNull: false },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }

    // Alter legacy Alerts table in a single ALTER statement for speed & idempotency
    const desc = await qi.describeTable('Alerts');
    const alters = [];
    if (!desc.rule_id) alters.push('ADD COLUMN `rule_id` INT NULL AFTER `id`');
    if (!desc.interface_id) alters.push('ADD COLUMN `interface_id` INT NULL AFTER `device_id`');
    if (!desc.severity) alters.push("ADD COLUMN `severity` ENUM('critical','warning','info') NOT NULL DEFAULT 'warning'");
    if (!desc.priority) alters.push("ADD COLUMN `priority` ENUM('P1','P2','P3') NOT NULL DEFAULT 'P2'");
    if (!desc.title) alters.push("ADD COLUMN `title` VARCHAR(160) NOT NULL DEFAULT 'Alert'");
    if (desc.message && !String(desc.message.type).includes('500')) {
      alters.push('MODIFY COLUMN `message` VARCHAR(500) NOT NULL');
    }
    if (!desc.status) alters.push("ADD COLUMN `status` ENUM('open','acknowledged','resolved') NOT NULL DEFAULT 'open'");
    if (!desc.escalated) alters.push('ADD COLUMN `escalated` TINYINT(1) NOT NULL DEFAULT 0');
    if (!desc.escalation_level) alters.push('ADD COLUMN `escalation_level` TINYINT NOT NULL DEFAULT 0');
    if (!desc.assigned_to) alters.push('ADD COLUMN `assigned_to` INT NULL');
    if (!desc.acknowledged_by) alters.push('ADD COLUMN `acknowledged_by` INT NULL');
    if (!desc.acknowledged_at) alters.push('ADD COLUMN `acknowledged_at` DATETIME(3) NULL');
    if (!desc.resolved_by) alters.push('ADD COLUMN `resolved_by` INT NULL');
    if (!desc.resolved_at) alters.push('ADD COLUMN `resolved_at` DATETIME(3) NULL');
    if (!desc.triggered_at) alters.push('ADD COLUMN `triggered_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)');
    if (!desc.last_seen_at) alters.push('ADD COLUMN `last_seen_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)');
    if (!desc.occurrence_count) alters.push('ADD COLUMN `occurrence_count` INT UNSIGNED NOT NULL DEFAULT 1');
    if (!desc.dedup_key) alters.push("ADD COLUMN `dedup_key` VARCHAR(128) NOT NULL DEFAULT ''");
    if (!desc.active_key) alters.push('ADD COLUMN `active_key` VARCHAR(128) NULL');
    if (!desc.probes) alters.push('ADD COLUMN `probes` JSON NULL');
    if (!desc.topology_parent) alters.push('ADD COLUMN `topology_parent` JSON NULL');
    if (!desc.service_scope) alters.push('ADD COLUMN `service_scope` VARCHAR(120) NULL');
    if (!desc.sla_due_at) alters.push('ADD COLUMN `sla_due_at` DATETIME(3) NULL');
    if (!desc.escalated_at) alters.push('ADD COLUMN `escalated_at` DATETIME(3) NULL');
    alters.push('MODIFY COLUMN `created_at` DATETIME(3) NOT NULL');
    if (!desc.updated_at) alters.push('ADD COLUMN `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)');

    if (alters.length > 0) {
      await qi.sequelize.query(`ALTER TABLE \`Alerts\` ${alters.join(', ')}`);
    }

    // Backfill legacy rows safely
    await qi.sequelize.query(`
      UPDATE \`Alerts\`
         SET status = IF(resolved = 1, 'resolved', 'open'),
             triggered_at = COALESCE(created_at, UTC_TIMESTAMP(3)),
             last_seen_at = COALESCE(created_at, UTC_TIMESTAMP(3)),
             updated_at = COALESCE(created_at, UTC_TIMESTAMP(3)),
             resolved_at = IF(resolved = 1 AND resolved_at IS NULL, created_at, resolved_at),
             dedup_key = CONCAT('legacy:device:', device_id, ':', id),
             active_key = IF(resolved = 1, NULL, CONCAT('legacy:device:', device_id, ':', id))
       WHERE dedup_key = ''
    `);

    await ensureFk(qi, 'Alerts', 'fk_alerts_rule_id', 'FOREIGN KEY (`rule_id`) REFERENCES `AlertRules`(`id`) ON DELETE SET NULL ON UPDATE CASCADE');
    await ensureFk(qi, 'Alerts', 'fk_alerts_interface_id', 'FOREIGN KEY (`interface_id`) REFERENCES `DeviceInterfaces`(`id`) ON DELETE SET NULL ON UPDATE CASCADE');
    await ensureFk(qi, 'Alerts', 'fk_alerts_assigned_to', 'FOREIGN KEY (`assigned_to`) REFERENCES `Users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE');
    await ensureFk(qi, 'Alerts', 'fk_alerts_acknowledged_by', 'FOREIGN KEY (`acknowledged_by`) REFERENCES `Users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE');
    await ensureFk(qi, 'Alerts', 'fk_alerts_resolved_by', 'FOREIGN KEY (`resolved_by`) REFERENCES `Users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE');

    await ensureIndex(qi, 'Alerts', ['active_key'], 'uniq_alerts_active_key', { unique: true });
    await ensureIndex(qi, 'Alerts', ['status', 'severity', 'triggered_at'], 'idx_alerts_status_sev_trig');
    await ensureIndex(qi, 'Alerts', ['device_id', 'status'], 'idx_alerts_device_status');
    await ensureIndex(qi, 'Alerts', ['triggered_at'], 'idx_alerts_triggered_at');

    if (!(await tableExists(qi, 'AlertEvents'))) {
      await qi.createTable(
        'AlertEvents',
        {
          id: { type: Sequelize.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true, allowNull: false },
          alert_id: {
            type: Sequelize.INTEGER,
            allowNull: false,
            references: { model: 'Alerts', key: 'id' },
            onDelete: 'CASCADE',
            onUpdate: 'CASCADE',
          },
          event_type: {
            type: Sequelize.ENUM(
              'detected',
              'notified',
              'acknowledged',
              'assigned',
              'escalated',
              'resolved',
              'reopened',
              'comment',
              'suppressed'
            ),
            allowNull: false,
          },
          actor_user_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'Users', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          channel_id: {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: 'NotificationChannels', key: 'id' },
            onDelete: 'SET NULL',
            onUpdate: 'CASCADE',
          },
          detail: { type: Sequelize.JSON, allowNull: true },
          delivery_key: { type: Sequelize.STRING(128), allowNull: true, unique: true },
          created_at: { type: Sequelize.DATE(3), allowNull: false },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }
    await ensureIndex(qi, 'AlertEvents', ['alert_id', 'created_at'], 'idx_alert_events_alert_created');

    if (!(await tableExists(qi, 'OutboxEvents'))) {
      await qi.createTable(
        'OutboxEvents',
        {
          id: { type: Sequelize.BIGINT.UNSIGNED, autoIncrement: true, primaryKey: true, allowNull: false },
          aggregate_type: { type: Sequelize.STRING(32), allowNull: false },
          aggregate_id: { type: Sequelize.STRING(64), allowNull: false },
          event_type: { type: Sequelize.STRING(48), allowNull: false },
          payload: { type: Sequelize.JSON, allowNull: false },
          status: { type: Sequelize.ENUM('pending', 'published', 'failed'), allowNull: false, defaultValue: 'pending' },
          attempts: { type: Sequelize.SMALLINT, allowNull: false, defaultValue: 0 },
          available_at: { type: Sequelize.DATE(3), allowNull: false },
          published_at: { type: Sequelize.DATE(3), allowNull: true },
          created_at: { type: Sequelize.DATE(3), allowNull: false },
        },
        { engine: 'InnoDB', charset: 'utf8mb4', collate: 'utf8mb4_0900_ai_ci' }
      );
    }
    await ensureIndex(qi, 'OutboxEvents', ['status', 'available_at'], 'idx_outbox_status_avail');

    for (const tbl of ['AlertRules', 'Alerts', 'AlertEvents', 'OutboxEvents']) {
      await grantAppTable(qi, tbl, 'INSERT, UPDATE, DELETE');
    }
  },

  async down(qi) {
    for (const t of ['OutboxEvents', 'AlertEvents']) {
      if (await tableExists(qi, t)) await qi.dropTable(t);
    }
    if (await tableExists(qi, 'Alerts')) {
      for (const fk of [
        'fk_alerts_rule_id',
        'fk_alerts_interface_id',
        'fk_alerts_assigned_to',
        'fk_alerts_acknowledged_by',
        'fk_alerts_resolved_by',
      ]) {
        const [rows] = await qi.sequelize.query(
          `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'Alerts' AND CONSTRAINT_NAME = :name`,
          { replacements: { name: fk } }
        );
        if (Array.isArray(rows) && rows.length > 0) {
          await qi.sequelize.query(`ALTER TABLE \`Alerts\` DROP FOREIGN KEY \`${fk}\``);
        }
      }
      const existingIdx = await qi.showIndex('Alerts');
      for (const idx of [
        'uniq_alerts_active_key',
        'idx_alerts_status_sev_trig',
        'idx_alerts_device_status',
        'idx_alerts_triggered_at',
      ]) {
        if (existingIdx.some((i) => i.name === idx)) {
          await qi.removeIndex('Alerts', idx);
        }
      }
      const desc = await qi.describeTable('Alerts');
      const drops = [];
      for (const col of [
        'rule_id',
        'interface_id',
        'severity',
        'priority',
        'title',
        'status',
        'escalated',
        'escalation_level',
        'assigned_to',
        'acknowledged_by',
        'acknowledged_at',
        'resolved_by',
        'resolved_at',
        'triggered_at',
        'last_seen_at',
        'occurrence_count',
        'dedup_key',
        'active_key',
        'probes',
        'topology_parent',
        'service_scope',
        'sla_due_at',
        'escalated_at',
        'updated_at',
      ]) {
        if (desc[col]) drops.push(`DROP COLUMN \`${col}\``);
      }
      drops.push('MODIFY COLUMN `message` VARCHAR(255) NOT NULL');
      drops.push('MODIFY COLUMN `created_at` DATETIME NOT NULL');
      await qi.sequelize.query(`UPDATE \`Alerts\` SET message = LEFT(message, 255)`);
      await qi.sequelize.query(`ALTER TABLE \`Alerts\` ${drops.join(', ')}`);
    }
    if (await tableExists(qi, 'AlertRules')) {
      await qi.dropTable('AlertRules');
    }
  },
};
