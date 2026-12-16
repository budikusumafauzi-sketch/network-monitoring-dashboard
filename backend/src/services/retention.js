'use strict';
// @ts-check

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { QueryTypes } = require('sequelize');

const ALLOWED_TABLES = new Set([
  'MonitoringChecks',
  'DeviceMetrics',
  'InterfaceMetrics',
  'TrafficFlows',
  'MetricRollups',
  'EventLogs',
  'Alerts',
  'AlertEvents',
  'RefreshTokens',
  'OutboxEvents',
  'AuditLogs',
]);

const ROLLUP_RETENTION_DAYS = Object.freeze({
  '1m': 30,
  '5m': 180,
  '1h': 730,
  '1d': 1825,
});

function toMysqlUtc(d) {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

function daysAgo(now, days) {
  return new Date(now.getTime() - Number(days) * 86400 * 1000);
}

/**
 * Chunked `DELETE ... LIMIT N` avoiding long InnoDB locks and undo bloat (SCHEMA §12, R-DATA-15).
 * @param {{
 *   sequelize: import('sequelize').Sequelize,
 *   table: string,
 *   whereSql: string,
 *   replacements?: any[],
 *   chunkSize?: number,
 *   maxChunks?: number,
 * }} opts
 * @returns {Promise<{ deleted: number, chunks: number }>}
 */
async function deleteInChunks({ sequelize, table, whereSql, replacements = [], chunkSize = 5000, maxChunks = 200 }) {
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`Refusing chunked delete on non-whitelisted table "${table}"`);
  }
  const limit = Math.max(1, Math.min(50000, Math.floor(Number(chunkSize) || 5000)));
  let totalDeleted = 0;
  let chunks = 0;

  while (chunks < maxChunks) {
    const [result] = await sequelize.query(
      `DELETE FROM \`${table}\` WHERE ${whereSql} LIMIT ${limit}`,
      { replacements }
    );
    const affected = Number(/** @type {any} */ (result)?.affectedRows ?? 0);
    totalDeleted += affected;
    chunks += 1;
    if (affected < limit) break;
  }

  return { deleted: totalDeleted, chunks };
}

/**
 * Minimal AWS Signature V4 PUT uploader for S3-compatible cold archive storage (OQ-17, ADR-14).
 * Uses Node built-in `crypto` + `fetch` (zero external dependencies).
 * @param {{
 *   endpoint: string,
 *   bucket: string,
 *   region?: string,
 *   accessKeyId: string,
 *   secretAccessKey: string,
 *   objectKey: string,
 *   body: Buffer,
 * }} opts
 */
async function uploadArchiveToS3({ endpoint, bucket, region = 'us-east-1', accessKeyId, secretAccessKey, objectKey, body }) {
  const base = endpoint.replace(/\/+$/, '');
  const cleanKey = objectKey.replace(/^\/+/, '');
  const targetUrl = new URL(`${base}/${encodeURIComponent(bucket)}/${cleanKey.split('/').map(encodeURIComponent).join('/')}`);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = crypto.createHash('sha256').update(body).digest('hex');

  const canonicalHeaders =
    `content-type:application/gzip\n` +
    `host:${targetUrl.host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [
    'PUT',
    targetUrl.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(targetUrl.toString(), {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/gzip',
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authHeader,
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`S3 archive upload failed with HTTP ${res.status}`);
  }
  return { uploaded: true, url: targetUrl.toString(), status: res.status };
}

/**
 * Read optional S3-compatible archive adapter settings from env (OQ-17).
 * Returns `null` when unconfigured (local NDJSON.gz archive only).
 * @param {Record<string, any>} [envObj]
 */
function readS3Config(envObj = process.env) {
  const endpoint = envObj.ARCHIVE_S3_ENDPOINT;
  const bucket = envObj.ARCHIVE_S3_BUCKET;
  const accessKeyId = envObj.ARCHIVE_S3_ACCESS_KEY_ID;
  const secretAccessKey = envObj.ARCHIVE_S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  return {
    endpoint: String(endpoint),
    bucket: String(bucket),
    region: String(envObj.ARCHIVE_S3_REGION || 'us-east-1'),
    accessKeyId: String(accessKeyId),
    secretAccessKey: String(secretAccessKey),
  };
}

/**
 * Export rows for a single UTC day to an atomic verified `.ndjson.gz` file (+ optional S3 upload)
 * BEFORE the caller deletes rows from MySQL (SCHEMA §12, ADR-14).
 * @param {{
 *   sequelize: import('sequelize').Sequelize,
 *   table: 'EventLogs' | 'Alerts',
 *   whereSql: string,
 *   replacements: any[],
 *   dayStr: string,
 *   archiveDir: string,
 *   prefix: string,
 *   s3Config?: ReturnType<typeof readS3Config>,
 * }} opts
 */
async function archiveRowsToNdjsonGz({ sequelize, table, whereSql, replacements, dayStr, archiveDir, prefix, s3Config }) {
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`Refusing archive on non-whitelisted table "${table}"`);
  }
  fs.mkdirSync(archiveDir, { recursive: true });

  const lines = [];
  let lastId = 0;
  const pageSize = 5000;
  for (let page = 0; page < 1000; page += 1) {
    const rows = /** @type {any[]} */ (
      await sequelize.query(
        `SELECT * FROM \`${table}\` WHERE ${whereSql} AND id > ? ORDER BY id ASC LIMIT ${pageSize}`,
        { replacements: [...replacements, lastId], type: QueryTypes.SELECT }
      )
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      lines.push(JSON.stringify(row));
      lastId = Number(row.id) || lastId + 1;
    }
    if (rows.length < pageSize) break;
  }

  if (lines.length === 0) {
    return { archived: 0, filePath: null, bytes: 0, s3Uploaded: false };
  }

  const baseName = `${prefix}-${dayStr}.ndjson.gz`;
  let finalPath = path.join(archiveDir, baseName);
  if (fs.existsSync(finalPath)) {
    finalPath = path.join(archiveDir, `${prefix}-${dayStr}-${Date.now()}.ndjson.gz`);
  }
  const tmpPath = `${finalPath}.tmp`;

  const rawBuf = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
  const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
  fs.writeFileSync(tmpPath, gzBuf);

  // Verify compressed archive decompresses cleanly with exact line count before atomic rename & delete
  const verified = zlib.gunzipSync(fs.readFileSync(tmpPath)).toString('utf8');
  const verifiedLines = verified.trimEnd().split('\n');
  if (verifiedLines.length !== lines.length) {
    fs.rmSync(tmpPath, { force: true });
    throw new Error(`Archive verification mismatch: expected ${lines.length} lines, got ${verifiedLines.length}`);
  }
  fs.renameSync(tmpPath, finalPath);

  let s3Uploaded = false;
  if (s3Config) {
    await uploadArchiveToS3({
      ...s3Config,
      objectKey: `${prefix}/${path.basename(finalPath)}`,
      body: gzBuf,
    });
    s3Uploaded = true;
  }

  return {
    archived: lines.length,
    filePath: finalPath,
    bytes: gzBuf.length,
    s3Uploaded,
  };
}

/**
 * Recursively measure total bytes stored in the local cold archive directory.
 * @param {string} archiveDir
 * @returns {number}
 */
function getArchiveDirBytes(archiveDir) {
  if (!archiveDir || !fs.existsSync(archiveDir)) return 0;
  let total = 0;
  const stack = [archiveDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_err) {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && !ent.name.endsWith('.tmp')) {
        try {
          total += fs.statSync(full).size;
        } catch (_err) {
          // ignore racing delete
        }
      }
    }
  }
  return total;
}

/**
 * Compute real storage allocation (`information_schema.TABLES` + local archive directory bytes)
 * against `storage.quota_bytes` (SCHEMA §12, ST-11). Honors DEMO display override only in `demo` mode.
 * @param {{ sequelize: import('sequelize').Sequelize, models: any, env: any, quotaBytes: number, archiveDir?: string }} opts
 */
async function computeStorageAllocation({ sequelize, models, env, quotaBytes, archiveDir }) {
  const dir = archiveDir || process.env.ARCHIVE_DIR || path.resolve(__dirname, '..', '..', 'archive');
  let dbBytes = 0;
  let archiveBytes = 0;
  let usedBytes = 0;

  try {
    if (env.DATA_MODE === 'demo' && models?.SystemSetting) {
      const demoOverride = await models.SystemSetting.findByPk('storage.demo_used_bytes', { raw: true });
      if (demoOverride && Number(demoOverride.value) > 0) {
        usedBytes = Number(demoOverride.value);
      }
    }
    const [dbSizeRows] = await sequelize.query(
      'SELECT COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS used_bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );
    dbBytes = Number(/** @type {any[]} */ (dbSizeRows)?.[0]?.used_bytes || 0);
    archiveBytes = getArchiveDirBytes(dir);
    if (usedBytes === 0) {
      usedBytes = dbBytes + archiveBytes;
    }
  } catch (_err) {
    usedBytes = dbBytes + archiveBytes;
  }

  const pct = quotaBytes > 0 ? Number(Math.min(100, (usedBytes / quotaBytes) * 100).toFixed(1)) : 0;
  const headroomBytes = Math.max(0, quotaBytes - usedBytes);
  return {
    db_bytes: dbBytes,
    archive_bytes: archiveBytes,
    used_bytes: usedBytes,
    quota_bytes: quotaBytes,
    pct,
    headroom_bytes: headroomBytes,
  };
}

/**
 * Read active retention policy from `SystemSettings` with env/SCHEMA §9 fallbacks.
 * @param {any} models
 * @param {any} env
 */
async function readRetentionSettings(models, env) {
  const keys = [
    'retention.raw_days',
    'retention.flows_days',
    'retention.hot_days',
    'retention.cold_archive_enabled',
  ];
  const map = new Map();
  if (models?.SystemSetting) {
    const rows = await models.SystemSetting.findAll({
      where: { setting_key: keys },
      raw: true,
    });
    for (const r of rows) map.set(r.setting_key, r.value);
  }
  return {
    rawDays: Math.max(1, Number(map.get('retention.raw_days') ?? env?.RETENTION_RAW_DAYS ?? 7)),
    flowsDays: Math.max(1, Number(map.get('retention.flows_days') ?? env?.RETENTION_FLOWS_DAYS ?? 7)),
    hotDays: Math.max(7, Number(map.get('retention.hot_days') ?? env?.RETENTION_HOT_DAYS ?? 90)),
    coldArchiveEnabled:
      map.has('retention.cold_archive_enabled') ? Boolean(map.get('retention.cold_archive_enabled')) : true,
  };
}

/**
 * Execute full off-peak retention & cold-archive maintenance cycle (SCHEMA §12, R-DATA-15, ADR-14).
 * Archives aged `EventLogs` and resolved `Alerts` per UTC day to verified `.ndjson.gz` BEFORE deleting.
 * @param {{
 *   sequelize: import('sequelize').Sequelize,
 *   models: any,
 *   env: any,
 *   archiveDir?: string,
 *   now?: Date,
 *   chunkSize?: number,
 *   allowInDemo?: boolean,
 *   s3Config?: ReturnType<typeof readS3Config>,
 *   log?: any,
 * }} opts
 */
async function runRetentionCycle(opts) {
  const { sequelize, models, env, log } = opts;
  const started = Date.now();
  if (env.DATA_MODE === 'demo' && !opts.allowInDemo) {
    return { skipped: true, reason: 'demo_mode_protected' };
  }

  const now = opts.now || new Date();
  const chunkSize = opts.chunkSize || 5000;
  const archiveDir = opts.archiveDir || process.env.ARCHIVE_DIR || path.resolve(__dirname, '..', '..', 'archive');
  const s3Config = opts.s3Config !== undefined ? opts.s3Config : readS3Config(process.env);
  const policy = await readRetentionSettings(models, env);

  const rawCutoff = daysAgo(now, policy.rawDays);
  const flowsCutoff = daysAgo(now, policy.flowsDays);
  const hotCutoff = daysAgo(now, policy.hotDays);
  const alertsCutoff = daysAgo(now, 365);
  const tokensCutoff = daysAgo(now, 7);
  const outboxCutoff = daysAgo(now, 7);

  /** @type {Record<string, { deleted: number, chunks: number }>} */
  const deleted = {};
  /** @type {Array<{ table: string, day: string, archived: number, filePath: string | null, bytes: number, s3Uploaded: boolean }>} */
  const archivedFiles = [];

  // 1. Raw telemetry tables (`retention.raw_days`)
  for (const tbl of ['MonitoringChecks', 'DeviceMetrics', 'InterfaceMetrics']) {
    deleted[tbl] = await deleteInChunks({
      sequelize,
      table: tbl,
      whereSql: 'collected_at < ?',
      replacements: [toMysqlUtc(rawCutoff)],
      chunkSize,
    });
  }

  // 2. TrafficFlows (`retention.flows_days`)
  deleted.TrafficFlows = await deleteInChunks({
    sequelize,
    table: 'TrafficFlows',
    whereSql: 'received_at < ?',
    replacements: [toMysqlUtc(flowsCutoff)],
    chunkSize,
  });

  // 3. Tiered MetricRollups (1m: 30d, 5m: 180d, 1h: 2y, 1d: 5y)
  for (const [res, days] of Object.entries(ROLLUP_RETENTION_DAYS)) {
    deleted[`MetricRollups:${res}`] = await deleteInChunks({
      sequelize,
      table: 'MetricRollups',
      whereSql: 'resolution = ? AND bucket_start < ?',
      replacements: [res, toMysqlUtc(daysAgo(now, days))],
      chunkSize,
    });
  }

  // 4. EventLogs (`retention.hot_days`) — archive per UTC day BEFORE deleting
  const eventDays = /** @type {Array<{ day_str: string }>} */ (
    await sequelize.query(
      `SELECT DISTINCT DATE_FORMAT(occurred_at, '%Y-%m-%d') AS day_str
       FROM EventLogs
       WHERE occurred_at < ?
       ORDER BY day_str ASC
       LIMIT 365`,
      { replacements: [toMysqlUtc(hotCutoff)], type: QueryTypes.SELECT }
    )
  );
  let eventsDeleted = 0;
  let eventsChunks = 0;
  for (const { day_str: dayStr } of eventDays) {
    const dayStart = `${dayStr} 00:00:00.000`;
    const nextDay = new Date(`${dayStr}T00:00:00.000Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const upperBound = nextDay.getTime() < hotCutoff.getTime() ? toMysqlUtc(nextDay) : toMysqlUtc(hotCutoff);

    if (policy.coldArchiveEnabled) {
      const arch = await archiveRowsToNdjsonGz({
        sequelize,
        table: 'EventLogs',
        whereSql: 'occurred_at >= ? AND occurred_at < ?',
        replacements: [dayStart, upperBound],
        dayStr,
        archiveDir,
        prefix: 'events',
        s3Config,
      });
      if (arch.archived > 0) {
        archivedFiles.push({ table: 'EventLogs', day: dayStr, ...arch });
      }
    }
    const del = await deleteInChunks({
      sequelize,
      table: 'EventLogs',
      whereSql: 'occurred_at >= ? AND occurred_at < ?',
      replacements: [dayStart, upperBound],
      chunkSize,
    });
    eventsDeleted += del.deleted;
    eventsChunks += del.chunks;
  }
  deleted.EventLogs = { deleted: eventsDeleted, chunks: eventsChunks };

  // 5. Resolved Alerts & AlertEvents older than 365 days — archive BEFORE deleting
  const alertDays = /** @type {Array<{ day_str: string }>} */ (
    await sequelize.query(
      `SELECT DISTINCT DATE_FORMAT(resolved_at, '%Y-%m-%d') AS day_str
       FROM Alerts
       WHERE status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?
       ORDER BY day_str ASC
       LIMIT 365`,
      { replacements: [toMysqlUtc(alertsCutoff)], type: QueryTypes.SELECT }
    )
  );
  let alertsDeleted = 0;
  let alertsChunks = 0;
  let alertEventsDeleted = 0;
  let alertEventsChunks = 0;
  for (const { day_str: dayStr } of alertDays) {
    const dayStart = `${dayStr} 00:00:00.000`;
    const nextDay = new Date(`${dayStr}T00:00:00.000Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    const upperBound = nextDay.getTime() < alertsCutoff.getTime() ? toMysqlUtc(nextDay) : toMysqlUtc(alertsCutoff);

    if (policy.coldArchiveEnabled) {
      const arch = await archiveRowsToNdjsonGz({
        sequelize,
        table: 'Alerts',
        whereSql: "status = 'resolved' AND resolved_at >= ? AND resolved_at < ?",
        replacements: [dayStart, upperBound],
        dayStr,
        archiveDir,
        prefix: 'alerts',
        s3Config,
      });
      if (arch.archived > 0) {
        archivedFiles.push({ table: 'Alerts', day: dayStr, ...arch });
      }
    }
    // Unlink any EventLogs referencing aged resolved alerts first, then delete AlertEvents & Alerts
    await sequelize.query(
      `UPDATE EventLogs SET alert_id = NULL
       WHERE alert_id IN (
         SELECT id FROM Alerts WHERE status = 'resolved' AND resolved_at >= ? AND resolved_at < ?
       )`,
      { replacements: [dayStart, upperBound] }
    );
    const aeDel = await deleteInChunks({
      sequelize,
      table: 'AlertEvents',
      whereSql: `alert_id IN (SELECT id FROM Alerts WHERE status = 'resolved' AND resolved_at >= ? AND resolved_at < ?)`,
      replacements: [dayStart, upperBound],
      chunkSize,
    });
    alertEventsDeleted += aeDel.deleted;
    alertEventsChunks += aeDel.chunks;

    const aDel = await deleteInChunks({
      sequelize,
      table: 'Alerts',
      whereSql: "status = 'resolved' AND resolved_at >= ? AND resolved_at < ?",
      replacements: [dayStart, upperBound],
      chunkSize,
    });
    alertsDeleted += aDel.deleted;
    alertsChunks += aDel.chunks;
  }
  deleted.AlertEvents = { deleted: alertEventsDeleted, chunks: alertEventsChunks };
  deleted.Alerts = { deleted: alertsDeleted, chunks: alertsChunks };

  // 6. Expired RefreshTokens (+7d) and published OutboxEvents (+7d)
  deleted.RefreshTokens = await deleteInChunks({
    sequelize,
    table: 'RefreshTokens',
    whereSql: 'expires_at < ?',
    replacements: [toMysqlUtc(tokensCutoff)],
    chunkSize,
  });
  deleted.OutboxEvents = await deleteInChunks({
    sequelize,
    table: 'OutboxEvents',
    whereSql: "status = 'published' AND published_at IS NOT NULL AND published_at < ?",
    replacements: [toMysqlUtc(outboxCutoff)],
    chunkSize,
  });

  const summary = {
    skipped: false,
    policy,
    cutoffs: {
      raw: rawCutoff.toISOString(),
      flows: flowsCutoff.toISOString(),
      hot: hotCutoff.toISOString(),
      alerts: alertsCutoff.toISOString(),
    },
    deleted,
    archived: archivedFiles,
    duration_ms: Date.now() - started,
  };

  if (log) {
    log.info(
      { duration_ms: summary.duration_ms, archived_files: archivedFiles.length, deleted },
      'Completed retention & cold archive maintenance cycle'
    );
  }
  return summary;
}

/**
 * Enforce 14 daily + 8 weekly backup retention policy on `.sql.gz` files (SCHEMA §15, R-DB-12, T-209).
 * Removes expired backup files along with their `.sha256` sidecars.
 * @param {string} backupDir
 * @param {{ dailyKeep?: number, weeklyKeep?: number }} [opts]
 */
function pruneBackupFiles(backupDir, { dailyKeep = 14, weeklyKeep = 8 } = {}) {
  if (!backupDir || !fs.existsSync(backupDir)) {
    return { keptDaily: 0, keptWeekly: 0, removed: [] };
  }
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith('.sql.gz') && !f.includes('-pre-restore'))
    .sort()
    .reverse(); // newest timestamp lexicographically first

  const weekly = files.filter((f) => f.includes('-weekly'));
  const daily = files.filter((f) => !f.includes('-weekly'));

  const toRemove = [...daily.slice(Math.max(0, dailyKeep)), ...weekly.slice(Math.max(0, weeklyKeep))];
  for (const name of toRemove) {
    fs.rmSync(path.join(backupDir, name), { force: true });
    fs.rmSync(path.join(backupDir, `${name}.sha256`), { force: true });
  }
  return {
    keptDaily: Math.min(daily.length, dailyKeep),
    keptWeekly: Math.min(weekly.length, weeklyKeep),
    removed: toRemove,
  };
}

/**
 * Scheduled daily database backup runner for the `maintenance` BullMQ queue (T-209, R-DB-12).
 * Invokes `scripts/backup.sh` when `BACKUP_USER`/`BACKUP_PASSWORD` are configured; prunes 14 daily / 8 weekly.
 * @param {{ env: any, backupDir?: string, log?: any }} opts
 */
async function runBackupMaintenance({ env, backupDir, log }) {
  const dir = backupDir || process.env.BACKUP_DIR || path.resolve(__dirname, '..', '..', '..', 'backups');
  const backupUser = process.env.BACKUP_USER;
  const backupPassword = process.env.BACKUP_PASSWORD;
  if (!backupUser || !backupPassword) {
    if (log) log.info({ backupDir: dir }, 'Scheduled backup skipped: BACKUP_USER/BACKUP_PASSWORD not configured');
    return { skipped: true, reason: 'backup_credentials_not_configured' };
  }
  const scriptPath = path.resolve(__dirname, '..', '..', '..', 'scripts', 'backup.sh');
  const dbName = env.DATA_MODE === 'demo' ? env.DB_NAME_DEMO : env.DB_NAME;
  const started = Date.now();
  await new Promise((resolve, reject) => {
    execFile(
      'bash',
      [scriptPath],
      {
        env: {
          ...process.env,
          DB_HOST: env.DB_HOST,
          DB_PORT: String(env.DB_PORT),
          DB_NAME: dbName,
          BACKUP_USER: backupUser,
          BACKUP_PASSWORD: backupPassword,
          BACKUP_DIR: dir,
          BACKUP_RETENTION_DAILY: '14',
          BACKUP_RETENTION_WEEKLY: '8',
        },
        timeout: 300000,
      },
      (err) => (err ? reject(err) : resolve(undefined))
    );
  });
  const pruned = pruneBackupFiles(dir, { dailyKeep: 14, weeklyKeep: 8 });
  const durationMs = Date.now() - started;
  if (log) log.info({ dbName, durationMs, pruned }, 'Scheduled database backup completed');
  return { skipped: false, dbName, duration_ms: durationMs, pruned };
}

module.exports = {
  ROLLUP_RETENTION_DAYS,
  deleteInChunks,
  readS3Config,
  uploadArchiveToS3,
  archiveRowsToNdjsonGz,
  getArchiveDirBytes,
  computeStorageAllocation,
  readRetentionSettings,
  runRetentionCycle,
  pruneBackupFiles,
  runBackupMaintenance,
};
