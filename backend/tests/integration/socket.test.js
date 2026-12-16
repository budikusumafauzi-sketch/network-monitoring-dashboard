'use strict';

const http = require('http');
const crypto = require('crypto');
const { io: ioClient } = require('socket.io-client');
const { getEnv, resetEnvCache } = require('../../src/config/env');
const { getSequelize, closeSequelize } = require('../../src/config/database');
const { createRedisClient, safeCloseRedis } = require('../../src/config/redis');
const { getModels } = require('../../src/models');
const authService = require('../../src/services/auth');
const { createRealtime, MAX_PENDING_ITEMS } = require('../../src/realtime/socket');
const { createLogger } = require('../../src/utils/logger');

function listenRandom(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

describe('integration: Socket.IO gateway, auth, Redis adapter & backpressure (T-016)', () => {
  let env;
  let models;
  let redis;
  let pubA;
  let subA;
  let pubB;
  let subB;
  let srvA;
  let srvB;
  let rtA;
  let rtB;
  let portA;
  let portB;
  let user;
  let token;
  const silentLog = createLogger({ level: 'silent', mode: 'demo', service: 'noc-api' });
  const clients = [];

  beforeAll(async () => {
    resetEnvCache();
    env = { ...getEnv(), corsOriginList: ['https://localhost', 'http://127.0.0.1'] };
    models = getModels(getSequelize(env));
    redis = createRedisClient(env, { role: 'sio-test-main' });
    pubA = createRedisClient(env, { role: 'sio-pub-a' });
    subA = createRedisClient(env, { role: 'sio-sub-a' });
    pubB = createRedisClient(env, { role: 'sio-pub-b' });
    subB = createRedisClient(env, { role: 'sio-sub-b' });
    await Promise.all([redis.ping(), pubA.ping(), subA.ping(), pubB.ping(), subB.ping()]);

    const suffix = Date.now();
    user = await models.User.create({
      username: `sio_${suffix}`,
      email: `sio_${suffix}@example.test`,
      password_hash: '$2b$12$C6UzMDM.H6dfI/f/IKcEeO1r7yC6x5aV8zT6q9w0m2n4p6r8s0u2W',
      role: 'operator',
      display_name: 'Socket Tester',
    });
    token = authService.signAccessToken(user, crypto.randomUUID(), env);

    const adapterKey = `sio-test-${suffix}`;
    srvA = http.createServer();
    srvB = http.createServer();
    rtA = createRealtime(srvA, { env, models, redis, redisPub: pubA, redisSub: subA, log: silentLog, flushMs: 200, adapterKey });
    rtB = createRealtime(srvB, { env, models, redis, redisPub: pubB, redisSub: subB, log: silentLog, flushMs: 200, adapterKey });

    portA = await listenRandom(srvA);
    portB = await listenRandom(srvB);
  });

  afterAll(async () => {
    for (const c of clients) c.disconnect();
    await rtA.close();
    await rtB.close();
    if (user) await user.destroy();
    await Promise.all([
      safeCloseRedis(subA),
      safeCloseRedis(pubA),
      safeCloseRedis(subB),
      safeCloseRedis(pubB),
      safeCloseRedis(redis),
    ]);
    await closeSequelize();
    resetEnvCache();
  });

  it('rejects unauthenticated connections and query-string tokens (R-API-05, R-SEC-05)', async () => {
    await expect(
      new Promise((resolve, reject) => {
        const c = ioClient(`http://127.0.0.1:${portA}`, { transports: ['websocket'], reconnection: false });
        clients.push(c);
        c.on('connect', () => resolve('connected'));
        c.on('connect_error', (err) => reject(err));
      })
    ).rejects.toThrow(/unauthorized/i);

    await expect(
      new Promise((resolve, reject) => {
        const c = ioClient(`http://127.0.0.1:${portA}?token=${token}`, {
          transports: ['websocket'],
          reconnection: false,
        });
        clients.push(c);
        c.on('connect', () => resolve('connected'));
        c.on('connect_error', (err) => reject(err));
      })
    ).rejects.toThrow(/unauthorized/i);
  });

  it('authorizes rooms, responds to v1:rtt.ping, and delivers events across two API replicas via Redis adapter', async () => {
    const clientB = ioClient(`http://127.0.0.1:${portB}`, {
      transports: ['websocket'],
      reconnection: false,
      auth: { token },
    });
    clients.push(clientB);

    await new Promise((resolve, reject) => {
      clientB.once('connect', resolve);
      clientB.once('connect_error', reject);
    });

    // RTT ping ack
    const pong = await clientB.emitWithAck('v1:rtt.ping', {});
    expect(typeof pong.server_ts).toBe('number');

    // Subscribe to valid + unauthorized rooms
    const subAck = await clientB.emitWithAck('v1:subscribe', {
      rooms: ['page:overview', 'device:1', 'secret:admin', 'device:0'],
    });
    expect(subAck.ok).toBe(true);
    expect(subAck.joined).toEqual(['page:overview', 'device:1']);
    expect(subAck.rejected).toEqual(['secret:admin', 'device:0']);

    // Cross-replica broadcast from Server A -> received by client connected to Server B
    const revPromise = new Promise((resolve) => clientB.once('v1:config.revision', resolve));
    const statePromise = new Promise((resolve) => clientB.once('v1:device.state', resolve));

    rtA.broadcastConfigRevision(7);
    rtA.emitBatched('page:overview', 'v1:device.state', '1', { id: 1, status: 'up', rtt_ms: 1.5 });
    rtA.emitBatched('page:overview', 'v1:device.state', '1', { id: 1, status: 'down', rtt_ms: null }); // supersedes previous

    const revMsg = await revPromise;
    expect(revMsg).toEqual({ revision: 7 });

    const stateBatch = await statePromise;
    expect(stateBatch).toEqual([{ id: 1, status: 'down', rtt_ms: null }]);

    // T-301: localOnly=true prevents N× echo when every replica receives the same Redis Pub/Sub worker broadcast
    let localEchoCount = 0;
    clientB.on('v1:bandwidth.tick', () => { localEchoCount += 1; });
    rtA.emitBatched('page:overview', 'v1:bandwidth.tick', 'bw', { in_bps: 100 }, { localOnly: true });
    rtB.emitBatched('page:overview', 'v1:bandwidth.tick', 'bw', { in_bps: 100 }, { localOnly: true });
    rtA.flushNow();
    rtB.flushNow();
    await new Promise((r) => setTimeout(r, 120));
    expect(localEchoCount).toBe(1);

    clientB.disconnect();
  });

  it('bounds outbound pending buffer under flood and throttles excessive inbound events (R-REL-12)', async () => {
    // Coalescing 2,000 updates over 20 device keys -> pending <= 20
    for (let i = 0; i < 2000; i += 1) {
      rtA.emitBatched('page:devices', 'v1:device.state', String(i % 20), { id: i % 20, seq: i });
    }
    expect(rtA.getState().pending).toBe(20);

    // Unique-key flood past MAX_PENDING_ITEMS drops oldest instead of growing unbounded
    for (let i = 0; i < MAX_PENDING_ITEMS + 500; i += 1) {
      rtA.emitBatched('page:logs', 'v1:log.batch', `unique-${i}`, { id: i });
    }
    const state = rtA.getState();
    expect(state.pending).toBeLessThanOrEqual(MAX_PENDING_ITEMS);
    expect(state.dropped_outbound).toBeGreaterThanOrEqual(500);
    rtA.flushNow();

    // Inbound per-connection rate limit (>20 events/s rejected)
    const floodClient = ioClient(`http://127.0.0.1:${portA}`, {
      transports: ['websocket'],
      reconnection: false,
      auth: { token },
    });
    clients.push(floodClient);
    await new Promise((resolve, reject) => {
      floodClient.once('connect', resolve);
      floodClient.once('connect_error', reject);
    });

    const acks = await Promise.all(
      Array.from({ length: 30 }, () =>
        floodClient.emitWithAck('v1:subscribe', { rooms: ['page:overview'] })
      )
    );
    const rateLimited = acks.filter((a) => a.code === 'RATE_LIMITED');
    expect(rateLimited.length).toBeGreaterThanOrEqual(5);

    // Invalid v1:auth.refresh disconnects socket
    const discPromise = new Promise((resolve) => floodClient.once('disconnect', resolve));
    // Wait ~1.1s for token bucket refill
    await new Promise((r) => setTimeout(r, 1100));
    floodClient.emit('v1:auth.refresh', { token: 'invalid.jwt.token' });
    await discPromise;
    expect(floodClient.connected).toBe(false);
  });
});
