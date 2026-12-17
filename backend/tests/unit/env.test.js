'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseEnv } = require('../../src/config/env');
const { createRateLimiters } = require('../../src/middleware/security');
const { parseKeyring, encrypt, decrypt, sha256Hex, dedupHash16, hmacSha256Hex, safeEqual } = require('../../src/utils/crypto');

const validKey1 = crypto.randomBytes(32).toString('base64');
const validKey2 = crypto.randomBytes(32).toString('base64');

function baseEnv(overrides = {}) {
  return {
    NODE_ENV: 'development',
    DATA_MODE: 'demo',
    DB_HOST: '127.0.0.1',
    DB_NAME: 'noc_live',
    DB_NAME_DEMO: 'noc_demo',
    DB_USER: 'noc_app',
    DB_PASSWORD: 'StrongDbPassword123!',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_SECRET: 'a'.repeat(48),
    APP_ENCRYPTION_KEY: `k1:${validKey1}`,
    LOG_ANON_SALT: 's'.repeat(24),
    CORS_ORIGINS: 'https://localhost',
    ...overrides,
  };
}

describe('config/env parseEnv', () => {
  it('parses valid demo config and selects demo DB & Redis DB 1', () => {
    const env = parseEnv(baseEnv());
    expect(env.DATA_MODE).toBe('demo');
    expect(env.activeDbName).toBe('noc_demo');
    expect(env.activeRedisDb).toBe(1);
    expect(env.redisPrefix).toBe('demo');
    expect(env.PORT).toBe(5000);
    expect(env.ACCESS_TTL_MIN).toBe(15);
    expect(env.corsOriginList).toEqual(['https://localhost']);
    expect(env.encryptionKeyring.activeKid).toBe('k1');
  });

  it('selects live DB & Redis DB 0 when DATA_MODE=live', () => {
    const env = parseEnv(baseEnv({ DATA_MODE: 'live', NODE_ENV: 'production' }));
    expect(env.activeDbName).toBe('noc_live');
    expect(env.activeRedisDb).toBe(0);
    expect(env.COOKIE_SECURE).toBe(true);
  });

  it('rejects missing required fields', () => {
    expect(() => parseEnv({})).toThrow();
  });

  it('always rejects leaked/weak JWT_SECRET values such as supersecret', () => {
    expect(() => parseEnv(baseEnv({ JWT_SECRET: 'supersecret' }))).toThrow(/weak|leaked/i);
    expect(() => parseEnv(baseEnv({ JWT_SECRET: 'changeme' }))).toThrow(/weak|leaked/i);
  });

  it('rejects JWT_SECRET shorter than 32 bytes in production and staging', () => {
    expect(() =>
      parseEnv(baseEnv({ NODE_ENV: 'production', JWT_SECRET: 'short-but-over-16-chars' }))
    ).toThrow(/32 bytes/i);
    expect(() =>
      parseEnv(baseEnv({ APP_ENV: 'staging', JWT_SECRET: 'short-but-over-16-chars' }))
    ).toThrow(/32 bytes/i);
  });

  it('rejects root DB user and short DB password in production', () => {
    expect(() => parseEnv(baseEnv({ NODE_ENV: 'production', DB_USER: 'root' }))).toThrow(/root/i);
    expect(() => parseEnv(baseEnv({ NODE_ENV: 'production', DB_PASSWORD: 'short' }))).toThrow(
      /12 characters/i
    );
  });

  it('rejects wildcard CORS_ORIGINS and identical live/demo DB names', () => {
    expect(() => parseEnv(baseEnv({ CORS_ORIGINS: '*' }))).toThrow(/Wildcard/i);
    expect(() =>
      parseEnv(baseEnv({ DB_NAME: 'same_db', DB_NAME_DEMO: 'same_db' }))
    ).toThrow(/differ/i);
  });

  it('rejects ACCESS_TTL_MIN > 15 (R-SEC-04)', () => {
    expect(() => parseEnv(baseEnv({ ACCESS_TTL_MIN: '30' }))).toThrow();
  });

  it('rejects invalid APP_ENCRYPTION_KEY lengths', () => {
    expect(() => parseEnv(baseEnv({ APP_ENCRYPTION_KEY: 'k1:dG9vc2hvcnQ=' }))).toThrow(/32 bytes/i);
  });

  it('root .env.example contains no real secrets and omits rate-limit disable switches (T-fix-17)', () => {
    const text = fs.readFileSync(path.resolve(__dirname, '../../../.env.example'), 'utf8');
    expect(text).not.toMatch(/supersecret/i);
    expect(text).not.toMatch(/DISABLE_RATE_LIMIT|RATE_LIMIT_DISABLED|RATE_LIMIT_BYPASS/i);
    expect(text).toMatch(/^JWT_SECRET=\s*$/m);
    expect(text).toMatch(/^APP_ENCRYPTION_KEY=\s*$/m);
    expect(text).toMatch(/^DB_PASSWORD=\s*$/m);
    expect(text).toMatch(/^LOG_ANON_SALT=\s*$/m);
  });

  it('rejects disabling or lifting rate limits above production caps in staging or production (T-fix-17)', () => {
    for (const envPatch of [
      { NODE_ENV: 'production', DISABLE_RATE_LIMIT: 'true' },
      { APP_ENV: 'staging', DISABLE_RATE_LIMIT: '1' },
      { APP_ENV: 'production', RATE_LIMIT_DISABLED: 'true' },
      { APP_ENV: 'staging', RATE_LIMIT_BYPASS: 'true' },
      { NODE_ENV: 'production', RATE_LIMIT_GLOBAL_MAX: '100000' },
      { APP_ENV: 'staging', RATE_LIMIT_AUTH_USER_MAX: '50000' },
      { NODE_ENV: 'production', RATE_LIMIT_LOGIN_MAX: '500' },
    ]) {
      expect(() => parseEnv(baseEnv(envPatch))).toThrow(/rate.?limit/i);
    }

    // Defense-in-depth inside createRateLimiters if called directly without parseEnv
    expect(() =>
      createRateLimiters(null, { DATA_MODE: 'live', NODE_ENV: 'production', DISABLE_RATE_LIMIT: true })
    ).toThrow(/forbidden in staging\/production/i);
    expect(() =>
      createRateLimiters(null, { DATA_MODE: 'live', NODE_ENV: 'development', APP_ENV: 'staging', DISABLE_RATE_LIMIT: true })
    ).toThrow(/forbidden in staging\/production/i);

    // Allowed ONLY in non-staging, non-production local dev/test harnesses
    const devParsed = parseEnv(baseEnv({ NODE_ENV: 'test', APP_ENV: 'test', DISABLE_RATE_LIMIT: 'true' }));
    expect(devParsed.DISABLE_RATE_LIMIT).toBe(true);
    const limiters = createRateLimiters(null, devParsed);
    let passed = false;
    limiters.global({}, {}, () => { passed = true; });
    expect(passed).toBe(true);
  });
});

describe('utils/crypto AES-256-GCM keyring & hashes', () => {
  it('round-trips encryption, supports key rotation, and detects tampering', () => {
    const kr1 = parseKeyring(`k1:${validKey1}`);
    const blob = encrypt('snmp-auth-secret-value', kr1);
    expect(blob.startsWith('enc:v1:k1:')).toBe(true);
    expect(blob).not.toContain('snmp-auth-secret-value');
    expect(decrypt(blob, kr1)).toBe('snmp-auth-secret-value');

    // Rotate to k2 as active while keeping k1 for decrypting legacy rows
    const kr2 = parseKeyring(`k2:${validKey2},k1:${validKey1}`);
    expect(kr2.activeKid).toBe('k2');
    expect(decrypt(blob, kr2)).toBe('snmp-auth-secret-value');
    const blob2 = encrypt('new-secret', kr2);
    expect(blob2.startsWith('enc:v1:k2:')).toBe(true);
    expect(decrypt(blob2, kr2)).toBe('new-secret');

    // Tamper 1 byte in ciphertext
    const parts = blob.split(':');
    const rawCt = Buffer.from(parts[5], 'base64');
    rawCt[0] ^= 0xff;
    parts[5] = rawCt.toString('base64');
    expect(() => decrypt(parts.join(':'), kr1)).toThrow();
  });

  it('computes sha256, 16-byte dedup hash, hmac, and safeEqual', () => {
    expect(sha256Hex('abc')).toHaveLength(64);
    expect(dedupHash16('evt-canonical')).toHaveLength(16);
    const mac = hmacSha256Hex('k', 'payload');
    expect(mac).toHaveLength(64);
    expect(safeEqual(mac, mac)).toBe(true);
    expect(safeEqual(mac, '0'.repeat(64))).toBe(false);
  });
});
