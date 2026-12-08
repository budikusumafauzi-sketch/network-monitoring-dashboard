'use strict';

const express = require('express');
const request = require('supertest');
const { z } = require('zod');
const pkg = require('../../package.json');
const {
  validateBody,
  checkRequest,
  idParam,
  paginationQuery,
  sortQuery,
  searchQuery,
  csrfHeader,
  resolveSort,
} = require('../../src/middleware/validate');
const { errorHandler } = require('../../src/middleware/errorHandler');

describe('middleware/validate ADR-04 Zod + express-validator boundary (T-013, D-19)', () => {
  const DeviceBody = z
    .object({
      name: z.string().trim().min(1).max(120),
      ip_address: z.union([z.ipv4(), z.ipv6()]),
    })
    .strict();

  function buildTestApp() {
    const app = express();
    app.use(express.json());
    app.put(
      '/items/:id',
      idParam('id'),
      paginationQuery({ defaultLimit: 10, maxLimit: 100 }),
      sortQuery(['name', 'ip_address', 'id']),
      searchQuery('q', 50),
      csrfHeader(),
      checkRequest,
      validateBody(DeviceBody),
      (req, res) => {
        res.json({
          id: req.params.id,
          idType: typeof req.params.id,
          page: req.query.page,
          limit: req.query.limit,
          sort: req.query.sort,
          q: req.query.q,
          body: req.body,
        });
      }
    );
    app.use(errorHandler);
    return app;
  }

  it('retains express-validator in backend dependencies (R-GOV-05)', () => {
    expect(pkg.dependencies['express-validator']).toBeDefined();
    expect(pkg.dependencies.zod).toBeDefined();
  });

  it('accepts valid param, query, header, and Zod 4 IPv4/IPv6 body with sanitized numbers', async () => {
    const app = buildTestApp();
    const res = await request(app)
      .put('/items/42?page=2&limit=25&sort=name&order=DESC&q=%20core%20')
      .set('X-Requested-With', 'noc')
      .send({ name: 'Core-Router-01', ip_address: '10.0.0.1' });

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(42);
    expect(res.body.idType).toBe('number');
    expect(res.body.page).toBe(2);
    expect(res.body.limit).toBe(25);
    expect(res.body.q).toBe('core');

    const v6 = await request(app)
      .put('/items/7')
      .set('X-Requested-With', 'noc')
      .send({ name: 'Edge-v6', ip_address: '2001:db8::1' });
    expect(v6.status).toBe(200);
  });

  it('returns identical 400 VALIDATION_ERROR shape for bad param, SQLi sort, bad header, and bad body', async () => {
    const app = buildTestApp();

    // Bad route param (SQL injection attempt)
    const badId = await request(app)
      .put('/items/1%20OR%201=1')
      .set('X-Requested-With', 'noc')
      .send({ name: 'R1', ip_address: '10.0.0.1' });
    expect(badId.status).toBe(400);
    expect(badId.body.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(badId.body.details)).toBe(true);
    expect(badId.body.details[0].path).toBe('id');

    // Limit exceeding max
    const badLimit = await request(app)
      .put('/items/1?limit=9999')
      .set('X-Requested-With', 'noc')
      .send({ name: 'R1', ip_address: '10.0.0.1' });
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.code).toBe('VALIDATION_ERROR');

    // Disallowed sort column (SQLi guard)
    const badSort = await request(app)
      .put('/items/1?sort=password_hash')
      .set('X-Requested-With', 'noc')
      .send({ name: 'R1', ip_address: '10.0.0.1' });
    expect(badSort.status).toBe(400);
    expect(badSort.body.code).toBe('VALIDATION_ERROR');

    // Missing header
    const badHdr = await request(app)
      .put('/items/1')
      .send({ name: 'R1', ip_address: '10.0.0.1' });
    expect(badHdr.status).toBe(400);
    expect(badHdr.body.code).toBe('VALIDATION_ERROR');

    // Bad IP in body
    const badIp = await request(app)
      .put('/items/1')
      .set('X-Requested-With', 'noc')
      .send({ name: 'R1', ip_address: 'not-an-ip' });
    expect(badIp.status).toBe(400);
    expect(badIp.body.code).toBe('VALIDATION_ERROR');
    expect(badIp.body.details[0].path).toBe('ip_address');

    // Unknown extra field rejected by .strict()
    const extraKey = await request(app)
      .put('/items/1')
      .set('X-Requested-With', 'noc')
      .send({ name: 'R1', ip_address: '10.0.0.1', role: 'admin' });
    expect(extraKey.status).toBe(400);
    expect(extraKey.body.code).toBe('VALIDATION_ERROR');
  });

  it('resolves dynamic sort keys strictly via allowlist (R-SEC-10)', () => {
    const map = { name: 'name', ip: 'ip_address' };
    expect(resolveSort('ip', map, 'id')).toBe('ip_address');
    expect(resolveSort('toString', map, 'id')).toBe('id');
    expect(resolveSort('DROP TABLE Users', map, 'id')).toBe('id');
  });
});
