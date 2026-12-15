'use strict';

/**
 * T-204 & SCHEMA §11 M-015:
 * 1) Add composite indexes surfaced by MySQL 8 EXPLAIN audit across SCHEMA §13 & T-203 queries:
 *    - MetricRollups(scope, scope_id, resolution, bucket_start) — eliminates filesort on Overview rollups
 *    - TrafficFlows(received_at) — eliminates full scan + filesort on recent flow queries & retention
 *    - Alerts(status, resolved_at) — covers MTTR 24h/30d queries & resolved-alert retention
 *    - Devices(is_monitored, device_type, name) — covers Devices filtered/sorted list & monitored counts
 *    - EventLogs(trace_id) — O(log N) OpenTelemetry trace_id lookup in Logs Inspector (T-201)
 * 2) Drop deprecated legacy column `Alerts.resolved` (replaced by `status` ENUM since M-011).
 *    Fully reversible `down()` restores column and backfills `resolved = (status = 'resolved')`.
 */

const NEW_INDEXES = [
  {
    table: 'MetricRollups',
    name: 'idx_metric_rollups_scope_res_bucket',
    columns: ['scope', 'scope_id', 'resolution', 'bucket_start'],
  },
  {
    table: 'TrafficFlows',
    name: 'idx_traffic_flows_received_at',
    columns: ['received_at'],
  },
  {
    table: 'Alerts',
    name: 'idx_alerts_status_resolved_at',
    columns: ['status', 'resolved_at'],
  },
  {
    table: 'Devices',
    name: 'idx_devices_monitored_type_name',
    columns: ['is_monitored', 'device_type', 'name'],
  },
  {
    table: 'EventLogs',
    name: 'idx_event_logs_trace_id',
    columns: ['trace_id'],
  },
];

async function hasIndex(qi, table, indexName) {
  const rows = await qi.showIndex(table);
  return rows.some((r) => r.name === indexName);
}

module.exports = {
  async up(qi) {
    for (const idx of NEW_INDEXES) {
      if (!(await hasIndex(qi, idx.table, idx.name))) {
        await qi.addIndex(idx.table, idx.columns, { name: idx.name });
      }
    }

    const alertsDesc = await qi.describeTable('Alerts');
    if (alertsDesc.resolved) {
      await qi.removeColumn('Alerts', 'resolved');
    }
  },

  async down(qi, Sequelize) {
    const alertsDesc = await qi.describeTable('Alerts');
    if (!alertsDesc.resolved) {
      await qi.addColumn('Alerts', 'resolved', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      });
      await qi.sequelize.query("UPDATE `Alerts` SET `resolved` = CASE WHEN `status` = 'resolved' THEN 1 ELSE 0 END");
    }

    for (const idx of [...NEW_INDEXES].reverse()) {
      if (await hasIndex(qi, idx.table, idx.name)) {
        await qi.removeIndex(idx.table, idx.name);
      }
    }
  },
};
