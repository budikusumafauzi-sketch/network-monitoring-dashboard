# Network Monitoring Dashboard (NOC)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![Node.js 22 LTS](https://img.shields.io/badge/Node.js-22%20LTS-green)](https://nodejs.org/)
[![Docker Compose](https://img.shields.io/badge/Container-Docker%20Compose%20v2-blue)](https://docs.docker.com/compose/)

An operations-grade Network Operations Center (NOC) dashboard and telemetry platform built on a modular Node.js monolith (`api`, `worker`, `collector`), MySQL 8, Redis 7 + BullMQ, Socket.IO, Nginx TLS reverse proxy, and a React 18 + TypeScript + Vite 5 + Chart.js single-page application.

Every operational claim in this README corresponds strictly to verified code, automated tests, and recorded evidence in [`DOKUMEN INFORMASI/_evidence/`](DOKUMEN%20INFORMASI/_evidence/).

---

## Verified Scope: Simulators vs. Physical Hardware (`BLK-05`)

> **Important transparency notice:** This repository makes **no claim of physical-device validation**. All network-protocol telemetry pipelines have been tested end to end against containerized protocol simulators and local traffic generators, **not** against physical production routers or switches.

| Capability | Verification Status | Evidence |
|---|---|---|
| **UI & Visual Fidelity (6 pages: PG-1…PG-6)** | **Verified** against deterministic DEMO dataset & reference PNGs (`183/183` DM mounts, `6/6 <= 8%` unmasked diff) | [`DOKUMEN INFORMASI/_evidence/visual/report.json`](DOKUMEN%20INFORMASI/_evidence/visual/report.json) |
| **ICMP Reachability & Hysteresis (`3` fail / `2` recover)** | **Simulator / Loopback verified** (`iputils` non-root `ping_group_range` inside `worker`, injectable down-path tests) | `backend/tests/integration/icmp.test.js` |
| **SNMPv3 `authPriv` (SHA-256 / AES) & Capability Probe** | **Simulator-only** (`docker compose --profile test up -d snmpd-sim`, real `net-snmp` walk + 64-bit `ifHC*Octets` + `HOST-RESOURCES-MIB`) | `backend/tests/integration/protocols.sim.test.js`, `snmp.test.js` |
| **Syslog UDP/TCP (RFC 5424 & RFC 3164)** | **Simulator / Load-generator verified** (`2,000 msg/s` 10-min soak + `5,000 msg/s` burst into MySQL `EventLogs`, full ACID durability) | `backend/tests/integration/syslog.test.js`, [`load-soak.json`](DOKUMEN%20INFORMASI/_evidence/load-soak.json) |
| **NetFlow v5/v9, IPFIX (v10) & sFlow v5** | **Simulator / Load-generator verified** (pure-JS decoders, `4,990 flows/s` into MySQL `TrafficFlows`, zero GPL dependencies) | `backend/tests/integration/flows.test.js`, [`load-soak.json`](DOKUMEN%20INFORMASI/_evidence/load-soak.json) |
| **LLDP/CDP Topology & Authorized Subnet Discovery (`T-121`)** | **Simulator-only** (`snmpd-sim` LLDP MIB walk + bounded `/28` sweep tests; disabled/unauthorized CIDRs receive 0 probes) | `backend/tests/integration/topology.test.js`, `discovery.test.js` |
| **Alert Engine, Outbox & Notifications (Email/Slack/PagerDuty/Webhook)** | **Local mock SMTP & HTTPS HMAC-SHA256 receiver verified**; real production SMTP/Slack/PagerDuty credentials pending (`BLK-04`) | `backend/tests/integration/alerts.test.js`, `security.test.js` |
| **Physical LAN Router / Switch Hardware (`BLK-05`)** | **Not yet validated** (requires owner's authorized physical hardware on a native Linux host; Windows/macOS Docker Desktop NAT masks external UDP source IPs per `R-INF-04`) | [`DOKUMEN INFORMASI/17-external-blockers.md`](DOKUMEN%20INFORMASI/17-external-blockers.md) |
| **Remote Staging / Production SSH Deploy Target (`BLK-06`)** | **Local Compose rollout/rollback & workflow `actionlint` verified**; remote SSH host & GitHub Environment secrets pending | `.github/workflows/deploy.yml`, [`17-external-blockers.md`](DOKUMEN%20INFORMASI/17-external-blockers.md) |

Elements without a live data source in LIVE mode (such as unconfigured SMTP channels, unconfigured Edge Threat Filters, un-enrolled FIDO2 MFA, or unsupported device MIBs) display honest `Not Configured`, `NOT ENFORCED`, `No Data`, or `Unsupported` states — never fabricated numbers.

---

## Architecture & Six NOC Pages

- **Modular Monolith (`ADR-01`):** One hardened Docker image (`noc-backend`) runs three roles: `api` (Express 4 REST + Socket.IO), `worker` (BullMQ 10-queue pollers, rollup aggregator, alert evaluator, outbox dispatcher, retention/archive/backup scheduler), and `collector` (passive UDP/TCP Syslog & NetFlow/IPFIX/sFlow ingest, LIVE mode only).
- **Web Edge (`ADR-07`):** `web` (`nginxinc/nginx-unprivileged`) serves the built React SPA and reverse-proxies `/api/*`, `/health/*`, and `/socket.io/*` over TLS 1.2/1.3 with HSTS, strict CSP, `Referrer-Policy`, `Permissions-Policy`, edge rate limiting, and `/metrics` 404 isolation.
- **Physical DEMO vs. LIVE Isolation (`ADR-02`):** Separate MySQL databases (`noc_demo` vs `noc_live`), separate Redis DB indexes (`1` vs `0`) and key prefixes, and startup guards that abort LIVE boot if any seed/demo row exists.
- **Six Implemented NOC Pages (`138/138` DM elements verified):**
  1. **PG-1 Network Overview (`/`)** — Composite Network Health KPI, device/alert summaries, bandwidth chart, key devices, topology preview, recent logs, snapshot report export.
  2. **PG-2 Device List (`/devices`)** — Monitored inventory, type/status chips, search/sort/pagination, device detail drawer, `R-SEC-18` authorized device add/edit, sanitized CSV/JSON export.
  3. **PG-3 Network Topology (`/topology`)** — Interactive canvas with persisted node positions, LLDP/CDP + manual links, and Raw NetFlow Diagnostics drawer (`TP-15`).
  4. **PG-4 Live Logs (`/logs`)** — Cursor-paginated Syslog + application warn+ log stream (`ADR-24`), severity velocity histogram, bounded regex search, log inspector, acknowledge & escalate to alert.
  5. **PG-5 Live Alerts (`/alerts`)** — Active incidents + Alert History toggle (`UA-13`), 12 h incident velocity curve, MTTR, acknowledge/assign/escalate/resolve actions, configurable alert rules (`UA-14`).
  6. **PG-6 Settings (`/settings`)** — Polling/retention/security policy controls with HMAC-SHA256 integrity checksum, FIDO2 WebAuthn enrollment & enforcement (`ST-18`), RBAC user management, authorized subnets (`T-121`), encrypted SNMPv3 profiles, notification channels, storage allocation, and immutable audit trail.

---

## Quick Start

### 1. Start DEMO Mode (Deterministic 58-Device Dataset, Zero Hardware Required)

```bash
git clone https://github.com/budikusumafauzi-sketch/network-monitoring-dashboard.git
cd network-monitoring-dashboard

# Generate unique random secrets into git-ignored .env
bash scripts/gen-secrets.sh

# Generate a local self-signed SAN TLS certificate for https://localhost
bash scripts/gen-dev-cert.sh

# Build and launch DEMO mode (MySQL 8, Redis 7, migrations, DEMO seeder, api, worker, web)
docker compose --profile demo up -d --build

# Verify readiness
curl -fsSk https://localhost/health/ready
```

Open `https://localhost` and sign in with the **demo-only** administrator account (`alex.rivera@noc.demo` / `DemoNoc!2026#Pass`). See [`DOKUMEN INFORMASI/01-application-access.md`](DOKUMEN%20INFORMASI/01-application-access.md) for all four demo-only role accounts (`admin`, `operator`, `triage`, `user`).

### 2. Start LIVE Mode (Empty Database, Real Telemetry Only)

```bash
# Generate LIVE secrets (edit DATA_MODE=live, APP_ENV=production, CORS_ORIGINS=https://<your-domain>)
bash scripts/gen-secrets.sh .env.production
# Place your CA-signed cert & key in infra/nginx/certs/server.crt and server.key (BLK-01)
# On Linux hosts, raise kernel UDP receive buffer before starting collector:
sudo sysctl -w net.core.rmem_max=8388608

docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.prod.yml --profile live up -d --build

# One-time LIVE administrator bootstrap
docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.prod.yml --profile live exec \
  -e BOOTSTRAP_ADMIN_EMAIL="admin@your-domain.example" \
  -e BOOTSTRAP_ADMIN_PASSWORD="<strong-16+-char-password>" \
  api npm run admin:create
```

### 3. Optional Profiles

- **Observability Stack (`127.0.0.1`-only Prometheus, Grafana, Loki, Tempo, Alloy, Exporters):**
  ```bash
  docker compose --profile demo --profile observability up -d
  ```
  Requires `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD` in `.env` (generated by `scripts/gen-secrets.sh`; fails fast if unset).
- **Opt-In Multi-Instance Scale Profile (`2 api + 2 worker` + `least_conn` Nginx, `T-301`):**
  ```bash
  docker compose -f docker-compose.yml -f docker-compose.scale.yml --profile demo --profile scale up -d
  ```
- **SNMPv3 + LLDP Simulator (`--profile test`):**
  ```bash
  docker compose --profile test up -d --build snmpd-sim
  ```

---

## Security Highlights

- **Authentication:** Short-lived HS256 JWT (in-memory only; zero `localStorage`/`sessionStorage`), rotating opaque `HttpOnly; Secure; SameSite=Strict` refresh cookie with family revocation on reuse, `X-Requested-With: noc` CSRF header, 5-attempt / 15-min lockout, and 4-role RBAC loaded fresh from MySQL on every request.
- **FIDO2 MFA & Lockout Safety:** WebAuthn registration/authentication (`@simplewebauthn/*@14.2.0`) with single-use Redis challenges, monotonic counter replay rejection, acting-admin enrollment guard, peer-admin key reset API, and audited host break-glass CLI (`npm run admin:reset-mfa`).
- **Defense in Depth:** AES-256-GCM versioned keyring (`APP_ENCRYPTION_KEY`) for device/channel secrets, strict outbound SSRF blocklist, staging/production startup guard rejecting rate-limit bypass flags (`T-fix-17`), Redis-down fail-closed auth & mutation handling (`T-fix-8`), cert-only mount on `api` (`T-210`), non-root read-only containers (`cap_drop: [ALL]`), full-history `gitleaks`, and Trivy `HIGH,CRITICAL` CI scanning (`0` fixable CVEs).

---

## Testing & Verification

```bash
# Backend lint + unit + integration tests (with SNMPv3 simulator)
cd backend && npm run lint && npm run test:unit && SNMP_SIM_REQUIRED=1 npm run test:integration

# Frontend typecheck + lint + component tests + production build
cd frontend && npm run typecheck && npm run lint && npm test && npm run build

# End-to-end DM-to-evidence chain verifier (138/138 DM IDs)
bash scripts/verify-chain.sh
```

---

## Documentation

- **Operational Handover Manual ([`DOKUMEN INFORMASI/`](DOKUMEN%20INFORMASI/README.md)):** 18 verified guides covering access, MySQL, Redis, APIs, WebSockets, ICMP, SNMPv3, Syslog, NetFlow/IPFIX/sFlow, Topology, Notifications, Observability, Security, DEMO vs LIVE, Manual Verification (`PRD §14`), Troubleshooting, and External Blockers (`BLK-01`, `BLK-04`, `BLK-05`, `BLK-06`), plus [`_evidence/`](DOKUMEN%20INFORMASI/_evidence/).
- **Engineering Specifications (`docs/`):** [`PRD.md`](docs/PRD.md) · [`ARCHITECTURE.md`](docs/ARCHITECTURE.md) (incl. `ADR-01…ADR-25`) · [`SCHEMA.md`](docs/SCHEMA.md) · [`DESIGN.md`](docs/DESIGN.md) · [`WORKFLOW.md`](docs/WORKFLOW.md) · [`TASK.md`](docs/TASK.md) · [`TODO.md`](docs/TODO.md).

## License

MIT — verified zero GPL, AGPL, or SSPL production dependencies in both `backend/` and `frontend/`.
