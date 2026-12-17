'use strict';

const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const request = require('supertest');
const { getEnv } = require('../../src/config/env');
const { getSequelize } = require('../../src/config/database');
const { getRedis, createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const { createQueueRegistry } = require('../../src/queue/queues');
const { createApp } = require('../../app');
const {
  startMetricsServer,
  recordPollResult,
  recordIngest,
  recordUdpBufferStatus,
  setWsConnections,
  inspectTlsCertExpiry,
} = require('../../src/platform/metrics');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function httpGetText(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          contentType: String(res.headers['content-type'] || ''),
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('T-202 Observability stack, Prometheus catalog, and /metrics isolation', () => {
  const env = getEnv();
  const sequelize = getSequelize(env);
  const models = getModels(sequelize);
  const redis = getRedis(env);
  let bullConn;
  let queues;
  let metricsServer;
  let certPath;
  let tempCertDir = null;

  beforeAll(async () => {
    const repoDevCert = path.join(REPO_ROOT, 'infra', 'nginx', 'certs', 'server.crt');
    if (fs.existsSync(repoDevCert) && process.env.NOC_TEST_EPHEMERAL_CERT !== '1') {
      certPath = repoDevCert;
    } else {
      // Clean CI clones intentionally omit git-ignored dev certs; mint a disposable X.509 cert in os.tmpdir()
      tempCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-obs-cert-'));
      certPath = path.join(tempCertDir, 'server.crt');
      const keyPath = path.join(tempCertDir, 'server.key');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '365',
          '-nodes',
          '-subj',
          '/CN=localhost',
        ],
        { stdio: 'pipe' }
      );
    }

    bullConn = createRedisClient(env, { forBullMq: true, role: 'obs-test-bullmq' });
    queues = createQueueRegistry({ env, connection: bullConn });
    metricsServer = await startMetricsServer({
      port: 0,
      host: '127.0.0.1',
      processName: 'api',
      sequelize,
      queues,
      models,
      tlsCertPath: certPath,
      getWsConnections: () => 3,
    });
  });

  afterAll(async () => {
    if (metricsServer) await metricsServer.close();
    if (queues) await queues.closeAll();
    if (bullConn) await safeCloseRedis(bullConn);
    if (tempCertDir) fs.rmSync(tempCertDir, { recursive: true, force: true });
  });

  test('exposes every mandatory ARCH §11 metric on internal /metrics with bounded labels and keeps public API isolated', async () => {
    const app = createApp({ env, models, redis, queues });

    // Public API must never serve /metrics (R-OBS-03)
    const pubMetrics = await request(app).get('/metrics');
    expect(pubMetrics.status).toBe(404);

    // Hit matched and unmatched routes to prove route-template cardinality bounding
    const metaRes = await request(app).get('/api/meta');
    expect(metaRes.status).toBe(200);
    await request(app).get('/api/v1/does-not-exist-unique-id-987654');

    recordPollResult('icmp', 0.042, true);
    recordPollResult('snmp', 0.31, false);
    recordIngest('syslog', 'ok', 12);
    recordIngest('netflow', 'dropped', 2);
    recordUdpBufferStatus('syslog', 4 * 1024 * 1024, 212992);
    recordUdpBufferStatus('netflow', 4 * 1024 * 1024, 4 * 1024 * 1024);
    setWsConnections(4);

    const unknownPath = await httpGetText(metricsServer.port, '/other');
    expect(unknownPath.status).toBe(404);

    const scrape = await httpGetText(metricsServer.port, '/metrics');
    expect(scrape.status).toBe(200);
    expect(scrape.contentType).toContain('text/plain');

    const body = scrape.body;
    const mandatoryMetrics = [
      'noc_http_request_duration_seconds',
      'noc_db_pool_size',
      'noc_db_pool_in_use',
      'noc_db_pool_waiting',
      'noc_queue_jobs',
      'noc_poll_duration_seconds',
      'noc_poll_failures_total',
      'noc_ingest_messages_total',
      'noc_udp_recv_buffer_bytes',
      'noc_udp_recv_buffer_shortfall',
      'noc_collector_up',
      'noc_ws_connections',
      'noc_tls_cert_expiry_seconds',
      'noc_rate_limit_redis_degraded_total',
      'nodejs_eventloop_lag_seconds',
      'process_resident_memory_bytes',
    ];
    for (const metricName of mandatoryMetrics) {
      expect(body).toContain(metricName);
    }

    // Bounded route labels: template present, raw dynamic segment absent
    expect(body).toContain('route="/api/meta"');
    expect(body).toContain('route="unmatched"');
    expect(body).not.toContain('does-not-exist-unique-id-987654');

    // T-fix-18: UDP receive buffer requested vs granted gauges & shortfall alert indicator
    expect(body).toContain('noc_udp_recv_buffer_bytes{source="syslog",kind="requested"} 4194304');
    expect(body).toContain('noc_udp_recv_buffer_bytes{source="syslog",kind="granted"} 212992');
    expect(body).toContain('noc_udp_recv_buffer_shortfall{source="syslog"} 1');
    expect(body).toContain('noc_udp_recv_buffer_shortfall{source="netflow"} 0');

    // Cert expiry helper returns realistic positive seconds for dev/ephemeral cert
    const certInfo = inspectTlsCertExpiry(certPath);
    expect(certInfo.ok).toBe(true);
    expect(certInfo.secondsRemaining).toBeGreaterThan(86400);
  });

  test('provisions valid observability-as-code configs covering all ARCH §11 scrape targets, alerts, and Grafana dashboards', () => {
    const promYml = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'prometheus', 'prometheus.yml'), 'utf8');
    for (const target of ['api:9101', 'worker:9102', 'collector:9103', 'node-exporter:9100', 'mysqld-exporter:9104', 'redis-exporter:9121', 'cadvisor:8080']) {
      expect(promYml).toContain(target);
    }

    const rulesYml = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'prometheus', 'rules.yml'), 'utf8');
    const requiredAlerts = [
      'NocEventLoopLagHigh',
      'NocDbPoolSaturationHigh',
      'NocQueueBacklogHigh',
      'NocQueueFailedGrowth',
      'NocCollectorDown',
      'NocDiskUsageHigh',
      'NocDiskWriteLatencyHigh',
      'NocContainerOomKill',
      'NocApi5xxRatioHigh',
      'NocMysqlConnectionsHigh',
      'NocTlsCertExpirySoon',
      'NocHttpTrafficAnomalySpike',
      'NocRateLimitRedisDegraded',
      'NocUdpRecvBufferShortfall',
      'NocUdpIngestDropsHigh',
    ];
    for (const alertName of requiredAlerts) {
      expect(rulesYml).toContain(`alert: ${alertName}`);
    }

    const lokiYml = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'loki', 'loki.yml'), 'utf8');
    expect(lokiYml).toContain('retention_period: 720h');

    const tempoYml = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'tempo', 'tempo.yml'), 'utf8');
    expect(tempoYml).toContain('0.0.0.0:4318');

    const alloyCfg = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'alloy', 'config.alloy'), 'utf8');
    expect(alloyCfg).toContain('http://loki:3100/loki/api/v1/push');
    expect(alloyCfg).toContain('trace_id');

    const dsYml = fs.readFileSync(
      path.join(REPO_ROOT, 'infra', 'grafana', 'provisioning', 'datasources', 'datasources.yml'),
      'utf8'
    );
    expect(dsYml).toContain('uid: noc-prometheus');
    expect(dsYml).toContain('uid: noc-loki');
    expect(dsYml).toContain('uid: noc-tempo');

    const dbYml = fs.readFileSync(
      path.join(REPO_ROOT, 'infra', 'grafana', 'provisioning', 'dashboards', 'dashboards.yml'),
      'utf8'
    );
    expect(dbYml).toContain('/var/lib/grafana/dashboards');

    const overviewDash = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'infra', 'grafana', 'dashboards', 'noc-overview.json'), 'utf8')
    );
    expect(overviewDash.uid).toBe('noc-platform-overview');
    expect(overviewDash.panels.length).toBeGreaterThanOrEqual(6);

    const infraDash = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'infra', 'grafana', 'dashboards', 'noc-infrastructure.json'), 'utf8')
    );
    expect(infraDash.uid).toBe('noc-platform-infrastructure');
    expect(infraDash.panels.length).toBeGreaterThanOrEqual(5);

    // Nginx explicitly blocks /metrics from external access
    const nginxConf = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'nginx', 'nginx.conf'), 'utf8');
    expect(nginxConf).toContain('location = /metrics');
  });

  test('T-210 TLS certificate expiry gauge matches X.509 validTo accurately and detects <14d / expired / missing certs', async () => {
    const devCertPath = certPath;
    const pem = fs.readFileSync(devCertPath, 'utf8');
    const x509 = new crypto.X509Certificate(pem);
    const validToMs = Date.parse(x509.validTo);
    expect(Number.isFinite(validToMs)).toBe(true);

    // 1. Live gauge on /metrics matches X.509 validTo within ±2 seconds
    const scrape = await httpGetText(metricsServer.port, '/metrics');
    expect(scrape.status).toBe(200);
    const match = /noc_tls_cert_expiry_seconds\{host="([^"]+)"\}\s+(-?\d+(?:\.\d+)?)/.exec(scrape.body);
    expect(match).not.toBeNull();
    const expectedSec = Math.floor((validToMs - Date.now()) / 1000);
    expect(Math.abs(Number(match[2]) - expectedSec)).toBeLessThanOrEqual(2);

    // 2. Simulated 7 days before expiry is below the 14-day (1209600s) NocTlsCertExpirySoon threshold
    const sevenDaysBefore = inspectTlsCertExpiry(devCertPath, validToMs - 7 * 86400 * 1000);
    expect(sevenDaysBefore.ok).toBe(true);
    expect(sevenDaysBefore.secondsRemaining).toBe(7 * 86400);
    expect(sevenDaysBefore.secondsRemaining).toBeLessThan(1209600);

    // 3. Simulated 1 day past expiry yields negative secondsRemaining
    const oneDayExpired = inspectTlsCertExpiry(devCertPath, validToMs + 86400 * 1000);
    expect(oneDayExpired.ok).toBe(true);
    expect(oneDayExpired.secondsRemaining).toBe(-86400);

    // 4. Missing or unconfigured cert path fails gracefully without throwing
    expect(inspectTlsCertExpiry(null).ok).toBe(false);
    expect(inspectTlsCertExpiry(path.join(REPO_ROOT, 'infra', 'nginx', 'certs', 'does-not-exist.crt')).ok).toBe(false);

    // Restore gauge to real current time so subsequent scrapes reflect actual dev cert
    const restored = inspectTlsCertExpiry(devCertPath);
    expect(restored.ok).toBe(true);
    expect(Math.abs(restored.secondsRemaining - expectedSec)).toBeLessThanOrEqual(2);

    // 5. Verify Compose mounts ONLY server.crt (not server.key) into api and Prometheus alert threshold = 14d (1209600s)
    const composeYml = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    expect(composeYml).toContain('./infra/nginx/certs/server.crt:/etc/nginx/certs/server.crt:ro');
    expect(composeYml).toContain('TLS_CERT_PATH: /etc/nginx/certs/server.crt');
    const rulesYml = fs.readFileSync(path.join(REPO_ROOT, 'infra', 'prometheus', 'rules.yml'), 'utf8');
    expect(rulesYml).toContain('expr: noc_tls_cert_expiry_seconds < 1209600');

    // 6. T-fix-12: zero default observability credentials & strict 127.0.0.1 bindings (R-SEC-07, R-SEC-24)
    expect(composeYml).not.toContain('change-me-in-env');
    expect(composeYml).toContain('GF_SECURITY_ADMIN_USER: ${GRAFANA_ADMIN_USER:?');
    expect(composeYml).toContain('GF_SECURITY_ADMIN_PASSWORD: ${GRAFANA_ADMIN_PASSWORD:?');
    expect(composeYml).toContain("127.0.0.1:${PROMETHEUS_PORT:-9090}:9090");
    expect(composeYml).toContain("127.0.0.1:${GRAFANA_PORT:-3000}:3000");
    expect(composeYml).toContain("127.0.0.1:${LOKI_PORT:-3100}:3100");
    expect(composeYml).toContain("127.0.0.1:${TEMPO_PORT:-3200}:3200");
    const envExample = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
    expect(envExample).toMatch(/^GRAFANA_ADMIN_PASSWORD=$/m);
    const genSecrets = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'gen-secrets.sh'), 'utf8');
    expect(genSecrets).toContain('GRAFANA_ADMIN_PASSWORD=');
  });
});
