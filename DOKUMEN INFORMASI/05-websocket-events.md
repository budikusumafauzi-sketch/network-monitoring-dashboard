# 05 — WebSocket (Socket.IO) Real-Time Events

## Purpose

Documents the authenticated Socket.IO WebSocket transport, room subscription protocol, `v1:*` event catalog, 1-second delta batching and backpressure guarantees, and a runnable Node.js verification client.

## Prerequisites

- Running stack (`https://localhost/health/ready` returns `200`).
- Valid JWT access token from `POST /api/auth/login`.
- Node.js with `socket.io-client` (installed in `backend/node_modules`).

## Exact values

| Item | Value | Notes |
|---|---|---|
| Endpoint URL | `wss://localhost/socket.io/` | Proxied by Nginx with `Upgrade`/`Connection` headers |
| Transport | `['websocket']` (upgrade over TLS) | `maxHttpBufferSize = 65536` (`WS_MAX_PAYLOAD`) |
| Handshake Auth | `auth: { token: "<jwt>" }` | Unauthenticated or revoked-session handshakes are rejected (`unauthorized`) |
| Multi-Replica Sync | `@socket.io/redis-adapter` on `redis:6379` | Proven cross-replica delivery with `localOnly: true` deduplication (`T-301`) |
| Flush / Batch Interval | `1000 ms` (`WS_FLUSH_MS`) | Coalesces bursts; enforces bounded pending queue & drop counter (`dropped_outbound`) |
| Verified Capacity | `500` concurrent clients soaked `30 min` (`1,800 s`) | `0` disconnects, `0` dropped outbound, ack `p50=0.46 ms`, `p95=1.67 ms` (`load-soak.json`) |

### Allowed Rooms (`v1:subscribe` / `v1:unsubscribe`)

- `page:overview`, `page:devices`, `page:topology`, `page:logs`, `page:alerts`, `page:settings`
- `device:<id>` (positive integer device ID)

### Event Catalog

| Direction | Event Name | Payload Summary |
|---|---|---|
| Client → Server | `v1:subscribe` | `{ rooms: string[] }` -> ack `{ ok, joined, rejected }` |
| Client → Server | `v1:unsubscribe` | `{ rooms: string[] }` -> ack `{ ok, left }` |
| Client → Server | `v1:rtt.ping` | `{ t: number }` -> ack `{ server_ts: number }` (drives topbar WS latency pill) |
| Server → Client | `v1:device.status` | `{ device_id, status, latency_ms, packet_loss_pct, changed_at }` |
| Server → Client | `v1:bandwidth.tick` | `{ ts, in_bps, out_bps, interface_id? }` |
| Server → Client | `v1:log.new` | `{ id, code, device_id, severity, event_class, message, occurred_at }` |
| Server → Client | `v1:alert.created` / `updated` / `resolved` | `{ id, code, severity, status, device_id, message, triggered_at }` |
| Server → Client | `v1:topology.update` | `{ nodes_updated, links_updated, as_of }` |
| Server → Client | `v1:config.revision` | `{ revision, updated_by, ts }` (triggers settings cache reload across replicas) |

## How to connect / use

Save and run this standalone verification snippet from the repository root:

```javascript
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // dev self-signed cert only
const { io } = require('./backend/node_modules/socket.io-client');

(async () => {
  // Demo-only account credentials (DATA_MODE=demo only)
  const login = await fetch('https://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'alex.rivera@noc.demo', password: 'DemoNoc!2026#Pass' }), // demo-only password
  }).then((r) => r.json());

  const socket = io('https://localhost', {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: login.access_token },
    rejectUnauthorized: false,
  });

  socket.on('connect', () => {
    socket.emit('v1:subscribe', { rooms: ['page:overview', 'page:alerts'] }, (ack) => {
      console.log('SUB_ACK:', JSON.stringify(ack));
      socket.emit('v1:rtt.ping', { t: Date.now() }, (pong) => {
        console.log('RTT_PONG:', JSON.stringify(pong));
        socket.disconnect();
      });
    });
  });

  socket.on('connect_error', (err) => {
    console.error('CONNECT_ERROR:', err.message);
    process.exit(1);
  });
})();
```

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

```json
{
  "subAck": {
    "ok": true,
    "joined": ["page:overview", "page:alerts"],
    "rejected": []
  },
  "pong": {
    "server_ts": 1797489336913
  }
}
```

## Common failures and fixes

- **`connect_error: unauthorized`:** token is missing, expired (> 15 min), or session was revoked. Re-authenticate via `POST /api/auth/login` or refresh token.
- **Room listed in `rejected`:** only allowlisted `page:*` and `device:<positive-int>` room names are accepted (Zod validation on every socket event).
- **WebSocket drops immediately behind a corporate reverse proxy:** ensure upstream proxy forwards `Upgrade: websocket` and `Connection: upgrade` headers and has read timeout ≥ 60 s (already configured in `infra/nginx/nginx.conf`).
