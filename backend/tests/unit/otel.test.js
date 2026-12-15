'use strict';

const http = require('http');
const { Writable } = require('stream');
const { context, trace, ROOT_CONTEXT } = require('@opentelemetry/api');
const { createLogger } = require('../../src/utils/logger');
const {
  isOtelEnabled,
  isOtelStarted,
  getActiveTraceId,
  withBullMqProducerSpan,
  withBullMqConsumerSpan,
  startOtel,
  shutdownOtel,
} = require('../../src/platform/otel');
const { recordEventLog } = require('../../src/services/logs');

function captureLogger() {
  const lines = [];
  const dest = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const log = createLogger({ level: 'info', mode: 'demo', service: 'noc-test', nodeEnv: 'production', pretty: false }, dest);
  return { log, parse: () => lines.map((l) => JSON.parse(l)) };
}

describe('T-201 OpenTelemetry bootstrap, BullMQ propagation, and trace_id logging', () => {
  afterEach(async () => {
    await shutdownOtel();
  });

  test('stays cleanly disabled via env with zero payload mutation or trace_id leakage', async () => {
    expect(isOtelEnabled({})).toBe(false);
    expect(isOtelEnabled({ OTEL_SDK_DISABLED: 'true' })).toBe(false);
    expect(isOtelEnabled({ OTEL_SDK_DISABLED: '1' })).toBe(false);
    expect(isOtelEnabled({ OTEL_SDK_DISABLED: 'false' })).toBe(true);
    expect(isOtelEnabled({ OTEL_SDK_DISABLED: '0' })).toBe(true);

    const boot = startOtel({ env: { OTEL_SDK_DISABLED: 'true' } });
    expect(boot.started).toBe(false);
    expect(isOtelStarted()).toBe(false);
    expect(getActiveTraceId()).toBeUndefined();

    const { log, parse } = captureLogger();
    log.info('disabled-check');
    const [entry] = parse();
    expect(entry.trace_id).toBeUndefined();

    const original = { deviceId: 42 };
    let receivedPayload;
    await withBullMqProducerSpan('icmp-probe', 'probe', original, async (p) => {
      receivedPayload = p;
      return 'ok';
    });
    expect(receivedPayload).toBe(original);
    expect(receivedPayload._trace).toBeUndefined();
  });

  test('exports traces over OTLP/HTTP to Tempo, injects trace_id into Pino + EventLogs, and propagates across BullMQ', async () => {
    /** @type {Array<{ method: string, url: string, contentType: string, bytes: number }>} */
    const received = [];
    const mockTempo = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        received.push({
          method: req.method || '',
          url: req.url || '',
          contentType: String(req.headers['content-type'] || ''),
          bytes: buf.length,
        });
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
    });

    await new Promise((resolve) => mockTempo.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('net').AddressInfo} */ (mockTempo.address()).port;

    const prevNoProxy = process.env.NO_PROXY;
    const prevNoProxyLower = process.env.no_proxy;
    process.env.NO_PROXY = '127.0.0.1,localhost';
    process.env.no_proxy = '127.0.0.1,localhost';

    try {
      const boot = startOtel({
        enabled: true,
        serviceName: 'noc-test-api',
        tracesEndpoint: `http://127.0.0.1:${port}/v1/traces`,
        autoInstrument: false,
        installSignalHandlers: false,
      });
      expect(boot.started).toBe(true);
      expect(isOtelStarted()).toBe(true);

      const tracer = trace.getTracer('noc-test');
      const { log, parse } = captureLogger();
      let apiTraceId = '';
      let enqueuedPayload = null;
      let savedEventRow = null;

      await tracer.startActiveSpan('http.request.test', async (rootSpan) => {
        try {
          apiTraceId = getActiveTraceId() || '';
          expect(apiTraceId).toMatch(/^[0-9a-f]{32}$/);

          // 1. Pino JSON log automatically gets the active trace_id
          log.info('api-handled-request');

          // 2. EventLogs.trace_id inherits active trace_id when caller omits ctx.traceId
          const fakeModels = {
            EventLog: {
              create: async (row) => {
                savedEventRow = { id: 101, ...row };
                return savedEventRow;
              },
            },
          };
          await recordEventLog({
            models: fakeModels,
            env: { DATA_MODE: 'demo' },
            sourceType: 'system',
            severity: 'info',
            message: 'traced event log',
          });

          // 3. BullMQ producer injects W3C _trace carrier without mutating caller object
          const rawJobData = { deviceId: 7 };
          await withBullMqProducerSpan('icmp-probe', 'probe-7', rawJobData, async (payload) => {
            enqueuedPayload = payload;
          });
          expect(rawJobData._trace).toBeUndefined();
          expect(enqueuedPayload._trace.traceparent).toContain(apiTraceId);
        } finally {
          rootSpan.end();
        }
      });

      // Verify consumer executing in an isolated ROOT_CONTEXT (simulating separate worker process)
      // restores the exact originating trace_id into worker logs and EventLogs.
      let consumerTraceId = '';
      await context.with(ROOT_CONTEXT, async () => {
        expect(getActiveTraceId()).toBeUndefined();
        await withBullMqConsumerSpan('icmp-probe', { id: 'icmp-7-1', name: 'probe-7', data: enqueuedPayload }, async () => {
          consumerTraceId = getActiveTraceId() || '';
          log.warn('worker-processed-job');
        });
      });

      expect(consumerTraceId).toBe(apiTraceId);
      expect(savedEventRow.trace_id).toBe(apiTraceId);

      const entries = parse();
      expect(entries).toHaveLength(2);
      expect(entries[0].trace_id).toBe(apiTraceId);
      expect(entries[1].trace_id).toBe(apiTraceId);

      // Error propagation path records error on span and rethrows cleanly
      await expect(
        withBullMqConsumerSpan('icmp-probe', { id: 'icmp-err', name: 'fail', data: enqueuedPayload }, async () => {
          throw new Error('simulated worker failure');
        })
      ).rejects.toThrow('simulated worker failure');

      // Shutdown flushes BatchSpanProcessor -> mock Tempo receives real OTLP/HTTP POST
      await shutdownOtel();
      expect(isOtelStarted()).toBe(false);
      expect(received.length).toBeGreaterThanOrEqual(1);
      expect(received[0].method).toBe('POST');
      expect(received[0].url).toBe('/v1/traces');
      expect(received[0].bytes).toBeGreaterThan(0);
    } finally {
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
      if (prevNoProxyLower === undefined) delete process.env.no_proxy;
      else process.env.no_proxy = prevNoProxyLower;
      await new Promise((resolve) => mockTempo.close(resolve));
    }
  });
});
