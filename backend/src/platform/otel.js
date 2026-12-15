'use strict';
// @ts-check

const {
  context,
  propagation,
  trace,
  SpanKind,
  SpanStatusCode,
  isSpanContextValid,
  INVALID_TRACEID,
} = require('@opentelemetry/api');
const { setTraceIdProvider } = require('../utils/logger');

const TRACER_NAME = 'noc-platform';

/** @type {import('@opentelemetry/sdk-node').NodeSDK | null} */
let activeSdk = null;
let shutdownHookInstalled = false;

/**
 * Determine whether OpenTelemetry SDK should start based on env (OQ-11, R-OBS-02).
 * Defaults to disabled (`OTEL_SDK_DISABLED=true` in env.js) so tests and minimal deployments
 * incur zero tracing overhead or network traffic unless explicitly opted in (`OTEL_SDK_DISABLED=false`).
 * @param {Record<string, string | undefined>} [envObj]
 * @returns {boolean}
 */
function isOtelEnabled(envObj = process.env) {
  const raw = envObj && envObj.OTEL_SDK_DISABLED;
  if (raw === undefined || raw === null || raw === '') return false;
  const s = String(raw).trim().toLowerCase();
  return s === 'false' || s === '0' || s === 'no';
}

/**
 * Return the active OpenTelemetry 32-char hex `trace_id`, or `undefined` when no valid span is active.
 * Wired into Pino `mixin()` via `setTraceIdProvider` and `EventLogs.trace_id` (R-OBS-02).
 * @returns {string | undefined}
 */
function getActiveTraceId() {
  const span = trace.getActiveSpan();
  if (!span) return undefined;
  const sc = span.spanContext();
  if (!sc || !isSpanContextValid(sc) || sc.traceId === INVALID_TRACEID) return undefined;
  return sc.traceId;
}

/**
 * Inject active W3C traceparent/tracestate headers into a plain carrier object for BullMQ propagation.
 * Returns `null` when no valid active span exists so job payloads remain untouched when tracing is off.
 * @param {Record<string, string>} [carrier]
 * @returns {Record<string, string> | null}
 */
function injectTraceCarrier(carrier = {}) {
  if (!getActiveTraceId()) return null;
  propagation.inject(context.active(), carrier);
  return Object.keys(carrier).length > 0 ? carrier : null;
}

/**
 * Extract W3C trace context from a BullMQ job payload `_trace` carrier.
 * @param {unknown} carrier
 */
function extractTraceContext(carrier) {
  if (!carrier || typeof carrier !== 'object' || Array.isArray(carrier)) {
    return context.active();
  }
  const keys = Object.keys(carrier);
  if (keys.length === 0) return context.active();
  return propagation.extract(context.active(), carrier);
}

/**
 * Wrap BullMQ producer `queue.add` in a manual PRODUCER span and inject W3C trace context into `_trace`
 * when tracing is active (T-201, R-OBS-02). Passes `data` untouched when no span/SDK is active.
 * @template T
 * @param {string} queueName
 * @param {string} jobName
 * @param {any} data
 * @param {(tracedData: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withBullMqProducerSpan(queueName, jobName, data, fn) {
  if (!activeSdk && !getActiveTraceId()) {
    return fn(data);
  }
  const tracer = trace.getTracer(TRACER_NAME);
  return tracer.startActiveSpan(
    `bullmq.enqueue ${queueName}`,
    {
      kind: SpanKind.PRODUCER,
      attributes: {
        'messaging.system': 'bullmq',
        'messaging.destination.name': queueName,
        'messaging.operation': 'publish',
        'noc.job.name': String(jobName || 'job'),
      },
    },
    async (span) => {
      try {
        let payload = data;
        const carrier = injectTraceCarrier({});
        if (carrier && data && typeof data === 'object' && !Array.isArray(data)) {
          payload = { ...data, _trace: carrier };
        }
        return await fn(payload);
      } catch (err) {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        span.end();
      }
    }
  );
}

/**
 * Wrap BullMQ worker processor execution in a manual CONSUMER span linked to parent `_trace` context
 * so worker Pino logs and `EventLogs.trace_id` share the originating request/producer `trace_id` (R-OBS-02).
 * @template T
 * @param {string} queueName
 * @param {{ id?: string, name?: string, data?: any } | null | undefined} job
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withBullMqConsumerSpan(queueName, job, fn) {
  const carrier = job && job.data && typeof job.data === 'object' ? job.data._trace : null;
  if (!activeSdk && !carrier) {
    return fn();
  }
  const parentCtx = extractTraceContext(carrier);
  const tracer = trace.getTracer(TRACER_NAME);
  return tracer.startActiveSpan(
    `bullmq.process ${queueName}`,
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        'messaging.system': 'bullmq',
        'messaging.destination.name': queueName,
        'messaging.operation': 'process',
        'messaging.message.id': job && job.id ? String(job.id) : 'unknown',
        'noc.job.name': job && job.name ? String(job.name) : 'job',
      },
    },
    parentCtx,
    async (span) => {
      try {
        return await fn();
      } catch (err) {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
        throw err;
      } finally {
        span.end();
      }
    }
  );
}

/**
 * Start the OpenTelemetry NodeSDK with OTLP/HTTP trace export (Tempo, OQ-11, P-22).
 * Lazy-requires heavy OTel SDK modules only when enabled so disabled mode stays fast and lightweight.
 * @param {{
 *   enabled?: boolean,
 *   env?: Record<string, string | undefined>,
 *   serviceName?: string,
 *   tracesEndpoint?: string,
 *   autoInstrument?: boolean,
 *   installSignalHandlers?: boolean,
 * }} [opts]
 */
function startOtel(opts = {}) {
  setTraceIdProvider(getActiveTraceId);
  const envObj = opts.env || process.env;
  const enabled = typeof opts.enabled === 'boolean' ? opts.enabled : isOtelEnabled(envObj);
  if (!enabled) {
    return { started: false, sdk: null };
  }
  if (activeSdk) {
    return { started: true, sdk: activeSdk };
  }

  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');

  const serviceName = opts.serviceName || envObj.OTEL_SERVICE_NAME || envObj.SERVICE_NAME || 'noc-api';
  const url =
    opts.tracesEndpoint ||
    envObj.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    'http://tempo:4318/v1/traces';

  const instrumentations =
    opts.autoInstrument === false
      ? []
      : [
          getNodeAutoInstrumentations({
            '@opentelemetry/instrumentation-fs': { enabled: false },
            '@opentelemetry/instrumentation-dns': { enabled: false },
            '@opentelemetry/instrumentation-net': { enabled: false },
          }),
        ];

  const sdk = new NodeSDK({
    serviceName,
    autoDetectResources: false,
    traceExporter: new OTLPTraceExporter({ url }),
    instrumentations,
  });

  sdk.start();
  activeSdk = sdk;

  if (opts.installSignalHandlers !== false && !shutdownHookInstalled) {
    shutdownHookInstalled = true;
    process.once('SIGTERM', () => {
      shutdownOtel().catch(() => {});
    });
  }

  return { started: true, sdk, serviceName, tracesEndpoint: url };
}

/**
 * Gracefully flush and shut down the active OpenTelemetry SDK.
 */
async function shutdownOtel() {
  const sdk = activeSdk;
  activeSdk = null;
  if (!sdk) return;
  await sdk.shutdown();
}

function isOtelStarted() {
  return activeSdk !== null;
}

// Always register trace_id mixin hook on require; start full NodeSDK only when enabled outside unit-test bootstrap.
setTraceIdProvider(getActiveTraceId);
if (!process.env.VITEST && isOtelEnabled(process.env)) {
  startOtel();
}

module.exports = {
  isOtelEnabled,
  isOtelStarted,
  getActiveTraceId,
  injectTraceCarrier,
  extractTraceContext,
  withBullMqProducerSpan,
  withBullMqConsumerSpan,
  startOtel,
  shutdownOtel,
};
