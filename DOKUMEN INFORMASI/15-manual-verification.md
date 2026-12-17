# 15 — Manual Verification Checklist (Owner UAT — PRD §14)

## Purpose

Provides the owner's step-by-step independent verification checklist (`PRD §14`, `WORKFLOW §11`) mapping every major UI element group on `PG-1`…`PG-6` to raw SQL (`SCHEMA §14`), `curl`, and device-level commands so every displayed number can be recomputed outside the application.

## Prerequisites

- Running DEMO stack for visual & deterministic verification (`01-application-access.md`).
- Running LIVE stack + either `snmpd-sim` (`--profile test`) or an authorized physical LAN device (`BLK-05`) for live hardware verification.

## Exact values

### Independent Recomputation Matrix (UI Group → Raw Verification Command)

| Page / UI Group | Independent Verification Command | Expected Parity |
|---|---|---|
| **Shell (`SH-1..9`)** mode badge, health pill, WS RTT | `curl -fsSk https://localhost/api/meta` & `https://localhost/health/ready` | `data_mode` matches badge; `status=NOMINAL` matches green pill |
| **PG-1 Overview (`OV-01..30`)** device counts, health score, alerts | `SELECT s.status, COUNT(*) FROM Devices d JOIN DeviceStates s ON s.device_id=d.id WHERE d.is_monitored=1 GROUP BY s.status;` & `SELECT severity, COUNT(*) FROM Alerts WHERE status IN ('open','acknowledged','escalated') GROUP BY severity;` | Exact integer equality with PG-1 KPIs, PG-2 chips, and PG-5 counters (`R-DATA-09`) |
| **PG-2 Devices (`DV-01..22`)** inventory, type chips, RTT | `SELECT device_type, COUNT(*) FROM Devices WHERE is_monitored=1 GROUP BY device_type;` (`routers=8, switches=24, servers+firewalls=18, access_points=8` in DEMO) & `ping -c 3 <device_ip>` in LIVE | Chip counts sum to `58` (DEMO); LIVE RTT matches host `ping` within `±1 ms` (`BLK-05`) |
| **PG-3 Topology (`TP-01..16`)** nodes, links, raw NetFlow drawer | `SELECT COUNT(*) FROM Devices WHERE is_monitored=1;` & `SELECT COUNT(*) FROM NetworkLinks;` & `SELECT COUNT(*) FROM TrafficFlows WHERE received_at >= UTC_TIMESTAMP() - INTERVAL 1 HOUR;` | DEMO: `58` nodes, `74` links; LIVE: matches discovered `NetworkLinks` + `TrafficFlows` |
| **PG-4 Live Logs (`LG-01..16`)** rows, severity counts, collapse | `SELECT severity, COUNT(*) FROM EventLogs GROUP BY severity;` | Matches PG-4 severity filter tabs and log inspector `occurrence_count` |
| **PG-5 Live Alerts (`AL-01..20`)** active/history incidents, MTTR | `SELECT status, severity, COUNT(*) FROM Alerts GROUP BY status, severity;` & check `0` duplicate `active_key` | Active tab matches open/ack/escalated; History (`UA-13`) matches resolved; `0` duplicate `active_key` |
| **PG-6 Settings (`ST-01..25`)** MFA label, storage allocation, audit trail | `SELECT COUNT(*) FROM WebAuthnCredentials;` & `SELECT SUM(data_length+index_length) FROM information_schema.TABLES WHERE table_schema=DATABASE();` & `SELECT COUNT(*) FROM AuditLogs;` | `ST-18` reads `FIDO2 Enforced` ONLY when `security.mfa_enforced=true` AND count > 0; DB bytes match `settings.storage.db_bytes` |

## How to connect / use (Owner UAT Steps — PRD §14)

### Step 1 — DEMO Visual Fidelity & Six Pages (`PRD §14.1`)

1. Start DEMO (`01-application-access.md`), open `https://localhost`, sign in as `alex.rivera@noc.demo` (`DemoNoc!2026#Pass`, **demo-only**).
2. Confirm amber **DEMO MODE** banner (`SH-9`), `NOMINAL` health pill, and live WebSocket RTT indicator.
3. Visit all 6 pages (`Overview`, `Devices`, `Topology`, `Live Logs`, `Live Alerts`, `Settings`) and compare against `docs/DESIGN MASTER/` (automated pixel diff evidence in `DOKUMEN INFORMASI/_evidence/visual/report.json` shows `6/6 <= 8%` unmasked diff and `183/183` DM mounts).
4. Verify `localStorage.length === 0` and `sessionStorage.length === 0` in browser DevTools (`R-SEC-05`).

### Step 2 — Database Integrity & Cross-Page Parity (`SCHEMA §14`)

Run the integrity SQL bundle in [`02-database-mysql.md`](02-database-mysql.md) and confirm:
- `orphan_alerts = 0`, `orphan_if_metrics = 0`, `dup_active_keys = 0`,
- `up + down` device counts match **PG-1 Overview** and **PG-2 Devices** identically.

### Step 3 — LIVE Empty-State Honesty & Simulator Walkthrough (`PRD §14.2–14.3`)

1. Switch to LIVE mode (`14-demo-vs-live-mode.md`) with an empty `noc_live` database.
2. Confirm ZERO dummy devices/logs/alerts appear and unconfigured subsystems (Email SMTP, Edge Threat Filter, FIDO2 MFA before enrollment) display honest `Not Configured` / `NOT ENFORCED` / `No Data` states.
3. Add an authorized subnet (`R-SEC-18`) and SNMPv3 profile in **PG-6 Settings**, verify device telemetry, bandwidth, topology links, syslog, and a down-alert trigger/recovery (automated simulator walkthrough proof stored in `DOKUMEN INFORMASI/_evidence/uat-live-sim/`).
4. **Physical hardware validation (`BLK-05`):** repeat Step 3 against your authorized physical LAN router/switch from a Linux host (see [`17-external-blockers.md`](17-external-blockers.md)).

### Step 4 — Backup-Restore, CI & Service Recovery (`PRD §14.5`)

1. Confirm GitHub Actions CI is green at `https://github.com/budikusumafauzi-sketch/network-monitoring-dashboard/actions` (evidence: `DOKUMEN INFORMASI/_evidence/github-actions-ci.json`).
2. Run `bash scripts/backup.sh` and test restoring into an empty scratch DB via `bash scripts/restore.sh` (evidence: `DOKUMEN INFORMASI/_evidence/backup-restore-drill.json`).
3. Test service resilience: `docker compose --profile demo stop redis`, verify `https://localhost/health/ready` returns `503 DEGRADED` and `POST /api/auth/login` fails closed (`503`), then `docker compose --profile demo start redis` and verify auto-recovery to `200 NOMINAL`.

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

- `scripts/verify-chain.sh`: `VERIFIED_DM_IDS=138 MISSING=0 VISUAL_OVERALL_PASS=true`.
- Live DEMO SQL vs API parity: MySQL `up=56, down=2` === API `/api/v1/devices` `total=58, up=56, down=2` (`routers=8, switches=24, servers=18, access_points=8`); `orphan_alerts=0`, `orphan_if_metrics=0`, `dup_active_keys=0`; `noc_live` `live_seed_events=0`, `live_demo_users=0`.
- Clean-room DEMO reproduction & LIVE `snmpd-sim` walkthrough artifacts captured in `DOKUMEN INFORMASI/_evidence/uat-cleanroom/` and `DOKUMEN INFORMASI/_evidence/uat-live-sim/` (`T-903`).

## Common failures and fixes

- **DEMO `avg_icmp_rtt_ms` SQL query returns `NULL`:** in frozen DEMO mode (`DEMO_FREEZE=true`), seeded timestamps are anchored to a fixed timestamp rather than `UTC_TIMESTAMP()`. Remove the `INTERVAL 5 MINUTE` filter when verifying frozen DEMO, or use the exact query verbatim in active LIVE mode.
- **Browser shows stale assets after rebuild:** hard-reload (`Ctrl+Shift+R`); `web` serves hashed Vite assets with immutable cache headers and `index.html` with `no-cache`.
