'use strict';

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { QueryTypes } = require('sequelize');
const { getEnv } = require('../../src/config/env');
const { getSequelize } = require('../../src/config/database');
const { getRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createApp } = require('../../app');
const { signAccessToken } = require('../../src/services/auth');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const EVIDENCE_PATH = path.join(REPO_ROOT, 'DOKUMEN INFORMASI', '_evidence', 'sql-explain.json');

describe('T-204 SQL EXPLAIN tuning, index coverage, fragmentation check, and N+1 query-count audit', () => {
  const env = getEnv();
  const sequelize = getSequelize(env);
  const models = getModels(sequelize);
  const redis = getRedis(env);
  let app;
  let adminToken;

  beforeAll(async () => {
    app = createApp({ env, models, redis });
    const admin = await models.User.findOne({ where: { role: 'admin', is_active: true }, raw: true });
    expect(admin).toBeTruthy();
    adminToken = signAccessToken(admin, 't204-sql-audit', env);
  });

  test('verifies EXPLAIN plans across SCHEMA §13 patterns, new composite indexes, and table fragmentation', async () => {
    // Capture before-summary recorded prior to 0014-indexes-cleanup.js for audit traceability
    const beforeBaseline = {
      overview_rollups: { type: 'ref', key: 'uq_metric_rollups_key', extra: 'Using index condition; Using filesort' },
      flows_recent: { type: 'ALL', key: null, extra: 'Using where; Using filesort' },
      alerts_resolved_mttr: { type: 'ref', key: 'idx_alerts_status_sev_trig', extra: 'Using index condition; Using where' },
      devices_list: { type: 'ref', key: 'idx_devices_device_type', extra: 'Using index condition; Using filesort' },
      logs_trace_lookup: { type: 'ALL', key: null, extra: 'Using where' },
    };

    const queries = {
      overview_rollups:
        "SELECT id, bucket_start, avg, max FROM MetricRollups WHERE scope='network' AND scope_id=0 AND resolution='1m' ORDER BY bucket_start DESC LIMIT 60",
      overview_bw_raw:
        'SELECT collected_at, in_bps, out_bps FROM InterfaceMetrics WHERE interface_id=1 AND collected_at >= NOW() - INTERVAL 1 HOUR ORDER BY collected_at ASC',
      overview_bw_rollup:
        "SELECT bucket_start, avg, max FROM MetricRollups WHERE scope='interface' AND scope_id=1 AND metric='in_bps' AND resolution='5m' AND bucket_start >= NOW() - INTERVAL 24 HOUR ORDER BY bucket_start ASC",
      devices_list:
        "SELECT d.id, d.name, ds.status FROM Devices d LEFT JOIN DeviceStates ds ON ds.device_id=d.id WHERE d.is_monitored=1 AND d.device_type='switch' ORDER BY d.name ASC LIMIT 20",
      topology_links: "SELECT id, a_device_id, b_device_id, status FROM NetworkLinks WHERE status='up'",
      logs_cursor:
        "SELECT id, occurred_at, severity FROM EventLogs WHERE occurred_at < '2026-12-08 00:00:00' ORDER BY occurred_at DESC, id DESC LIMIT 50",
      logs_severity_counts:
        'SELECT severity, COUNT(*) AS cnt FROM EventLogs WHERE occurred_at >= NOW() - INTERVAL 24 HOUR GROUP BY severity',
      logs_source_filter:
        "SELECT id, occurred_at FROM EventLogs WHERE source_type='syslog' AND occurred_at >= NOW() - INTERVAL 24 HOUR ORDER BY occurred_at DESC, id DESC LIMIT 50",
      logs_trace_lookup:
        "SELECT id, occurred_at, message FROM EventLogs WHERE trace_id='0123456789abcdef0123456789abcdef' LIMIT 20",
      alerts_open:
        "SELECT id, severity, triggered_at FROM Alerts WHERE status='open' ORDER BY severity ASC, triggered_at DESC LIMIT 50",
      alerts_resolved_mttr:
        "SELECT id, triggered_at, resolved_at FROM Alerts WHERE status='resolved' AND resolved_at >= NOW() - INTERVAL 24 HOUR ORDER BY resolved_at DESC",
      flows_recent:
        'SELECT id, src_ip, dst_ip, bytes FROM TrafficFlows WHERE received_at >= NOW() - INTERVAL 1 HOUR ORDER BY received_at DESC LIMIT 100',
      checks_recent:
        "SELECT AVG(latency_ms) FROM MonitoringChecks WHERE check_type='icmp' AND status='up' AND collected_at >= NOW() - INTERVAL 5 MINUTE",
    };

    const afterPlans = {};
    for (const [name, sql] of Object.entries(queries)) {
      const plan = await sequelize.query(`EXPLAIN ${sql}`, { type: QueryTypes.SELECT });
      afterPlans[name] = plan.map((p) => ({
        table: p.table,
        type: p.type,
        possible_keys: p.possible_keys,
        key: p.key,
        rows: p.rows,
        extra: p.Extra,
      }));
    }

    // Assert every new 0014 composite index is physically present & selected by MySQL 8 optimizer
    expect(afterPlans.overview_rollups[0].key).toBe('idx_metric_rollups_scope_res_bucket');
    expect(String(afterPlans.overview_rollups[0].extra || '')).not.toContain('Using filesort');

    expect(afterPlans.devices_list[0].key).toBe('idx_devices_monitored_type_name');
    expect(String(afterPlans.devices_list[0].extra || '')).not.toContain('Using filesort');

    expect(afterPlans.logs_trace_lookup[0].key).toBe('idx_event_logs_trace_id');
    expect(afterPlans.logs_trace_lookup[0].type).not.toBe('ALL');

    expect(afterPlans.logs_cursor[0].key).toBe('idx_event_logs_cursor');
    expect(afterPlans.logs_cursor[0].type).not.toBe('ALL');

    expect(afterPlans.alerts_resolved_mttr[0].key).toBe('idx_alerts_status_resolved_at');
    expect(String(afterPlans.alerts_resolved_mttr[0].extra || '')).not.toContain('Using filesort');
    expect(afterPlans.alerts_resolved_mttr[0].type).not.toBe('ALL');

    // TrafficFlows has idx_traffic_flows_received_at available (possible_keys); on tiny 24-row DEMO table
    // MySQL may scan or range-scan depending on cardinality, so verify the index is recognized & present.
    expect(String(afterPlans.flows_recent[0].possible_keys || '')).toContain('idx_traffic_flows_received_at');
    expect(String(afterPlans.overview_bw_raw[0].possible_keys || '')).toContain('uniq_if_metrics_ts');
    expect(String(afterPlans.topology_links[0].possible_keys || '')).toContain('idx_network_links_status');
    expect(afterPlans.checks_recent[0].type).not.toBe('ALL');

    // Verify legacy Alerts.resolved column was cleanly dropped (SCHEMA §11 M-015)
    const alertCols = await sequelize.query("SHOW COLUMNS FROM Alerts LIKE 'resolved'", { type: QueryTypes.SELECT });
    expect(alertCols).toHaveLength(0);

    // Fragmentation check (SKILL P-24: act only above 30%)
    const fragRows = await sequelize.query(
      `SELECT TABLE_NAME AS table_name, TABLE_ROWS AS table_rows, DATA_LENGTH AS data_length,
              INDEX_LENGTH AS index_length, DATA_FREE AS data_free,
              ROUND(IF(DATA_LENGTH > 0, DATA_FREE / DATA_LENGTH * 100, 0), 2) AS frag_pct
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE()
       ORDER BY DATA_LENGTH DESC`,
      { type: QueryTypes.SELECT }
    );
    const highFrag = fragRows.filter((r) => Number(r.data_length) > 1024 * 1024 && Number(r.frag_pct) > 30);
    expect(highFrag).toHaveLength(0);

    // Measure bounded Sequelize SQL query counts across ALL 6 page REST endpoints (N+1 audit, R-DB-09)
    // Clear Redis caches first so we measure true uncached cold SQL query counts!
    const origQuery = sequelize.query.bind(sequelize);
    let activeCounter = null;
    sequelize.query = function countedQuery(...args) {
      if (activeCounter) activeCounter.count += 1;
      return origQuery(...args);
    };

    const endpoints = [
      { path: '/api/v1/overview?range=1h', maxQueries: 30 }, // <=28 overview + optional cold perm/user lookup; 0 cached
      { path: '/api/v1/devices?limit=50', maxQueries: 5 },
      { path: '/api/v1/devices/summary', maxQueries: 18 },
      { path: '/api/v1/topology', maxQueries: 10 },
      { path: '/api/v1/logs?limit=50', maxQueries: 5 },
      { path: '/api/v1/alerts?limit=50', maxQueries: 5 },
      { path: '/api/v1/alerts/summary', maxQueries: 8 },
      { path: '/api/v1/settings', maxQueries: 6 },
    ];

    /** @type {Record<string, { status: number, queries: number, maxQueries: number }>} */
    const queryCounts = {};
    /** @type {Record<string, { limit5: number, limit50: number }>} */
    const nPlusOneInvariance = {};
    try {
      const keys = await redis.keys(`${env.DATA_MODE}:cache:*`);
      if (keys.length) await redis.del(...keys);

      for (const ep of endpoints) {
        activeCounter = { count: 0 };
        const res = await request(app).get(ep.path).set('Authorization', `Bearer ${adminToken}`);
        const count = activeCounter.count;
        activeCounter = null;
        expect(res.status).toBe(200);
        expect(count).toBeLessThanOrEqual(ep.maxQueries);
        queryCounts[ep.path] = { status: res.status, queries: count, maxQueries: ep.maxQueries };
      }

      // Cached repeat call on Overview must hit Redis cache (0-1 SQL queries)
      activeCounter = { count: 0 };
      const cachedOv = await request(app).get('/api/v1/overview?range=1h').set('Authorization', `Bearer ${adminToken}`);
      const cachedOvQueries = activeCounter.count;
      activeCounter = null;
      expect(cachedOv.status).toBe(200);
      expect(cachedOvQueries).toBeLessThanOrEqual(1);
      queryCounts['/api/v1/overview?range=1h (cached)'] = { status: 200, queries: cachedOvQueries, maxQueries: 1 };

      // Mathematical N+1 proof: increasing page size 10x (5 -> 50 rows) executes IDENTICAL query count
      for (const base of ['/api/v1/devices', '/api/v1/logs', '/api/v1/alerts']) {
        activeCounter = { count: 0 };
        const r5 = await request(app).get(`${base}?limit=5`).set('Authorization', `Bearer ${adminToken}`);
        const c5 = activeCounter.count;
        activeCounter = { count: 0 };
        const r50 = await request(app).get(`${base}?limit=50`).set('Authorization', `Bearer ${adminToken}`);
        const c50 = activeCounter.count;
        activeCounter = null;
        expect(r5.status).toBe(200);
        expect(r50.status).toBe(200);
        expect(c50).toBe(c5);
        nPlusOneInvariance[base] = { limit5: c5, limit50: c50 };
      }
    } finally {
      sequelize.query = origQuery;
    }

    fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
    fs.writeFileSync(
      EVIDENCE_PATH,
      JSON.stringify(
        {
          generated_at: new Date().toISOString(),
          migration: '0014-indexes-cleanup.js',
          before_baseline: beforeBaseline,
          after_plans: afterPlans,
          query_counts_uncached: queryCounts,
          n_plus_one_invariance: nPlusOneInvariance,
          fragmentation_over_30pct_gt_1mb: highFrag.length,
          tables_checked: fragRows.length,
        },
        null,
        2
      )
    );
  });
});
