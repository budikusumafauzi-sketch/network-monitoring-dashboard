# DOKUMEN INFORMASI — Operational Handover Index

> **Last verified:** `2026-12-17` · **Verified commit:** `0bce795` (GitHub Actions CI run `50003674929` `success`, Gate `GF`)
> **Security notice (`R-DOC-05`):** This directory contains **zero real secrets, tokens, private keys, or `.env` values**. Generated LIVE secrets are stored solely in git-ignored `DOKUMEN INFORMASI/_local/` and `.env*` files on your host. The synthetic DEMO password (`DemoNoc!2026#Pass`) is labeled **demo-only** and is rejected in LIVE mode.

## Purpose

This folder is the operator and owner handover manual for the Network Monitoring Dashboard (NOC). Each file covers a single operational domain using values directly observed from the running Docker Compose stack, MySQL 8, Redis 7, Nginx, Prometheus/Grafana/Loki/Tempo, and protocol simulators.

## Prerequisites

- Docker Desktop / Docker Engine with Docker Compose v2 (`docker compose version`)
- Git and OpenSSL (or Git Bash on Windows) for generating local secrets and dev TLS certificates
- `curl` and Node.js 22+ LTS (for optional CLI and WebSocket verification commands)
- For physical LAN hardware validation (`BLK-05`): a Linux host with direct LAN reachability and explicit device authorization (`R-SEC-18`)

## Exact values

| File | Domain | Primary Reference |
|---|---|---|
| [`01-application-access.md`](01-application-access.md) | Web URLs, ports, DEMO/LIVE startup, `@noc.demo` demo-only accounts, LIVE admin bootstrap & MFA break-glass CLI | `docker-compose.yml`, `AGENTS.md §11` |
| [`02-database-mysql.md`](02-database-mysql.md) | MySQL 8 hosts, databases (`noc_live`/`noc_demo`), least-privilege accounts, 25 tables, migrations, seeders, InnoDB tuning, backup/restore | `docs/SCHEMA.md` |
| [`03-redis.md`](03-redis.md) | Redis 7 connection, DB index isolation (`0` LIVE / `1` DEMO), key patterns, `noeviction`, inspection commands | `docs/ARCHITECTURE.md §6.1` |
| [`04-api-endpoints.md`](04-api-endpoints.md) | Complete REST API endpoint catalog (method, path, auth/role, params) with executed `curl` examples | `backend/src/routes/*.js` |
| [`05-websocket-events.md`](05-websocket-events.md) | Socket.IO handshake, rooms, `v1:*` events, backpressure, and runnable Node.js verification client | `backend/src/realtime/socket.js` |
| [`06-integration-icmp.md`](06-integration-icmp.md) | ICMP `iputils` ping probing, `net.ipv4.ping_group_range` sysctl, Docker Desktop limits, verification | `backend/src/collectors/icmp.js` |
| [`07-integration-snmpv3.md`](07-integration-snmpv3.md) | SNMPv3 `authPriv` (SHA-256/AES), OID catalog, capability probes, `snmpd-sim` container, hardware config notes | `backend/src/collectors/snmp.js` |
| [`08-integration-syslog.md`](08-integration-syslog.md) | Syslog UDP/TCP ingest (`514->5514/udp`), RFC 5424/3164, Linux `net.core.rmem_max=8388608`, UDP buffer alerts, device examples | `backend/src/collectors/syslog.js` |
| [`09-integration-flow-netflow-ipfix-sflow.md`](09-integration-flow-netflow-ipfix-sflow.md) | NetFlow v5/v9 (`2055/udp`), IPFIX (`4739/udp`), sFlow v5 (`6343/udp`), Linux `net.core.rmem_max`, `ADR-21` sampling guidance | `backend/src/collectors/decoders.js` |
| [`10-integration-topology-lldp-cdp.md`](10-integration-topology-lldp-cdp.md) | LLDP/CDP/SNMP topology discovery, `T-121` authorized subnet sweep, manual links & position persistence | `backend/src/services/topology.js`, `discovery.js` |
| [`11-notifications-email-slack-pagerduty-webhook.md`](11-notifications-email-slack-pagerduty-webhook.md) | Email SMTP, Slack, PagerDuty v2, custom Webhook HMAC-SHA256 verification, SSRF allowlist, test-send | `backend/src/services/notifier.js` |
| [`12-observability-prometheus-grafana-loki-tempo.md`](12-observability-prometheus-grafana-loki-tempo.md) | Loopback-only (`127.0.0.1`) Prometheus, Grafana, Loki, Tempo, Alloy, 15 alert rules, provisioned dashboards, trace correlation | `infra/{prometheus,grafana,loki,tempo,alloy}` |
| [`13-security-and-secrets.md`](13-security-and-secrets.md) | Secret locations, `gen-secrets.sh`, AES-256-GCM keyring rotation, 4-role RBAC, FIDO2 WebAuthn MFA, break-glass reset, TLS renewal, prod rate-limit guard | `backend/src/{config,middleware,services}` |
| [`14-demo-vs-live-mode.md`](14-demo-vs-live-mode.md) | Physical DB/Redis isolation, startup mode guards, starting DEMO vs LIVE, verifying active mode | `backend/src/services/modeGuard.js` |
| [`15-manual-verification.md`](15-manual-verification.md) | Owner verification checklist: independent SQL/API recomputation for every UI panel + `PRD §14` UAT walkthrough | `docs/PRD.md §14`, `docs/SCHEMA.md §14` |
| [`16-troubleshooting.md`](16-troubleshooting.md) | Symptom-to-fix runbook (ports, ICMP sysctl, Docker Desktop UDP, Linux `net.core.rmem_max`, certs, migrations, Redis/MySQL outage, MFA recovery) | Operations |
| [`17-external-blockers.md`](17-external-blockers.md) | Open `BLOCKED-EXTERNAL` items (`BLK-01`, `BLK-04`, `BLK-05`, `BLK-06`) & resolved items (`BLK-02`, `BLK-03`) with exact owner actions | `docs/TODO.md §5` |
| [`_evidence/`](_evidence/) | Automated evidence artifacts (visual diffs, coverage, load/soak, SQL EXPLAIN, backup drill, CI run, coverage matrix, UAT captures) | Tracked, zero secrets |

## How to connect / use

1. **First-time DEMO spin-up (zero external hardware required):** read [`01-application-access.md`](01-application-access.md) and [`14-demo-vs-live-mode.md`](14-demo-vs-live-mode.md).
2. **Manual verification by owner (`PRD §14`):** follow [`15-manual-verification.md`](15-manual-verification.md) step by step.
3. **Connecting physical routers/switches in LIVE mode:** complete [`17-external-blockers.md`](17-external-blockers.md) (`BLK-01`, `BLK-04`, `BLK-05`) and follow files `06`–`11`.

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

```bash
curl -fsSk https://localhost/health/ready
curl -fsSk https://localhost/api/meta
```

Observed output:

```json
{"ready":true,"status":"NOMINAL","data_mode":"demo","as_of":"2026-12-17T06:35:36.513Z","reasons":[]}
{"data_mode":"demo","version":"1.0.0","revision":23,"server_time":"2026-12-17T06:35:36.531Z"}
```

## Common failures and fixes

- **Missing `.env` or TLS cert on a fresh clone:** run `bash scripts/gen-secrets.sh` and `bash scripts/gen-dev-cert.sh` before `docker compose --profile demo up -d --build` (see [`01-application-access.md`](01-application-access.md)).
- **Self-signed browser warning on `https://localhost`:** expected with the local dev certificate (`BLK-01`); accept once in development or install a CA-signed cert in `infra/nginx/certs/`.
- **Need to locate a specific operational procedure:** see the index table above or jump directly to [`16-troubleshooting.md`](16-troubleshooting.md).
