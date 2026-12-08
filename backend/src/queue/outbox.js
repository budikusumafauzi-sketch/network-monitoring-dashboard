'use strict';
// @ts-check

const { jitteredBackoff } = require('./queues');
const { logger } = require('../utils/logger');

/**
 * Transactional Outbox dispatcher (ADR-15, R-DB-14).
 * Polls pending rows from `OutboxEvents` with `FOR UPDATE SKIP LOCKED` (MySQL 8),
 * dispatches them to idempotent handlers, and records published/failed status.
 * Gracefully idles if `OutboxEvents` table is not yet migrated (added in P1 M-012 / T-103).
 *
 * @param {{
 *   sequelize: import('sequelize').Sequelize,
 *   handlers?: Record<string, (row: any) => Promise<void>>,
 *   log?: any,
 *   pollMs?: number,
 *   batchSize?: number,
 *   maxAttempts?: number,
 * }} opts
 */
function createOutboxDispatcher(opts) {
  const {
    sequelize,
    handlers = {},
    log = logger,
    pollMs = 1000,
    batchSize = 50,
    maxAttempts = 6,
  } = opts;

  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  let running = false;
  let stopped = false;

  async function processOnce() {
    if (running || stopped) return 0;
    running = true;
    let processed = 0;

    try {
      const rows = await sequelize.transaction(async (t) => {
        const [pending] = await sequelize.query(
          `SELECT id, aggregate_type, aggregate_id, event_type, payload, attempts
             FROM \`OutboxEvents\`
            WHERE status = 'pending' AND available_at <= UTC_TIMESTAMP(3)
            ORDER BY id ASC
            LIMIT :limit
            FOR UPDATE SKIP LOCKED`,
          { replacements: { limit: batchSize }, transaction: t }
        );
        if (!Array.isArray(pending) || pending.length === 0) return [];

        for (const row of /** @type {any[]} */ (pending)) {
          const handler = handlers[row.event_type] || handlers['*'];
          const parsedPayload =
            typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
          try {
            if (handler) {
              await handler({ ...row, payload: parsedPayload });
            }
            await sequelize.query(
              `UPDATE \`OutboxEvents\`
                  SET status = 'published', published_at = UTC_TIMESTAMP(3), attempts = attempts + 1
                WHERE id = :id`,
              { replacements: { id: row.id }, transaction: t }
            );
            processed += 1;
          } catch (err) {
            const nextAttempts = Number(row.attempts || 0) + 1;
            const exhausted = nextAttempts >= maxAttempts;
            const delayMs = jitteredBackoff(nextAttempts, 1000, 60000);
            const nextAt = new Date(Date.now() + delayMs);
            await sequelize.query(
              `UPDATE \`OutboxEvents\`
                  SET status = :status, attempts = :attempts, available_at = :availableAt
                WHERE id = :id`,
              {
                replacements: {
                  id: row.id,
                  status: exhausted ? 'failed' : 'pending',
                  attempts: nextAttempts,
                  availableAt: nextAt,
                },
                transaction: t,
              }
            );
            log.warn(
              { outboxId: row.id, eventType: row.event_type, attempts: nextAttempts, exhausted, err: err.message },
              'Outbox event dispatch failed'
            );
          }
        }
        return pending;
      });
      return rows.length > 0 ? processed : 0;
    } catch (err) {
      const code = err && (err.code || (err.original && err.original.code) || (err.parent && err.parent.code));
      if (code === 'ER_NO_SUCH_TABLE') {
        return 0; // OutboxEvents created in P1 M-012
      }
      log.warn({ err: err && err.message }, 'Outbox poll iteration failed');
      return 0;
    } finally {
      running = false;
    }
  }

  function start() {
    stopped = false;
    if (timer) return;
    timer = setInterval(() => {
      processOnce().catch(() => {});
    }, pollMs);
    timer.unref();
  }

  async function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    while (running) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  return { start, stop, processOnce };
}

module.exports = { createOutboxDispatcher };
