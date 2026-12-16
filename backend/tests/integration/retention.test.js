'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { Sequelize } = require('sequelize');
const { getEnv } = require('../../src/config/env');
const { buildSequelizeOptions } = require('../../src/config/database');
const { getModels } = require('../../src/models');
const {
  runRetentionCycle,
  computeStorageAllocation,
  deleteInChunks,
  readS3Config,
  pruneBackupFiles,
} = require('../../src/services/retention');

describe('T-203 Retention, tiered rollups cleanup, cold NDJSON.gz archive, and storage allocation', () => {
  const baseEnv = getEnv();
  const liveEnv = { ...baseEnv, DATA_MODE: 'live' };
  const cfg = buildSequelizeOptions(liveEnv, { modeOverride: 'live' });
  const sequelize = new Sequelize(cfg.database, cfg.username, cfg.password, cfg);
  const models = getModels(sequelize);

  let tmpArchiveDir;
  let device;
  let iface;
  let user;

  beforeAll(async () => {
    tmpArchiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-archive-t203-'));
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    user = await models.User.create({
      username: `ret_test_${suffix}`,
      email: `ret-test-${suffix}@noc.local`,
      password_hash: '$2b$04$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
      display_name: 'Retention Test',
      role: 'operator',
      is_active: true,
    });
    device = await models.Device.create({
      name: `ret-dev-${suffix}`,
      ip_address: `198.51.100.${(Math.floor(Math.random() * 200) % 200) + 10}`,
      device_type: 'router',
      is_monitored: true,
      data_source: 'manual',
    });
    iface = await models.DeviceInterface.create({
      device_id: device.id,
      if_index: 1,
      if_name: 'eth0',
      admin_status: 'up',
      oper_status: 'up',
      poll_class: 'fast',
    });
  });

  afterAll(async () => {
    try {
      if (device) {
        await models.AlertEvent.destroy({ where: {} }).catch(() => {});
        await models.Alert.destroy({ where: { device_id: device.id } }).catch(() => {});
        await models.EventLog.destroy({ where: { device_id: device.id } }).catch(() => {});
        await models.TrafficFlow.destroy({ where: { exporter_device_id: device.id } }).catch(() => {});
        if (iface) {
          await models.InterfaceMetric.destroy({ where: { interface_id: iface.id } }).catch(() => {});
          await models.DeviceInterface.destroy({ where: { id: iface.id } }).catch(() => {});
        }
        await models.DeviceMetric.destroy({ where: { device_id: device.id } }).catch(() => {});
        await models.MonitoringCheck.destroy({ where: { device_id: device.id } }).catch(() => {});
        await models.MetricRollup.destroy({ where: { scope: 'device', scope_id: device.id } }).catch(() => {});
        await models.Device.destroy({ where: { id: device.id } }).catch(() => {});
      }
      if (user) {
        await models.RefreshToken.destroy({ where: { user_id: user.id } }).catch(() => {});
        await models.User.destroy({ where: { id: user.id } }).catch(() => {});
      }
      await models.OutboxEvent.destroy({ where: { aggregate_type: 'ret_test' } }).catch(() => {});
      fs.rmSync(tmpArchiveDir, { recursive: true, force: true });
    } finally {
      await sequelize.close();
    }
  });

  test('refuses non-whitelisted tables and protects DEMO mode unless explicitly allowed', async () => {
    await expect(
      deleteInChunks({ sequelize, table: 'Users', whereSql: '1=0' })
    ).rejects.toThrow(/non-whitelisted/i);

    const demoSkip = await runRetentionCycle({
      sequelize,
      models,
      env: { ...baseEnv, DATA_MODE: 'demo' },
      archiveDir: tmpArchiveDir,
    });
    expect(demoSkip.skipped).toBe(true);
    expect(readS3Config({})).toBeNull();
  });

  test('removes aged rows in chunks, preserves fresh rows, writes valid gzipped NDJSON + optional S3 upload, and updates storage allocation', async () => {
    const now = new Date('2026-12-15T03:00:00.000Z');
    const daysBefore = (d) => new Date(now.getTime() - d * 86400 * 1000);

    // Seed 5 aged + 1 fresh MonitoringChecks (chunkSize=2 -> proves >= 3 chunks!)
    for (let i = 0; i < 5; i += 1) {
      const ts = new Date(daysBefore(12).getTime() + i * 1000);
      await models.MonitoringCheck.create({
        device_id: device.id,
        check_type: 'icmp',
        status: 'up',
        latency_ms: 2.5 + i,
        packet_loss_pct: 0,
        collected_at: ts,
        ingested_at: ts,
        data_source: 'icmp',
      });
    }
    const freshCheck = await models.MonitoringCheck.create({
      device_id: device.id,
      check_type: 'icmp',
      status: 'up',
      latency_ms: 1.5,
      packet_loss_pct: 0,
      collected_at: daysBefore(1),
      ingested_at: daysBefore(1),
      data_source: 'icmp',
    });

    // Aged + fresh DeviceMetrics, InterfaceMetrics, TrafficFlows
    await models.DeviceMetric.create({
      device_id: device.id,
      metric: 'cpu_pct',
      value: 20,
      unit: 'pct',
      collected_at: daysBefore(15),
      data_source: 'snmp',
    });
    const freshDm = await models.DeviceMetric.create({
      device_id: device.id,
      metric: 'cpu_pct',
      value: 22,
      unit: 'pct',
      collected_at: daysBefore(1),
      data_source: 'snmp',
    });

    await models.InterfaceMetric.create({
      interface_id: iface.id,
      in_bps: 1000,
      out_bps: 2000,
      interval_ms: 5000,
      collected_at: daysBefore(15),
      data_source: 'snmp',
    });
    const freshIm = await models.InterfaceMetric.create({
      interface_id: iface.id,
      in_bps: 3000,
      out_bps: 4000,
      interval_ms: 5000,
      collected_at: daysBefore(1),
      data_source: 'snmp',
    });

    await models.TrafficFlow.create({
      exporter_device_id: device.id,
      exporter_ip: device.ip_address,
      flow_type: 'netflow_v5',
      src_ip: '10.0.0.1',
      dst_ip: '10.0.0.2',
      protocol: 6,
      bytes: 1500,
      packets: 10,
      flow_start: daysBefore(15),
      flow_end: daysBefore(15),
      received_at: daysBefore(15),
      dedup_hash: crypto.randomBytes(16),
    });
    const freshFlow = await models.TrafficFlow.create({
      exporter_device_id: device.id,
      exporter_ip: device.ip_address,
      flow_type: 'netflow_v5',
      src_ip: '10.0.0.1',
      dst_ip: '10.0.0.2',
      protocol: 6,
      bytes: 2500,
      packets: 20,
      flow_start: daysBefore(1),
      flow_end: daysBefore(1),
      received_at: daysBefore(1),
      dedup_hash: crypto.randomBytes(16),
    });

    // Tiered MetricRollups (1m old > 30d + 1m fresh)
    await models.MetricRollup.create({
      scope: 'device',
      scope_id: device.id,
      metric: 'rtt_ms',
      resolution: '1m',
      bucket_start: daysBefore(40),
      avg: 2.0,
      min: 1.5,
      max: 2.5,
      sum: 20.0,
      count: 10,
    });
    const freshRollup = await models.MetricRollup.create({
      scope: 'device',
      scope_id: device.id,
      metric: 'rtt_ms',
      resolution: '1m',
      bucket_start: daysBefore(2),
      avg: 2.1,
      min: 1.6,
      max: 2.6,
      sum: 21.0,
      count: 10,
    });

    // Aged EventLogs (> 90 days) for cold archive + 1 fresh EventLog
    const agedEventDay = daysBefore(120);
    for (let i = 0; i < 3; i += 1) {
      await models.EventLog.create({
        device_id: device.id,
        source_type: 'syslog',
        severity: 'warning',
        event_class: 'system',
        message: `aged-event-${i}`,
        occurred_at: new Date(agedEventDay.getTime() + i * 1000),
        ingested_at: new Date(agedEventDay.getTime() + i * 1000),
        dedup_hash: crypto.randomBytes(16),
        data_source: 'syslog',
      });
    }
    const freshEvent = await models.EventLog.create({
      device_id: device.id,
      source_type: 'syslog',
      severity: 'info',
      event_class: 'system',
      message: 'fresh-event',
      occurred_at: daysBefore(1),
      ingested_at: daysBefore(1),
      dedup_hash: crypto.randomBytes(16),
      data_source: 'syslog',
    });

    // Aged resolved alert (> 365 days) + AlertEvent vs open alert
    const agedAlert = await models.Alert.create({
      device_id: device.id,
      severity: 'warning',
      priority: 'P2',
      status: 'resolved',
      title: 'Old resolved alert',
      message: 'resolved over a year ago',
      dedup_key: `ret-old-${Date.now()}`,
      active_key: null,
      triggered_at: daysBefore(400),
      last_seen_at: daysBefore(399),
      resolved_at: daysBefore(390),
    });
    await models.AlertEvent.create({
      alert_id: agedAlert.id,
      event_type: 'resolved',
      detail: { note: 'old' },
      created_at: daysBefore(390),
    });
    const openAlert = await models.Alert.create({
      device_id: device.id,
      severity: 'critical',
      priority: 'P1',
      status: 'open',
      title: 'Still open alert',
      message: 'must never be deleted',
      dedup_key: `ret-open-${Date.now()}`,
      active_key: `ret-open-${Date.now()}`,
      triggered_at: daysBefore(400),
      last_seen_at: daysBefore(1),
    });

    // Expired RefreshToken (> 7d) + Published OutboxEvent (> 7d)
    await models.RefreshToken.create({
      user_id: user.id,
      family_id: crypto.randomUUID(),
      token_hash: crypto.randomBytes(32).toString('hex'),
      created_at: daysBefore(20),
      last_used_at: daysBefore(20),
      expires_at: daysBefore(10),
    });
    await models.OutboxEvent.create({
      aggregate_type: 'ret_test',
      aggregate_id: '1',
      event_type: 'alert.resolved',
      payload: { ok: true },
      status: 'published',
      available_at: daysBefore(12),
      published_at: daysBefore(10),
    });

    // Mock local S3-compatible HTTP receiver proving optional S3 SigV4 upload adapter (OQ-17)
    const s3Uploads = [];
    const mockS3 = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        s3Uploads.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization || '',
          bytes: Buffer.concat(chunks).length,
        });
        res.statusCode = 200;
        res.end();
      });
    });
    await new Promise((resolve) => mockS3.listen(0, '127.0.0.1', resolve));
    const s3Port = /** @type {import('net').AddressInfo} */ (mockS3.address()).port;

    const prevNoProxy = process.env.NO_PROXY;
    process.env.NO_PROXY = '127.0.0.1,localhost';
    let result;
    try {
      result = await runRetentionCycle({
        sequelize,
        models,
        env: liveEnv,
        archiveDir: tmpArchiveDir,
        now,
        chunkSize: 2,
        s3Config: {
          endpoint: `http://127.0.0.1:${s3Port}`,
          bucket: 'noc-archives',
          region: 'us-east-1',
          accessKeyId: 'test-ak',
          secretAccessKey: 'test-sk',
        },
      });
    } finally {
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
      await new Promise((resolve) => mockS3.close(resolve));
    }

    expect(result.skipped).toBe(false);
    expect(result.deleted.MonitoringChecks.deleted).toBeGreaterThanOrEqual(5);
    expect(result.deleted.MonitoringChecks.chunks).toBeGreaterThanOrEqual(3);
    expect(result.deleted.DeviceMetrics.deleted).toBeGreaterThanOrEqual(1);
    expect(result.deleted.InterfaceMetrics.deleted).toBeGreaterThanOrEqual(1);
    expect(result.deleted.TrafficFlows.deleted).toBeGreaterThanOrEqual(1);
    expect(result.deleted['MetricRollups:1m'].deleted).toBeGreaterThanOrEqual(1);
    expect(result.deleted.EventLogs.deleted).toBeGreaterThanOrEqual(3);
    expect(result.deleted.Alerts.deleted).toBeGreaterThanOrEqual(1);
    expect(result.deleted.AlertEvents.deleted).toBeGreaterThanOrEqual(1);
    expect(result.deleted.RefreshTokens.deleted).toBeGreaterThanOrEqual(1);
    expect(result.deleted.OutboxEvents.deleted).toBeGreaterThanOrEqual(1);

    // Fresh & open rows preserved intact
    expect(await models.MonitoringCheck.findByPk(freshCheck.id)).not.toBeNull();
    expect(await models.DeviceMetric.findByPk(freshDm.id)).not.toBeNull();
    expect(await models.InterfaceMetric.findByPk(freshIm.id)).not.toBeNull();
    expect(await models.TrafficFlow.findByPk(freshFlow.id)).not.toBeNull();
    expect(await models.MetricRollup.findByPk(freshRollup.id)).not.toBeNull();
    expect(await models.EventLog.findByPk(freshEvent.id)).not.toBeNull();
    expect(await models.Alert.findByPk(openAlert.id)).not.toBeNull();
    expect(await models.Alert.findByPk(agedAlert.id)).toBeNull();

    // Archive files exist, decompress validly as NDJSON, and uploaded via SigV4 PUT
    const eventArch = result.archived.find((a) => a.table === 'EventLogs');
    expect(eventArch).toBeTruthy();
    expect(eventArch.s3Uploaded).toBe(true);
    expect(fs.existsSync(eventArch.filePath)).toBe(true);
    const lines = zlib.gunzipSync(fs.readFileSync(eventArch.filePath)).toString('utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed.some((r) => r.message === 'aged-event-0')).toBe(true);
    expect(s3Uploads.length).toBeGreaterThanOrEqual(1);
    expect(s3Uploads[0].method).toBe('PUT');
    expect(s3Uploads[0].auth).toContain('AWS4-HMAC-SHA256');

    // Storage allocation includes real DB bytes + real archive volume bytes
    const storage = await computeStorageAllocation({
      sequelize,
      models,
      env: liveEnv,
      quotaBytes: 2 * 1024 ** 4,
      archiveDir: tmpArchiveDir,
    });
    expect(storage.db_bytes).toBeGreaterThan(0);
    expect(storage.archive_bytes).toBeGreaterThan(0);
    expect(storage.used_bytes).toBe(storage.db_bytes + storage.archive_bytes);
    expect(storage.headroom_bytes).toBe(storage.quota_bytes - storage.used_bytes);
  });

  test('T-209 prunes backups keeping 14 daily + 8 weekly snapshots and preserving pre-restore dumps', () => {
    const bDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-bak-prune-'));
    try {
      for (let d = 1; d <= 18; d += 1) {
        const name = `noc_live-202611${String(d).padStart(2, '0')}T020000Z.sql.gz`;
        fs.writeFileSync(path.join(bDir, name), 'gz');
        fs.writeFileSync(path.join(bDir, `${name}.sha256`), 'sha');
      }
      for (let w = 1; w <= 10; w += 1) {
        const name = `noc_live-202610${String(w).padStart(2, '0')}T020000Z-weekly.sql.gz`;
        fs.writeFileSync(path.join(bDir, name), 'gz');
      }
      fs.writeFileSync(path.join(bDir, 'noc_live-20261201T000000Z-pre-restore.sql.gz'), 'gz');

      const res = pruneBackupFiles(bDir, { dailyKeep: 14, weeklyKeep: 8 });
      expect(res.keptDaily).toBe(14);
      expect(res.keptWeekly).toBe(8);
      expect(res.removed).toHaveLength(6); // 4 old daily + 2 old weekly
      expect(fs.existsSync(path.join(bDir, 'noc_live-20261201T000000Z-pre-restore.sql.gz'))).toBe(true);
    } finally {
      fs.rmSync(bDir, { recursive: true, force: true });
    }
  });
});
