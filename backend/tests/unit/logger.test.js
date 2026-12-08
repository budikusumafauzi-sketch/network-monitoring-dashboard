'use strict';

const fs = require('fs');
const path = require('path');
const { Writable } = require('stream');
const express = require('express');
const request = require('supertest');
const { createLogger, createHttpLogger, setTraceIdProvider } = require('../../src/utils/logger');

function makeBufferStream() {
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, lines, raw: () => lines.join('') };
}

describe('utils/logger structured JSON & redaction (R-OBS-01, R-CODE-14)', () => {
  it('emits standard JSON fields time, level, msg, mode, service, trace_id', () => {
    const buf = makeBufferStream();
    setTraceIdProvider(() => '0123456789abcdef0123456789abcdef');
    const log = createLogger({ level: 'info', mode: 'demo', service: 'noc-api', nodeEnv: 'production' }, buf.stream);
    log.info({ extra: 42 }, 'hello structured');
    setTraceIdProvider(null);

    const rec = JSON.parse(buf.raw().trim());
    expect(typeof rec.time).toBe('string');
    expect(rec.level).toBe('info');
    expect(rec.msg).toBe('hello structured');
    expect(rec.mode).toBe('demo');
    expect(rec.service).toBe('noc-api');
    expect(rec.trace_id).toBe('0123456789abcdef0123456789abcdef');
    expect(rec.extra).toBe(42);
  });

  it('redacts sensitive fields at top-level and nested paths', () => {
    const buf = makeBufferStream();
    const log = createLogger({ level: 'info', mode: 'live', service: 'noc-api', nodeEnv: 'production' }, buf.stream);
    const sentinel = 'SUPER_SECRET_SENTINEL_987654';
    log.info(
      {
        authorization: `Bearer ${sentinel}`,
        password: sentinel,
        token: sentinel,
        auth_key_enc: sentinel,
        priv_key_enc: sentinel,
        config_enc: sentinel,
        key: sentinel,
        nested: { password: sentinel, token: sentinel, webhookUrl: `https://hooks.test/${sentinel}` },
      },
      'redaction check'
    );

    const raw = buf.raw();
    expect(raw).not.toContain(sentinel);
    const rec = JSON.parse(raw.trim());
    expect(rec.authorization).toBe('[REDACTED]');
    expect(rec.password).toBe('[REDACTED]');
    expect(rec.token).toBe('[REDACTED]');
    expect(rec.auth_key_enc).toBe('[REDACTED]');
    expect(rec.nested.password).toBe('[REDACTED]');
    expect(rec.nested.webhookUrl).toBe('[REDACTED]');
  });

  it('pino-http sets X-Request-Id, logs req_id, and never logs Authorization token', async () => {
    const buf = makeBufferStream();
    const log = createLogger({ level: 'info', mode: 'demo', service: 'noc-api', nodeEnv: 'production' }, buf.stream);
    const app = express();
    app.use(createHttpLogger(log));
    app.get('/ping', (_req, res) => res.json({ ok: true }));

    const secretToken = 'eyJ_NEVER_LOG_THIS_TOKEN_12345';
    const res1 = await request(app).get('/ping').set('Authorization', `Bearer ${secretToken}`);
    expect(res1.status).toBe(200);
    expect(res1.headers['x-request-id']).toBeTruthy();

    const customId = 'req-trace-abc12345';
    const res2 = await request(app).get('/ping').set('X-Request-Id', customId);
    expect(res2.headers['x-request-id']).toBe(customId);

    const raw = buf.raw();
    expect(raw).not.toContain(secretToken);
    const records = raw.trim().split('\n').map((l) => JSON.parse(l));
    expect(records.some((r) => r.req_id === customId)).toBe(true);
    expect(records[0].req.headers.authorization).toBe('[REDACTED]');
  });

  it('contains zero console.* calls in backend/src', () => {
    const srcDir = path.resolve(__dirname, '../../src');
    const hits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) {
          const text = fs.readFileSync(full, 'utf8');
          if (/\bconsole\.(log|error|warn|debug|info)\s*\(/.test(text)) hits.push(full);
        }
      }
    };
    walk(srcDir);
    expect(hits).toEqual([]);
  });
});
