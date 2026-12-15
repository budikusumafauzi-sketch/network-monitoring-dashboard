'use strict';
// @ts-check

const { Worker } = require('bullmq');
const { QUEUE_CATALOG, jitteredBackoff, queuePrefix } = require('./queues');
const { logger } = require('../utils/logger');
const { withBullMqConsumerSpan } = require('../platform/otel');

/**
 * Wrap a job processor with a hard per-job timeout timer cleaned up in `finally` (R-REL-01, R-REL-06).
 * @param {(job: import('bullmq').Job) => Promise<any>} processor
 * @param {number} timeoutMs
 */
function withJobTimeout(processor, timeoutMs) {
  return async (job) => {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Job ${job.queueName}:${job.id} exceeded timeout of ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
    });
    try {
      return await Promise.race([Promise.resolve(processor(job)), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

/**
 * Create a BullMQ worker configured with catalog concurrency, hard job timeout,
 * capped jittered exponential backoff, structured failure logging, and dead-letter hook (R-REL-04).
 * @param {string} queueName
 * @param {(job: import('bullmq').Job) => Promise<any>} processor
 * @param {{
 *   env: { DATA_MODE: 'demo' | 'live' },
 *   connection: import('ioredis').Redis,
 *   log?: any,
 *   concurrency?: number,
 *   timeoutMs?: number,
 *   prefixOverride?: string,
 *   onFailed?: (job: import('bullmq').Job | undefined, err: Error, exhausted: boolean) => void,
 *   onBackoff?: (delayMs: number, attemptsMade: number) => void,
 * }} opts
 */
function createWorker(queueName, processor, opts) {
  if (!Object.prototype.hasOwnProperty.call(QUEUE_CATALOG, queueName)) {
    throw new Error(`Unknown queue name "${queueName}"`);
  }
  const spec = QUEUE_CATALOG[queueName];
  const log = opts.log || logger;
  const timeoutMs = opts.timeoutMs ?? spec.timeoutMs;
  const concurrency = opts.concurrency ?? spec.concurrency;
  const prefix = opts.prefixOverride || queuePrefix(opts.env.DATA_MODE);

  const tracedProcessor = (job) => withBullMqConsumerSpan(queueName, job, () => Promise.resolve(processor(job)));
  const worker = new Worker(queueName, withJobTimeout(tracedProcessor, timeoutMs), {
    connection: opts.connection,
    prefix,
    concurrency,
    lockDuration: Math.max(30000, timeoutMs + 5000),
    settings: {
      backoffStrategy(attemptsMade, _type, _err, job) {
        const base =
          (job && job.opts && job.opts.backoff && typeof job.opts.backoff === 'object'
            ? Number(job.opts.backoff.delay)
            : 0) || spec.baseBackoffMs;
        const delay = jitteredBackoff(attemptsMade, base, spec.maxBackoffMs);
        if (typeof opts.onBackoff === 'function') opts.onBackoff(delay, attemptsMade);
        return delay;
      },
    },
  });

  worker.on('failed', (job, err) => {
    const maxAttempts = (job && job.opts && job.opts.attempts) || spec.attempts;
    const made = (job && job.attemptsMade) || 0;
    const exhausted = made >= maxAttempts;
    log[exhausted ? 'error' : 'warn'](
      {
        queue: queueName,
        jobId: job ? job.id : null,
        attemptsMade: made,
        maxAttempts,
        exhausted,
        err: err ? err.message : 'unknown error',
      },
      exhausted ? 'BullMQ job exhausted retries (dead-lettered)' : 'BullMQ job failed (will retry)'
    );
    if (typeof opts.onFailed === 'function') {
      opts.onFailed(job, err, exhausted);
    }
  });

  worker.on('error', (err) => {
    log.error({ queue: queueName, err: err.message }, 'BullMQ worker connection error');
  });

  return worker;
}

module.exports = {
  createWorker,
  withJobTimeout,
};
