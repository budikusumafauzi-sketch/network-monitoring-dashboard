# PRD — Product Requirements Document
## Network Monitoring Dashboard ("NOC Global Operations Console")

| Item | Value |
|---|---|
| Version | 1.1 (2 Dec 2026) |
| Purpose of this document | Defines **what** is built, for whom, its limits, and acceptance criteria. How to build: `ARCHITECTURE.md`. Rules: `../RULES.md`. |
| Sources | Existing GitHub repo; six UI/UX designs; owner research specification; code analysis (ARCHITECTURE §13) |
| Product owner | Repository owner (decisions arrive through the Decision Log; the agent never asks) |

---

## 1. Summary and vision

A web dashboard that monitors the status and performance of network devices in **real time**, in a dark, high-contrast NOC-console look (designs PG-1…PG-6). Users see network health, device status, bandwidth, topology, logs, and alerts in one console; operators acknowledge, assign, escalate, and resolve incidents; admins configure device discovery, alert thresholds, retention, notifications, access, and integrations.

**Product principle:** *every number on screen must be traceable to its source.* If the source is absent the screen says so honestly (`Not Configured`, `Unsupported`, `No Data`, `Stale`, `Collector Disconnected`) instead of inventing a number.

## 2. Background

The existing repo ("first project") contains a full-stack skeleton (React/Vite, Express, MySQL/Sequelize, Docker) but: monitoring never runs, the device controller is a stub with hardcoded data, the UI is a single plain page, and there are security defects (role can be forged at registration, an open endpoint, committed `node_modules` and `.env`). Details: ARCHITECTURE §13. This project **fully rebuilds the UI/UX** and **upgrades the backend** into a real monitoring system without replacing core technology.

## 3. Goals, non-goals, success metrics

**Goals**
- G1. UI exactly like the designs for six pages (measurable visual fidelity, DESIGN §11).
- G2. LIVE MODE shows only real data from ICMP, SNMPv3, Syslog, NetFlow/IPFIX/sFlow, LLDP/CDP, and the alert engine.
- G3. DEMO MODE shows a deterministic simulated dataset, complete for every component, strictly separated from LIVE.
- G4. Security, reliability, performance, and maintainability per RULES.
- G5. The owner can manually verify every integration through the `DOKUMEN INFORMASI` folder.

**Non-goals (not built)**: microservices; replacing MySQL; Kubernetes/API Gateway/VictoriaMetrics/ClickHouse/gRPC before their triggers (ARCHITECTURE §15); changing network device configuration from the app (R-SEC-19); features outside the six designs (R-GOV-08); a mobile app.

**Success metrics (measurable)**

| ID | Metric | Target |
|---|---|---|
| SM-1 | Visual similarity of six pages | DESIGN §11 checklist 100% passed; pixel difference under the defined threshold |
| SM-2 | Data chain per integration | 100% of UI elements in the DM matrix (DESIGN §5–§7) have full-chain evidence |
| SM-3 | Metric accuracy | displayed value = independent recomputation from raw data (difference ≤ 0.1% or 1 least-significant unit) |
| SM-4 | Update latency | collection → shown in UI p95 ≤ 2 seconds (LAN) |
| SM-5 | Quality | domain test coverage ≥ 90%, total ≥ 70%; CI green; 0 fixable `high/critical` findings |
| SM-6 | Resilience | automatic recovery from Redis/MySQL/collector restarts with no duplicated data |
| SM-7 | File economy | RULES R-CODE-02 file budget met |

## 4. Users and roles

Four fixed roles: the three shown in the RBAC panel of PG-6 (Admin, Operator, Triage) plus the read-only **User** role that the owner's specification mandates as the default for public registration. Full permission matrix: ARCHITECTURE §7.

| Role | Persona (from design) | Main needs |
|---|---|---|
| **Admin** | "NOC Lead" | Configure everything, users, integrations; all Operator actions |
| **Operator** | "Senior Operator" | Monitor, acknowledge/assign/escalate/resolve alerts, trigger Poll Now, export |
| **Triage** | "DevOps On-Call / Escalation Pool" | Monitor, acknowledge and escalate assigned alerts; otherwise read-only |
| **User** | default for self-registered and legacy accounts | Read-only access to all six pages; no actions |

Legacy roles keep their names: `user` stays `user`, `admin` stays `admin`; `operator` and `triage` are new (SCHEMA §11, OQ-15).

## 5. Scope by phase

| Phase | Contents | Gate |
|---|---|---|
| **P0 Foundation** | Repo hygiene, env/config, DB + migrations + seeder framework, Redis, BullMQ, secure auth/RBAC, HTTP security, health, Socket.IO, Docker/Nginx, CI, app shell | G0 |
| **P1 Monitoring and six pages** | ICMP, SNMPv3, bandwidth, Syslog, NetFlow/IPFIX/sFlow, LLDP/CDP, alert engine + notifications, full six pages, complete DEMO seeder, data-quality states | G1 |
| **P2 Reliability and observability** | OpenTelemetry, Prometheus, Grafana, Loki, Tempo, retention/archive, DB optimization, load/soak tests, security audit, CD, FIDO2 MFA, automated backup, certificate monitoring | G2 |
| **P3 Scale (roadmap)** | Multi-instance LB, Kubernetes, API Gateway, VictoriaMetrics, ClickHouse, gRPC — only when triggers are met | G3 (conditional) |
| **Final** | Full verification, `DOKUMEN INFORMASI`, owner manual-test checklist, new README | GF |

## 6. Functional requirements

Each FR is verified by the AC (acceptance criteria) of the related task (`TASK.md`). Mapping UI element → data source → formula: `DESIGN.md` §5–§8.

### 6.1 App shell (all pages) — FR-SH
- **FR-SH-01** Left sidebar with the "NOC" logo and six items: Overview, Devices, Topology, Logs, Alerts, Settings; active state; a red indicator dot on Alerts when any critical alert is open; user avatar at the bottom.
- **FR-SH-02** Topbar: breadcrumb (`NOC-NET / GLOBAL-GRID / PRIMARY_CLUSTER`, from Settings), global search ("Query node, ASN, IP, or telemetry metric…"), **Live Sync** indicator (Socket.IO status), **RTT** (browser↔API WebSocket ping-pong), UTC clock (zone from Settings), **SYS NOMINAL** pill (readiness aggregate: `NOMINAL`/`DEGRADED`/`DOWN`), avatar with a Profile/Logout menu.
- **FR-SH-03** Global search finds devices (name/IP/code), alert IDs (`ALT-…`), event IDs (`EVT-…`), the ASN from Settings, and the metric/page catalog; results are grouped and keyboard-navigable.
- **FR-SH-04** A clear **DEMO** or **LIVE** mode badge, and per-component data-state chips (DESIGN §9).

### 6.2 PG-1 Network Overview — FR-OV
- **FR-OV-01** Title row "Global Operations Console" + cluster badge, summary of Packet Loss, BGP Peers (x/y UP), Uptime, and a **Poll Now** button (triggers an immediate collection cycle; idempotent; rate-limited).
- **FR-OV-02** **Network Health** card: semicircle gauge, % value, status text, delta versus 1 hour ago.
- **FR-OV-03** **Monitored Devices** card: active total, mini-bar trend, Online/Offline counts.
- **FR-OV-04** **Active Alerts** card: open Critical/Warning/Info counts and the SLA-target compliance badge.
- **FR-OV-05** **Key Devices Status**: list of devices flagged as key (name, IP, latency, UP/DOWN).
- **FR-OV-06** **Real-Time Bandwidth Usage**: DL/UL area chart of the core uplink interface, annotated peak, ranges 1h/6h/24h/7d, current DL/UL summary.
- **FR-OV-07** Metrics strip: Mean RTT, Jitter, TCP Retrans, Dropped Pkts.
- **FR-OV-08** **Topology Preview** (mini React Flow, read-only) + "View Full Map" link.
- **FR-OV-09** Streaming **Live Event Log** with auto-scroll and an "Inspect All Logs" link.
- **FR-OV-10** Bottom strip: Edge Threat Filter, Control Plane CPU, Telemetry Buffer; **Snapshot Report** button and **Thresholds** button (opens the Alert Thresholds drawer, DESIGN UA-14).

### 6.3 PG-2 Device List — FR-DV
- **FR-DV-01** Header: breadcrumb (`AS<ASN> / <VLAN> / <FABRIC>` from Settings), title, device count; Network Health, Avg RTT, Anomalous Nodes statistics.
- **FR-DV-02** Search (name/IP/ID, `/` shortcut) and filter chips: All, UP, DOWN, Critical, Routers, Switches, Servers, Access Points, each with a count.
- **FR-DV-03** Table: Device ID, name + specification, IP, type, location/rack, status, uptime, latency (or error code), and an action column; DOWN rows highlighted red with a warning icon.
- **FR-DV-04** Pagination (selectable page size, default 10), "Showing a–b of N devices", **CSV** and **JSON** export (of the filtered result).
- **FR-DV-05** Three bottom cards: Dual-PSU Resiliency, Firmware Compliance, Incident Tickets (definitions: DESIGN §8).
- **FR-DV-06** Device details (side drawer): identity, interfaces with status, latency chart, CPU/memory when supported, recent alerts and events (OQ-13).

### 6.4 PG-3 Network Topology Map — FR-TP
- **FR-TP-01** React Flow canvas: one node per device grouped into layers/clusters (Core, Distribution, Access Cluster, Server Farm) with annotations (HA Sync, MTU, Throughput Aggregate, "1 Degraded"/"I/O Isolated" badges).
- **FR-TP-02** Links labeled with throughput/capacity (e.g. `88.4 Gbps / 100G`) and RTT; line style follows classification (100G Backbone, 10G Distribution, dashed Redundant/Failover).
- **FR-TP-03** **Topology Matrix** panel: Node Status (total, UP, WARN, DOWN), Link Classifications legend, Display Layers toggles (Physical L1/L2, Logical Subnets VLAN, Live Particle Vectors), zoom controls (+, −, fit, reset) and zoom indicator.
- **FR-TP-04** Bottom bar: Nodes, Active Links, Packet Loss, Faults, Last Auto-Discovery (via CDP/LLDP), and the "Open Raw Netflow Diagnostics" link (OQ-06).
- **FR-TP-05** Admins can add/remove manual links and save node positions (context menu, DESIGN §9).
- **FR-TP-06** Clicking a node opens a device summary; node status follows real status (UP/WARN/DOWN).

### 6.5 PG-4 Live Logs — FR-LG
- **FR-LG-01** Severity chips ALL, CRITICAL, WARNING, INFO with counts for the selected time range.
- **FR-LG-02** Filter box (text, regex, device name/IP, trace id), time-range picker (e.g. Last 24 Hours), **Auto-scroll** toggle, **Export** button.
- **FR-LG-03** Log table: Timestamp (ms), Severity, Source Device (name+IP), Event ID, Diagnostic Trace Message; selected row has a cyan left border; real-time streaming.
- **FR-LG-04** **Inspector**: source device, subnet/fabric, IP, MAC, incident state, raw JSON payload with a Copy button, response status, SLA timer, **Acknowledge** and **Escalate** buttons.
- **FR-LG-05** Ingest statistics: Ingest Rate, Buffer (% clean), "Displaying x of N".
- **FR-LG-06** **Real-Time Ingestion Velocity** chart (events/second stacked by severity, peak).
- **FR-LG-07** Live Logs shows **both** device syslog and the platform's own Pino application logs (warn and above) from api/worker/collector, filterable by source (`source:syslog|application|monitor|alert_engine|system`) and event class (`class:bgp`, …); complete application logs stay in Loki (OQ-24).

### 6.6 PG-5 Live Alerts Dashboard — FR-AL
- **FR-AL-01** ALL/CRITICAL/WARNING/INFO chips with counts, **Auto-sweep** indicator, filter (ALT-ID, target IP, rule; ⌘K/Ctrl+K shortcut), **Ack Warnings** button (bulk-ack of warning severity).
- **FR-AL-02** **Alert Distribution** (donut, active total, delta vs 1 hour ago, percentage per severity) and **Mean Time to Resolve** (value, delta vs baseline, bar).
- **FR-AL-03** **Triggered Incidents**: table (Alert ID, SEV, Target Node, Diagnostic Event, live Elapsed), sorted by severity, Prev/Next pagination, "Displaying a–b of N".
- **FR-AL-04** Alert detail panel: title + priority, Affected Target, Interface IP (VLAN), Topology Parent (device : port), Service Scope, **Diagnostic Probes** (ICMP, TCP listener, upstream switch port), Operational Impact, **Audit & Dispatch Timeline**, **Acknowledge Alert**, **Assign Operator**, **Mark Resolved** buttons, open-in-full-view icon.
- **FR-AL-05** **12-Hour Telemetry Frequency & Incident Spike Curve** chart (3 series, annotated peak, tooltip with cause).
- **FR-AL-06** Automatic SLA and escalation per Settings policy; notifications sent to enabled channels; every transition recorded in the timeline.
- **FR-AL-07** **Alert History:** the Triggered Incidents table can switch between Active and History (resolved alerts, last 30 days, with duration instead of elapsed) (DESIGN UA-13, OQ-22).
- **FR-AL-08** **Alert Thresholds:** an Alert Thresholds drawer (opened from the Overview **Thresholds** button) lists the alert rules and their parameters; Admin edits, others read (DESIGN UA-14).

### 6.7 PG-6 Settings Panel — FR-ST
- **FR-ST-01** Header: "Configuration Console", revision number (`REV n`), **SYNCED** status, "Runtime State", **Audit Trail** button.
- **FR-ST-02** **System General**: Telemetry Polling Refresh Rate, Default Timezone, Interface Visual Profile (Dark/Light), NOC Operations Domain, Heartbeat Interval (200–3000 ms).
- **FR-ST-03** **Log & Data Retention**: Hot Storage Retention (days), Cold Archive Policy, Current Storage Allocation (used/quota/headroom), Log Anonymization.
- **FR-ST-04** **Device Discovery & Monitoring**: Monitored Subnets list (CIDR, label, active toggle), Discovery Protocols (CDP, LLDP, SNMPv3, NetFlow v9/IPFIX) each showing its collector status and port (Collector Configuration), **+ Add Monitored Subnet / Device** button (dialog with an authorization statement, R-SEC-18).
- **FR-ST-05** **User & Access Control (RBAC)**: user list (name, title, role: Admin/Operator/Triage/User), Session Timeout, Multi-Factor Auth (honest status; FIDO2 in P2).
- **FR-ST-06** **Alert & Auto-Remediation**: Automated Failover Scripts (per R-SEC-19), Threshold Sensitivity (Low/Balanced/Aggressive), Flap Damping.
- **FR-ST-07** **Notification Channels**: Email, Slack Webhook, PagerDuty API, Generic Endpoint — toggle, connection status, test send.
- **FR-ST-08** **Status & SLA Policies**: P1 and P2 SLA (minutes), Auto-escalate.
- **FR-ST-09** Footer: policy-integrity statement, **Cancel**, **Reset to Defaults**, **Save Configuration Changes**. Saving is atomic, audited, bumps the revision, and is applied to workers/collectors within ≤ 10 seconds.

### 6.8 Cross-page functions
- **FR-AU** Authentication and sessions: login, refresh with rotation, logout, account lockout, 30-minute idle session timeout (Settings), bootstrap admin via CLI, public registration off by default, user management in the RBAC panel, FIDO2 MFA (P2).
- **FR-RT** Real-time (Socket.IO) for Overview, device status, bandwidth, topology status, logs, alerts (RULES R-API-05).
- **FR-DM** DEMO/LIVE modes per RULES §D, including the mode badge and data-quality chips.
- **FR-CL** Collectors: ICMP, SNMPv3, Syslog, NetFlow/IPFIX/sFlow, LLDP/CDP/SNMP neighbors, with capability probe, collector status, and heartbeat.
- **FR-AE** Alert engine: rules, dedup, flap damping, SLA, escalation, outbox, notifications (Email/Slack/PagerDuty/Webhook) with retry and test send.
- **FR-EX** CSV/JSON exports (Devices, Logs), Snapshot Report (OQ-05), streaming and bounded.
- **FR-RE** Retention, rollups, cold archive, and storage-allocation calculation.
- **FR-PL** Platform: health, metrics, backup/restore, audit, optional observability.

## 7. Non-functional requirements

| ID | Requirement | Target |
|---|---|---|
| NFR-PERF-01 | API latency (DEMO dataset) | p95 ≤ 300 ms; cached endpoints ≤ 100 ms |
| NFR-PERF-02 | ICMP polling cycle for 58 devices | completes ≤ 80% of the polling interval (default 5 s) |
| NFR-PERF-03 | Initial UI load (LAN) | ≤ 3 s; initial-route bundle ≤ 500 KB gzip |
| NFR-PERF-04 | Real-time update collection → UI | p95 ≤ 2 s |
| NFR-SCALE-01 | Single-host capacity (4 vCPU, 8 GB) | ≥ 500 devices, ≥ 100 "fast" interfaces, syslog 2,000 msg/s (burst 5,000), flows 5,000/s |
| NFR-AVAIL-01 | Platform availability | ≥ 99.9% (single host), RTO ≤ 15 min, RPO ≤ 24 h |
| NFR-SEC-01 | RULES §C compliance | 100%; no fixable `high/critical` finding |
| NFR-A11Y-01 | Accessibility | WCAG 2.1 AA for text contrast and keyboard navigation; `prefers-reduced-motion` honored |
| NFR-COMPAT-01 | Browsers | latest two versions of Chrome/Edge/Firefox/Safari; resolution ≥ 1280×720; optimized 1292–2560 px |
| NFR-MAINT-01 | Maintainability | RULES R-CODE-*; documents in sync with code |
| NFR-OBS-01 | Observability | RULES §I |
| NFR-PRIV-01 | Log privacy | Log Anonymization works in views and exports |

Capacity targets are **test targets** (T-205), not claims; measured results are recorded.

## 8. Data requirements

Modes, isolation, data origin, quality states, and retention: RULES §D. Metric definitions: DESIGN §8. DEMO dataset: SCHEMA §10. Every UI element MUST be listed in the DM matrix (DESIGN §5–§7) with source, API, DB entity, formula, unit, and the status shown when the source is unavailable.

## 9. Assumptions, dependencies, constraints

- The monitored network devices belong to / are authorized by the owner. Support for SNMPv3, LLDP/CDP, NetFlow/IPFIX/sFlow **varies per device** and is verified by capability probe.
- Development on Windows/macOS with Docker Desktop limits real LAN UDP/ICMP tests (R-INF-04).
- Redis and MySQL 8 are provided by Compose. Node.js baseline is 22 LTS.
- Fonts and icons are self-hosted (R-SEC-13).
- Design images are 1292 px wide; there is no mobile design, login screen, or registration screen (OQ-01).
- One organization / one cluster (not multi-tenant).

## 10. Risks and mitigations

| ID | Risk | Impact | Mitigation |
|---|---|---|---|
| RK-1 | The agent over-reaches scope, drifts over a long run, or trusts unverified recall | Wrong or bloated code that looks right | Small tasks, mandatory evidence, DoD, anti-hallucination (AGENTS §3, §9) |
| RK-2 | A device lacks a requested protocol | Empty UI element | Capability probe, `Unsupported`/`Not Configured` status, documentation |
| RK-3 | Time-series growth in MySQL | Slow/full disk | Rollups, tiered retention, batched writes, indexes, P3 trigger thresholds |
| RK-4 | Design numbers contradict each other | Inconsistent data | DESIGN §10 (single resolution), R-DATA-09 |
| RK-5 | GPL license in a flow library | License violation | R-GOV-07; in-house NetFlow/IPFIX decoder (ADR-08) |
| RK-6 | Scanning a network without authorization | Legal/operational | R-SEC-18 (recorded authorization, rate limits) |
| RK-7 | Secrets in public git history | Leak | Rotation, `.gitignore`, secret scanning (T-002) |
| RK-8 | Auto-remediation breaks the network | Outage | R-SEC-19 (webhook only, default OFF, dry-run) |
| RK-9 | Complex features without real need | Maintenance burden | R-GOV-07, R-CODE-01, conditional P3 roadmap |
| RK-10 | `ping` behavior depends on OS/container | Wrong probes | `iputils`, sysctl, integration tests, Docker Desktop note |

## 11. Decisions taken (defaults applied) — OQ list (OQ-01…OQ-25)

The agent **applies these defaults without asking** and tracks them in `TODO.md` §Decision Log. The owner may override any of them later by editing the log. None blocks P0.

| ID | Open point | Default applied |
|---|---|---|
| OQ-01 | The designs have no Login/Register screen | Keep a restyled LoginPage (design tokens); public registration off; remove the Register page |
| OQ-02 | Network Health formula | Composite formula in DESIGN §8.1 (weights configurable in Settings) |
| OQ-03 | "Servers (18)" chip and Security Gateway | Security Gateways are counted in the Servers chip so 8+24+18+8=58 |
| OQ-04 | Meaning of "Control Plane CPU" and "Telemetry Buffer" | Platform host CPU (`os`/cgroup) and Redis memory (`used_memory`/`maxmemory`) |
| OQ-05 | Snapshot Report format | JSON + print page (print stylesheet) |
| OQ-06 | Target of "Open Raw Netflow Diagnostics" | A drawer on the Topology page listing latest raw flows, filtered by link/device |
| OQ-07 | Meaning of "Heartbeat Interval" | Flush interval for real-time batches to clients + collector heartbeat |
| OQ-08 | Source of "Edge Threat Filter" | `Not Configured` until a firewall/IDS exporter with security-event classification exists |
| OQ-09 | Authorization dialog in Add Subnet/Device | Required (R-SEC-18) — UI addition registered in DESIGN §9 |
| OQ-10 | FIDO2 MFA | Implement WebAuthn in P2 (T-208); until then show `Not Enforced` |
| OQ-11 | Tracing backend | Grafana Tempo in the observability profile; tracing can be disabled |
| OQ-12 | Original design fonts and icons | Space Grotesk + JetBrains Mono (self-hosted) + Material Symbols Outlined |
| OQ-13 | Device details content | Minimal drawer (DESIGN §9): identity, interfaces, latency, recent alerts/events |
| OQ-14 | "Hardware Security Module" text in Settings footer | Show "Policy checksum verified (HMAC-SHA256)"; HSM wording only if a KMS/HSM is truly integrated |
| OQ-15 | Role model | `user` (read-only, default for public registration and legacy accounts), `admin` unchanged, new `operator` and `triage` |
| OQ-16 | Placement of Escalate | In the Logs Inspector (as designed) and automatic via SLA; API available |
| OQ-17 | Cold archive to S3/Glacier | Local NDJSON.gz archive on a volume; optional S3-compatible adapter when credentials exist |
| OQ-18 | SMTP provider | Email channel shows `Not Configured` until SMTP env is provided |
| OQ-19 | Rewriting git history (old `node_modules`/`.env`) | Not performed; rotate secrets only |
| OQ-20 | Test framework | Vitest in frontend and backend; switch backend to Jest if `require` mocking proves unworkable |
| OQ-21 | "Live" DEMO | Deterministic replay (seed-based) with a DEMO badge |
| OQ-22 | How to reach Alert History (not drawn in PG-5) | Active/History toggle in the Triggered Incidents header (UA-13); history API `GET /api/v1/alerts?scope=history` |
| OQ-23 | Validation libraries | Zod for bodies/env/sockets/frontend, express-validator (retained) for params/query/headers; no field validated twice |
| OQ-24 | Pino application logs in Live Logs | Persist warn+ records of api/worker/collector as `EventLogs.source_type='application'` (bounded, deduped); full logs in Loki |
| OQ-25 | Design image file names and extension | Exact names in DESIGN §1; extension `.png`; located by leading number |

## 12. Traceability (summary)

| Area | FR | Page | Main tasks |
|---|---|---|---|
| Shell | FR-SH | all | T-019, T-110 |
| Overview | FR-OV | PG-1 | T-105, T-110 |
| Devices | FR-DV | PG-2 | T-101, T-111 |
| Topology | FR-TP | PG-3 | T-109, T-112 |
| Logs | FR-LG | PG-4 | T-106, T-107, T-113 |
| Alerts | FR-AL | PG-5 | T-103, T-114 |
| Settings | FR-ST | PG-6 | T-017, T-115 |
| Auth | FR-AU | — | T-010, T-011, T-208 |
| Collectors | FR-CL | — | T-102, T-104, T-106, T-108, T-109 |
| Demo | FR-DM | all | T-018, T-116, T-117 |

## 13. Glossary

**NOC** network operations center · **ICMP** ping protocol · **SNMPv3** authenticated/encrypted network management protocol · **LLDP/CDP** neighbor discovery protocols (standard/Cisco) · **NetFlow/IPFIX/sFlow** traffic-flow metadata export · **Syslog** device log delivery · **MTTR** mean time to resolve · **SLA** service target · **RBAC** role-based access control · **Outbox** pattern for reliable event delivery from a DB transaction · **Rollup** time-series aggregation per bucket · **DEMO/LIVE** simulated/real data mode.

## 14. Final acceptance criteria (owner UAT)

The project is accepted when, using `DOKUMEN INFORMASI/15-manual-verification.md`:
1. The six pages match the design in DEMO MODE (DESIGN §11 checklist).
2. In LIVE MODE with at least one authorized device: ICMP status, SNMPv3 data, Syslog logs, and an alert triggered by stopping the device appear and match a manual recomputation.
3. Elements without a source show an honest status (not a number).
4. Every command in `DOKUMEN INFORMASI` can be run by the owner and the results match.
5. CI is green; backup-restore works; recovery from service restarts is proven.
