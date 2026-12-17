# 04 — REST API Endpoints Catalog

## Purpose

Lists every HTTP endpoint exposed by the backend (`backend/app.js` and `backend/src/routes/*.js`), including HTTP method, path, required authentication/permission role, key parameters, and verified `curl` examples with actual responses.

## Prerequisites

- Running stack (`https://localhost/health/ready` returns `200 NOMINAL`).
- Bearer access token obtained from `POST /api/auth/login` (in-memory only in the SPA; never stored in `localStorage`).

## Exact values

- **Base URL:** `https://localhost` (Nginx proxies `/api/*`, `/health/*`, and `/socket.io/*` to internal `api:5000`).
- **Content-Type:** `application/json` (max body `256 KiB`, max JSON nesting depth `12`).
- **CSRF Protection:** Cookie-backed endpoints (`POST /api/auth/refresh`, `POST /api/auth/logout`) require `X-Requested-With: noc`.
- **Error Envelope:** `{"success":false,"code":"<CODE>","message":"<safe message>","request_id":"<uuid>","details":[...]}`.

### Endpoint Catalog

#### System & Health (Public / Authenticated)

| Method | Path | Auth / Permission | Key Params | Description |
|---|---|---|---|---|
| `GET` | `/health/live` | Public | — | Process liveness probe (`200`) |
| `GET` | `/health/ready` | Public | — | Bounded dependency readiness (`mysql`, `redis`, `queue`, `worker`, `collectors`, `websocket`) |
| `GET` | `/api/meta` | Public | — | Active `data_mode`, `version`, `revision`, `server_time` |
| `GET` | `/api/v1/platform/status` | Bearer (`view`) | — | Authenticated component status & pool telemetry |

#### Authentication & FIDO2 MFA (`/api/auth`)

| Method | Path | Auth / Permission | Key Params / Body | Description |
|---|---|---|---|---|
| `POST` | `/api/auth/login` | Public (login rate limit 5/15m) | `{email, password}` | Issues short-lived JWT + `HttpOnly` refresh cookie, OR `{mfa_required:true, challenge_token, options}` when FIDO2 enforced |
| `POST` | `/api/auth/register` | Public (`403` by default) | `{username, email, password, display_name?}` | Disabled unless `security.allow_public_registration=true`; always assigns `role='user'` |
| `POST` | `/api/auth/refresh` | Refresh cookie + `X-Requested-With: noc` | — | Rotates opaque refresh token; revokes entire family on reuse |
| `POST` | `/api/auth/logout` | Cookie/Bearer + `X-Requested-With: noc` | — | Revokes refresh token family & access session `sid` |
| `GET` | `/api/auth/me` | Bearer | — | Returns current active user profile |
| `GET` | `/api/auth/mfa/credentials` | Bearer | — | Lists caller's enrolled FIDO2 keys (never exposes public key bytes) |
| `POST` | `/api/auth/mfa/register/options` | Bearer | — | Generates WebAuthn registration challenge (300 s TTL in Redis) |
| `POST` | `/api/auth/mfa/register/verify` | Bearer | `{challenge_token, response, label?}` | Verifies attestation & stores credential (`201`) |
| `DELETE` | `/api/auth/mfa/credentials/:id` | Bearer | `:id` | Removes caller's key (blocked `409` if last enrolled admin under enforcement) |
| `POST` | `/api/auth/mfa/authenticate/verify` | Public (login rate limit) | `{challenge_token, response}` | Completes FIDO2 login assertion & issues session |

#### Overview, Reports & Search (`/api/v1`)

| Method | Path | Auth / Permission | Key Params | Description |
|---|---|---|---|---|
| `GET` | `/api/v1/overview` | `view` | `range=1h\|6h\|24h\|7d`, `interface_id?` | Full PG-1 Network Overview payload (3 s stampede-safe cache) |
| `GET` | `/api/v1/overview/bandwidth` | `view` | `range`, `interface_id?` | Interface bandwidth time series |
| `GET` | `/api/v1/reports/snapshot` | `view` | `range?` | Downloadable JSON snapshot report (`OV-29`) |
| `GET` | `/api/v1/search` | `view` | `q` (1–100 chars) | Global topbar search across devices, alerts, and logs (`SH-5`) |

#### Devices, Subnets, Credentials & Groups (`/api/v1`)

| Method | Path | Auth / Permission | Key Params / Body | Description |
|---|---|---|---|---|
| `GET` | `/api/v1/devices` | `view` | `page`, `limit`, `type`, `status`, `q`, `sort`, `order` | Paginated device inventory + chip counts (`PG-2`) |
| `GET` | `/api/v1/devices/summary` | `view` | — | Device chip counts by type/status |
| `GET` | `/api/v1/devices/export` | `export` | `format=csv\|json`, filters | Formula-neutralized CSV / JSON inventory export |
| `GET` | `/api/v1/devices/:id` | `view` | `:id` | Single device detail drawer payload (interfaces, metrics, alerts, events) |
| `POST` | `/api/v1/devices` | `devices:write` | `{name, ip_address, device_type, authorization_statement, ...}` | Creates monitored device (requires `R-SEC-18` authorization statement) |
| `PATCH` / `PUT` | `/api/v1/devices/:id` | `devices:write` | Device fields | Updates device configuration |
| `DELETE` | `/api/v1/devices/:id` | `devices:delete` (`admin`) | `:id` | Removes device (`200`) |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/credentials` (`/:id`) | `credentials:write` | SNMPv3 `authPriv` profile | Encrypted AES-256-GCM credential CRUD (secrets never returned) |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/subnets` (`/:id`) | `view` / `subnets:write` | `{cidr, authorization_statement, discovery_enabled, credential_profile_id?}` | Authorized monitored subnet CRUD (`R-SEC-18`) |
| `POST` | `/api/v1/subnets/:id/discover` | `discovery:run` | `:id` | Enqueues immediate bounded ICMP+SNMPv3 subnet sweep (`T-121`) |
| `GET` | `/api/v1/groups` | `view` | — | Lists device groups |

#### Monitoring & Topology (`/api/v1`)

| Method | Path | Auth / Permission | Key Params | Description |
|---|---|---|---|---|
| `GET` | `/api/v1/monitoring/bandwidth` | `view` | `range`, `interface_id?` | Bandwidth rollup series |
| `GET` | `/api/v1/monitoring/health-metrics` | `view` | `range` | Network health breakdown |
| `GET` | `/api/v1/monitoring/flows` | `view` | `device_id?`, `hours?`, `limit?` | Raw NetFlow/IPFIX/sFlow records & top talkers |
| `GET` | `/api/v1/monitoring/collectors` | `view` | — | Collector heartbeat & health status |
| `POST` | `/api/v1/monitoring/poll-now` | `poll:trigger` | `{device_id?}` + optional `Idempotency-Key` | Enqueues immediate ICMP/SNMP poll |
| `GET` | `/api/v1/topology` | `view` | — | Nodes, links, groups, layout coordinates (`PG-3`) |
| `GET` | `/api/v1/topology/flows` (alias `/netflow`) | `view` | `device_id?`, `hours?` | `TP-15` Raw NetFlow Diagnostics drawer data |
| `POST` / `DELETE` | `/api/v1/topology/links` (`/:id`) | `topology:write` | `{source_device_id, target_device_id, ...}` | Create or remove manual topology link |
| `PUT` | `/api/v1/topology/nodes/:id/position` | `topology:write` | `{x, y}` | Persist node canvas coordinates |
| `PUT` | `/api/v1/topology/positions` | `topology:write` | `{positions:[...]}` | Batch persist layout positions |
| `POST` | `/api/v1/topology/discover` | `discovery:run` | — | Trigger immediate LLDP/CDP topology discovery |

#### Live Logs & Alerts (`/api/v1`)

| Method | Path | Auth / Permission | Key Params / Body | Description |
|---|---|---|---|---|
| `GET` | `/api/v1/logs` | `view` | `cursor?`, `limit`, `severity`, `source_type`, `event_class`, `q`, `regex?`, `range` | Cursor-paginated syslog + application logs (`PG-4`) |
| `GET` | `/api/v1/logs/stats` | `view` | `range` | Severity distribution & velocity histogram |
| `GET` | `/api/v1/logs/export` | `export` | `format=csv\|json`, filters | Sanitized log export |
| `GET` | `/api/v1/logs/:id` | `view` | `:id` | Single event log inspector detail (`LG-12`) |
| `POST` | `/api/v1/logs/:id/ack` | `logs:ack` | `:id` | Acknowledge log event (`LG-14`) |
| `POST` | `/api/v1/logs/:id/escalate` | `logs:escalate` | `:id`, `{severity?, message?}` | Escalate log into tracked incident alert (`LG-15`) |
| `GET` | `/api/v1/alerts` | `view` | `scope=active\|history`, `severity?`, `status?`, `page`, `limit` | Active incidents or Alert History (`PG-5`, `UA-13`) |
| `GET` | `/api/v1/alerts/summary` | `view` | — | Severity counts, MTTR, 12 h incident curve |
| `GET` | `/api/v1/alerts/assignees` | `view` | — | Assignable NOC users |
| `POST` | `/api/v1/alerts/ack-warnings` | `alerts:triage` | — | Bulk-acknowledge open warning alerts (`AL-02`) |
| `GET` | `/api/v1/alerts/:id` | `view` | `:id` | Alert detail + timeline (`AlertEvents`) |
| `POST` | `/api/v1/alerts/:id/{ack,assign,escalate,resolve}` | `alerts:triage` | `{note?}` / `{assignee_user_id}` | State transitions with immutable audit & `AlertEvents` |
| `GET` / `POST` / `PUT` / `PATCH` / `DELETE` | `/api/v1/alert-rules` (`/:id`) | `view` / `settings:write` | Threshold rule definition | Configurable alert rule management (`UA-14`) |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/channels` (`/:id`) | `view` / `settings:write` | Channel config (SSRF-checked) | Email / Slack / PagerDuty / Webhook channel CRUD |
| `POST` | `/api/v1/channels/:id/test` | `settings:write` | `:id` | Sends signed test alert to channel |

#### Settings & Users (`/api/v1`)

| Method | Path | Auth / Permission | Key Params / Body | Description |
|---|---|---|---|---|
| `GET` | `/api/v1/settings` | `view` | — | Settings bundle, honest `mfa` status, `integrity` checksum, `storage` allocation (`PG-6`) |
| `GET` | `/api/v1/settings/defaults` | `view` | — | Schema defaults |
| `PUT` | `/api/v1/settings` | `settings:write` (`admin`) | Key/value map | Atomic update + policy checksum + Redis `config.revision` broadcast |
| `POST` | `/api/v1/settings/reset` | `settings:write` (`admin`) | — | Reset settings to defaults (`ST-22`) |
| `GET` | `/api/v1/settings/audit` | `audit:read` | `limit`, `cursor?` | Immutable `AuditLogs` trail (`ST-25`) |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/users` (`/:id`) | `view` / `users:write` (`admin`) | User payload | User & role administration (protects last enrolled admin under MFA) |
| `DELETE` | `/api/v1/users/:id/mfa-credentials` | `users:write` (`admin`) | `:id`, `reason?` | Peer-admin audited FIDO2 key reset (`T-fix-13`) |

## How to connect / use

```bash
# Authenticate and capture access token (DEMO mode example; demo-only password)
TOKEN=$(curl -fsSk -X POST https://localhost/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"alex.rivera@noc.demo","password":"DemoNoc!2026#Pass"}' \
  | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.access_token)")

# Query paginated devices & overview
curl -fsSk -H "Authorization: Bearer $TOKEN" "https://localhost/api/v1/devices?limit=5"
curl -fsSk -H "Authorization: Bearer $TOKEN" "https://localhost/api/v1/overview?range=1h"
```

## Manual verification

Executed on `2026-12-17` against commit `143cde3` (logged in as `alex.rivera@noc.demo`):

```text
GET /health/ready                  -> 200 {"ready":true,"status":"NOMINAL","data_mode":"demo"}
GET /api/meta                      -> 200 {"data_mode":"demo","version":"1.0.0","revision":23}
GET /api/v1/devices?limit=5        -> 200 {"total":58,"chips":{"routers":8,"switches":24,"servers":18,"access_points":8,"up":56,"down":2},"sample":"Core-Router-01"}
GET /api/v1/topology               -> 200 {"nodes":58,"links":74}
GET /api/v1/logs?limit=3           -> 200 {"total_returned":3,"sample_code":"EVT-163514","severity":"warning"}
GET /api/v1/alerts?limit=3         -> 200 {"total_returned":3}
GET /api/v1/settings               -> 200 {"mfa":{"enforced":false,"enrolled_count":0,"label":"NOT ENFORCED"},"storage":{"db_bytes":2752512}}
GET /api/v1/monitoring/collectors  -> 200 {"collectors_count":5}
GET /metrics (via HTTPS Nginx)     -> 404 (isolated per R-OBS-03)
```

## Common failures and fixes

- **`401 UNAUTHORIZED`:** access tokens expire after 15 minutes (`ACCESS_TTL_MIN=15`). Call `POST /api/auth/refresh` with the `HttpOnly` cookie and `X-Requested-With: noc`.
- **`403 FORBIDDEN`:** the authenticated user's role lacks the required permission (see RBAC matrix in [`13-security-and-secrets.md`](13-security-and-secrets.md)).
- **`400 VALIDATION_ERROR`:** inspect the `details` array for exact field paths rejected by Zod or `express-validator`.
- **`429 RATE_LIMITED`:** respect the `Retry-After` response header (`R-SEC-15`).
