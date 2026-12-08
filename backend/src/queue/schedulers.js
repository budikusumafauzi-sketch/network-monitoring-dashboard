'use strict';
// @ts-check

/**
 * Coordinated single-effective-scheduler helpers using BullMQ Job Scheduler API (`upsertJobScheduler`).
 * Safe to call from multiple worker replicas on startup or settings change (R-REL-05, SKILL P-03).
 */

/**
 * Upsert an interval-based or cron-based BullMQ job scheduler with a deterministic mode-scoped ID.
 * @param {import('bullmq').Queue} queue
 * @param {string} mode
 * @param {string} key
 * @param {{ every?: number, pattern?: string, tz?: string }} repeatOpts
 * @param {{ name: string, data?: Record<string, any>, opts?: Record<string, any> }} template
 */
async function upsertScheduler(queue, mode, key, repeatOpts, template) {
  const schedulerId = `sched-${mode}-${key}`;
  return queue.upsertJobScheduler(schedulerId, repeatOpts, template);
}

/**
 * Remove a registered BullMQ job scheduler if present.
 * @param {import('bullmq').Queue} queue
 * @param {string} mode
 * @param {string} key
 */
async function removeScheduler(queue, mode, key) {
  const schedulerId = `sched-${mode}-${key}`;
  return queue.removeJobScheduler(schedulerId);
}

module.exports = {
  upsertScheduler,
  removeScheduler,
};
