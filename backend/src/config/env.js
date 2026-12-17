'use strict';
// @ts-check

const path = require('path');
const dotenv = require('dotenv');
const { z } = require('zod');
const { parseKeyring } = require('../utils/crypto');

const WEAK_SECRETS = new Set([
  'supersecret',
  'secret',
  'changeme',
  'change-me',
  'replace-me',
  'password',
  'jwt_secret',
  'jwtsecret',
  'default',
  '123456',
  'admin',
  'insecure',
  'replace_with_32_byte_random_hex_or_base64',
]);

const boolFromEnv = (defaultVal) =>
  z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return defaultVal;
    if (typeof val === 'boolean') return val;
    const s = String(val).trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'false' || s === '0' || s === 'no') return false;
    return val;
  }, z.boolean());

const intFromEnv = (defaultVal, min, max) =>
  z.preprocess(
    (val) => (val === undefined || val === null || val === '' ? defaultVal : Number(val)),
    z.number().int().min(min).max(max)
  );

const rawEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).optional(),
    DATA_MODE: z.enum(['demo', 'live']),
    SERVICE_NAME: z.string().min(1).max(64).default('noc-api'),
    PORT: intFromEnv(5000, 1, 65535),
    METRICS_PORT: intFromEnv(9101, 1, 65535),
    TRUST_PROXY: intFromEnv(1, 0, 10),
    REQUEST_TIMEOUT_MS: intFromEnv(30000, 1000, 300000),

    // MySQL 8 (R-DB-05, R-DB-11, R-SEC-14, ADR-02)
    DB_HOST: z.string().min(1),
    DB_PORT: intFromEnv(3306, 1, 65535),
    DB_NAME: z.string().min(1).optional(),
    DB_NAME_DEMO: z.string().min(1).optional(),
    DB_USER: z.string().min(1),
    DB_PASSWORD: z.string().default(''),
    DB_MIGRATE_USER: z.string().min(1).optional(),
    DB_MIGRATE_PASSWORD: z.string().optional(),
    DB_POOL_MAX: intFromEnv(15, 1, 200),
    DB_POOL_MIN: intFromEnv(2, 0, 50),
    DB_POOL_ACQUIRE_MS: intFromEnv(10000, 1000, 60000),
    DB_POOL_IDLE_MS: intFromEnv(10000, 1000, 300000),
    DB_POOL_EVICT_MS: intFromEnv(5000, 500, 60000),
    DB_CONNECT_TIMEOUT_MS: intFromEnv(10000, 1000, 60000),
    DB_QUERY_TIMEOUT_MS: intFromEnv(10000, 500, 60000),
    DB_SSL: boolFromEnv(false),
    DB_SSL_CA: z.string().optional(),

    // Redis (ADR-02)
    REDIS_URL: z
      .string()
      .min(1)
      .refine((v) => /^rediss?:\/\//.test(v), 'REDIS_URL must start with redis:// or rediss://'),
    REDIS_DB_LIVE: intFromEnv(0, 0, 15),
    REDIS_DB_DEMO: intFromEnv(1, 0, 15),

    // Auth & crypto (R-SEC-04, R-SEC-07, R-SEC-08)
    JWT_SECRET: z.string().min(1),
    JWT_ISSUER: z.string().min(1).default('noc-platform'),
    JWT_AUDIENCE: z.string().min(1).default('noc-web'),
    ACCESS_TTL_MIN: intFromEnv(15, 1, 15),
    REFRESH_TTL_DAYS: intFromEnv(7, 1, 90),
    COOKIE_SECURE: z
      .preprocess((val) => {
        if (val === undefined || val === null || val === '') return undefined;
        if (typeof val === 'boolean') return val;
        const s = String(val).trim().toLowerCase();
        if (s === 'true' || s === '1') return true;
        if (s === 'false' || s === '0') return false;
        return val;
      }, z.boolean().optional()),
    APP_ENCRYPTION_KEY: z.string().min(1),
    LOG_ANON_SALT: z.string().min(16, 'LOG_ANON_SALT must be at least 16 characters'),

    // CORS (R-SEC-12: explicit allowlist, wildcard forbidden)
    CORS_ORIGINS: z.string().default('https://localhost'),

    // Rate limiting (R-SEC-15, ARCH §8)
    RATE_LIMIT_GLOBAL_MAX: intFromEnv(300, 1, 100000),
    RATE_LIMIT_AUTH_USER_MAX: intFromEnv(600, 1, 100000),
    RATE_LIMIT_LOGIN_MAX: intFromEnv(10, 1, 1000),
    RATE_LIMIT_LOGIN_WINDOW_MIN: intFromEnv(15, 1, 1440),
    RATE_LIMIT_LOCKOUT_ATTEMPTS: intFromEnv(5, 1, 100),
    RATE_LIMIT_LOCKOUT_MIN: intFromEnv(15, 1, 1440),
    RATE_LIMIT_REFRESH_MAX: intFromEnv(30, 1, 1000),
    RATE_LIMIT_POLL_MAX: intFromEnv(6, 1, 1000),
    RATE_LIMIT_EXPORT_MAX: intFromEnv(10, 1, 1000),
    RATE_LIMIT_SEARCH_MAX: intFromEnv(120, 1, 10000),
    RATE_LIMIT_SETTINGS_MAX: intFromEnv(30, 1, 1000),
    // Internal dev/test harness-only switches (NEVER documented in .env.example; rejected in staging/production, T-fix-17)
    DISABLE_RATE_LIMIT: boolFromEnv(false),
    RATE_LIMIT_DISABLED: boolFromEnv(false),
    RATE_LIMIT_BYPASS: boolFromEnv(false),

    // WebSocket / realtime
    WS_MAX_PAYLOAD: intFromEnv(65536, 1024, 1048576),
    WS_FLUSH_MS: intFromEnv(1000, 200, 3000),

    // Monitoring / collector defaults
    MONITORING_INTERVAL_SEC: intFromEnv(5, 5, 300),
    MONITORING_ICMP_TIMEOUT_SEC: intFromEnv(2, 1, 15),
    MONITORING_ICMP_PROBES: intFromEnv(3, 1, 5),
    SNMP_TIMEOUT_MS: intFromEnv(3000, 500, 30000),
    SNMP_RETRIES: intFromEnv(2, 0, 5),
    SYSLOG_PORT: intFromEnv(5514, 1, 65535),
    FLOW_NETFLOW_PORT: intFromEnv(2055, 1, 65535),
    FLOW_SFLOW_PORT: intFromEnv(6343, 1, 65535),

    // Retention defaults
    RETENTION_HOT_DAYS: intFromEnv(90, 7, 365),
    RETENTION_RAW_DAYS: intFromEnv(7, 1, 30),
    RETENTION_FLOWS_DAYS: intFromEnv(7, 1, 30),

    // Optional notifications / SSRF allowlist
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: intFromEnv(587, 1, 65535),
    SMTP_SECURE: boolFromEnv(false),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().optional(),
    WEBHOOK_ALLOWED_HOSTS: z.string().default(''),

    // Logging & OpenTelemetry
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    OTEL_SDK_DISABLED: boolFromEnv(true),
    OTEL_SERVICE_NAME: z.string().optional(),
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().optional(),

    // TLS cert paths (monitored in T-210)
    TLS_CERT_PATH: z.string().optional(),
    TLS_KEY_PATH: z.string().optional(),

    // One-time LIVE admin bootstrap (never stored in code)
    BOOTSTRAP_ADMIN_EMAIL: z.string().optional(),
    BOOTSTRAP_ADMIN_PASSWORD: z.string().optional(),

    // Demo-only options
    DEMO_FREEZE: boolFromEnv(false),
    DEMO_DEFAULT_PASSWORD: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    const appEnv = data.APP_ENV || data.NODE_ENV;
    const strictEnv = data.NODE_ENV === 'production' || appEnv === 'production' || appEnv === 'staging';

    // Mode-aware DB requirement (R-DATA-02)
    if (data.DATA_MODE === 'live' && !data.DB_NAME) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_NAME'],
        message: 'DB_NAME is required when DATA_MODE=live',
      });
    }
    if (data.DATA_MODE === 'demo' && !data.DB_NAME_DEMO) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_NAME_DEMO'],
        message: 'DB_NAME_DEMO is required when DATA_MODE=demo',
      });
    }
    if (data.DB_NAME && data.DB_NAME_DEMO && data.DB_NAME === data.DB_NAME_DEMO) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_NAME_DEMO'],
        message: 'DB_NAME_DEMO must differ from DB_NAME for physical isolation (R-DATA-02)',
      });
    }
    if (data.REDIS_DB_LIVE === data.REDIS_DB_DEMO) {
      ctx.addIssue({
        code: 'custom',
        path: ['REDIS_DB_DEMO'],
        message: 'REDIS_DB_DEMO must differ from REDIS_DB_LIVE (R-DATA-02)',
      });
    }

    // DB pool sanity
    if (data.DB_POOL_MIN > data.DB_POOL_MAX) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_POOL_MIN'],
        message: 'DB_POOL_MIN must be <= DB_POOL_MAX',
      });
    }

    // Rate-limit bypass / load-harness ceiling guard (T-fix-17, R-SEC-15, R-INF-10)
    if (strictEnv && (data.DISABLE_RATE_LIMIT || data.RATE_LIMIT_DISABLED || data.RATE_LIMIT_BYPASS)) {
      ctx.addIssue({
        code: 'custom',
        path: ['DISABLE_RATE_LIMIT'],
        message: 'Disabling or bypassing rate limiting is strictly forbidden in staging/production (R-SEC-15)',
      });
    }
    if (strictEnv && data.RATE_LIMIT_GLOBAL_MAX > 10000) {
      ctx.addIssue({
        code: 'custom',
        path: ['RATE_LIMIT_GLOBAL_MAX'],
        message: 'RATE_LIMIT_GLOBAL_MAX cannot exceed 10,000/min in staging/production (R-SEC-15)',
      });
    }
    if (strictEnv && data.RATE_LIMIT_AUTH_USER_MAX > 10000) {
      ctx.addIssue({
        code: 'custom',
        path: ['RATE_LIMIT_AUTH_USER_MAX'],
        message: 'RATE_LIMIT_AUTH_USER_MAX cannot exceed 10,000/min in staging/production (R-SEC-15)',
      });
    }
    if (strictEnv && data.RATE_LIMIT_LOGIN_MAX > 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['RATE_LIMIT_LOGIN_MAX'],
        message: 'RATE_LIMIT_LOGIN_MAX cannot exceed 100 per window in staging/production (R-SEC-15)',
      });
    }

    // Disallow root DB user and empty password in production/staging (R-DB-11)
    if (strictEnv && data.DB_USER.toLowerCase() === 'root') {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_USER'],
        message: 'DB_USER must not be root in staging/production (R-DB-11)',
      });
    }
    if (strictEnv && data.DB_PASSWORD.length < 12) {
      ctx.addIssue({
        code: 'custom',
        path: ['DB_PASSWORD'],
        message: 'DB_PASSWORD must be at least 12 characters in staging/production',
      });
    }

    // JWT_SECRET guard (R-SEC-07): always reject known leaked/weak values; enforce >=32 bytes in prod/staging
    const normalizedSecret = data.JWT_SECRET.trim().toLowerCase();
    if (WEAK_SECRETS.has(normalizedSecret)) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET uses a forbidden weak/leaked value (R-SEC-07)',
      });
    }
    const secretBytes = Buffer.byteLength(data.JWT_SECRET, 'utf8');
    if (strictEnv && secretBytes < 32) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be at least 32 bytes in staging/production (R-SEC-07)',
      });
    } else if (secretBytes < 16) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be at least 16 bytes even in development/test',
      });
    }

    // APP_ENCRYPTION_KEY validation (R-SEC-08)
    try {
      parseKeyring(data.APP_ENCRYPTION_KEY);
    } catch (err) {
      ctx.addIssue({
        code: 'custom',
        path: ['APP_ENCRYPTION_KEY'],
        message: err instanceof Error ? err.message : 'Invalid APP_ENCRYPTION_KEY',
      });
    }

    // CORS allowlist check (R-SEC-12: wildcard forbidden)
    const origins = data.CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (origins.includes('*')) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message: 'Wildcard "*" is forbidden in CORS_ORIGINS (R-SEC-12)',
      });
    }
    for (const origin of origins) {
      if (!/^https?:\/\/[^/\s]+$/.test(origin)) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGINS'],
          message: `Invalid CORS origin "${origin}"`,
        });
      }
    }
  });

/**
 * Parse and validate an environment object without mutating process state.
 * @param {Record<string, string | undefined>} raw
 */
function parseEnv(raw) {
  const parsed = rawEnvSchema.parse(raw);
  const appEnv = parsed.APP_ENV || parsed.NODE_ENV;
  const activeDbName = parsed.DATA_MODE === 'demo' ? /** @type {string} */ (parsed.DB_NAME_DEMO) : /** @type {string} */ (parsed.DB_NAME);
  const activeRedisDb = parsed.DATA_MODE === 'demo' ? parsed.REDIS_DB_DEMO : parsed.REDIS_DB_LIVE;
  const corsOriginList = parsed.CORS_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const webhookAllowedHosts = parsed.WEBHOOK_ALLOWED_HOSTS.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const cookieSecure =
    parsed.COOKIE_SECURE !== undefined ? parsed.COOKIE_SECURE : parsed.NODE_ENV === 'production';

  return Object.freeze({
    ...parsed,
    APP_ENV: appEnv,
    COOKIE_SECURE: cookieSecure,
    activeDbName,
    activeRedisDb,
    redisPrefix: parsed.DATA_MODE,
    corsOriginList,
    webhookAllowedHosts,
    encryptionKeyring: parseKeyring(parsed.APP_ENCRYPTION_KEY),
  });
}

/** @type {ReturnType<typeof parseEnv> | null} */
let cachedEnv = null;
let dotenvLoaded = false;

function loadDotenvOnce() {
  if (dotenvLoaded || process.env.NOC_SKIP_DOTENV === '1') return;
  dotenvLoaded = true;
  const rootEnvPath = process.env.ENV_FILE || path.resolve(__dirname, '../../../.env');
  dotenv.config({ path: rootEnvPath });
}

/**
 * Return validated environment config or fail fast (exit 1) with a clear issue list.
 */
function getEnv() {
  if (cachedEnv) return cachedEnv;
  loadDotenvOnce();
  try {
    cachedEnv = parseEnv(process.env);
    return cachedEnv;
  } catch (err) {
    if (err instanceof z.ZodError) {
      const lines = err.issues.map((i) => `  - ${i.path.join('.') || '<root>'}: ${i.message}`);
      process.stderr.write(`FATAL: Invalid environment configuration:\n${lines.join('\n')}\n`);
      process.exit(1);
    }
    throw err;
  }
}

function resetEnvCache() {
  cachedEnv = null;
}

module.exports = {
  parseEnv,
  getEnv,
  resetEnvCache,
  WEAK_SECRETS,
};
