'use strict';

const dgram = require('dgram');
const net = require('net');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const { getEnv } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, modeKey } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const {
  parseSyslog,
  classifyEventClass,
  startSyslogServer,
  ingestSyslogBatch,
} = require('../../src/collectors/syslog');

describe('T-106 Syslog collector and EventLogs ingest (P-07, ADR-18)', () => {
  let env;
  let sequelize;
  let models;
  let redis;
  let testDev;

  beforeAll(async () => {
    env = getEnv({ ...process.env, DATA_MODE: 'demo' });
    sequelize = getSequelize(env);
    models = getModels(sequelize);
    redis = createRedisClient(env, { role: 'test-syslog' });

    testDev = await models.Device.create({
      name: `t106-syslog-dev-${Date.now()}`,
      hostname: 'backup-nas-01',
      ip_address: '127.0.0.1',
      device_type: 'server',
      is_monitored: true,
      discovery_source: 'manual',
    });
  });

  afterAll(async () => {
    if (testDev) {
      await models.EventLog.destroy({ where: { device_id: testDev.id } });
      await models.Device.destroy({ where: { id: testDev.id } });
    }
    if (redis) {
      const keys = await redis.keys(modeKey(env.DATA_MODE, 'logs', '*'));
      if (keys.length) await redis.del(keys);
      await redis.quit();
    }
    await closeSequelize();
  });

  it('parses RFC 5424 (nil SD, real SD, multi-SD, BOM strip), RFC 3164, and rejects malformed lines', () => {
    // 1. RFC 5424 nil SD
    const p1 = parseSyslog('<34>1 2026-12-03T14:28:42.108Z backup-nas-01 daemon - - - Connection timeout');
    expect(p1).toMatchObject({
      format: '5424',
      facility: 4,
      severity: 2,
      hostname: 'backup-nas-01',
      app: 'daemon',
      structured_data: null,
      message: 'Connection timeout',
    });

    // 2. RFC 5424 with STRUCTURED-DATA + UTF-8 BOM (TODO §6 correction)
    const p2 = parseSyslog(
      '<165>1 2026-12-03T14:28:42.108Z core-rtr-01 bgpd 1234 ID47 [exampleSDID@32473 iut="3" eventSource="BGP"] \uFEFFBGP neighbor 10.0.0.2 down'
    );
    expect(p2.format).toBe('5424');
    expect(p2.structured_data).toBe('[exampleSDID@32473 iut="3" eventSource="BGP"]');
    expect(p2.message).toBe('BGP neighbor 10.0.0.2 down');
    expect(classifyEventClass(p2.app, p2.message, p2.facility)).toBe('bgp');

    // 3. RFC 5424 multiple SD elements
    const p3 = parseSyslog('<14>1 2026-12-03T14:28:42Z sw-01 kernel - - [a@1 x="1"][b@2 y="\\[ok\\]"] Link down on Gi0/1');
    expect(p3.structured_data).toBe('[a@1 x="1"][b@2 y="\\[ok\\]"]');
    expect(p3.message).toBe('Link down on Gi0/1');
    expect(classifyEventClass(p3.app, p3.message, p3.facility)).toBe('interface');

    // 4. RFC 3164
    const p4 = parseSyslog('<134>Dec  8 14:22:01 fw-01 sshd[991]: Failed password for admin from 10.1.2.3');
    expect(p4).toMatchObject({
      format: '3164',
      facility: 16,
      severity: 6,
      hostname: 'fw-01',
      app: 'sshd',
      message: 'Failed password for admin from 10.1.2.3',
    });
    expect(classifyEventClass(p4.app, p4.message, p4.facility)).toBe('auth');

    // 5. Malformed lines
    expect(parseSyslog('not a syslog line')).toBeNull();
    expect(parseSyslog('<999>1 bad pri')).toBeNull();
    expect(parseSyslog('')).toBeNull();
  });

  it('receives real UDP & TCP syslog packets into EventLogs within < 2s, drops debug-7, collapses 60s duplicates', async () => {
    const devMap = new Map([['127.0.0.1', { id: testDev.id, name: testDev.name, hostname: testDev.hostname }]]);
    const statsList = [];
    const loggedEvents = [];
    const mockLog = {
      info: (obj) => loggedEvents.push({ level: 'info', ...obj }),
      warn: (obj) => loggedEvents.push({ level: 'warn', ...obj }),
    };
    const srv = await startSyslogServer({
      udpPort: 0,
      tcpPort: 0,
      host: '127.0.0.1',
      flushMs: 50,
      log: mockLog,
      isKnownSource: (ip) => devMap.has(ip),
      onBatch: async (batch) => {
        const res = await ingestSyslogBatch({ sequelize, models, redis, env, batch, deviceByIp: devMap });
        statsList.push(res);
      },
    });
    expect(srv.udpRecvBuffer.requestedBytes).toBe(4 * 1024 * 1024);
    expect(srv.udpRecvBuffer.grantedBytes).toBeGreaterThan(0);
    expect(typeof srv.udpRecvBuffer.shortfall).toBe('boolean');
    expect(loggedEvents.some((e) => e.event === 'udp_recv_buffer_configured' || e.event === 'udp_recv_buffer_shortfall')).toBe(true);

    const sender = dgram.createSocket('udp4');
    const sendUdp = (line) =>
      new Promise((resolve, reject) => {
        const b = Buffer.from(line, 'utf8');
        sender.send(b, srv.udpPort, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
      });

    try {
      const ts = '2026-12-08T14:28:10.108Z';
      const uniq = `t106-${Date.now()}`;
      // 3 identical critical messages -> collapse to 1 row with occurrence_count=3
      await sendUdp(`<34>1 ${ts} backup-nas-01 daemon - - - ${uniq} Connection timeout`);
      await sendUdp(`<34>1 ${ts} backup-nas-01 daemon - - - ${uniq} Connection timeout`);
      await sendUdp(`<34>1 ${ts} backup-nas-01 daemon - - - ${uniq} Connection timeout`);
      // Debug severity 7 (PRI = 16*8 + 7 = 135) -> dropped by min_persist_severity=6
      await sendUdp(`<135>1 ${ts} backup-nas-01 daemon - - - ${uniq} Verbose debug trace`);
      // Malformed -> counted as parseErrors
      await sendUdp('BROKEN SYSLOG PAYLOAD');

      // Also test TCP framing
      await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: srv.tcpPort }, () => {
          sock.end(`<132>1 ${ts} backup-nas-01 ospfd - - - ${uniq} OSPF adjchg FULL\n`);
        });
        sock.once('error', reject);
        sock.once('close', resolve);
      });

      await new Promise((r) => setTimeout(r, 350));
      await srv.flushOnce();

      const rows = await models.EventLog.findAll({
        where: { device_id: testDev.id },
        order: [['id', 'ASC']],
        raw: true,
      });
      expect(rows).toHaveLength(2);
      const critRow = rows.find((r) => r.severity === 'critical');
      expect(critRow.occurrence_count).toBe(3);
      expect(critRow.syslog_severity).toBe(2);
      expect(critRow.source_type).toBe('syslog');
      const ospfRow = rows.find((r) => r.event_class === 'ospf');
      expect(ospfRow.severity).toBe('warning');

      const totDebug = statsList.reduce((a, s) => a + s.filteredDebug, 0);
      const totParseErr = statsList.reduce((a, s) => a + s.parseErrors, 0);
      expect(totDebug).toBe(1);
      expect(totParseErr).toBe(1);
    } finally {
      await new Promise((r) => sender.close(r));
      await srv.close();
    }
  });

  it('drops unknown sources and bounds floods via per-source rate cap and maxQueue', async () => {
    // Unknown source rejected at UDP listener
    const srvDeny = await startSyslogServer({
      udpPort: 0,
      host: '127.0.0.1',
      isKnownSource: () => false,
      onBatch: () => {},
    });
    const sender = dgram.createSocket('udp4');
    try {
      await new Promise((res, rej) =>
        sender.send(Buffer.from('<34>1 - h a - - - hi'), srvDeny.udpPort, '127.0.0.1', (e) => (e ? rej(e) : res()))
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(srvDeny.stats().droppedUnknown).toBe(1);
      expect(srvDeny.stats().acceptedTotal).toBe(0);
    } finally {
      await srvDeny.close();
    }

    // Flood cap test: maxQueue=15, maxPerSourcePerSec=25 with slow flush (60s)
    const srvFlood = await startSyslogServer({
      udpPort: 0,
      host: '127.0.0.1',
      maxQueue: 15,
      maxPerSourcePerSec: 25,
      flushMs: 60000,
      isKnownSource: () => true,
      onBatch: () => {},
    });
    try {
      const payload = Buffer.from('<134>1 2026-12-08T14:30:00Z h a - - - flood line');
      for (let i = 0; i < 60; i += 1) {
        sender.send(payload, srvFlood.udpPort, '127.0.0.1');
      }
      await new Promise((r) => setTimeout(r, 150));
      const st = srvFlood.stats();
      expect(st.queued).toBeLessThanOrEqual(15);
      expect(st.droppedOverload + st.droppedRateLimit).toBeGreaterThan(0);
    } finally {
      await new Promise((r) => sender.close(r));
      await srvFlood.close();
    }
  });
});
