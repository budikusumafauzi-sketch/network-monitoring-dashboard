# ARCHITECTURE — System Architecture, Decisions, and Target Structure

| Item | Value |
|---|---|
| Version | 1.1 (2 Dec 2026) |
| Purpose | Explains **how** the system is built and how all components relate. Normative rules: `../RULES.md`. Product scope: `PRD.md`. Data model: `SCHEMA.md`. UI: `DESIGN.md`. |
| Style | **Modular monolith** with logically separated processes (api / worker / collector). **Not** microservices. |

---

## 1. Goals and principles

1. Keep the proven core stack (React/Vite, Node/Express, Sequelize/MySQL 8, JWT, Pino, Docker); strengthen, do not replace (R-GOV-05).
2. Every UI number has a traceable source (R-DATA-05…09).
3. Boring technology first; add components only with a technical reason (R-GOV-07). Kubernetes, API Gateway, ClickHouse, VictoriaMetrics, gRPC wait for measured triggers (§15).
4. One codebase, one image, three entrypoints: `server.js` (HTTP + Socket.IO), `worker.js` (queues, schedulers, evaluators), `collector.js` (UDP listeners). Shared modules in `src/`.
5. Stateless processes; shared state in Redis/MySQL (R-REL-03). Failure-tolerant: every dependency can disappear without data corruption (R-REL-14).
6. DEMO and LIVE are physically separate deployments of the same code (§5).

## 2. System context

```mermaid
flowchart LR
  subgraph Devices["Monitored network devices"]
    D1["Routers / Switches / Firewalls / APs / Servers"]
  end
  subgraph Platform["NOC platform (Docker Compose)"]
    WEB["web: Nginx + React SPA"]
    API["api: Express + Socket.IO"]
    WRK["worker: BullMQ workers + schedulers"]
    COL["collector: syslog / NetFlow / IPFIX / sFlow UDP"]
    DB[("MySQL 8")]
    RD[("Redis")]
  end
  subgraph Obs["observability profile (optional)"]
    PR["Prometheus"] --- GR["Grafana"]
    LK["Loki"] --- AL["Alloy"]
    TP["Tempo"]
  end
  USER["Browser: Admin / Operator / Triage"] -->|HTTPS, WSS| WEB
  WEB -->|/api, /socket.io| API
  API --> DB
  API --> RD
  WRK --> DB
  WRK --> RD
  COL --> RD
  WRK -->|ICMP, SNMPv3| D1
  D1 -->|Syslog UDP, NetFlow/IPFIX/sFlow UDP| COL
  WRK -->|Email, Slack, PagerDuty, Webhook| EXT["External notification services"]
  API -. metrics .-> PR
  WRK -. metrics .-> PR
  COL -. metrics .-> PR
  AL -. container logs .-> LK
  API -. OTLP traces .-> TP
```

## 3. Process model and components

| Process | Entry | Responsibility | Scales |
|---|---|---|---|
| **web** | Nginx image with built SPA (ADR-07) | TLS termination, static SPA, reverse proxy `/api` + `/socket.io`, rate/connection limits, security headers | N replicas (stateless) |
| **api** | `backend/server.js` | REST API, Socket.IO gateway, auth, validation, settings, serving history from MySQL/Redis, enqueueing user-triggered jobs (`poll-now`, exports) | N replicas behind Nginx (needs Redis adapter) |
| **worker** | `backend/worker.js` | BullMQ workers: ICMP probes, SNMP polling, discovery, ingest processing, alert evaluation, notifications, aggregation, maintenance (retention/archive); owns the schedulers | N replicas (jobs are idempotent; schedulers use `jobId`) |
| **collector** | `backend/collector.js` | UDP listeners (syslog, NetFlow v5/v9, IPFIX, sFlow): parse minimal envelope, validate exporter, enqueue to Redis queues, heartbeat | 1 per host/port (UDP) |
| **mysql** | `mysql:8.0` | System of record (inventory, settings, alerts, events, telemetry history, rollups, audit) | single (P3: replication) |
| **redis** | `redis:7-alpine` | Cache, device state, locks, rate limits, idempotency keys, BullMQ, Socket.IO adapter, counters | single (P3: Sentinel/Cluster) |

Logical modules inside `backend/src` (not separate processes): `auth`, `devices`, `monitoring` (icmp, snmp), `topology`, `events` (syslog/ingest), `flows`, `alerts` (engine, notifier), `aggregation` (rollups, health), `settings`, `retention`, `realtime`, `platform` (health, metrics, otel).

## 4. Data flows per source

| Source | Mechanism | Cadence (default) | Stored in | Feeds (UI) |
|---|---|---|---|---|
| **ICMP** | worker job per device using `ping` (3 probes, 0.2 s spacing, 2 s timeout) | `polling.interval_sec` = 5 s | `MonitoringChecks`, `DeviceStates` (+Redis state) | Overview, Devices, Topology, Alerts |
| **SNMPv3 — fast** | `net-snmp` get on flagged interfaces (`poll_class='fast'`) + CPU/memory | = polling interval, min 5 s | `InterfaceMetrics`, `DeviceMetrics` | Overview bandwidth, Topology link labels, Devices |
| **SNMPv3 — normal** | walk of `ifTable/ifXTable` for all monitored interfaces | 60 s | `InterfaceMetrics`, `DeviceInterfaces` | Devices details |
| **SNMPv3 — identity** | sysDescr/sysName/ENTITY-MIB model+firmware, capability probe | 300 s and on add | `Devices`, `DeviceStates.capabilities` | Devices, Firmware card |
| **Routing** (BGP/OSPF) | SNMP BGP4-MIB / OSPF-MIB when capability probe says supported | 60 s | `DeviceMetrics` | Overview "BGP Peers" |
| **Syslog** | UDP 5514 (+TCP optional) → parse RFC 3164/5424 → queue `ingest-events` | continuous | `EventLogs` (+ingest counters) | Logs, Overview event log |
| **App/monitor events** | alert engine, status transitions, system → `EventLogs` | on event | `EventLogs` | Logs |
| **NetFlow v5/v9, IPFIX, sFlow** | UDP 2055/6343 → decoder → queue `ingest-flows` (sampled/limited) | continuous | `TrafficFlows` | Topology raw diagnostics |
| **Application logs (Pino)** | Pino stream in api/worker/collector → bounded buffer → queue `ingest-events` (warn+ only; never blocks the process) | continuous | `EventLogs` (`source_type='application'`); full logs → Loki | Logs |
| **Topology** | SNMP LLDP-MIB / CDP cache + manual links (device-specific vendor API adapters are an extension point, implemented only for a device that needs it, ADR-25) | `discovery.interval_sec` = 60 s | `NetworkLinks`, `EventLogs` (changes) | Topology, Overview preview |
| **Alert engine** | evaluates rules on every state change/metric batch | event-driven + 5 s sweep | `Alerts`, `AlertEvents`, `OutboxEvents` | Alerts, Overview, Logs |
| **Aggregation** | rollups 1m/5m/1h/1d, health snapshot | every minute | `MetricRollups` | Overview charts, Alerts charts |

**ICMP cycle:** scheduler (BullMQ Job Scheduler, one per mode) enqueues a fan-out job each interval → one job per monitored device with `jobId = icmp:{deviceId}:{bucket}` where `bucket = floor(now/interval)` (idempotent) → worker takes `lock:probe:{id}` (`SET NX EX`) → probes → computes loss/RTT/jitter → writes `MonitoringChecks` batch + updates `DeviceStates` and Redis state atomically → on status change, evaluates alert rules (SKILL P-10) and publishes `device.state`.

**Bandwidth:** rate = `Δoctets × 8 / Δt` (bit/s) with `Δt` from real collection timestamps; counter-wrap and reset handling per R-DATA-10 (SKILL P-06; DESIGN §8.2).

**Honest degradation:** each device has `DeviceStates.capabilities` (`{icmp, snmp, cpu, memory, lldp, cdp, bgp, ospf, tcp, flows}` each `ok|unsupported|not_configured|error`). UI elements read this to choose between a value and a status chip.

## 5. DEMO and LIVE modes

| Aspect | DEMO | LIVE |
|---|---|---|
| `DATA_MODE` | `demo` | `live` |
| MySQL database | `DB_NAME_DEMO` | `DB_NAME` |
| Redis | DB index 1, prefix `demo:` | DB index 0, prefix `live:` |
| Collectors/pollers | **disabled** (no real network access) | enabled |
| Data creation | `db:seed:demo` (deterministic, SCHEMA §10) + deterministic replay ticker in worker (OQ-21) | real telemetry only |
| Users | demo accounts `@noc.demo` (documented, non-secret) | created by bootstrap CLI |
| UI | persistent **DEMO** badge | **LIVE** badge |
| Guard | refuses to start if `DATA_MODE=demo` DB lacks `demo` marker row | refuses to start if any `data_source='seed'` row or `@noc.demo` user exists (R-DATA-04) |

Compose profiles `demo` and `live` start the same images with different env; both can run simultaneously on different ports for side-by-side comparison. `GET /api/meta` returns `{ data_mode, version, revision }`; every aggregate response carries `{ data_mode, as_of, freshness, source }` (R-API-06).

## 6. Cache (Redis) and real-time (Socket.IO)

### 6.1 Redis key space (`{mode}` = `live|demo`)

| Key pattern | Type | TTL | Purpose |
|---|---|---|---|
| `{mode}:state:device:{id}` | hash | 5× interval | status, since, consecutive failures, last RTT, last check |
| `{mode}:lock:probe:{id}` | string NX | 2× probe timeout | per-device probe lock |
| `{mode}:ctr:if:{ifId}` | hash | 1 h | last counter values + timestamp for delta calc |
| `{mode}:cache:overview` | string JSON | 3 s | aggregated overview payload (stampede-safe: `SET NX` lock `…:lock`) |
| `{mode}:cache:devices:{hash}` | string JSON | 5 s | device list page by query hash |
| `{mode}:cache:topology` | string JSON | 10 s | topology graph |
| `{mode}:cache:settings` | string JSON | until revision changes | settings by revision |
| `{mode}:perm:user:{id}` | string JSON | 30 s | role/active flag for authorization |
| `{mode}:sess:revoked:{sid}` | string | access-token TTL | revoked session ids |
| `{mode}:rl:{scope}:{id}` | counters | window | rate limiting |
| `{mode}:idem:{key}` | string | 24 h | Idempotency-Key responses |
| `{mode}:ingest:{source}:{sec}` | counter | 2 h | raw ingest counters per severity/source → rollups |
| `{mode}:collector:{type}:{instance}` | hash | 3× heartbeat | collector heartbeat/stats |
| `bull-{mode}:*` | BullMQ | — | queues |

Redis is a cache and coordination layer, **never** the historical store (R-DATA, PRD §6.8). Cache invalidation: TTL for fast-changing keys; settings by `config.revision` bump (published on channel `{mode}:config`).

### 6.2 Socket.IO

- Transport: WebSocket (polling fallback disabled when behind a single Nginx; if multiple api replicas and polling is enabled, sticky sessions are required — default is WebSocket-only plus Redis adapter).
- Handshake: `auth: { token }` (access JWT). Verified like REST. Re-auth on token refresh via `v1:auth.refresh` event; disconnect on revocation.
- Limits: `maxHttpBufferSize` 64 KB, inbound 20 events/s/connection, ≤ 20 subscriptions, ping interval 10 s / timeout 20 s.
- Server push is **batched** every `realtime.flush_ms` (the Settings "Heartbeat Interval", 200–3000 ms, default 1000) and drops superseded updates (backpressure, R-REL-12).

| Direction | Event | Room | Payload (Zod-validated) | Frequency |
|---|---|---|---|---|
| S→C | `v1:overview.summary` | `page:overview` | health, counts, alerts, platform metrics (diff only) | ≤ 1 per flush |
| S→C | `v1:bandwidth.point` | `page:overview` | `{ts, in_bps, out_bps}` | per fast poll |
| S→C | `v1:device.state` | `page:devices`, `page:topology`, `device:{id}` | `{id,status,rtt_ms,uptime_s,error_code}` | on change |
| S→C | `v1:topology.link` / `v1:topology.node` | `page:topology` | link/node status + utilization | on change |
| S→C | `v1:log.batch` | `page:logs`, `page:overview` | array ≤ 100 events | per flush |
| S→C | `v1:alert.created/updated/resolved` | `page:alerts`, `page:overview` | alert summary | on change |
| S→C | `v1:health.status` | all | `NOMINAL|DEGRADED|DOWN` + reasons | on change |
| S→C | `v1:config.revision` | all | `{revision}` | on settings save |
| C→S | `v1:subscribe` / `v1:unsubscribe` | — | `{rooms:[…]}` (authorized per role) | — |
| C→S | `v1:rtt.ping` | — | ack callback (measures topbar RTT) | every 10 s |

Frontend integration pattern (SKILL P-17): REST via TanStack Query for the first load; socket events patch the query cache; on reconnect, refetch.

## 7. Authentication, sessions, RBAC

**Flow**

```mermaid
sequenceDiagram
  participant B as Browser
  participant N as Nginx
  participant A as API
  participant R as Redis
  participant D as MySQL
  B->>A: POST /api/auth/login (email, password)
  A->>R: check lockout + rate limit
  A->>D: load user, bcrypt compare
  A->>D: insert RefreshTokens(family, hash), AuditLogs
  A-->>B: access JWT (15 min, in body) + refresh cookie (HttpOnly, Strict)
  B->>A: API calls with Authorization: Bearer
  A->>R: permission cache + revoked-session check
  B->>A: POST /api/auth/refresh (cookie, X-Requested-With)
  A->>D: rotate token (old revoked, new issued, same family)
  Note over A,D: reuse of a rotated token revokes the whole family
  A-->>B: new access JWT + new refresh cookie
```

- Idle session timeout (`security.session_timeout_min`, default 30) is enforced from `RefreshTokens.last_used_at`; access tokens are 15 min.
- CSRF: refresh/logout use `SameSite=Strict` cookie **and** require header `X-Requested-With: noc` (double protection); other endpoints use bearer tokens (not cookies) so they are not CSRF-prone.
- MFA FIDO2 (P2, T-208): `WebAuthnCredentials`; enforced per `security.mfa_enforced`.

**Permission matrix** (single source `config/permissions.js`; backend enforces). `User` is the default role of self-registered and legacy accounts (read-only).

| Permission | Admin | Operator | Triage | User |
|---|:-:|:-:|:-:|:-:|
| View Overview / Devices / Topology / Logs / Alerts (incl. history) / Settings (read; secrets never returned) | ✔ | ✔ | ✔ | ✔ |
| Poll Now | ✔ | ✔ | ✖ | ✖ |
| Acknowledge alert / Escalate | ✔ | ✔ | ✔ | ✖ |
| Assign operator / Mark resolved / Ack Warnings (bulk) | ✔ | ✔ | ✖ | ✖ |
| Export (CSV/JSON/Snapshot) | ✔ | ✔ | ✖ | ✖ |
| View alert rules / thresholds | ✔ | ✔ | ✔ | ✔ |
| Edit alert rules / thresholds | ✔ | ✖ | ✖ | ✖ |
| Device/subnet/credential CRUD, manual topology edits, discovery | ✔ | ✖ | ✖ | ✖ |
| Save Settings, notification channels (incl. test send), SLA, retention | ✔ | ✖ | ✖ | ✖ |
| Manage users and roles, MFA policy | ✔ | ✖ | ✖ | ✖ |
| View Audit Trail | ✔ | ✖ | ✖ | ✖ |

## 8. Security layers and rate limits

| Layer | Control |
|---|---|
| Edge (Nginx) | TLS 1.2/1.3, HSTS, CSP, `client_max_body_size 1m`, `limit_req` 20 r/s burst 40 per IP on `/api`, 5 r/s on `/api/auth`, `limit_conn` 30/IP, proxy timeouts, WebSocket upgrade only on `/socket.io` |
| API (Helmet, CORS) | Helmet defaults + `hsts`, CORS allowlist (`CORS_ORIGINS`), `X-Request-Id`, body limit 256 KB |
| Rate limits (Redis store, `express-rate-limit` + `rate-limit-redis`) | global 300/min/IP · authenticated 600/min/user · login 10/15 min/IP and 5 failures/15 min/email → lock · refresh 30/min/IP · `poll-now` 6/min/user · exports 10/h/user · search 120/min/user · settings writes 30/min/user |
| Collectors | syslog ≤ 2,000 msg/s per source IP; flows ≤ 5,000/s per exporter; excess dropped and counted (`noc_ingest_messages_total{outcome="dropped"}`) |
| Validation | Zod for bodies, env, socket payloads; express-validator for params/query/headers (ADR-04); allowlists for sort/filter fields |
| Secrets | env only; AES-256-GCM for stored credentials (`enc:v1:<kid>:…`, key `APP_ENCRYPTION_KEY`, rotation via `kid`) |
| Webhooks | https only, host allowlist, no redirects, 8 s timeout, HMAC signature (generic endpoint) |
| Containers | non-root, `cap_drop: ALL`, `no-new-privileges`, read-only rootfs where possible, resource limits |

DDoS: Nginx limits and upstream WAF/CDN are the mitigation; app limits are a second line only (R-SEC-16).

## 9. Timeouts, retries, queues, concurrency

**Timeout budget** (R-REL-01)

| Operation | Timeout | Notes |
|---|---|---|
| Nginx proxy read/send | 60 s (WebSocket 3600 s) | |
| API request (`server.requestTimeout`) | 30 s | |
| DB connect / acquire / query | 10 s / 10 s / 10 s (`MAX_EXECUTION_TIME` on SELECT) | |
| ICMP probe / cycle | 2 s / 5 s | |
| SNMP request / job | 3 s × 2 retries (backoff+jitter) / 20 s | |
| Notification HTTP / SMTP | 8 s / 15 s | |
| Queue job (default) | 30 s | per queue below |
| Syslog parse budget | 100 ms/msg | over budget → dead-letter counter |
| WebSocket ack | 5 s | |
| Graceful shutdown | 25 s (`stop_grace_period` 30 s) | |

**Retries**: exponential backoff `delay = min(cap, base·2^n) · rand(0.5…1.5)`; max attempts per queue below (R-REL-02).

**Queue catalog** (BullMQ, prefix `bull-{mode}`; all with `removeOnComplete: 1000`, `removeOnFail: 5000`)

| Queue | Producer | Concurrency | Attempts / base backoff | Timeout | `jobId` pattern |
|---|---|---|---|---|---|
| `icmp-probe` | scheduler fan-out, `poll-now` | 20 | 1 (next cycle retries) | 10 s | `icmp:{deviceId}:{bucket}` |
| `snmp-poll` | scheduler fan-out | 10 | 3 / 2 s | 20 s | `snmp:{deviceId}:{class}:{bucket}` |
| `discovery` | scheduler, Settings change | 2 | 3 / 5 s | 120 s | `disc:{subnetId|deviceId}:{bucket}` |
| `ingest-events` | collector | 2 | 5 / 1 s | 10 s | `evt:{dedupHash}` |
| `ingest-flows` | collector | 4 | 3 / 1 s | 5 s | `flw:{dedupHash}` |
| `alert-eval` | state changes, 5 s sweep | 2 | 3 / 1 s | 10 s | `ae:{ruleId}:{targetId}:{bucket}` |
| `notify` | outbox dispatcher | 5 | 6 / 5 s (cap 5 min) | 15 s | `ntf:{alertId}:{channelId}:{kind}:{seq}` |
| `aggregate` | scheduler | 1 per resolution | 3 / 5 s | 60 s | `agg:{res}:{bucket}` |
| `maintenance` | scheduler | 1 | 2 / 30 s | 600 s | `mnt:{task}:{day}` |
| `export` | api (> 5,000 rows) | 2 | 1 | 120 s | `exp:{idempotencyKey}` |

Concurrency protections: per-device lock, global concurrency caps above, SNMP session per device reused within a job and closed in `finally`, outbound HTTP via a bounded `undici`/`https` agent (`keepAlive`, `maxSockets` 50).

**Transactional outbox** (ADR-15): alert/state changes write domain rows + `OutboxEvents` in one MySQL transaction; a dispatcher (worker) publishes to Socket.IO/notify queue and marks rows published; consumers are idempotent via `jobId`/`delivery_key`.

## 10. Deployment topology

**Compose services**

| Service | Image/build | Profile | Ports (host→container) | Networks | Volumes | Notes |
|---|---|---|---|---|---|---|
| `web` | build `frontend/Dockerfile` (Nginx + SPA) | all | 80→80 (redirect), 443→443 | edge | certs (ro) | only public entry |
| `api` | build `backend/Dockerfile` | demo, live | none (dev: 127.0.0.1:5000) | edge, backend | — | metrics 9101 internal |
| `worker` | same image, `node worker.js` | demo, live | none | backend | `archive` | metrics 9102 internal |
| `collector` | same image, `node collector.js` | live | 514/udp→5514, 2055/udp, 6343/udp | backend | — | option `network_mode: host` on Linux; metrics 9103 |
| `mysql` | `mysql:8.0` | all | dev only 127.0.0.1:3306 | backend | `mysql_data` | `--default-authentication-plugin` not forced; utf8mb4; slow log on |
| `redis` | `redis:7-alpine` | all | none | backend | `redis_data` | `maxmemory` + `allkeys-lru` only for cache DB; AOF everysec |
| `prometheus`, `grafana`, `loki`, `alloy`, `tempo`, `node-exporter`, `mysqld-exporter`, `redis-exporter`, `cadvisor` | official images | observability | grafana 3000, prometheus 9090 (internal/optional publish) | observability, backend | named volumes | provisioned as code |

Networks: `edge` (web↔api), `backend` (api, worker, collector, mysql, redis), `observability`. ICMP needs `sysctls: net.ipv4.ping_group_range: "0 2147483647"` on worker (R-INF-04). Files: `docker-compose.yml` (base), `docker-compose.override.yml` (dev), `docker-compose.prod.yml` (prod).

**Fixed ports**: web 80/443 · api 5000 · metrics 9101/9102/9103 · syslog 5514/udp (host 514) · NetFlow/IPFIX 2055/udp · sFlow 6343/udp · MySQL 3306 · Redis 6379 · Prometheus 9090 · Grafana 3000 · Loki 3100 · Tempo 3200 (OTLP/HTTP 4318).

**Environment matrix** (R-INF-10): one codebase, four environments, separated configuration.

| Environment | `APP_ENV` | Compose files | Env file (git-ignored) | Typical `DATA_MODE` | TLS | Where it runs |
|---|---|---|---|---|---|---|
| development | `development` | base + override (automatic) | `.env` | demo (or live on a Linux lab host) | self-signed (`gen-dev-cert.sh`) | developer machine |
| test | `test` | base + `--profile test` (simulators) | `.env.test` / CI variables | demo | none or self-signed | CI jobs, local test runs |
| staging | `staging` | base + prod | `.env.staging` | live against lab devices (or demo) | real/internal-CA certificate | GitHub environment `staging` |
| production | `production` | base + prod | `.env.production` | live | real certificate | GitHub environment `production` |

`.env.*` files are never committed; each has a matching documented section in `.env.example`.

**Environment groups** (validated by Zod in `config/env.js`; all documented in root `.env.example`): `APP_ENV`, `WS_MAX_PAYLOAD`, `RETENTION_*` and `MONITORING_*` defaults (overridable in Settings), `DB_SSL`/`DB_SSL_CA` (R-SEC-14),  `NODE_ENV, DATA_MODE, PORT`; `DB_HOST/PORT/NAME/NAME_DEMO/USER/PASSWORD, DB_POOL_MAX`; `REDIS_URL`; `JWT_SECRET, JWT_ISSUER, JWT_AUDIENCE, ACCESS_TTL_MIN, REFRESH_TTL_DAYS, APP_ENCRYPTION_KEY, LOG_ANON_SALT`; `CORS_ORIGINS`; `RATE_LIMIT_*`; `SNMP_*` defaults; `SYSLOG_PORT, FLOW_PORTS`; `SMTP_*`; `WEBHOOK_ALLOWED_HOSTS`; `LOG_LEVEL`; `OTEL_*`; `TLS_CERT_PATH, TLS_KEY_PATH`; `BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_PASSWORD` (first run only).

**Scaling path** (§15, `T-301`, `R-INF-06`, `R-DB-05`): default deployments stay strictly single-instance (`1 api`, `1 worker`, `1 collector` in LIVE; `DB_POOL_MAX` sum `25 + 15 + 5 = 45` = `30.0%` of MySQL `--max_connections=150`). When scaling triggers are met, enable the opt-in scale overlay (`docker compose -f docker-compose.yml -f docker-compose.scale.yml --profile demo|live --profile scale up -d`), which adds `api-2` and `worker-2`, mounts health-aware `least_conn` Nginx upstream (`infra/nginx/nginx.scale.conf`), relies on the Socket.IO Redis adapter (`localOnly: true` for worker Redis Pub/Sub fan-out to prevent duplicate delivery), and caps per-service DB pools at `api=20`, `api-2=20`, `worker=15`, `worker-2=15`, `collector=5` (`sum = 75` = `50.0%` of `150`; `+ 5` exporter/admin reserve = `80 <= 105` = `53.3% <= 70%` ceiling).

## 11. Observability

- **Logs**: Pino JSON → stdout → Grafana Alloy → Loki (retention 30 d). Field set: `time, level, msg, req_id, trace_id, mode, service`.
- **Traces**: OpenTelemetry (`@opentelemetry/sdk-node` + auto-instrumentations; OTLP/HTTP → Tempo). Loaded first via `--require ./src/platform/otel.js`. `trace_id` is stored in `EventLogs.trace_id` and shown in the Logs Inspector.
- **Metrics (Prometheus)** — mandatory catalog (R-OBS-03):

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `noc_http_request_duration_seconds` | histogram | method, route, status | API latency |
| `noc_db_pool_size`, `noc_db_pool_in_use`, `noc_db_pool_waiting` | gauge | process | pool saturation |
| `noc_queue_jobs` | gauge | queue, state | backlog |
| `noc_poll_duration_seconds` | histogram | type | collection cycle time |
| `noc_poll_failures_total` | counter | type | failures |
| `noc_ingest_messages_total` | counter | source, outcome(ok/dropped/parse_error) | ingest |
| `noc_collector_up` | gauge | type | collector heartbeat |
| `noc_ws_connections` | gauge | — | Socket.IO clients |
| `noc_tls_cert_expiry_seconds` | gauge | host | certificate expiry (T-210) |
| `nodejs_*`, `process_*` (default) | — | — | heap, event-loop lag, GC, fds |

- **Infra metrics**: node-exporter (CPU, memory, disk I/O and write latency, `TCP`/`TIME_WAIT` sockets), mysqld-exporter (connections, slow queries, InnoDB), redis-exporter (memory, evictions), cAdvisor (container CPU/mem/OOM).
- **Provisioned alerts** (Prometheus rules → Grafana alerting): event-loop lag > 0.2 s for 5 m; DB pool in-use > 80% for 5 m; any queue `waiting` > 1,000 for 5 m or `failed` growth; collector down > 1 m; disk usage > 80%; disk write latency p95 > 50 ms for 10 m; container OOM kill; 5xx ratio > 2% for 5 m; MySQL connections > 70% of max; cert expiry < 14 d; HTTP request rate > 3× the 1-hour baseline for 5 m (traffic-anomaly / request-spike alert, R-SEC-16).
- **UI platform metrics**: "Control Plane CPU" = host/cgroup CPU of the platform; "Telemetry Buffer" = Redis `used_memory / maxmemory` (OQ-04).
- **Health**: `/health/live`, `/health/ready` (DB, Redis, queue ping, worker heartbeat, collector heartbeats, WebSocket gateway, disk); Nginx serves `/healthz` for frontend availability. `SYS NOMINAL` derives from readiness.

## 12. Target repository structure and file budget

```
/
├─ AGENTS.md  RULES.md  README.md  LICENSE  .gitignore  .env.example  .nvmrc
├─ docker-compose.yml  docker-compose.override.yml  docker-compose.prod.yml
├─ .agents/skills/noc-engineering/SKILL.md
├─ .github/  workflows/ci.yml  workflows/deploy.yml  dependabot.yml
├─ docs/  PRD.md ARCHITECTURE.md SCHEMA.md DESIGN.md WORKFLOW.md TASK.md TODO.md  "DESIGN MASTER"/
├─ DOKUMEN INFORMASI/            # created in the final step (T-902); _local/ is git-ignored
├─ infra/  nginx/nginx.conf  prometheus/{prometheus.yml,rules.yml}  grafana/{provisioning/,dashboards/*.json}
│          loki/loki.yml  alloy/config.alloy  tempo/tempo.yml
├─ scripts/  backup.sh restore.sh gen-secrets.sh gen-dev-cert.sh verify-chain.sh
├─ backend/
│  ├─ server.js  worker.js  collector.js  .sequelizerc  Dockerfile  .dockerignore  package.json
│  ├─ migrations/   (≤ 16 files, SCHEMA §11)
│  ├─ seeders/      demo.js  initial.js
│  ├─ src/
│  │  ├─ config/     env.js database.js redis.js permissions.js
│  │  ├─ models/     index.js auth.js inventory.js telemetry.js events.js system.js
│  │  ├─ middleware/ auth.js security.js validate.js errorHandler.js
│  │  ├─ routes/     auth.js devices.js topology.js logs.js alerts.js settings.js overview.js system.js
│  │  ├─ controllers/ (thin, one per route file)
│  │  ├─ services/   auth.js icmp.js snmp.js discovery.js bandwidth.js health.js alertEngine.js notifier.js
│  │  │              syslog.js flows.js aggregator.js retention.js settings.js logs.js topology.js export.js
│  │  ├─ queue/      queues.js workers.js schedulers.js outbox.js
│  │  ├─ realtime/   socket.js
│  │  ├─ collectors/ syslogServer.js flowServer.js decoders.js (netflow v5/v9, ipfix, sflow)
│  │  ├─ platform/   otel.js metrics.js health.js
│  │  └─ utils/      logger.js crypto.js time.js prng.js
│  └─ tests/        unit/ integration/ fixtures/
└─ frontend/
   ├─ index.html  vite.config.ts  tsconfig.json  Dockerfile  package.json
   └─ src/
      ├─ main.tsx  App.tsx
      ├─ styles/      tokens.css global.css
      ├─ lib/         api.ts socket.ts schemas.ts format.ts queryKeys.ts
      ├─ app/         providers.tsx AuthContext.tsx
      ├─ components/  shell/{AppShell,Sidebar,Topbar,GlobalSearch}.tsx
      │               ui/{Card,Chip,Badge,Toggle,Button,Select,Slider,Modal,Drawer,Table,Skeleton,DataStateChip,ModeBadge}.tsx
      │               charts/{AreaChart,Donut,Gauge,Sparkbars,SpikeCurve}.tsx
      └─ pages/       overview/ devices/ topology/ logs/ alerts/ settings/ login/  (each: index.tsx + parts)
```

**Budget** (R-CODE-02): backend `src/` ≤ 75 files, frontend `src/` ≤ 70 files, migrations ≤ 16. **Deleted in T-002/T-120:** `frontend/src_backup/`, `frontend/{App.jsx,main.jsx,App.css,index.css}`, `frontend/src/main.js`, old `Dashboard*.jsx`, `RegisterPage`, `backend/structure.txt`, `backend/sql/init.sql` (replaced by migrations), `backend/.env`, all tracked `node_modules/`.

**Dependency baseline** (R-GOV-05/07). Keep existing **majors** (express 4, sequelize 6, mysql2 3, bcrypt 5, jsonwebtoken 9, node-cron 3, ping 0.4, pino 8, react 18, react-router-dom 6, vite 5, chart.js 4, react-chartjs-2 5, axios 1). Reference versions of **new** packages checked with `npm view` on 2 Dec 2026 (re-verify at install; pin to the compatible major):

| Package | Reference | Purpose | Note |
|---|---|---|---|
| `socket.io` / `socket.io-client` | 4.8.4 | real-time | + `@socket.io/redis-adapter` 8.3.0 |
| `ioredis` | via BullMQ's own dependency | Redis client | use the version BullMQ resolves |
| `bullmq` | 6.x | queues, schedulers | use `upsertJobScheduler` |
| `zod` | 4.x | validation | shared schemas |
| `helmet` | 8.x | headers | |
| `express-rate-limit` / `rate-limit-redis` | 8.x / 6.x | limits | verify peer compat |
| `net-snmp` | 3.x | SNMPv3 | pure JS |
| `nodemailer` | 10.x (MIT-0) | email channel | |
| `prom-client` | 15.x | metrics | |
| `@opentelemetry/sdk-node`, `auto-instrumentations-node` | 0.30x / 0.83 | tracing | require Node ≥ 22.15 |
| `@tanstack/react-query` | 5.x | server state | |
| `@xyflow/react` | 13.x | topology | |
| `@simplewebauthn/server` / `browser` | 14.x | FIDO2 (P2) | |
| `@fontsource/space-grotesk`, `/jetbrains-mono`, `/material-symbols-outlined` | 5.x (OFL) | self-hosted fonts/icons | |
| `typescript`, `vitest`, `supertest`, `eslint`, `autocannon` | latest compatible | dev | verify engines vs Vite 5 |

Rejected: `node-netflowv9` (GPLv2, stale) → in-house decoder (ADR-08). Moved to devDependencies: `nodemon`, `sequelize-cli`, `pino-pretty` (existing misplacement; Pino Pretty is development output only). **Kept as-is:** `express-validator` (see ADR-04) and **Express 4** (Express 5 makes `req.query` read-only, which breaks express-validator sanitizers; upgrade only as an explicit task).

**Node baseline:** Node.js 22 LTS (≥ 22.15, satisfies OpenTelemetry). Existing Dockerfiles use end-of-life Node 18. CI matrix may add Node 24 after tests pass.

## 13. As-is analysis (verified defects in the existing repo)

Verified by cloning, running, and inspecting the repo on 1–2 Dec 2026.

| ID | Defect | Evidence | Fix task |
|---|---|---|---|
| D-01 | 14,943 `node_modules` files committed (backend 6,263; frontend 8,680) → `bcrypt` native binary mismatch ("invalid ELF header") | `git ls-files` | T-002 |
| D-02 | `backend/.env` committed (`DB_USER=root`, empty password, `JWT_SECRET=supersecret`) | `git ls-files` | T-002, T-004 |
| D-03 | `startMonitoring()` exported but **never called** → no pings, logs, or alerts ever | grep `server.js`/`app.js` | T-102 |
| D-04 | `deviceController` is stubs with hardcoded data; DB empty while UI shows 3 devices | file + SQL count 0 | T-101 |
| D-05 | `GET /api/devices` is unauthenticated | curl without token → 200 | T-011 |
| D-06 | Register accepts `role` from body → anyone becomes admin | reproduced: `role:"admin"` → admin | T-010 |
| D-07 | `protect` logs the Authorization header (`console.log("AUTH HEADER:")`); `req.user` may be null; no 401 for missing user | code | T-011 |
| D-08 | `app.use(cors())` wildcard; no Helmet, no rate limit, no body limit | `app.js` | T-012 |
| D-09 | Pino always uses `pino-pretty` (not JSON); logger unusable for Loki | `logger.js` | T-005 |
| D-10 | Dockerfiles: Node 18 (EOL), root user, `npm install`, no `.dockerignore`, no healthcheck | files | T-020 |
| D-11 | `docker-compose.yml`: `MYSQL_USER: ${DB_USER}` with `DB_USER=root` is rejected by the MySQL image; obsolete `version:`; DB port published; frontend `VITE_API_BASE_URL` set as runtime env but Vite bakes it at build time | file | T-020 |
| D-12 | `sequelize` never connects/migrates at boot; schema only via `sql/init.sql`; no pool config; DB `root`/empty password | `database.js`, compose | T-006 |
| D-13 | In-memory `Map` for device status (breaks with multiple processes) | `monitoringService.js` | T-102 |
| D-14 | Device `userId` FK `ON DELETE CASCADE` (deleting a user deletes devices); alerts scoped per-user (design needs org-wide NOC view) | models | SCHEMA §11, T-101 |
| D-15 | Frontend: single plain page, no router wired (`App.jsx` renders only `DashboardPage`); Login/Register/DeviceManagement pages unreachable; duplicate files (`src_backup/`, root `App.jsx`, `main.jsx`, `src/main.js`); `localStorage` token | tree | T-019, T-120 |
| D-16 | `nodemon` and `sequelize-cli` in `dependencies`; no tests (`npm test` is a stub); no lockfile discipline in Docker | `package.json` | T-003, T-021 |
| D-17 | README claims 5-second pinging and alerts that never run | README vs D-03 | T-904 |
| D-18 | Error handler / register return raw `error.message` to clients | code | T-012 |
| D-19 | `express-validator` covers only 3 routes; no validation on device update/IDs and no payload schemas | code | T-013 |
| D-20 | Public repo history exposes the above secrets | git log | T-002 |

## 14. Architecture Decision Records (ADR)

Format: context → decision → consequences. The agent adds new ADRs here (R-DOC-06) without asking.

- **ADR-01 Modular monolith, three entrypoints, one image.** Context: file economy + owner mandate against premature microservices. Decision: `api`, `worker`, `collector` share `src/`. Consequence: simple deploy; scale by replicas; UDP listeners isolated from API latency.
- **ADR-02 Mode isolation by deployment.** Separate DB + Redis index + prefix per `DATA_MODE`, guard at startup. Rejected: runtime toggle and `is_demo` column filters (risk of leakage, query overhead). Consequence: migrations run on both DBs; `data_source` still recorded on every row.
- **ADR-03 Auth.** Short JWT in memory + opaque rotating refresh cookie; role loaded from DB; static permission matrix for 3 fixed roles (no `Roles`/`Permissions` tables — over-engineering for 3 roles).
- **ADR-04 Validation split (revised after the compliance review).** The owner lists `express-validator` among the technologies to retain and asks for Zod for JSON payloads and environment variables. Decision: **Zod** validates JSON bodies, env, Socket.IO payloads, and frontend runtime data (types via `z.infer`); **express-validator** validates route params, query strings, and headers (existing usage kept and extended). Boundary rule: no field is validated by both (R-CODE-07). Both feed one error format (`VALIDATION_ERROR` with `details`).
- **ADR-05 Time-series in MySQL with rollups.** Raw 7 d, rollups tiered; VictoriaMetrics/ClickHouse only at §15 triggers.
- **ADR-06 Real-time design.** REST for history, Socket.IO for deltas; batching + backpressure; Redis adapter.
- **ADR-07 `web` = Nginx + built SPA in one container.** Merges the "frontend" and "Nginx" services (fewer containers/files); `/api` same-origin → no frontend runtime env, no CORS in prod.
- **ADR-08 In-house NetFlow v5/v9/IPFIX decoder.** `node-netflowv9` is GPLv2 and stale → incompatible with MIT. sFlow v5: evaluate `sflow` (MIT; verify scope and maintenance via `npm view` and source review); if unsuitable write a minimal flow-sample decoder. Decoder code lives in `collectors/decoders.js`; template cache bounded.
- **ADR-09 Secret storage.** AES-256-GCM with versioned key id; bcrypt/SHA-256 for hashes.
- **ADR-10 Observability profile.** Prometheus, Grafana, Loki + Grafana Alloy (Promtail's successor), Tempo, exporters; optional, provisioned as code; does not replace the main UI.
- **ADR-11 Node 22 LTS baseline; keep existing majors.** Upgrades are explicit tasks.
- **ADR-12 TypeScript gradual.** Frontend new modules in TS; backend JS + JSDoc `@ts-check`.
- **ADR-13 Remediation = webhook only.** The app never configures devices (R-SEC-19).
- **ADR-14 Cold archive = local NDJSON.gz** with optional S3-compatible adapter.
- **ADR-15 Transactional outbox** for alert → WebSocket/notification delivery (no distributed transactions).
- **ADR-16 Telemetry tables keep FKs initially**; if partitioning is introduced later (MySQL partitioned tables cannot have FKs) FKs are dropped for those tables in that migration.
- **ADR-17 Interface polling classes.** Only `fast` interfaces (uplinks, ≤ 100) polled at the polling interval; others at 60 s; prevents unbounded write rates.
- **ADR-18 Syslog persistence policy (tuned in T-fix-16, NFR-PERF-04).** Messages are parsed, normalized, severity-mapped; identical (device, normalized message) within 60 s are collapsed (`occurrence_count`); syslog severity 7 (debug) dropped by default (`logs.min_persist_severity`). Raw ingest counters are kept separately (they drive "Ingest Rate" and the velocity chart). *T-fix-16 sustained latency tuning:* eliminating size-triggered micro-batches (`SYSLOG_BATCH_SIZE=1000`, `SYSLOG_FLUSH_MS=500`), committing each batch inside a single `READ COMMITTED` transaction (500-row chunk upsert, `ingest-events` `concurrency=2`, `timeoutMs=10000`), and applying ACID-preserving MySQL 8 InnoDB sizing (`--innodb_buffer_pool_size=512M`, `--innodb_redo_log_capacity=536870912`, `--innodb_io_capacity=1000`, `--innodb_io_capacity_max=4000`, preserving `innodb_flush_log_at_trx_commit=1` & `sync_binlog=1`) cut 10-minute sustained `2,000 msg/s` end-to-end `p95` from `20,462 ms` down to **`787 ms`** (`p50=545 ms`, `p99=5,513 ms`, `1,200,000/1,200,000` processed, `0` dropped, `Innodb_log_waits=0`; 15 s `5,000 msg/s` burst `p95=304 ms`; full evidence in `DOKUMEN INFORMASI/_evidence/load-soak.json`). Note: rare `p99` (`5.5 s`) spikes reflect Docker Desktop virtual-disk sync jitter under concurrent background writes; native Linux NVMe SSD hosts stay well below `1 s` at `p99`.
- **ADR-19 Kubernetes readiness checklist (T-302; NO manifests).** *Context:* `ARCH §15` sets the Kubernetes trigger at `> 3` hosts needed or Compose unable to meet rollout/HA requirements. Single-host Docker Compose (`--profile demo|live|observability`) plus the opt-in `--profile scale` overlay (`T-301`: `2 api + 2 worker`) satisfies all measured targets (`1,116 req/s` overview, `500` WS 30-min soak, `2,000 msg/s` syslog 10-min + `4,967 msg/s` burst, `4,990 flows/s` end-to-end, `Max_used_connections=53 <= 105`), so **trigger is NOT MET**. *Decision:* Keep Docker Compose only; **no Kubernetes manifests are created** (`R-INF-07`). Before adopting Kubernetes once `> 3` hosts or multi-node HA is required, close six concrete readiness gaps: (1) **Probes:** `api` exposes `/health/live` & `/health/ready` (2 s bounded pings) and `web` exposes `/healthz`; add lightweight HTTP `/healthz` probes on `worker` (`:9102`) and `collector` (`:9103`) to replace `docker exec` Redis checks, and set `terminationGracePeriodSeconds >= 35` to cover the 25 s graceful shutdown window. (2) **Config externalization:** Move non-secret env vars (`DATA_MODE`, `DB_HOST`, `REDIS_URL`, `CORS_ORIGINS`, `OTEL_*`, per-service `DB_POOL_MAX`) into `ConfigMap`; dynamic settings already live in MySQL `SystemSettings` with Redis Pub/Sub `config.revision` sync. (3) **Secrets:** Replace `.env.*` with External Secrets Operator / Vault / cloud KMS injecting `JWT_SECRET`, `APP_ENCRYPTION_KEY`, `DB_PASSWORD`, `DB_MIGRATE_PASSWORD`, `LOG_ANON_SALT`, `GRAFANA_ADMIN_PASSWORD`, and cert-manager TLS `Secret`s (mounting ONLY `tls.crt` read-only into `api` per `T-210`, never `tls.key`). (4) **Stateful storage & databases:** Migrate MySQL 8 to managed RDS/Cloud SQL or StatefulSet with automated encrypted backups (`R-DB-12`); run Redis 7 on Sentinel/Cluster retaining `--maxmemory-policy noeviction` for BullMQ; switch cold archive `/app/archive` from local PVC to S3-compatible object storage (SigV4 adapter already implemented in `T-203`). (5) **Passive UDP telemetry (`514/udp`, `2055/udp`, `6343/udp`) & ICMP:** Default `kube-proxy` SNAT masks exporter source IPs and breaks `R-DATA-13` allowlist attribution — expose `collector` via UDP `LoadBalancer` with `externalTrafficPolicy: Local` (MetalLB/NLB) or a `DaemonSet` using `hostNetwork: true` restricted by `NetworkPolicy` to authorized `MonitoredSubnets`; permit non-root ICMP on `worker` via kubelet-allowlisted `securityContext.sysctls: net.ipv4.ping_group_range="0 2147483647"` (or explicit `CAP_NET_RAW`). (6) **HA & guardrails:** Add `PodDisruptionBudget` (`minAvailable: 1`), `HorizontalPodAutoscaler` strictly capped so `sum(maxReplicas * DB_POOL_MAX) <= 0.70 * max_connections` (`R-DB-05`), `NetworkPolicy` replicating `edge`/`backend`/`observability` segmentation, and hardened `securityContext` (`runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`). *Consequence:* Zero premature K8s operational overhead today; clear, auditable migration checklist when host count exceeds 3.
- **ADR-20 Dedicated API Gateway decision (T-303; NOT adopted now).** *Context:* `ARCH §15` triggers a dedicated API Gateway (Kong, Envoy Gateway, APISIX) only when `> 3` distinct backend API services exist or external third-party API consumers require per-consumer plans, API keys, and quotas. Measured current state: **1** modular monolith API (`backend/app.js`, `ADR-01`) serving only the first-party SPA (`web`) behind hardened `nginxinc/nginx-unprivileged` (`infra/nginx/nginx.conf` / `nginx.scale.conf`: TLS 1.2/1.3, HSTS, strict CSP, `limit_req`/`limit_conn`, `/metrics` 404 isolation, WebSocket upgrade, `least_conn` health-aware upstream balancing) plus Express layered Redis rate limiters (`T-012`, `T-fix-8`). Live edge rate-limit proof (`T-fix-11`): `350` requests -> `48` `2xx` + `302` `429` + `0` other errors; multi-instance Nginx balancing (`T-301`): exact `25`/`25` split across `api` & `api-2`. **Trigger is NOT MET.** *Decision:* **Do NOT adopt a dedicated API Gateway now** (`R-INF-07`, `R-BAN-03`). Retain Nginx + Express layered defense. *Consequence:* Avoids extra control-plane DB/runtime, latency hop, and security surface; re-evaluate only if `> 3` independent API services or external multi-consumer API plans are introduced.
- **ADR-21 Time-series and flow analytics store thresholds — VictoriaMetrics & ClickHouse (T-304; NOT adopted now; empirical trigger plan).** *Context:* `ARCH §15` sets adoption triggers at MySQL rollup query `p95 > 500 ms` after index tuning or raw+rollup storage growth `> 100 GiB/month` (VictoriaMetrics), and sustained flow ingest `> 20,000 flows/s` or flow analytics beyond the raw drawer (ClickHouse). Evaluated on a realistic multi-million-row scratch benchmark DB (`noc_p3_bench`, dropped post-run; full JSON in `DOKUMEN INFORMASI/_evidence/p3-scale-benchmark.json`) using exact production schemas and `0009`/`0011`/`0014` indexes — **NOT** the small 58-device DEMO dataset:
  - *Measured `MetricRollups` (`5,850,480` rows: `500` devices × `7d` `1m` + `5,000` interfaces × `2` metrics × `1h` `1m` + `10` uplinks × `7d` + `network` `7d`):* **`1,377.41 MiB` (`1.35 GiB`)** total (`620.00 MiB` data + `757.41 MiB` indexes = **`246.9 B/row`**). Single-entity UI rollup queries all pass well below `500 ms`: `interface 1h 1m` `p95 = 2.13 ms`, `device 24h 1m` `p95 = 9.18 ms`, `network 7d 1m` `p95 = 51.88 ms`, `interface 7d 1m` (`20,160` rows) `p95 = 94.09 ms`, `device 7d 1m` (`10,080` rows) `p95 = 268.77 ms` (all indexed `range`, 0 full scans). By contrast, an ad-hoc fleet-wide 500-device 24h `GROUP BY scope_id` OLAP scan (`720,000` rows) measured `p95 = 5,366.83 ms`.
  - *Measured `MetricRollups` storage growth (from `246.9 B/row`):* With `ADR-17` tiered polling (`500` devices @ `1m` + `100` fast uplinks @ `1m` + `4,900` normal interfaces @ `5m`), 7-day volume is `31,852,800` rows (`7.32 GiB`) and monthly growth is **`31.39 GiB/month`** (`< 100 GiB/month` trigger; initial 200-device/1,000-interface fleet = `8.74 GiB/month`). Without `ADR-17` (all `5,000` interfaces stored at `1m`), 7-day volume is `110,880,000` rows (`25.49 GiB`) and monthly growth hits **`109.26 GiB/month`** (`> 100 GiB/month` trigger!).
  - *Measured `TrafficFlows` (`1,000,000` NetFlow v5 rows across 7d, 500 exporters, 6 production indexes):* **`316.08 MiB` (`0.31 GiB`)** total (`148.70 MiB` data + `167.38 MiB` indexes = **`331.4 B/row`**). `TP-15` 1h drawer queries are fast (`recent 50`: `p95 = 1.53 ms`; `top-talkers 1h`: `p95 = 15.82 ms`), whereas multi-day analytics degrade to full scans (`top-talkers 24h`: `p95 = 1,043.27 ms`; `top-talkers 7d`: `p95 = 6,204.77 ms`). Sustained end-to-end ingest measured in `T-fix-11` is **`4,990 flows/s`** (`< 20,000 flows/s` trigger), yet at `331.4 B/row`, 7-day steady-state MySQL table size scales from **`18.67 GiB`** at `100 flows/s` (sampled 1:1000) to **`93.34 GiB`** at `500 flows/s`, **`186.68 GiB`** at `1,000 flows/s`, and **`931.55 GiB`** (`3,992.36 GiB/month` churn) at sustained 24×7 `4,990 flows/s`.
  - *Decision:* **Do NOT adopt VictoriaMetrics or ClickHouse now** (`R-INF-07`). Keep MySQL 8 with `ADR-17` interface polling tiers (`<= 100` fast 1m uplinks) and exporter-side flow sampling (`<= 100–250` persisted flows/s for the 1h `TP-15` drawer). *Refined operational triggers:* (1) Adopt **VictoriaMetrics** if `> 1,500` interfaces require 1m retention (crossing `100 GiB/month`), single-entity rollup `p95 > 500 ms`, or fleet-wide cross-entity OLAP queries are added; (2) Adopt **ClickHouse** if sustained persisted flow volume exceeds **`500 flows/s`** (7d MySQL steady-state `> 93 GiB`, tightened from the raw `20,000 flows/s` ingest threshold based on measured `331.4 B/row`), sustained ingest exceeds `20,000 flows/s`, or `24h`–`7d` flow analytics are required beyond the 1h raw drawer. *Consequence:* Zero premature extra database clusters today while guarding disk capacity and tail latency with proven quantitative thresholds.
- **ADR-22 gRPC decision (T-305; NOT adopted).** *Context:* `ARCH §15` sets the gRPC trigger at `> 1` internal service boundary requiring high-throughput synchronous RPC. Current architecture (`ADR-01`) runs `api`, `worker`, and `collector` from one modular monolith codebase and image communicating asynchronously via BullMQ/Redis (`10` queues) and MySQL 8; browser clients consume HTTPS JSON REST (`/api/v1/*`) + Socket.IO WebSockets (`v1:*`), and network hardware speaks standard wire protocols (ICMP, SNMPv3, Syslog, NetFlow/IPFIX/sFlow, LLDP/CDP). Measured synchronous internal service-to-service RPC boundaries = **`0`**. Direct gRPC libraries are absent from `backend/package.json` (`0` direct deps; `@grpc/grpc-js` exists only transitively inside `@opentelemetry/auto-instrumentations-node` and is unused by application RPC). **Trigger is NOT MET.** *Decision:* **Do NOT adopt or install gRPC** (`R-INF-07`, `R-BAN-03`). *Consequence:* Avoids `.proto` codegen toolchain, dual REST+gRPC maintenance, and unnecessary proxy complexity; re-evaluate only if a future high-throughput collector or analytics engine is split into an independent polyglot service requiring bidirectional streaming RPC.

## 15. P3 roadmap and measurable triggers

Evaluated by the agent in T-301…T-305 (design/decision outputs only unless a trigger is met; the agent logs the evaluation and, if a trigger is met, implements without asking).

| Technology | Trigger (any) | Until then |
|---|---|---|
| Load balancing / multi-instance | api p95 > 300 ms at < 60% host CPU saturation due to single-process limit; or HA requirement; or > 500 concurrent sockets | single `api` |
| Kubernetes | > 3 hosts needed or compose can't meet rollout/HA needs | Compose only (checklist doc T-302) |
| Dedicated API Gateway (Kong etc.) | > 3 distinct API services or external API consumers needing per-consumer policy | Nginx |
| VictoriaMetrics | MySQL rollup queries p95 > 500 ms after index tuning, or raw+rollup storage growth > 100 GB/month | MySQL rollups |
| ClickHouse | flow ingest > 20,000 flows/s sustained or flow analytics needs beyond raw drawer | MySQL `TrafficFlows` (7 d) |
| gRPC | > 1 internal service boundary with high-throughput RPC | none (no service boundary exists) |
- **ADR-23 Per-device overlap lock.** Job idempotency (`jobId` per time bucket) already prevents duplicate probes; a short `SET NX EX` lock additionally prevents two probes of the same device from overlapping when one exceeds the interval. It is a bounded overlap guard, not a general distributed-lock facility (owner: locks only when truly needed).
- **ADR-24 Application-log sink.** Pino remains the application logger (stdout JSON → Loki). Records of level warn and above from api/worker/collector are also written to `EventLogs` (`source_type='application'`) through a non-blocking, bounded Pino stream so Live Logs shows both syslog and application logs by source and class (owner spec §4.5/§16). Deduplicated by `dedup_hash`; dropped (and counted) when the buffer is full.
- **ADR-25 Device-specific APIs.** Vendor REST/NETCONF/RESTCONF adapters are an extension point for topology and routing data (owner spec §4.4/§4.6). None is implemented until a concrete device requires it; absence is reported as `Unsupported`/`Not Configured`.
