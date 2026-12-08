'use strict';

const { getEnv, resetEnvCache } = require('../../src/config/env');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const {
  QUEUE_CATALOG,
  QUEUE_NAMES,
  jitteredBackoff,
  jobIds,
  timeBucket,
  createQueueRegistry,
} = require('../../src/queue/queues');
const { createWorker } = require('../../src/queue/workers');
const { upsertScheduler, removeScheduler } = require('../../src/queue/schedulers');
const { createLogger } = require('../../src/utils/logger');

describe('integration: BullMQ queue infrastructure, idempotency, jittered backoff & drain (T-015)', () => {
  let env;
  let qConn;
  let wConn;
  let registry;
  const testPrefix = `bull-test-${Date.now()}`;
  const silentLog = createLogger({ level: 'silent', mode: 'demo', service: 'noc-worker' });
  const workers = [];

  beforeAll(async () => {
    resetEnvCache();
    env = getEnv();
    qConn = createRedisClient(env, { forBullMq: true, role: 'test-q' });
    wConn = createRedisClient(env, { forBullMq: true, role: 'test-w' });
    await qConn.ping();
    await wConn.ping();
    registry = createQueueRegistry({ env, connection: qConn, prefixOverride: testPrefix });
  });

  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    await registry.closeAll();
    const keys = await qConn.keys(`${testPrefix}:*`);
    if (keys.length > 0) await qConn.del(...keys);
    await safeCloseRedis(wConn);
    await safeCloseRedis(qConn);
    resetEnvCache();
  });

  it('defines all 10 ARCH §9 queues with bounded retention and jittered backoff in [0.5x, 1.5x]', () => {
    expect(QUEUE_NAMES).toHaveLength(10);
    for (const name of QUEUE_NAMES) {
      expect(QUEUE_CATALOG[name].removeOnComplete).toBe(1000);
      expect(QUEUE_CATALOG[name].removeOnFail).toBe(5000);
      expect(QUEUE_CATALOG[name].timeoutMs).toBeGreaterThan(0);
    }
    expect(jitteredBackoff(1, 2000, 60000, () => 0)).toBe(1000);
    expect(jitteredBackoff(1, 2000, 60000, () => 1)).toBe(3000);
    expect(jitteredBackoff(10, 2000, 60000, () => 0.5)).toBe(60000);
  });

  it('deduplicates duplicate bucket jobId while allowing separate poll-now jobId (R-REL-04, P-03)', async () => {
    const q = registry.get('icmp-probe');
    const seen = [];
    const w = createWorker(
      'icmp-probe',
      async (job) => {
        seen.push(job.id);
        return { ok: true };
      },
      { env, connection: wConn, log: silentLog, prefixOverride: testPrefix, concurrency: 2 }
    );
    workers.push(w);
    await w.waitUntilReady();

    const bucket = timeBucket(5);
    const id = jobIds.icmp(1, bucket);
    await q.add('probe', { deviceId: 1 }, { jobId: id });
    await q.add('probe', { deviceId: 1 }, { jobId: id }); // duplicate ignored

    // Distinct poll-now key MUST execute even while bucket job is retained
    const nowId = jobIds.icmpNow(1, 'idem-abc12345');
    await q.add('probe', { deviceId: 1, manual: true }, { jobId: nowId });

    for (let i = 0; i < 40 && seen.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(seen.filter((x) => x === id)).toHaveLength(1);
    expect(seen).toContain(nowId);
  });

  it('retries failed job with jittered backoff and records exhausted job in failed set', async () => {
    const q = registry.get('snmp-poll');
    const delays = [];
    let attempts = 0;
    let exhaustedSeen = false;

    const w = createWorker(
      'snmp-poll',
      async () => {
        attempts += 1;
        throw new Error('simulated SNMP timeout');
      },
      {
        env,
        connection: wConn,
        log: silentLog,
        prefixOverride: testPrefix,
        onBackoff: (d) => delays.push(d),
        onFailed: (_job, _err, exhausted) => {
          if (exhausted) exhaustedSeen = true;
        },
      }
    );
    workers.push(w);
    await w.waitUntilReady();

    await q.add(
      'poll',
      { deviceId: 99 },
      { jobId: `snmp-fail-${Date.now()}`, attempts: 3, backoff: { type: 'noc-jitter', delay: 40 } }
    );

    for (let i = 0; i < 80 && !exhaustedSeen; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(attempts).toBe(3);
    expect(exhaustedSeen).toBe(true);
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(20);
    expect(delays[0]).toBeLessThanOrEqual(60);
    expect(delays[1]).toBeGreaterThanOrEqual(40);
    expect(delays[1]).toBeLessThanOrEqual(120);

    const counts = await registry.getQueueCounts(['snmp-poll']);
    expect(counts['snmp-poll'].failed).toBeGreaterThanOrEqual(1);
  });

  it('registers coordinated Job Scheduler via upsertJobScheduler and drains in-flight job on close', async () => {
    const q = registry.get('aggregate');
    await upsertScheduler(
      q,
      'demo',
      'rollup-1m',
      { every: 60000 },
      { name: 'rollup', data: { resolution: '1m' } }
    );
    await upsertScheduler(
      q,
      'demo',
      'rollup-1m',
      { every: 60000 },
      { name: 'rollup', data: { resolution: '1m' } }
    );
    const schedulers = await q.getJobSchedulers();
    expect(schedulers.filter((s) => s.key === 'sched-demo-rollup-1m')).toHaveLength(1);
    await removeScheduler(q, 'demo', 'rollup-1m');

    // Graceful drain test: worker.close() waits for running job to finish
    let started = false;
    let finished = false;
    const drainConn = createRedisClient(env, { forBullMq: true, role: 'test-drain' });
    const drainQ = registry.get('export');
    const drainWorker = createWorker(
      'export',
      async () => {
        started = true;
        await new Promise((r) => setTimeout(r, 250));
        finished = true;
        return { exported: 10 };
      },
      { env, connection: drainConn, log: silentLog, prefixOverride: testPrefix, concurrency: 1 }
    );
    await drainWorker.waitUntilReady();
    await drainQ.add('csv', { format: 'csv' }, { jobId: jobIds.exportJob(`drain-${Date.now()}`) });

    for (let i = 0; i < 40 && !started; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(started).toBe(true);
    expect(finished).toBe(false);
    await drainWorker.close();
    expect(finished).toBe(true);
    await safeCloseRedis(drainConn);
  });
});
