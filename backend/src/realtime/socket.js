'use strict';
// @ts-check

const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');
const { z } = require('zod');
const { verifyAndLoadUser } = require('../middleware/auth');
const { canJoinRoom } = require('../config/permissions');
const { logger } = require('../utils/logger');

const MAX_ROOMS_PER_SOCKET = 20;
const MAX_INBOUND_EVENTS_PER_SEC = 20;
const MAX_PENDING_ITEMS = 5000;
const DEFAULT_MAX_BATCH = 200;
const LOG_MAX_BATCH = 100;

const SubscribeSchema = z
  .object({
    rooms: z.array(z.string().min(1).max(64)).max(MAX_ROOMS_PER_SOCKET),
  })
  .strict();

const AuthRefreshSchema = z
  .object({
    token: z.string().min(1).max(4096),
  })
  .strict();

/**
 * Create the authenticated, batched, backpressure-bounded Socket.IO gateway (R-API-05, R-REL-12, ARCH §6.2).
 * @param {import('http').Server} httpServer
 * @param {{
 *   env: any,
 *   models: any,
 *   redis: any,
 *   redisPub?: any,
 *   redisSub?: any,
 *   log?: any,
 *   flushMs?: number,
 *   adapterKey?: string,
 * }} deps
 */
function createRealtime(httpServer, deps) {
  const { env, models, redis, redisPub, redisSub } = deps;
  const log = deps.log || logger;
  let flushMs = Math.min(3000, Math.max(200, deps.flushMs ?? env.WS_FLUSH_MS ?? 1000));
  let isClosed = false;
  let droppedOutbound = 0;
  let droppedInbound = 0;

  const io = new Server(httpServer, {
    transports: ['websocket'], // R-API-05 / ARCH §6.2: WebSocket-only avoids sticky-session dependency
    maxHttpBufferSize: env.WS_MAX_PAYLOAD || 64 * 1024,
    pingInterval: 10000,
    pingTimeout: 20000,
    cors: {
      origin: env.corsOriginList,
      credentials: true,
    },
  });

  if (redisPub && redisSub) {
    io.adapter(
      createAdapter(redisPub, redisSub, {
        key: deps.adapterKey || `sio-${env.DATA_MODE}`,
      })
    );
  }

  // Handshake auth: reads ONLY `handshake.auth.token` (query-string tokens forbidden, R-SEC-05)
  io.use(async (socket, next) => {
    try {
      const token =
        socket.handshake && socket.handshake.auth && typeof socket.handshake.auth.token === 'string'
          ? socket.handshake.auth.token
          : undefined;
      const { user, sid } = await verifyAndLoadUser({ models, redis, env }, token);
      socket.data.user = user;
      socket.data.sid = sid;
      socket.data.subscribed = new Set();
      next();
    } catch (_err) {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    let tokens = MAX_INBOUND_EVENTS_PER_SEC;
    const refillTimer = setInterval(() => {
      tokens = MAX_INBOUND_EVENTS_PER_SEC;
    }, 1000);
    refillTimer.unref();

    const consumeToken = () => {
      if (tokens <= 0) {
        droppedInbound += 1;
        return false;
      }
      tokens -= 1;
      return true;
    };

    socket.on('v1:subscribe', (payload, ack) => {
      if (!consumeToken()) {
        if (typeof ack === 'function') ack({ ok: false, code: 'RATE_LIMITED' });
        return;
      }
      const parsed = SubscribeSchema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === 'function') ack({ ok: false, code: 'VALIDATION_ERROR' });
        return;
      }
      const role = socket.data.user && socket.data.user.role;
      /** @type {Set<string>} */
      const subSet = socket.data.subscribed;
      const joined = [];
      const rejected = [];

      for (const room of parsed.data.rooms) {
        if (!canJoinRoom(role, room)) {
          rejected.push(room);
          continue;
        }
        if (!subSet.has(room) && subSet.size >= MAX_ROOMS_PER_SOCKET) {
          rejected.push(room);
          continue;
        }
        socket.join(room);
        subSet.add(room);
        joined.push(room);
      }

      if (typeof ack === 'function') ack({ ok: true, joined, rejected });
    });

    socket.on('v1:unsubscribe', (payload, ack) => {
      if (!consumeToken()) {
        if (typeof ack === 'function') ack({ ok: false, code: 'RATE_LIMITED' });
        return;
      }
      const parsed = SubscribeSchema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === 'function') ack({ ok: false, code: 'VALIDATION_ERROR' });
        return;
      }
      /** @type {Set<string>} */
      const subSet = socket.data.subscribed;
      for (const room of parsed.data.rooms) {
        socket.leave(room);
        subSet.delete(room);
      }
      if (typeof ack === 'function') ack({ ok: true });
    });

    socket.on('v1:rtt.ping', (_payload, ack) => {
      if (!consumeToken()) return;
      if (typeof ack === 'function') ack({ server_ts: Date.now() });
    });

    socket.on('v1:auth.refresh', async (payload, ack) => {
      if (!consumeToken()) {
        if (typeof ack === 'function') ack({ ok: false, code: 'RATE_LIMITED' });
        return;
      }
      const parsed = AuthRefreshSchema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === 'function') ack({ ok: false, code: 'VALIDATION_ERROR' });
        socket.disconnect(true);
        return;
      }
      try {
        const { user, sid } = await verifyAndLoadUser({ models, redis, env }, parsed.data.token);
        socket.data.user = user;
        socket.data.sid = sid;
        if (typeof ack === 'function') ack({ ok: true });
      } catch (_err) {
        if (typeof ack === 'function') ack({ ok: false, code: 'UNAUTHORIZED' });
        socket.disconnect(true);
      }
    });

    socket.on('disconnect', () => {
      clearInterval(refillTimer);
    });
  });

  // Bounded coalescing outbound buffer (drop-oldest past MAX_PENDING_ITEMS, R-REL-07, R-REL-12)
  /** @type {Map<string, { room: string, event: string, value: any, localOnly: boolean }>} */
  const pending = new Map();

  function emitBatched(room, event, key, value, opts = {}) {
    if (isClosed) return;
    const localOnly = Boolean(opts && opts.localOnly);
    const mapKey = `${localOnly ? 'L' : 'G'}|${room}|${event}|${key}`;
    if (!pending.has(mapKey) && pending.size >= MAX_PENDING_ITEMS) {
      const oldestKey = pending.keys().next().value;
      if (oldestKey !== undefined) {
        pending.delete(oldestKey);
        droppedOutbound += 1;
      }
    }
    // Re-insert so insertion order reflects recency and latest value overwrites stale update
    pending.delete(mapKey);
    pending.set(mapKey, { room, event, value, localOnly });
  }

  function flushNow() {
    if (pending.size === 0 || isClosed) return;
    /** @type {Map<string, { room: string, event: string, localOnly: boolean, items: any[] }>} */
    const grouped = new Map();
    for (const entry of pending.values()) {
      const targetKey = `${entry.localOnly ? 'L' : 'G'}|${entry.room}|${entry.event}`;
      let bucket = grouped.get(targetKey);
      if (!bucket) {
        bucket = { room: entry.room, event: entry.event, localOnly: entry.localOnly, items: [] };
        grouped.set(targetKey, bucket);
      }
      bucket.items.push(entry.value);
    }
    pending.clear();

    for (const { room, event, localOnly, items } of grouped.values()) {
      const cap = event === 'v1:log.batch' ? LOG_MAX_BATCH : DEFAULT_MAX_BATCH;
      const slice = items.length > cap ? items.slice(items.length - cap) : items;
      if (items.length > cap) droppedOutbound += items.length - cap;
      if (localOnly) {
        io.local.to(room).emit(event, slice);
      } else {
        io.to(room).emit(event, slice);
      }
    }
  }

  /** @type {NodeJS.Timeout} */
  let flushTimer = setInterval(flushNow, flushMs);
  flushTimer.unref();

  function setFlushInterval(nextMs) {
    const clamped = Math.min(3000, Math.max(200, Math.round(Number(nextMs) || 1000)));
    if (clamped === flushMs || isClosed) return;
    flushMs = clamped;
    clearInterval(flushTimer);
    flushTimer = setInterval(flushNow, flushMs);
    flushTimer.unref();
    log.info({ flushMs }, 'Updated Socket.IO batch flush interval');
  }

  function broadcastConfigRevision(revision) {
    if (isClosed) return;
    io.emit('v1:config.revision', { revision: Number(revision) });
  }

  function broadcastHealthStatus(status, reasons = []) {
    if (isClosed) return;
    io.emit('v1:health.status', { status, reasons, as_of: new Date().toISOString() });
  }

  function getState() {
    return {
      ok: !isClosed,
      connections: io.engine ? io.engine.clientsCount : 0,
      pending: pending.size,
      dropped_outbound: droppedOutbound,
      dropped_inbound: droppedInbound,
      flush_ms: flushMs,
    };
  }

  async function close() {
    if (isClosed) return;
    isClosed = true;
    clearInterval(flushTimer);
    pending.clear();
    await new Promise((resolve) => io.close(() => resolve(undefined)));
  }

  return {
    io,
    emitBatched,
    flushNow,
    setFlushInterval,
    broadcastConfigRevision,
    broadcastHealthStatus,
    getState,
    close,
  };
}

module.exports = {
  createRealtime,
  MAX_ROOMS_PER_SOCKET,
  MAX_INBOUND_EVENTS_PER_SEC,
  MAX_PENDING_ITEMS,
};
