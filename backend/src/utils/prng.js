'use strict';
// @ts-check

/**
 * Deterministic PRNG (`mulberry32`) and time anchoring for DEMO seeding (R-DATA-03, SKILL P-16).
 */

const DEFAULT_DEMO_SEED = 0x4e4f43; // ASCII "NOC" (SCHEMA §10)

/**
 * Return a deterministic PRNG producing floats uniformly in [0, 1).
 * @param {number} [seed]
 * @returns {() => number}
 */
function mulberry32(seed = DEFAULT_DEMO_SEED) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Floor a timestamp (ms) down to the nearest 5-minute UTC boundary (SKILL P-16).
 * @param {number} [nowMs]
 * @returns {number}
 */
function anchorTime(nowMs = Date.now()) {
  const FIVE_MIN_MS = 5 * 60 * 1000;
  return Math.floor(nowMs / FIVE_MIN_MS) * FIVE_MIN_MS;
}

/**
 * @template T
 * @param {() => number} rng
 * @param {readonly T[]} items
 * @returns {T}
 */
function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

/**
 * @param {() => number} rng
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function rangeFloat(rng, min, max) {
  return min + rng() * (max - min);
}

/**
 * @param {() => number} rng
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function rangeInt(rng, min, max) {
  return Math.floor(min + rng() * (max - min + 1));
}

module.exports = {
  DEFAULT_DEMO_SEED,
  mulberry32,
  anchorTime,
  pick,
  rangeFloat,
  rangeInt,
};
