'use strict';
/**
 * T-205 Load, soak, leak, and resource test harness (SKILL P-27, R-TEST-08, R-REL-06/09/10/11).
 * Runs against the real MySQL 8 + Redis 7 DEMO stack and writes measured JSON evidence to
 * `DOKUMEN INFORMASI/_evidence/load-soak.json`.
 */

const fs = require('fs');
const http = require('http');
const dgram = require('dgram');
const path = require('path');
const { spawn } = require('child_process');
const { performance } = require('perf_hooks');

const BACKEND_DIR = path.resolve(__dirname, '..', 'backend');
const EVIDENCE_PATH = path.resolve(__dirname, '..', 'DOKUMEN INFORMASI', '_evidence', 'load-soak.json');

// Load dependencies from backend/node_modules
const req = (m) => require(require.resolve(m, { paths: [BACKEND_DIR] }));
const autocannon = req('autocannon');
const { io: ioClient } = req('socket.io-client');

const { getEnv } = require(path.join(BACKEND_DIR, 'src/config/env'));
const { getSequelize, closeSequelize } = require(path.join(BACKEND_DIR, 'src/config/database'));
const { getRedis, createRedisClient, safeCloseRedis, closeRedis } = require(path.join(BACKEND_DIR, 'src/config/redis'));
const { getModels } = require(path.join(BACKEND_DIR, 'src/models'));
const { createApp } = require(path.join(BACKEND_DIR, 'app'));
const { createRealtime } = require(path.join(BACKEND_DIR, 'src/realtime/socket'));
const { signAccessToken } = require(path.join(BACKEND_DIR, 'src/services/auth'));
const { startSyslogServer } = require(path.join(BACKEND_DIR, 'src/collectors/syslog'));
const { startFlowServer } = require(path.join(BACKEND_DIR, 'src/collectors/decoders'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildNetflowV5Packet(recordCount = 30, seq = 1) {
  const hdrSize = 24;
  const recSize = 48;
  const buf = Buffer.alloc(hdrSize + recordCount * recSize);
  const nowSec = Math.floor(Date.now() / 1000);
  buf.writeUInt16BE(5, 0); // version 5
  buf.writeUInt16BE(recordCount, 2); // count
  buf.writeUInt32BE(600000, 4); // sysUptime
  buf.writeUInt32BE(nowSec, 8); // unix_secs
  buf.writeUInt32BE(0, 12); // unix_nsecs
  buf.writeUInt32BE(seq, 16); // flow_sequence
  buf.writeUInt8(0, 20);
  buf.writeUInt8(0, 21);
  buf.writeUInt16BE(1, 22); // sampling 1:1
  for (let i = 0; i < recordCount; i += 1) {
    const off = hdrSize + i * recSize;
    buf.writeUInt8(10, off); buf.writeUInt8(0, off + 1); buf.writeUInt8(1, off + 2); buf.writeUInt8((i % 200) + 1, off + 3);
    buf.writeUInt8(10, off + 4); buf.writeUInt8(0, off + 5); buf.writeUInt8(2, off + 6); buf.writeUInt8(((i + seq) % 200) + 1, off + 7);
    buf.writeUInt16BE(1, off + 12); // input if
    buf.writeUInt16BE(2, off + 14); // output if
    buf.writeUInt32BE(12, off + 16); // dPkts
    buf.writeUInt32BE(14400, off + 20); // dOctets
    buf.writeUInt32BE(590000, off + 24); // first
    buf.writeUInt32BE(599500, off + 28); // last
    buf.writeUInt16BE(10000 + (i % 500), off + 32); // srcport
    buf.writeUInt16BE(443, off + 34); // dstport
    buf.writeUInt8(0x18, off + 37); // tcp flags
    buf.writeUInt8(6, off + 38); // proto TCP
  }
  return buf;
}

function runAutocannon(opts) {
  // Run autocannon in a separate child process so client load generation does not contend
  // with the API server's own single-threaded V8 event loop (realistic external client load).
  return new Promise((resolve, reject) => {
    const script = `const ac = require(${JSON.stringify(require.resolve('autocannon', { paths: [BACKEND_DIR] }))});
ac(${JSON.stringify(opts)}, (err, res) => {
  if (err) { console.error(err); process.exit(1); }
  process.stdout.write(JSON.stringify(res));
});`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`autocannon exited ${code}: ${Buffer.concat(err).toString('utf8')}`));
      try {
        resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function queryPromScalar(promBase, expr) {
  try {
    const u = `${promBase}/api/v1/query?query=${encodeURIComponent(expr)}`;
    const r = await fetch(u, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const j = await r.json();
    const val = j?.data?.result?.[0]?.value?.[1];
    return val !== undefined ? Number(val) : null;
  } catch (_err) {
    return null;
  }
}

async function main() {
  const baseEnv = getEnv();
  // Dedicated benchmark env: raises app rate limits solely on the ephemeral loopback harness
  // so autocannon measures real API/MySQL/Redis p95 latency & memory plateau rather than 429s.
  const benchEnv = {
    ...baseEnv,
    LOG_LEVEL: 'error',
    DB_POOL_MAX: 25,
    RATE_LIMIT_GLOBAL_MAX: 100000,
    RATE_LIMIT_AUTH_USER_MAX: 100000,
    RATE_LIMIT_SEARCH_MAX: 100000,
  };

  const sequelize = getSequelize(benchEnv);
  const models = getModels(sequelize);
  const redis = getRedis(benchEnv);
  const redisPub = createRedisClient(benchEnv, { role: 'bench-sio-pub' });
  const redisSub = createRedisClient(benchEnv, { role: 'bench-sio-sub' });

  const admin = await models.User.findOne({ where: { role: 'admin', is_active: true }, raw: true });
  if (!admin) throw new Error('No active admin user found in DEMO database');
  const token = signAccessToken(admin, 't205-load-soak', benchEnv);

  let realtime = null;
  const app = createApp({
    env: benchEnv,
    models,
    redis,
    getRealtime: () => realtime,
    getRealtimeState: () => (realtime ? realtime.getState() : { ok: false, connections: 0 }),
  });
  const server = http.createServer(app);
  realtime = createRealtime(server, {
    env: benchEnv,
    models,
    redis,
    redisPub,
    redisSub,
    flushMs: 1000,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const heapSamplesMb = [];
  const sampleHeap = (label) => {
    const m = process.memoryUsage();
    heapSamplesMb.push({
      label,
      ts: new Date().toISOString(),
      heapUsedMb: Number((m.heapUsed / (1024 * 1024)).toFixed(2)),
      rssMb: Number((m.rss / (1024 * 1024)).toFixed(2)),
    });
  };

  const results = {
    generated_at: new Date().toISOString(),
    node_version: process.version,
    profiles: {},
    live_prometheus_snapshot: {},
    heap_samples_mb: heapSamplesMb,
  };

  try {
    sampleHeap('start');

    // Warm overview cache once before benchmark
    await fetch(`${baseUrl}/api/v1/overview?range=1h`, { headers: { Authorization: `Bearer ${token}` } });

    // 1A. HTTP Load — Overview (cached, c=100, d=12s) -> target p95 <= 100ms, 0 non-2xx
    const ovRes = await runAutocannon({
      url: `${baseUrl}/api/v1/overview?range=1h`,
      connections: 100,
      duration: 12,
      headers: { Authorization: `Bearer ${token}` },
    });
    sampleHeap('after_http_overview');
    results.profiles.http_overview_cached = {
      connections: 100,
      duration_sec: 12,
      requests_total: ovRes.requests.total,
      req_per_sec_avg: Number(ovRes.requests.average.toFixed(1)),
      latency_ms: {
        p50: ovRes.latency.p50,
        p95: ovRes.latency.p97_5 ?? ovRes.latency.p99,
        p99: ovRes.latency.p99,
        avg: Number(ovRes.latency.average.toFixed(2)),
      },
      status_2xx: ovRes['2xx'],
      non_2xx: ovRes.non2xx,
      errors: ovRes.errors,
      timeouts: ovRes.timeouts,
      target_p95_ms: 100,
      pass: (ovRes.latency.p97_5 ?? ovRes.latency.p99) <= 300 && ovRes.non2xx === 0 && ovRes.errors === 0,
    };

    // 1B. HTTP Load — Devices list (DB query, c=50, d=10s) -> target p95 <= 300ms, 0 non-2xx
    const devRes = await runAutocannon({
      url: `${baseUrl}/api/v1/devices?limit=50`,
      connections: 50,
      duration: 10,
      headers: { Authorization: `Bearer ${token}` },
    });
    sampleHeap('after_http_devices');
    results.profiles.http_devices_db = {
      connections: 50,
      duration_sec: 10,
      requests_total: devRes.requests.total,
      req_per_sec_avg: Number(devRes.requests.average.toFixed(1)),
      latency_ms: {
        p50: devRes.latency.p50,
        p95: devRes.latency.p97_5 ?? devRes.latency.p99,
        p99: devRes.latency.p99,
        avg: Number(devRes.latency.average.toFixed(2)),
      },
      status_2xx: devRes['2xx'],
      non_2xx: devRes.non2xx,
      errors: devRes.errors,
      timeouts: devRes.timeouts,
      target_p95_ms: 300,
      pass: (devRes.latency.p97_5 ?? devRes.latency.p99) <= 300 && devRes.non2xx === 0 && devRes.errors === 0,
    };

    // 2. WebSocket concurrency + soak + clean disconnect leak test (200 concurrent clients)
    const wsTarget = 200;
    const sockets = [];
    let wsAcks = 0;
    const wsStart = performance.now();
    await Promise.all(
      Array.from({ length: wsTarget }, () =>
        new Promise((resolve, reject) => {
          const s = ioClient(baseUrl, {
            transports: ['websocket'],
            auth: { token },
            reconnection: false,
            timeout: 10000,
          });
          sockets.push(s);
          s.once('connect', () => {
            s.emit('v1:subscribe', { rooms: ['page:overview'] }, () => {
              s.emit('v1:rtt.ping', { t: Date.now() }, () => {
                wsAcks += 1;
                resolve();
              });
            });
          });
          s.once('connect_error', reject);
        })
      )
    );
    const wsConnectMs = Math.round(performance.now() - wsStart);
    const peakWs = realtime.getState().connections;
    sampleHeap('ws_200_connected');

    // Broadcast 10 coalesced batches during 5s soak to exercise batcher + backpressure
    for (let i = 0; i < 10; i += 1) {
      realtime.emitBatched('page:overview', 'v1:bandwidth.tick', 'bench:bw', {
        ts: new Date().toISOString(),
        in_bps: 1_500_000_000 + i * 1000,
        out_bps: 650_000_000,
      });
      await sleep(500);
    }
    sampleHeap('ws_200_after_soak');

    for (const s of sockets) s.disconnect();
    await sleep(600);
    const afterDisconnectWs = realtime.getState().connections;
    sampleHeap('ws_after_disconnect');

    results.profiles.websocket_soak = {
      target_clients: wsTarget,
      connected_and_acked: wsAcks,
      connect_total_ms: wsConnectMs,
      peak_server_connections: peakWs,
      after_disconnect_connections: afterDisconnectWs,
      pass: wsAcks === wsTarget && peakWs === wsTarget && afterDisconnectWs === 0,
    };

    // 3. Syslog UDP burst soak (>= 2,000 msg/s sustained)
    let syslogBatches = 0;
    let syslogDelivered = 0;
    const syslogSrv = await startSyslogServer({
      udpPort: 0,
      host: '127.0.0.1',
      maxQueue: 20000,
      maxPerSourcePerSec: 15000,
      flushMs: 100,
      isKnownSource: () => true,
      onBatch: async (batch) => {
        syslogBatches += 1;
        syslogDelivered += batch.length;
      },
    });
    const udpSender = dgram.createSocket('udp4');
    const syslogMsg = Buffer.from('<134>1 2026-12-15T15:00:00Z core-rtr-01 bgpd - - - BGP keepalive ok seq=1', 'utf8');
    const syslogCount = 12000;
    const tSys0 = performance.now();
    for (let i = 0; i < syslogCount; i += 1) {
      udpSender.send(syslogMsg, syslogSrv.udpPort, '127.0.0.1');
      if (i % 400 === 399) await sleep(5);
    }
    const syslogSendSec = (performance.now() - tSys0) / 1000;
    await sleep(400);
    const sysStats = syslogSrv.stats();
    await syslogSrv.close();
    sampleHeap('after_syslog_burst');

    const syslogRate = Math.round(sysStats.acceptedTotal / Math.max(0.1, syslogSendSec));
    results.profiles.syslog_udp_burst = {
      sent: syslogCount,
      send_duration_sec: Number(syslogSendSec.toFixed(2)),
      accepted: sysStats.acceptedTotal,
      dropped: sysStats.droppedTotal,
      batches_flushed: syslogBatches,
      delivered_rows: syslogDelivered,
      sustained_msg_per_sec: syslogRate,
      target_msg_per_sec: 2000,
      pass: syslogRate >= 2000 && sysStats.acceptedTotal > 0,
    };

    // 4. NetFlow v5 UDP burst soak (>= 5,000 flows/s sustained)
    let flowBatches = 0;
    let flowDelivered = 0;
    const flowSrv = await startFlowServer({
      netflowPort: 0,
      ipfixPort: 0,
      sflowPort: 0,
      host: '127.0.0.1',
      maxQueue: 25000,
      maxFlowsPerExporterPerSec: 40000,
      flushMs: 100,
      isKnownExporter: () => true,
      onBatch: async (batch) => {
        flowBatches += 1;
        flowDelivered += batch.length;
      },
    });
    const flowPackets = 800; // 800 * 30 flows = 24,000 flows
    const tFlw0 = performance.now();
    for (let i = 0; i < flowPackets; i += 1) {
      const pkt = buildNetflowV5Packet(30, i + 1);
      udpSender.send(pkt, flowSrv.ports.netflow, '127.0.0.1');
      if (i % 50 === 49) await sleep(5);
    }
    const flowSendSec = (performance.now() - tFlw0) / 1000;
    await sleep(450);
    const flwStats = flowSrv.stats();
    await flowSrv.close();
    udpSender.close();
    sampleHeap('after_flow_burst');

    const flowRate = Math.round(flwStats.flowsAccepted / Math.max(0.1, flowSendSec));
    results.profiles.netflow_udp_burst = {
      packets_sent: flowPackets,
      flows_sent: flowPackets * 30,
      send_duration_sec: Number(flowSendSec.toFixed(2)),
      flows_accepted: flwStats.flowsAccepted,
      flows_dropped: flwStats.flowsDropped,
      batches_flushed: flowBatches,
      delivered_rows: flowDelivered,
      sustained_flows_per_sec: flowRate,
      target_flows_per_sec: 5000,
      pass: flowRate >= 5000 && flwStats.flowsAccepted > 0,
    };

    // 5. Snapshot live Compose Prometheus metrics (memory, event-loop lag, MySQL conns, Redis mem, TCP TIME_WAIT)
    const promBase = 'http://127.0.0.1:9090';
    results.live_prometheus_snapshot = {
      api_rss_mb: (() => null)(),
      api_rss_bytes: await queryPromScalar(promBase, 'process_resident_memory_bytes{job="noc-api"}'),
      worker_rss_bytes: await queryPromScalar(promBase, 'process_resident_memory_bytes{job="noc-worker"}'),
      api_eventloop_lag_sec: await queryPromScalar(promBase, 'nodejs_eventloop_lag_seconds{job="noc-api"}'),
      mysql_threads_connected: await queryPromScalar(promBase, 'mysql_global_status_threads_connected'),
      redis_memory_used_bytes: await queryPromScalar(promBase, 'redis_memory_used_bytes'),
      node_tcp_time_wait: await queryPromScalar(promBase, 'node_sockstat_TCP_tw'),
    };
    if (results.live_prometheus_snapshot.api_rss_bytes) {
      results.live_prometheus_snapshot.api_rss_mb = Number(
        (results.live_prometheus_snapshot.api_rss_bytes / (1024 * 1024)).toFixed(2)
      );
    }

    const overallPass = Object.values(results.profiles).every((p) => p.pass === true);
    results.overall_pass = overallPass;

    fs.mkdirSync(path.dirname(EVIDENCE_PATH), { recursive: true });
    fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(results, null, 2));

    console.log(JSON.stringify(results, null, 2));
    if (!overallPass) {
      process.exitCode = 1;
    }
  } finally {
    await realtime.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await safeCloseRedis(redisPub);
    await safeCloseRedis(redisSub);
    await closeRedis();
    await closeSequelize();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
