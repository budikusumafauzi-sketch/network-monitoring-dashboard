'use strict';
// @ts-check

const crypto = require('crypto');

/**
 * Parse a comma-separated keyring string of `kid:base64Key` entries (first entry is active).
 * Each decoded key must be exactly 32 bytes for AES-256-GCM (R-SEC-08, ADR-09).
 * @param {string} raw
 * @returns {{ activeKid: string, keys: Record<string, Buffer> }}
 */
function parseKeyring(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('APP_ENCRYPTION_KEY is empty');
  }
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('APP_ENCRYPTION_KEY must contain at least one kid:base64 entry');
  }
  /** @type {Record<string, Buffer>} */
  const keys = {};
  let activeKid = '';
  for (const entry of parts) {
    const idx = entry.indexOf(':');
    if (idx <= 0) {
      throw new Error('APP_ENCRYPTION_KEY entry must use format <kid>:<base64-32-bytes>');
    }
    const kid = entry.slice(0, idx).trim();
    const b64 = entry.slice(idx + 1).trim();
    if (!/^[a-zA-Z0-9_-]{1,16}$/.test(kid)) {
      throw new Error(`Invalid encryption key id "${kid}"`);
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length !== 32) {
      throw new Error(`Encryption key "${kid}" must decode to 32 bytes (got ${buf.length})`);
    }
    if (!activeKid) activeKid = kid;
    keys[kid] = buf;
  }
  return { activeKid, keys };
}

/**
 * Encrypt plaintext with AES-256-GCM into `enc:v1:<kid>:<iv>:<tag>:<ct>`.
 * @param {string} plain
 * @param {{ activeKid: string, keys: Record<string, Buffer> }} keyring
 * @param {string} [kid]
 * @returns {string}
 */
function encrypt(plain, keyring, kid = keyring.activeKid) {
  const key = keyring.keys[kid];
  if (!key) throw new Error(`Unknown encryption key id "${kid}"`);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [
    'enc',
    'v1',
    kid,
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ct.toString('base64'),
  ].join(':');
}

/**
 * Decrypt a versioned `enc:v1:<kid>:<iv>:<tag>:<ct>` blob.
 * @param {string} blob
 * @param {{ keys: Record<string, Buffer> }} keyring
 * @returns {string}
 */
function decrypt(blob, keyring) {
  if (typeof blob !== 'string') throw new Error('Invalid ciphertext');
  const parts = blob.split(':');
  if (parts.length !== 6) throw new Error('Unsupported ciphertext format');
  const [tag, ver, kid, iv, authTag, ct] = parts;
  if (tag !== 'enc' || ver !== 'v1' || !keyring.keys[kid]) {
    throw new Error('Unsupported ciphertext version or unknown key id');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyring.keys[kid], Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(authTag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
}

/**
 * Hex-encoded SHA-256 hash (used for refresh token storage, link keys, etc.).
 * @param {string | Buffer} input
 * @returns {string}
 */
function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * First 16 bytes of SHA-256 over a canonical string (`BINARY(16)` dedup_hash, SCHEMA §2).
 * @param {string} input
 * @returns {Buffer}
 */
function dedupHash16(input) {
  return crypto.createHash('sha256').update(input).digest().subarray(0, 16);
}

/**
 * Hex-encoded HMAC-SHA256 (settings integrity checksum, webhook signing, log anonymization).
 * @param {string} secret
 * @param {string} payload
 * @returns {string}
 */
function hmacSha256Hex(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Timing-safe string equality check.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

module.exports = {
  parseKeyring,
  encrypt,
  decrypt,
  sha256Hex,
  dedupHash16,
  hmacSha256Hex,
  safeEqual,
};
