'use strict';
// @ts-check

const { Queue } = require('bullmq');
const { isRedisDisconnected } = require('../config/redis');
const { withBullMqProducerSpan } = require('../platform/otel');

/**
 * Authoritative BullMQ queue catalog matching docs/ARCHITECTURE.md §9 (R-REL-04).
 * Every queue enforces bounded completed/failed retention, explicit concurrency,
 * retry attempts, jittered backoff base/cap, and hard job timeout.
 */
const QUEUE_CATALOG = Object.freeze({
  'icmp-probe': {
    concurrency: 20,
    attempts: 1,
    baseBackoffMs: 1000,
    maxBackoffMs: 10000,
    timeoutMs: 10000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  'snmp-poll': {
    concurrency: 10,
    attempts: 3,
    baseBackoffMs: 2000,
    maxBackoffMs: 60000,
    timeoutMs: 20000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  discovery: {
    concurrency: 2,
    attempts: 3,
    baseBackoffMs: 5000,
    maxBackoffMs: 60000,
    timeoutMs: 120000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  'ingest-events': {
    // T-fix-16: concurrency 2 + 1000-msg/500ms batches exploit MySQL 8 InnoDB group commit (ACID flush=1,
    // sync_binlog=1) with minimal row-lock contention to sustain 2,000 msg/s at p95 <= 2,000 ms (NFR-PERF-04).
    concurrency: 2,
    attempts: 5,
    baseBackoffMs: 1000,
    maxBackoffMs: 60000,
    timeoutMs: 10000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  'ingest-flows': {
    concurrency: 4,
    attempts: 3,
    baseBackoffMs: 1000,
    maxBackoffMs: 30000,
    timeoutMs: 5000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  'alert-eval': {
    concurrency: 2,
    attempts: 3,
    baseBackoffMs: 1000,
    maxBackoffMs: 30000,
    timeoutMs: 10000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  notify: {
    concurrency: 5,
    attempts: 6,
    baseBackoffMs: 5000,
    maxBackoffMs: 300000,
    timeoutMs: 15000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  aggregate: {
    concurrency: 1,
    attempts: 3,
    baseBackoffMs: 5000,
    maxBackoffMs: 60000,
    timeoutMs: 60000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  maintenance: {
    concurrency: 1,
    attempts: 2,
    baseBackoffMs: 30000,
    maxBackoffMs: 120000,
    timeoutMs: 600000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
  export: {
    concurrency: 2,
    attempts: 1,
    baseBackoffMs: 5000,
    maxBackoffMs: 30000,
    timeoutMs: 120000,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  },
});

const QUEUE_NAMES = Object.freeze(Object.keys(QUEUE_CATALOG));

/**
 * Exponential backoff with jitter in [0.5x, 1.5x] capped before jitter (R-REL-02, ARCH §9).
 * @param {number} attemptsMade
 * @param {number} baseMs
 * @param {number} [capMs]
 * @param {() => number} [rng]
 * @returns {number}
 */
function jitteredBackoff(attemptsMade, baseMs, capMs = 60000, rng = Math.random) {
  const exp = Math.min(capMs, baseMs * 2 ** Math.max(0, attemptsMade - 1));
  return Math.max(10, Math.round(exp * (0.5 + rng())));
}

function timeBucket(intervalSec, nowMs = Date.now()) {
  return Math.floor(nowMs / (intervalSec * 1000));
}

// Deterministic BullMQ jobId builders (R-DATA-14, R-REL-04, ARCH §9)
// BullMQ forbids custom jobIds containing ':' in some older versions; verify in tests — using '-' or '_' is avoided only if ':' works in v6.
const jobIds = {
  icmp: (deviceId, bucket) => `icmp-${deviceId}-${bucket}`,
  icmpNow: (deviceId, key) => `icmp-${deviceId}-now-${key}`,
  snmp: (deviceId, pollClass, bucket) => `snmp-${deviceId}-${pollClass}-${bucket}`,
  discovery: (scopeId, bucket) => `disc-${scopeId}-${bucket}`,
  ingestEvent: (dedupHex) => `evt-${dedupHex}`,
  ingestFlow: (dedupHex) => `flw-${dedupHex}`,
  alertEval: (ruleId, targetId, bucket) => `ae-${ruleId}-${targetId}-${bucket}`,
  notify: (alertId, channelId, kind, seq) => `ntf-${alertId}-${channelId}-${kind}-${seq}`,
  aggregate: (res, bucket) => `agg-${res}-${bucket}`,
  maintenance: (task, day) => `mnt-${task}-${day}`,
  exportJob: (idempotencyKey) => `exp-${idempotencyKey}`,
};

function queuePrefix(mode) {
  return `bull-${mode}`;
}

/**
 * Create a lazily instantiated registry of BullMQ Queue objects sharing a Redis connection.
 * @param {{ env: { DATA_MODE: 'demo' | 'live' }, connection: import('ioredis').Redis, prefixOverride?: string }} opts
 */
function createQueueRegistry({ env, connection, prefixOverride }) {
  const prefix = prefixOverride || queuePrefix(env.DATA_MODE);
  /** @type {Map<string, Queue>} */
  const instances = new Map();

  function get(name) {
    if (!Object.prototype.hasOwnProperty.call(QUEUE_CATALOG, name)) {
      throw new Error(`Unknown queue name "${name}"`);
    }
    const existing = instances.get(name);
    if (existing) return existing;
    const spec = QUEUE_CATALOG[name];
    const q = new Queue(name, {
      connection,
      prefix,
      defaultJobOptions: {
        attempts: spec.attempts,
        backoff: spec.attempts > 1 ? { type: 'noc-jitter', delay: spec.baseBackoffMs } : undefined,
        removeOnComplete: { count: spec.removeOnComplete },
        removeOnFail: { count: spec.removeOnFail },
      },
    });
    const origAdd = q.add.bind(q);
    q.add = (jobName, data, jobOpts) =>
      withBullMqProducerSpan(name, jobName, data, (tracedData) => origAdd(jobName, tracedData, jobOpts));
    instances.set(name, q);
    return q;
  }

  async function pingQueues() {
    const start = Date.now();
    if (isRedisDisconnected(connection)) {
      return {
        ok: false,
        latency_ms: 0,
        error: `queue redis ${connection ? connection.status : 'unavailable'}`,
      };
    }
    let timer;
    try {
      const pong = await Promise.race([
        connection.ping(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('queue ping timeout')), 2000);
          timer.unref();
        }),
      ]);
      return { ok: pong === 'PONG', latency_ms: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latency_ms: Date.now() - start,
        error: err instanceof Error ? err.message : 'queue ping failed',
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Snapshot job counts across instantiated (or specified) queues for Prometheus gauges (R-OBS-03).
   * @param {string[]} [names]
   */
  async function getQueueCounts(names = QUEUE_NAMES) {
    /** @type {Record<string, Record<string, number>>} */
    const out = {};
    for (const name of names) {
      const q = get(name);
      out[name] = await q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
    }
    return out;
  }

  async function closeAll() {
    const list = [...instances.values()];
    instances.clear();
    await Promise.all(list.map((q) => q.close()));
  }

  return {
    prefix,
    get,
    pingQueues,
    getQueueCounts,
    closeAll,
    list: () => [...instances.values()],
  };
}

module.exports = {
  QUEUE_CATALOG,
  QUEUE_NAMES,
  jitteredBackoff,
  timeBucket,
  jobIds,
  queuePrefix,
  createQueueRegistry,
};
