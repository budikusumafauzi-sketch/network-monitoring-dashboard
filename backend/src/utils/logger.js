'use strict';
// @ts-check

const crypto = require('crypto');
const pino = require('pino');
const pinoHttp = require('pino-http');

const REQUEST_ID_RE = /^[a-zA-Z0-9._-]{8,64}$/;

const REDACT_PATHS = [
  'authorization',
  'cookie',
  'password',
  'password_hash',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'key',
  'apiKey',
  'auth_key',
  'priv_key',
  'auth_key_enc',
  'priv_key_enc',
  'config_enc',
  'webhookUrl',
  'routingKey',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.authorization',
  '*.cookie',
  '*.password',
  '*.password_hash',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.key',
  '*.apiKey',
  '*.auth_key',
  '*.priv_key',
  '*.auth_key_enc',
  '*.priv_key_enc',
  '*.config_enc',
  '*.webhookUrl',
  '*.routingKey',
];

/** @type {(() => string | undefined) | null} */
let traceIdProvider = null;

/**
 * Register a trace_id provider (used by OpenTelemetry bootstrap in T-201).
 * @param {(() => string | undefined) | null} fn
 */
function setTraceIdProvider(fn) {
  traceIdProvider = fn;
}

/** @type {((record: Record<string, unknown>) => void) | null} */
let warnLogListener = null;

/**
 * Register a non-blocking listener for warn+ application log records (used by ADR-24 sink in T-107).
 * @param {((record: Record<string, unknown>) => void) | null} fn
 */
function setWarnLogListener(fn) {
  warnLogListener = fn;
}

/**
 * Build a Pino logger emitting structured JSON with standard fields (`time, level, msg, mode, service`).
 * Uses `pino-pretty` ONLY in local interactive development (`NODE_ENV=development` and TTY or `LOG_PRETTY=true`).
 * @param {{ level?: string, mode?: string, service?: string, nodeEnv?: string, pretty?: boolean }} [opts]
 * @param {import('pino').DestinationStream} [destination]
 */
function createLogger(opts = {}, destination) {
  const nodeEnv = opts.nodeEnv || process.env.NODE_ENV || 'development';
  const level = opts.level || process.env.LOG_LEVEL || (nodeEnv === 'test' ? 'silent' : 'info');
  const mode = opts.mode || process.env.DATA_MODE || 'unknown';
  const service = opts.service || process.env.SERVICE_NAME || 'noc-api';
  const usePretty =
    !destination &&
    nodeEnv === 'development' &&
    (opts.pretty === true || (opts.pretty !== false && Boolean(process.stdout.isTTY) && process.env.LOG_PRETTY !== 'false'));

  /** @type {import('pino').LoggerOptions} */
  const config = {
    level,
    base: { mode, service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
    mixin() {
      if (!traceIdProvider) return {};
      const traceId = traceIdProvider();
      return traceId ? { trace_id: traceId } : {};
    },
    hooks: {
      logMethod(inputArgs, method, lvl) {
        if (warnLogListener && lvl >= 40) {
          try {
            const first = inputArgs[0];
            const msg = typeof first === 'string' ? first : typeof inputArgs[1] === 'string' ? inputArgs[1] : '';
            const extra = first && typeof first === 'object' ? first : {};
            warnLogListener({ level: lvl, msg, mode, service, ...extra });
          } catch (_err) {
            // Never allow sink listener failure to disrupt request logging
          }
        }
        return method.apply(this, inputArgs);
      },
    },
  };

  if (usePretty) {
    // Pino forbids custom level formatters alongside worker transports; pretty prints labels natively.
    config.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
        ignore: 'pid,hostname',
      },
    };
    return pino(config);
  }

  config.formatters = {
    level(label) {
      return { level: label };
    },
  };

  return destination ? pino(config, destination) : pino(config);
}

/**
 * Create `pino-http` middleware that binds and echoes `X-Request-Id` and adds `req_id` to `req.log`.
 * @param {import('pino').Logger} logInstance
 */
function createHttpLogger(logInstance) {
  return pinoHttp({
    logger: logInstance,
    genReqId(req, res) {
      const header = req.headers['x-request-id'];
      const candidate = Array.isArray(header) ? header[0] : header;
      const id = candidate && REQUEST_ID_RE.test(candidate) ? candidate : crypto.randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    customProps(req) {
      return { req_id: req.id };
    },
    customAttributeKeys: {
      reqId: 'req_id',
    },
    serializers: {
      req(req) {
        return {
          method: req.method,
          url: req.url,
          headers: {
            'user-agent': req.headers['user-agent'],
            authorization: req.headers.authorization,
            cookie: req.headers.cookie,
          },
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
    customLogLevel(_req, res, err) {
      if (err || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
  });
}

const logger = createLogger();

module.exports = logger;
module.exports.logger = logger;
module.exports.createLogger = createLogger;
module.exports.createHttpLogger = createHttpLogger;
module.exports.setTraceIdProvider = setTraceIdProvider;
module.exports.setWarnLogListener = setWarnLogListener;
module.exports.REDACT_PATHS = REDACT_PATHS;
