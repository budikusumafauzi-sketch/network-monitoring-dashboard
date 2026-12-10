# DESIGN — UI/UX Specification, Component-to-Data Matrix, Metric Definitions

| Item | Value |
|---|---|
| Version | 1.1 (2 Dec 2026) |
| Purpose | Turns the six design images into an implementable specification: tokens, layout, components, per-element data mapping (DM), metric formulas, registered UI additions, design inconsistencies with resolutions, and the visual-fidelity checklist. |
| Visual source of truth | the six images in `docs/DESIGN MASTER/` (names in §1; PG-1…PG-6). When this text and an image differ on **appearance**, the image wins; when they differ on **data/behavior**, this document wins (it resolves image contradictions, §10). |
| Reference size | 1292 px wide (1:1 pixels) |

---

## 1. Principles

1. **Preserve every element.** Nothing in the six images is removed, reduced, or renamed (R-GOV-04). UI labels stay in English exactly as drawn (e.g. `POLL NOW`, `Key Devices Status`).
2. **Every element has a data source** (DM matrices §5–§7). No source → honest state chip (§4.4), never a fake number (R-DATA-06/07).
3. **Dark HUD look:** deep navy surfaces, cyan accent, monospaced uppercase micro-labels, soft glow on active/important items.
4. **Self-hosted fonts/icons** (R-SEC-13): `@fontsource/space-grotesk` (headings/UI), `@fontsource/jetbrains-mono` (labels, IDs, IPs, numbers in tables), Material Symbols Outlined via `@fontsource/material-symbols-outlined` (icons) — closest match to the drawn glyphs (OQ-12). Fallback stacks required.
5. Use Chart.js/react-chartjs-2 for 2-D charts and `@xyflow/react` for topology; custom SVG/CSS for gauge, donut, mini-bars.

### Reference images (exact file names)

The owner places these six files in `docs/DESIGN MASTER/` (the folder contains nothing else). The names begin with the page number and are used **exactly** as written (R-GOV-13); the extension is `.png`. Agents locate each image by its leading number and exact base name, never rename or recreate it, and open only the image of the page being built.

| Code | Page | File name |
|---|---|---|
| PG-1 | Network Overview | `1 Network Overview - Current State.png` |
| PG-2 | Device List: Core Network | `2 Device List Core Network.png` |
| PG-3 | Network Topology Map | `3 Network Topology Map.png` |
| PG-4 | Live Logs: All Systems | `4 Live Logs_ All Systems.png` |
| PG-5 | Live Alerts Dashboard | `5 Live Alerts Dashboard.png` |
| PG-6 | Settings Panel - Global Settings | `6 Settings Panel - Global Settings.png` |

Reference width of all images: 1292 px (height 1031–1247 px). If an image is missing, the agent does not ask: it builds from this written specification, marks T-118 `BLOCKED-EXTERNAL: missing reference image <name>`, logs it in `TODO.md`, and continues (R-GOV-03). The agent never fabricates replacement images.

## 2. Design tokens

Colors were **sampled from the images** (pixel values). Implement as CSS variables in `styles/tokens.css`; dark is default, `light` profile derives from the same names (Settings → Interface Visual Profile).

| Token | Value | Use |
|---|---|---|
| `--bg-app` | `#0C1322` | page background |
| `--bg-sidebar` | `#070E1D` | sidebar |
| `--bg-topbar` | `#080F1E` | top bar |
| `--bg-card` | `#171D2D` | cards/panels |
| `--bg-inset` | `#0D1423` | chart wells, code/JSON wells, topology canvas |
| `--bg-row` | `#121829` | table rows, small inset tiles |
| `--bg-raised` | `#191F2F` | raised tiles/buttons (secondary) |
| `--bg-selected` | `#252B3B` | selected row, chip background |
| `--bg-active` | `#2E3545` | active nav item fill, segmented control active |
| `--border-subtle` | `#232A3A` (≈ card edge) | 1 px hairlines |
| `--accent` | `#00E5FF` | primary cyan (buttons, chart DL line, active borders, toggle on) |
| `--accent-soft` | `#A2EEFF` | warning-series cyan, soft cyan text |
| `--accent-tint` | `#C3F5FF` | big numbers, primary-button text on dark |
| `--accent-up-bg` | `#124052` | `UP` badge background |
| `--sev-critical` | `#FFB4AB` | critical text/dots/lines, `DOWN` text |
| `--sev-critical-bg` | `#93000A` | solid CRITICAL / CRIT pills (white text) |
| `--sev-critical-tint` | `#2F1726` | tinted red surfaces (Offline chip, down rows) |
| `--sev-warning` | `#A2EEFF` | **warning = cyan family** (as drawn in donut/legend) |
| `--sev-info` | `#BDD0FF` | info = periwinkle/lavender |
| `--text-primary` | `#DCE2F8` | headings, names |
| `--text-muted` | `#849396` | labels, IPs, secondary text |
| `--text-on-accent` | `#0C1322` | text on cyan buttons (e.g. Save Configuration Changes) |
| `--link-blue` | `#0075FF` (re-sampled PG-6, T-118) | Discovery Protocols checkbox fill (verified against PG-6) |

Estimated values are marked; the agent MUST re-sample them from `DESIGN MASTER` with the script in WORKFLOW §8 and update this table (R-GOV-06 factual correction).

**Typography** (sizes sampled approximately from the 1292-px images; adjust ±1 px to match):

| Role | Font | Size / weight | Case |
|---|---|---|---|
| Page/section title (e.g. "Global Operations Console") | Space Grotesk | 20–24 px / 500 | normal |
| Card title ("Key Devices Status") | Space Grotesk | 18 px / 500 | normal |
| Micro-label ("NETWORK HEALTH") | JetBrains Mono | 11 px / 500, letter-spacing .08em | UPPERCASE, `--text-muted` |
| Big metric ("97.9%", "58") | Space Grotesk | 40–48 px / 500, `--accent-tint` | |
| Table cell | Space Grotesk 14 px; IDs/IPs/times JetBrains Mono 12–13 px | | |
| Chip/badge | JetBrains Mono | 11 px / 500 | UPPERCASE |
| Code/JSON | JetBrains Mono | 12 px | |

**Spacing/shape:** sidebar width **100 px**; top bar height **≈ 70 px**; page padding 24 px; card gap 24 px (16 px inside dense tiles); card radius 12 px, tile/chip radius 6–8 px, pill radius 999 px; 1 px borders in `--border-subtle`; cyan glow (`box-shadow: 0 0 12px rgba(0,229,255,.35)`) on active nav item, Live Sync dot, active toggle, important gauge arc; red glow on DOWN badges and down nodes.

**Motion:** 150 ms ease for hover/selection; chart animations ≤ 300 ms; pulsing dot for Live Sync/STREAMING; topology particles; **all motion disabled under `prefers-reduced-motion`** (NFR-A11Y-01).

## 3. Application shell (all pages)

```
┌ Sidebar 100px ┬────────────────── Top bar (~70px) ───────────────────────────────────────────┐
│ NOC logo      │ [logo] NOC-NET / GLOBAL-GRID / PRIMARY_CLUSTER │ search ................. │ ● Live Sync │ RTT: 12ms │ ◷ 14:28:45 UTC │ ● SYS NOMINAL │ [DEMO|LIVE] │ (avatar) │
│ OVERVIEW      ├───────────────────────────────────────────────────────────────────────────────┤
│ DEVICES       │  Page content (padding 24px, 12-column grid, gap 24px)                         │
│ TOPOLOGY      │                                                                               │
│ LOGS          │                                                                               │
│ ALERTS (•)    │                                                                               │
│ SETTINGS      │                                                                               │
│ (avatar)      │                                                                               │
└───────────────┴───────────────────────────────────────────────────────────────────────────────┘
```

| ID | Element | Data (API field) | Source / rule |
|---|---|---|---|
| SH-1 | Sidebar items (6), active = cyan border + `--bg-active` + glow | route | React Router; Alerts dot = `critical_open_count > 0` from `v1:alert.*` / `/api/v1/alerts/summary` |
| SH-2 | Breadcrumb `NOC-NET / GLOBAL-GRID / PRIMARY_CLUSTER` | `general.breadcrumb` | Settings |
| SH-3 | Global search "Query node, ASN, IP, or telemetry metric…" (also `/` and ⌘K/Ctrl+K) | `GET /api/v1/search?q=` → `{devices[],alerts[],events[],asn,metrics[]}` | prefix search over `Devices`, `Alerts`, `EventLogs`; ASN match to `network.asn`; static metric/page catalog; debounce 200 ms, max 20 results |
| SH-4 | **Live Sync** (dot + label) | client socket state | connected → "Live Sync" (cyan, pulsing); reconnecting → amber "Reconnecting…"; down → red "Offline" |
| SH-5 | **RTT: 12ms** | median of last 5 `v1:rtt.ping` acks | browser↔API WebSocket round trip; `—` if disconnected |
| SH-6 | Clock `14:28:45 UTC` | server time offset + `general.timezone` | label shows the zone abbreviation; ticks every second client-side |
| SH-7 | **SYS NOMINAL** pill | `GET /api/v1/platform/status` / `v1:health.status` | `NOMINAL` (ready, no collector down) · `DEGRADED` (non-critical dependency/collector down or stale) · `DOWN` (DB unavailable); tooltip lists reasons |
| SH-8 | Mode badge **DEMO / LIVE** (addition §9) | `/api/meta.data_mode` | DEMO = amber outline "DEMO DATA"; LIVE = small green "LIVE" |
| SH-9 | Avatar → menu (addition §9) | `/api/auth/me` | Profile (name, role), Sign out |

## 4. Component inventory and states

### 4.1 Reusable components
`Card`, `Chip` (filter chip with count), `Badge` (severity/status), `StatusPill` (UP/DOWN), `Toggle`, `SegmentedControl` (Low/Balanced/Aggressive, Dark/Light), `Select`, `Slider` (Heartbeat), `Button` (primary cyan / secondary raised / ghost), `Table` (sortable header, selectable row, skeleton rows), `Drawer`, `Modal`, `Toast`, `Skeleton`, `DataStateChip`, `ModeBadge`, charts: `AreaChart` (Chart.js line with fill, gradient), `Donut`, `Gauge` (SVG arc), `Sparkbars`, `SpikeCurve` (Chart.js, monotone interpolation).

### 4.2 Interaction states (every interactive component)
default · hover (+4% lightness) · focus-visible (2 px `--accent` outline) · active/pressed · selected · disabled (50% opacity, no pointer) · loading (skeleton or spinner within 100 ms) · error (inline message, retry) · empty ("No data in this range").

### 4.3 Table/list conventions
Sticky header; monospaced numeric columns right-aligned; row hover `--bg-row`+; selected row = `--bg-selected` with a 3 px cyan left border; DOWN rows = `--sev-critical-tint` background with a red ⚠ glyph after the name (wifi-off glyph for APs); keyboard: ↑/↓ moves selection, Enter opens detail, `/` focuses search.

### 4.4 Data-state chip (addition §9)
Small chip placed at the top-right of a component title when state ≠ fresh. States and copy:

| State | Copy | Meaning |
|---|---|---|
| `fresh` | (none) | newer than 3× interval |
| `stale` | `STALE · 2m` | older than 3× interval |
| `no_data` | `NO DATA` | no samples in range |
| `unsupported` | `UNSUPPORTED` | device/protocol lacks the capability (capability probe) |
| `not_configured` | `NOT CONFIGURED` | integration not set up |
| `collector_disconnected` | `COLLECTOR OFFLINE` | collector heartbeat missing |
| `error` | `COLLECTION ERROR` | last attempt failed |
| `demo` | `DEMO` | seeded value (shown only through the mode badge, not per chip) |

The component's frame and labels remain; the value area shows `—` plus the chip. A tooltip gives `source`, `as_of`, and the reason.

## 5. PG-1 Network Overview — layout and DM matrix

Layout: title strip (full width) → row 1: Network Health (3 col) · Monitored Devices (3) · Active Alerts (3) · Key Devices Status (3, spans 2 rows with Topology Preview and Live Event Log stacked) → Real-Time Bandwidth (9 col) → bottom status strip with two buttons. Image: `1 Network Overview - Current State.png`.

Common API: `GET /api/v1/overview` → `{ meta:{data_mode,as_of,freshness,source}, header, health, devices, alerts, key_devices, strip, platform }` (cached 3 s); realtime `v1:overview.summary`, `v1:bandwidth.point`, `v1:log.batch`, `v1:alert.*`.

| ID | UI element | Field | Source (entity) | Formula / note | Unit | When unavailable |
|---|---|---|---|---|---|---|
| OV-01 | Title "GLOBAL OPERATIONS CONSOLE" + badge `NODE-EAST-CLUSTER` | `header.cluster_name` | `general.cluster_name` | static setting | text | setting default |
| OV-02 | PACKET LOSS `0.001%` | `header.packet_loss_pct` | `MetricRollups network.loss_pct` (5 min) | Σlost/Σsent probes, 3 decimals | % | `no_data` |
| OV-03 | BGP PEERS `14/14 UP` | `header.bgp_up`, `bgp_total` | `DeviceMetrics bgp_peers_up/total` (latest per router, summed) | requires capability `bgp=ok` | count | `unsupported`/`not_configured` |
| OV-04 | UPTIME `99.998%` | `header.availability_pct` | `network.availability` 30 d | §8.3 | % (3 dec.) | `no_data` |
| OV-05 | **POLL NOW** | `POST /api/v1/monitoring/poll-now` | enqueues `icmp-probe`/`snmp-poll` with idempotency | button disabled 5 s after use; toast with result; role Admin/Operator | — | hidden for Triage (disabled w/ tooltip) |
| OV-06 | NETWORK HEALTH gauge `97.9%` | `health.value` | §8.1 over `network.health` rollup | gauge arc fill = value/100 | % (1 dec.) | `no_data` |
| OV-07 | Health caption "All systems operational" | `health.label` | §8.1 thresholds | ≥95 operational · 80–95 partial degradation · <80 major | text | — |
| OV-08 | "+0.4% from last hour" | `health.delta_1h` | now − value at now−1 h (5 m rollup) | signed, 1 dec., cyan if ≥ 0 else red | % pts | hidden if no history |
| OV-09 | MONITORED DEVICES "ACTIVE TOTAL 58" | `devices.total` | `Devices` where `is_monitored=1` | | count | — |
| OV-10 | Mini-bars | `devices.trend[]` | `network.devices_up` 1 h buckets ×6; last red bar = current `down` | | count | `no_data` |
| OV-11 | Online `56 nodes` / Offline `2 down` | `devices.up`, `devices.down` | `DeviceStates.status` | same query as PG-2 chips | count | — |
| OV-12 | ACTIVE ALERTS Critical/Warning/Info | `alerts.critical|warning|info` | `Alerts` status ≠ resolved | **equals PG-5 numbers** (R-DATA-09) | count | — |
| OV-13 | Target SLA `99.98% Compliant` | `alerts.sla_target`, `alerts.sla_state` | `sla.target_availability_pct` vs OV-04 | Compliant if availability ≥ target else Breached | % | `no_data` |
| OV-14 | KEY DEVICES STATUS "4 CORE" | `key_devices[]` `{id,name,ip,rtt_ms,status}` | `Devices.is_key_device` + `DeviceStates` | UP badge `--accent-up-bg`, DOWN red | text | `not_configured` if none flagged |
| OV-15 | REAL-TIME BANDWIDTH title/sub ("Ingress / Egress Throughput on Core Uplink (100 GbE Trunk)") | `bandwidth.interface_label`, `speed_bps` | interface from `overview.bandwidth_interface_id` | label = `{if_name} ({speed} Trunk)` generated | text | `not_configured` if no uplink flagged |
| OV-16 | Legend `DL: 1.5 Gbps (pk 1.8)` / `UL: 650 Mbps` | `bandwidth.dl_now`, `dl_peak`, `ul_now` | `InterfaceMetrics`/rollups | §8.2; auto-scale units | bps | `unsupported` (no SNMP) |
| OV-17 | Range toggle 1h/6h/24h/7d | `GET /api/v1/overview/bandwidth?range=` | raw 1m (1 h), 5m (6 h, 24 h), 1 h (7 d) | x labels every 5 min / 1 h / 4 h / 1 d | — | per range |
| OV-18 | Area chart + PEAK marker | `points[{ts,in_bps,out_bps}]`, `peak{ts,value}` | same | DL cyan filled, UL light-cyan filled lower opacity; y axis nice ticks | bps | `no_data` |
| OV-19 | Mean RTT `1.82 ms` | `strip.rtt_ms` | `network.rtt_ms` 5 min | mean of up devices' ICMP RTT | ms (2 dec.) | `no_data` |
| OV-20 | Jitter `0.14 ms` | `strip.jitter_ms` | `network.jitter_ms` | §8.3 | ms | `no_data` |
| OV-21 | TCP Retrans `0.02%` | `strip.tcp_retrans_pct` | `DeviceMetrics tcp_retrans_pct` mean | Δ`tcpRetransSegs`/Δ`tcpOutSegs` (TCP-MIB) | % | `unsupported` |
| OV-22 | Dropped Pkts `0 /s` | `strip.dropped_pps` | `InterfaceMetrics in/out_discards` Σ/Δt over monitored interfaces | | pkt/s | `unsupported` |
| OV-23 | TOPOLOGY PREVIEW "ACTIVE MESH" + "View Full Map →" | `GET /api/v1/topology?preview=1` (≤ 6 key nodes) | `Devices` key + `NetworkLinks` | read-only React Flow; dashed edges = redundant; badge "ACTIVE MESH" if all key links up else "DEGRADED MESH" | — | `no_data` |
| OV-24 | LIVE EVENT LOG "STREAMING" | `v1:log.batch`, initial `GET /api/v1/logs?limit=10` | `EventLogs` | dot color by severity, newest first, auto-scroll on; "AUTO-SCROLL ENABLED" | text | `no_data` |
| OV-25 | "Inspect All Logs ↗" | link | route `/logs` | | | |
| OV-26 | Edge Threat Filter "0 Anomalies Detected (Last 24h)" | `strip.threat_anomalies_24h` | `EventLogs` where `event_class='security'` | requires a security-event source (OQ-08) | count | `not_configured` |
| OV-27 | Control Plane CPU "Avg 24.3% across 12 cores" | `platform.cpu_pct`, `cpu_cores` | host/cgroup CPU (`os`/cgroup v2 `cpu.stat`) | 1-min mean | % | `error` |
| OV-28 | Telemetry Buffer "1.2 GB / 16.0 GB In-Memory" | `platform.redis_used`, `redis_max` | Redis `INFO memory` | `maxmemory` or host memory if unlimited | bytes | `error` |
| OV-29 | **Snapshot Report** | `GET /api/v1/reports/snapshot` | server renders JSON (+ print view) from the same `overview` payload | OQ-05; audited; Admin/Operator | file | — |
| OV-30 | **Thresholds** | `GET /api/v1/alert-rules`, `PUT /api/v1/alert-rules/:id` | `AlertRules` | opens the **Alert Thresholds drawer** (UA-14): rule name, type, severity, parameters (consecutive failures, latency/utilization/loss thresholds); Admin edits, others read-only; shows the active sensitivity preset | | |

## 6. PG-2 Device List and PG-3 Topology — layout and DM matrices

### 6.1 PG-2 Device List (`2 Device List Core Network.png`)

Layout: breadcrumb + title + count badge on the left, three statistic tiles on the right → search + chip row → table (full width, horizontally scrollable below 1292 px) → pagination/export bar → three info cards.

| ID | UI element | Field | Source | Formula / note | Unit | Unavailable |
|---|---|---|---|---|---|---|
| DV-01 | Breadcrumb `AS64512 / INFRA-VLAN-10 / CORE_SWITCH_FABRIC` | `crumbs[]` | `network.asn`, `network.vlan_label`, `network.fabric_label` | | text | settings default |
| DV-02 | Title "Device List: Core Network" + `58 Devices Found` | `total` | count of filtered set (without chip filter) | | count | — |
| DV-03 | NETWORK HEALTH `96.55%` tile | `stats.health` | **same field as OV-06** (R-DATA-09, I-01) | | % | `no_data` |
| DV-04 | AVG RTT `1.82 ms` | `stats.avg_rtt_ms` | = OV-19 | | ms | `no_data` |
| DV-05 | ANOMALOUS NODES `2 Offline` | `stats.offline` | `DeviceStates.status='down'` | | count | — |
| DV-06 | Search (name/IP/ID) + `/` hint | `q` | prefix `LIKE` name/ip; `DEV-014`/`14` matches id | debounce 250 ms | | |
| DV-07 | Chips All / UP / DOWN / Critical / Routers / Switches / Servers / Access Points with counts | `chips{}` | single grouped query | UP/DOWN by `DeviceStates.status`; **Critical = distinct devices with an open critical alert**; type chips: Routers=`router`, Switches=`switch`, Servers=`server`+`firewall` (OQ-03), Access Points=`access_point` | count | — |
| DV-08 | Device ID `DEV-001` | `code` | derived from `id` | monospace, cyan (red on DOWN rows) | | |
| DV-09 | Name + spec line ("Cisco Catalyst 8500") | `name`, `spec` | `Devices.name`, `vendor + ' ' + model` | spec line muted | text | spec empty if unknown |
| DV-10 | IP ADDRESS | `ip` | `Devices.ip_address` | monospace | | |
| DV-11 | TYPE chip with icon (Router, Switch, Storage Server, Access Point, Database Server, App Server, Security Gateway) | `type_label` | `device_type` + `device_subtype` mapping | icon per type | | |
| DV-12 | LOCATION / RACK | `location` | `Devices.location` | dark tag | | blank if null |
| DV-13 | STATUS pill UP/DOWN | `status` | `DeviceStates.status` | UP cyan-tint; DOWN red glow; `warning`→ amber "WARN" | | `unknown` → "—" |
| DV-14 | UPTIME `243d 12h 45m` | `uptime_text` | `uptime_seconds + (now − uptime_sampled_at)` | DOWN: `0m (Offline)` if `ERR_TIMEOUT`, `0m (No ping)` if `UNREACHABLE` | text | `unsupported` if no SNMP uptime |
| DV-15 | LATENCY `2 ms` / error code | `latency_ms` / `error_code` | `DeviceStates.last_rtt_ms` / `error_code` | integer ms ≥ 1 else 1 dec.; DOWN shows `ERR_TIMEOUT`/`UNREACHABLE` in red | ms | `no_data` |
| DV-16 | Action column (partially cropped in image) | — | Details · Edit (Admin) · Disable monitoring (Admin) | icon buttons revealed on hover; opens drawer §9 | | |
| DV-17 | "Showing 1–10 of 58 devices", Rows `10` select (10/25/50/100) | `page`, `limit` | | resolves I-06 | | |
| DV-18 | Pagination `‹ 1 2 3 … 6 ›` | | | | | |
| DV-19 | **Export CSV / Export JSON** | `GET /api/v1/devices/export?format=` | filtered result, streaming, ≤ 50k rows, CSV-injection safe | Admin/Operator, audited | file | |
| DV-20 | Card **Dual-PSU Resiliency** "54 of 58 fully redundant circuits active" | `cards.psu` `{redundant,reporting}` | latest `DeviceMetrics psu_redundant` per device | `redundant` = value 1; `reporting` = devices with the metric | count | `unsupported`/`not_configured` if `reporting=0` |
| DV-21 | Card **Firmware Compliance** "Latest image: 100% Core, 92% Edge nodes" | `cards.firmware` `{core_pct,edge_pct}` | `Devices.firmware_version` vs `firmware.baselines["vendor model"]` | Core = group *Core Layer*; Edge = devices in Distribution/Access groups; compliant when equal to baseline; devices without baseline excluded | % | `not_configured` if no baselines |
| DV-22 | Card **Incident Tickets** "2 auto-generated tickets pending NOC ACK" | `cards.tickets` | `Alerts` where `status='open'` and `rule_id IS NOT NULL` | | count | — |

### 6.2 PG-3 Network Topology Map (`3 Network Topology Map.png`)

Layout: full-bleed canvas (`--bg-inset` with faint radial glow at top), floating **Topology Matrix** panel top-left (width ≈ 270 px), layer/cluster frames with labels, bottom status bar. Realtime: `v1:topology.node/link`, `v1:device.state`.

| ID | UI element | Field | Source | Formula / note | Unit | Unavailable |
|---|---|---|---|---|---|---|
| TP-01 | Group frames: "CORE LAYER // DUAL 100GBE MULTI-CHASSIS", "DISTRIBUTION LAYER", "ACCESS CLUSTER // CAMPUS WIRELESS (FLOORS 1-3)", "SERVER FARM // HYPERCONVERGED SAN/VLAN 20" | `groups[]` `{id,label,meta}` | `DeviceGroups` | frame title from `label` | text | nodes without group go to "UNGROUPED" |
| TP-02 | Group annotations `HA Sync: ACTIVE-ACTIVE`, `MTU: 9216 (Jumbo)` | `groups[].meta` | `DeviceGroups.meta` (set by admin or discovered via SNMP when supported) | | text | omitted if absent |
| TP-03 | `Throughput Aggregate: 24.8 Gbps` | `groups[].throughput_bps` | Σ current throughput of the group's uplink links | | bps | `unsupported` w/o SNMP |
| TP-04 | Group badges `1 Degraded`, `I/O Isolated` | `groups[].badge` | count of nodes with status `down`/`warning`; label overridable by `meta.down_badge_label` (e.g. "I/O Isolated" for storage) | red tint | text | hidden if 0 |
| TP-05 | Node (icon, name, `IP • RTT`, status dot; red tile when DOWN; client count for APs) | `nodes[]` | `Devices`+`DeviceStates`; AP clients from SNMP (wireless MIB) when supported | label = `topology_meta.label` else `name`; AP "82 Clients" only if supported | text | clients hidden if unsupported |
| TP-06 | Link line (solid 100G backbone bright cyan, 10G distribution thinner, dashed redundant/standby; red dashed when DOWN) | `links[]` | `NetworkLinks.link_class`, `is_redundant`, `status` | | | |
| TP-07 | Link label `88.4 Gbps / 100G` | `links[].throughput_bps`, `speed_bps` | `InterfaceMetrics` of the A-side interface: max(in,out) | `{throughput}/{speed}` | bps | capacity only + `NO DATA` |
| TP-08 | Link RTT chip `RTT: 0.8ms` | `links[].rtt_ms` | ICMP RTT of the downstream device | | ms | omitted |
| TP-09 | **Topology Matrix** header + badge `BGP/OSPF` | `matrix.routing` | capabilities bgp/ospf across routers | `BGP/OSPF`, `BGP`, `OSPF`, or `NO ROUTING DATA` | text | |
| TP-10 | NODE STATUS `58 TOTAL`: UP 56 / WARN 0 / DOWN 2 | `matrix.counts` | `DeviceStates` | = PG-2 counts | count | |
| TP-11 | LINK CLASSIFICATIONS legend: 100G Backbone (Optical) · 10G Distribution (Fiber) · Redundant / Failover (Standby) | static | enum labels | right-hand text from `link_class` medium (Optical/Fiber/Standby) | | |
| TP-12 | DISPLAY LAYERS toggles: Physical Layer (L1/L2), Logical Subnets (VLANs), Live Particle Vectors | UI state (persisted per user in localStorage-free memory + `user preference` query param) | physical = links; logical = subnet/VLAN overlay frames; particles = animated dots along links, count ∝ utilization (cap 6/link, 300 total), disabled under reduced motion | | | |
| TP-13 | Zoom `100%` with +, −, fit, reset | React Flow viewport | zoom 1.0 = 100% | | | |
| TP-14 | Bottom bar `Nodes: 58 | Active Links: 72 | Packet Loss: 0.001% | Faults: 2 isolated | Last Auto-Discovery: 42s ago (via CDP/LLDP)` | `bar{}` | nodes = count; active links = `status='up'`; loss = OV-02; faults = nodes down (`isolated` if all its links down); discovery age = now − last successful discovery run, protocol from link `source` | | | `not_configured` discovery |
| TP-15 | **Open Raw Netflow Diagnostics →** | `GET /api/v1/topology/flows?link=&device=&limit=100` | `TrafficFlows` latest | opens a drawer (OQ-06): table src/dst/proto/bytes/packets/time; bounded | | `not_configured` (no exporter) |
| TP-16 | Admin context menu (addition §9) | `POST/DELETE /api/v1/topology/links`, `PUT /api/v1/topology/nodes/:id/position` | `NetworkLinks` (source `manual`), `Devices.topology_meta` | Admin only | | |

## 7. PG-4 Live Logs, PG-5 Live Alerts, PG-6 Settings — layout and DM matrices

### 7.1 PG-4 Live Logs (`4 Live Logs_ All Systems.png`)

Layout: filter bar (card) → table card (≈ 66% width) + Inspector card (≈ 34%) → full-width "Real-Time Ingestion Velocity" chart card.

| ID | UI element | Field | Source | Formula / note | Unit | Unavailable |
|---|---|---|---|---|---|---|
| LG-01 | Severity chips ALL (630) / CRITICAL (4) / WARNING (18) / INFO (608) | `GET /api/v1/logs/stats?range=` → `counts{}` | `EventLogs` grouped by `severity` in range | ALL = sum | count | |
| LG-02 | Filter input "Filter log payload, regex, device, or trace…" (also accepts tokens `source:syslog\|application\|monitor\|alert_engine\|system`, `class:<event_class>`, `sev:`, `dev:`, `trace:`) | `q`, `regex` flag, `source`, `class` | `message`, `raw_payload`, device name/IP, `trace_id` | plain text = `FULLTEXT`/`LIKE` on bounded range; `/…/` syntax switches to bounded regex (R-SEC-11); invalid regex → inline error | | |
| LG-03 | Time range select ("Last 24 Hours" and 15m/1h/6h/24h/7d) | `range` | `occurred_at` | default 24 h | | |
| LG-04 | Auto-scroll `ON/OFF` toggle | UI state | new events prepend and keep the scroll at top when ON; OFF freezes and shows "N new events" chip | | | |
| LG-05 | **Export** | `GET /api/v1/logs/export?…` | filtered, streaming, ≤ 50k, anonymization applied | Admin/Operator | file | |
| LG-06 | Table columns TIMESTAMP ↓ (ms), SEVERITY, SOURCE DEVICE (name + IP), EVENT ID, DIAGNOSTIC TRACE MESSAGE | `GET /api/v1/logs?cursor=&limit=50` | `EventLogs` + `Devices` | cursor pagination on `(occurred_at,id)`; infinite scroll; message ellipsis (full text in Inspector) | | `no_data` |
| LG-07 | Severity pill (CRITICAL solid `#93000A`, WARNING cyan-outline, INFO lavender-outline) | `severity` | | | | |
| LG-08 | Footer `Ingest Rate: 1,420 msgs/sec • Buffer: 99.8% Clean` | `stats.ingest_rate`, `stats.buffer_clean_pct` | Redis ingest counters | rate = Σ raw messages (all outcomes) last 10 s ÷ 10; clean = ok/(ok+parse_error+dropped) 5 min; format with thousands separators; `<10` → 1 decimal | msg/s, % | `collector_disconnected`/`not_configured` |
| LG-09 | `Displaying 8 of 630` | `loaded`, `total` | | loaded rows vs filtered total (I-09) | | |
| LG-10 | **Inspector: EVT-9042** + severity badge | `GET /api/v1/logs/:id` | `EventLogs` | opens on row click; first row auto-selected | | |
| LG-11 | Source Device / Subnet-Fabric / IP / Hardware MAC / Incident State | `device{}`, `subnet_label`, `vlan`, `mac`, `incident_state` | `Devices`, `MonitoredSubnets`, linked `Alerts.status` | incident state: Open (Unassigned / Triaging) · Acknowledged (assignee) · Resolved · "No incident" | | `—` if null |
| LG-12 | RAW PAYLOAD (JSON) + Copy | `raw_payload` | `EventLogs.raw_payload` | title "RAW SYSLOG PAYLOAD (JSON)" for `source_type=syslog`, else "RAW EVENT PAYLOAD (JSON)" (application logs show the Pino record); the payload header always includes `source_type` and `event_class` (event classification); anonymization applies; syntax-tinted cyan keys | | |
| LG-13 | Response Status "Awaiting NOC Operator" | `response_status` | linked alert: open → "Awaiting NOC Operator"; acknowledged → "Acknowledged by X"; resolved → "Resolved" | | | |
| LG-14 | SLA Timer `00:04:18 elapsed (SLA: 15m)` | `sla{elapsed_s, limit_min}` | linked alert `triggered_at`, `sla.p1/p2_escalation_min` | ticks every second client-side | | hidden if no alert |
| LG-15 | **Acknowledge** / **Escalate** | `POST /api/v1/alerts/:id/ack|escalate` | linked `Alerts` | disabled with tooltip "No linked alert" if none; roles per ARCH §7 | | |
| LG-16 | **Real-Time Ingestion Velocity** (stacked area: Critical `--sev-critical`, Warning cyan, Info lavender; `Peak: 2,180 eps`; x axis 30 min with `14:28:45 UTC (LIVE)`) | `GET /api/v1/logs/stats` → `velocity[]` | `MetricRollups events.rate` per severity, 1-min buckets (last 30 min) | peak = max bucket total; eps = events/s | eps | `no_data` |

### 7.2 PG-5 Live Alerts Dashboard (`5 Live Alerts Dashboard.png`)

Layout: toolbar row → three columns: Alert Distribution (≈ 30%) · Triggered Incidents (≈ 36%) · Detail panel (≈ 34%) → full-width "12-Hour Telemetry Frequency & Incident Spike Curve".

| ID | UI element | Field | Source | Formula / note | Unit | Unavailable |
|---|---|---|---|---|---|---|
| AL-01 | Chips ALL 29 / CRITICAL 4 / WARNING 14 / INFO 11 | `GET /api/v1/alerts/summary` → `counts{}` | `Alerts` status ≠ resolved by severity | | count | |
| AL-02 | `Auto-sweep: 3s` | `sweep_interval_sec` | alert-engine sweep interval (I-11) | shows actual value (default 5 s) | s | |
| AL-03 | Filter input "Filter ALT-ID, Target IP, Rule…" + ⌘K hint | `q` | alert code, device IP, rule name | | | |
| AL-04 | **Ack Warnings** | `POST /api/v1/alerts/ack-warnings` | all open `warning` alerts in the current filter | confirmation-free (R-GOV-01) but audited; Admin/Operator | | |
| AL-05 | **Alert Distribution** donut, center `29 ACTIVE TRIAGES`, `+3 vs 1h ago` | `distribution{}`, `delta_1h` | counts; delta = open_now − open_at(now−1h) computed from `triggered_at/resolved_at` | segments: critical `--sev-critical`, warning `--accent`, info `--sev-info`; red text if delta > 0 | count | |
| AL-06 | Legend `CRITICAL (P1) 4 (13.8%)`, `WARNING (P2/3) 14 (48.3%)`, `ADVISORY INFO 11 (37.9%)` | `distribution[].pct` | count/total×100, 1 dec. | | % | |
| AL-07 | **Mean Time to Resolve** `12m 45s`, `-18%`, `Baseline: 15m 30s`, bar | `mttr{value_s,baseline_s,delta_pct}` | §8.6 | bar fill = min(1.2, value/baseline); `-18%` cyan if improved | s, % | `no_data` if no resolved alerts |
| AL-08 | **Triggered Incidents** `29 active`, sort control (Severity) | `GET /api/v1/alerts?sort=severity&page=&limit=7` | `Alerts` + `Devices` | order: severity (critical>warning>info) then `triggered_at` desc; sort options Severity/Elapsed/Target | | |
| AL-09 | Rows: ALERT ID `ALT-4019`, SEV pill (CRIT/WARN/INFO), TARGET NODE, DIAGNOSTIC EVENT (ellipsis), ELAPSED `04m 18s` | fields | `Alerts` | elapsed = now − `triggered_at` (client ticking; > 1 h → `1h 12m`) ; selected row highlighted | | |
| AL-10 | `Displaying 1-7 of 29 alerts`, Prev / Next | `page`,`limit`,`total` | | | | |
| AL-11 | **Detail** `ALT-4019` + `CRITICAL – P1` badge + subtitle ("Automated Heartbeat Probe failure") + open-in-new icon | `GET /api/v1/alerts/:id` | `Alerts.title/priority`; icon opens `/alerts?id=…` full view | | | |
| AL-12 | Affected Target / Interface IP (VLAN-30) / Topology Parent / Service Scope | `device`, `interface_ip`, `vlan`, `topology_parent`, `service_scope` | `Devices`, `MonitoredSubnets`, `Alerts.topology_parent/service_scope` | parent shown as `Edge-Switch-02 : Port Gi0/8` cyan link | | `—` |
| AL-13 | **DIAGNOSTIC PROBES**: ICMP Ping Probe `100% loss (5/5 failed)`; TCP 443 / 22 Listeners `Connection Refused`; Upstream Switch Port `Link Status: DOWN` | `probes{}` | `Alerts.probes` snapshot captured at trigger and refreshed on sweeps (ICMP from `MonitoringChecks`, TCP from a bounded connect probe to configured ports, port state from SNMP `ifOperStatus` of the parent port) | each row red when failing | | `unsupported` row if no SNMP parent |
| AL-14 | **Operational Impact** panel | `impact_note` | `Alerts`/`Devices.impact_note`/`AlertRules.impact_note` (first non-null) | warning triangle, muted text | text | "No operational impact recorded" |
| AL-15 | **AUDIT & DISPATCH TIMELINE** | `timeline[]` | `AlertEvents` (detected, notified, acknowledged, assigned, escalated, resolved) | cyan/red bullet by type; time `14:28:42 UTC`; text e.g. "Dispatched via PagerDuty (On-Call SRE) & #noc-critical" built from channel `display_target` | | |
| AL-16 | **Acknowledge Alert** (primary wide cyan) | `POST /api/v1/alerts/:id/ack` | `Alerts` | roles Admin/Operator/Triage | | |
| AL-17 | **Assign Operator** | `POST /api/v1/alerts/:id/assign {user_id}` | opens a small user picker (addition §9) | Admin/Operator | | |
| AL-18 | **Mark Resolved** | `POST /api/v1/alerts/:id/resolve` | `Alerts` (clears `active_key`) | Admin/Operator | | |
| AL-19 | **12-Hour Telemetry Frequency & Incident Spike Curve**, legend Critical/Warning/Info, `Max Spike: 8 alerts @ 11:30`, hover tooltip `Spike: 8 Incidents · 11:30 UTC · WAN Congestion`, dashed vertical marker | `spike{buckets[], max{ts,count,cause}}` | `Alerts.triggered_at` in 15-min buckets by severity | smooth monotone curves, y ≥ 0 (I-10); cause = most frequent `title` in the peak bucket | count | `no_data` |

| AL-20 | **Active / History** scope toggle in the Triggered Incidents header (UA-13) | `GET /api/v1/alerts?scope=active\|history` | `Alerts` (resolved, last 30 d for History) | History rows show `Duration` instead of `Elapsed`, resolver, and resolved time; same filters, sort, and pagination | | |

### 7.3 PG-6 Settings Panel (`6 Settings Panel - Global Settings.png`)

Layout: header row → 3 columns: (System General, Log & Data Retention) · (Device Discovery & Monitoring, User & Access Control) · (Alert & Auto-Remediation, Notification Channels, Status & SLA Policies) → sticky footer. Settings are edited locally (dirty state), saved atomically with **Save Configuration Changes** (`PUT /api/v1/settings`), `Cancel` discards, `Reset to Defaults` restores the catalog defaults (SCHEMA §9) into the form (still requires Save).

| ID | UI element | Field | Source / persistence | Note | Unavailable |
|---|---|---|---|---|---|
| ST-01 | Header "CONFIGURATION CONSOLE • REV 4.9.2 [SYNCED]" | `revision`, `synced` | `config.revision`; SYNCED when all heartbeating workers/collectors report `revision == current` (≤ 10 s), else `APPLYING…` | integer form `REV n` (I-14) | |
| ST-02 | "RUNTIME STATE: ENFORCING_STRICT" | `security.enforcement_mode` | settings | read-only label | |
| ST-03 | **Audit Trail** button | `GET /api/v1/settings/audit` | `AuditLogs` (settings/user/channel/subnet actions) | drawer with filters; Admin | |
| ST-04 | Telemetry Polling Refresh Rate select (e.g. "5 Seconds (High Precision)") | `polling.interval_sec` | `5/10/30/60/300` | caption "(High Precision)" for 5 s | |
| ST-05 | Default Timezone select | `general.timezone` | IANA list; displayed "UTC+00:00 (Universal Time Coordinated)" | drives clock and charts | |
| ST-06 | Interface Visual Profile Dark/Light + "High-contrast NOC HUD" | `general.theme` | also stored per user (UI pref) | | |
| ST-07 | NOC Operations Domain input | `general.noc_domain` | hostname validation | | |
| ST-08 | Heartbeat Interval slider `1000ms` (200ms Crit … 3000ms Eco) | `realtime.flush_ms` | 200–3000, step 100 | OQ-07 | |
| ST-09 | Hot Storage Retention `90` days + "90 Days Active" | `retention.hot_days` | 7–365 | label "Days before compression rotation" | |
| ST-10 | Cold Archive Policy toggle ("Auto-archive to Glacier / S3 telemetry vaults") | `retention.cold_archive_enabled` | local NDJSON.gz archive; S3-compatible adapter if env set (OQ-17) | helper text reflects the active target; `not_configured` S3 shown as "Local archive" | |
| ST-11 | Current Storage Allocation `1.42 TB / 2.00 TB`, bar, `71% utilized`, `594 GB headroom` | `storage{used,quota,pct,headroom}` | SCHEMA §12 (DB + archive vs `storage.quota_bytes`) | binary units (TiB/GiB, shown as TB/GB as drawn); headroom = quota − used | `error` |
| ST-12 | Log Anonymization toggle ("IP Masking & payload salt redaction") | `logs.anonymize` | R-SEC-21 | | |
| ST-13 | Monitored Subnets list `5 ACTIVE CIDRS` (CIDR, label, toggle) | `GET/PUT /api/v1/subnets` | `MonitoredSubnets` | toggle = `is_enabled`; active count in header | |
| ST-14 | Discovery Protocols checkboxes CDP (Cisco), LLDP (802.1AB), SNMPv3, NetFlow v9/IPFIX | `discovery.protocols` | settings; each row shows its collector status, listening port, and last data time (Collector Configuration; `CollectorSources`) in a tooltip | | |
| ST-15 | **+ Add Monitored Subnet / Device** | `POST /api/v1/subnets` or `POST /api/v1/devices` | modal (addition §9): choose Subnet or Device, CIDR/IP, label, SNMPv3 profile, **authorization statement checkbox + note** | R-SEC-18, Admin | |
| ST-16 | RBAC user rows (avatar initials, name, title, role badge Admin/Operator/Triage, or User for read-only accounts) | `GET /api/v1/users` | `Users` | row click → edit dialog (role, active, reset password); header "+" adds user (addition §9) | |
| ST-17 | Session Timeout `30 Min Inactivity` | `security.session_timeout_min` | | | |
| ST-18 | Multi-Factor Auth `FIDO2 Enforced` | `security.mfa_enforced`, enrolled count | P2 WebAuthn (T-208); before that shows `NOT ENFORCED` | honest (R-DATA-07) | |
| ST-19 | Automated Failover Scripts toggle ("Trigger secondary BGP route on link drop") | `alerting.auto_remediation_enabled` | only enables **webhook dispatch** to the configured remediation channel (R-SEC-19); needs `remediation_webhook_channel_id`, else disabled with `NOT CONFIGURED` chip | default OFF | |
| ST-20 | Threshold Sensitivity Low / Balanced / **Aggressive** | `alerting.sensitivity` | presets in SCHEMA §9 | | |
| ST-21 | Flap Damping toggle ("Suppress flapping interface alerts < 60s") | `alerting.flap_damping_enabled/sec` | | | |
| ST-22 | Notification Channels: Email Dispatch (`alerts@noc.enterprise.corp`), Slack Webhook (`#noc-critical-alerts (Connected)`), PagerDuty API (`Enterprise Core Network`), Generic Endpoint (`api.ops.corp/v1/telemetry-hook`) | `GET/PUT /api/v1/channels`, `POST /:id/test` | `NotificationChannels` | toggle = `is_enabled`; subtitle = `display_target`; `(Connected)` suffix from `last_status`; hover shows a **Test** icon button (addition §9); secrets only writeable | `NOT CONFIGURED` chip when no credentials |
| ST-23 | Status & SLA: P1 Critical SLA `15 Min Escalation`, P2 Warning SLA `60 Min Escalation`, Auto-escalate ("Route unacknowledged alarms to L3 Engineering") | `sla.*` | | | |
| ST-24 | Footer text "Policy hashes verified by Hardware Security Module (HSM-Cluster-01)" | `integrity{checksum,verified}` | HMAC-SHA256 over settings JSON vs stored checksum | OQ-14: text becomes "Policy checksum verified (HMAC-SHA256)" unless a KMS/HSM is integrated; red "Checksum mismatch" if tampered | |
| ST-25 | **Cancel** / **Reset to Defaults** / **Save Configuration Changes** (cyan, `✓` icon) | | form state; Save → toast, revision bump, `v1:config.revision` | disabled when pristine | |

## 8. Metric definitions (formulas)

All formulas are unit-tested (R-DATA-08). `T` = now. Windows are on collection time.

**8.1 Network Health (`network.health`)**
- `A = up_devices / monitored_devices` (monitored = `is_monitored` and ICMP capability ok; devices with state `unknown` excluded).
- `L = links_up / links_total` (omit term if `links_total = 0`).
- `Q = 1 − 0.5·min(1, loss_pct / health.loss_crit_pct) − 0.5·min(1, p95_rtt_ms / health.rtt_crit_ms)` where `loss_pct` = network packet loss (5 min) and `p95_rtt_ms` = 95th percentile of up-device mean RTTs (5 min); omit term if no samples.
- `health = 100 · (wA·A + wL·L + wQ·Q) / (Σ weights of present terms)` with default weights 0.70/0.15/0.15 (`health.weights`). `null` (`no_data`) if `A` is unavailable. Round to 1 decimal. Computed each minute, stored in `MetricRollups`; **every page reads this one value** (R-DATA-09).
- Caption: ≥ 95 "All systems operational" · 80–<95 "Partial degradation" · < 80 "Major degradation".
- Expected DEMO value ≈ 97.0 (A 56/58, L 72/74, Q ≈ 0.99).

**8.2 Bandwidth**
- `rate_bps = Δoctets · 8 / Δt`, `Δt` = difference of the two collection timestamps (seconds, ms precision). Use `ifHCInOctets/ifHCOutOctets` (64-bit); fall back to 32-bit `ifInOctets/ifOutOctets` only if HC is unsupported and polling interval < wrap time (`2³²·8 / speed`).
- Counter decreased: 32-bit → add 2³²; 64-bit → treat as reset and drop the sample (counted). Drop samples with `Δt ≤ 0` or `rate > 1.1 · speed`.
- **DL = inbound (ingress)**, **UL = outbound (egress)** on the selected uplink. Peak = max DL bucket in the range. Units: decimal (1 Gbps = 10⁹ bps), auto-scaled (`bps/Kbps/Mbps/Gbps`), 1–2 significant decimals.
- Link utilization (topology) = `max(in,out)/speed_bps`; interface bandwidth utilization % = `rate_bps / speed_bps`.
- Packet rate: `rate_pps = Δpackets / Δt` from `ifHCInUcastPkts` / `ifHCOutUcastPkts` (unicast; labelled as such), same wrap/reset rules; stored in `InterfaceMetrics.in_pps/out_pps` and shown in the device details drawer (UA-6).

**8.3 Latency, jitter, loss, availability**
- Per probe cycle (3 probes): `rtt = mean(successful RTTs)`; `jitter = mean(|rtt_i − rtt_{i−1}|)` over successful probes (needs ≥ 2); `loss_pct = lost/sent·100`.
- `network.rtt_ms` = mean of up devices' `rtt` over 5 min. `network.jitter_ms` and `network.loss_pct` analogous (loss = Σlost/Σsent).
- Device status `down` after `consecutive_count` failed cycles (default 3, sensitivity preset); `up` again after 1 successful cycle; changes shorter than `flap_damping_sec` are suppressed from alerting (not from history).
- `device.availability` = up-cycles / total cycles per bucket; `network.availability` (30 d, Overview "UPTIME") = Σ up-cycles / Σ cycles over all monitored devices, 3 decimals. Maintenance-disabled devices are excluded.
- SLA state: `Compliant` if `network.availability ≥ sla.target_availability_pct`, else `Breached`.

**8.4 TCP retransmissions and drops**
- `tcp_retrans_pct = Δ(tcpRetransSegs) / Δ(tcpOutSegs) · 100` per device (TCP-MIB), network value = mean over reporting devices. `dropped_pps = Σ Δ(discards) / Δt` over monitored interfaces. Both `unsupported` when no device reports.

**8.5 Uptime text:** `Nd Nh Nm` (drop zero leading units); `0m (Offline)` / `0m (No ping)` for down devices (DV-14). `sysUpTime` is a 32-bit TimeTick that wraps at ~497 days: a decrease is a reboot unless the SNMP engine boots counter is unchanged (then treat as wrap).

**8.6 Alerts**
- Distribution pct = `count/total·100` (1 dec.). `delta_1h = open(T) − open(T−1h)` where `open(t) = count(triggered_at ≤ t AND (resolved_at IS NULL OR resolved_at > t))`.
- `MTTR_24h = mean(resolved_at − triggered_at)` over alerts resolved in the last 24 h; `baseline = same over days 2–30`; `delta_pct = (MTTR_24h − baseline)/baseline·100`. `no_data` if either set is empty.
- `elapsed = T − triggered_at`; SLA limit by priority (P1 → `sla.p1_escalation_min`, P2/P3 → `sla.p2_escalation_min`); escalate when `status='open'` and `T > sla_due_at` and `sla.auto_escalate`.
- Spike curve: 15-min buckets over 12 h per severity; smoothing = monotone cubic (`cubicInterpolationMode: 'monotone'`), `min: 0`.

**8.7 Logs:** severity mapping from `logs.severity_map` (default syslog 0–2 critical, 3–4 warning, 5–7 info); ingest rate/buffer per LG-08; velocity from rollup `events.rate`.

**8.8 Freshness:** a value is `fresh` if `T − as_of ≤ 3 × polling interval` (5 min for slow classes); otherwise `stale`. A collector is `disconnected` when its heartbeat is older than 3 × heartbeat TTL.

**8.9 Number formatting:** thousands separator `,`; latency ms integer ≥ 10, else 1–2 decimals; percentages 1–3 decimals as drawn; bytes decimal-labelled TB/GB as drawn but computed binary; time `HH:mm:ss` 24 h with zone abbreviation; ms precision in Logs timestamps.

## 9. Registered UI additions (only these are allowed beyond the six images)

| ID | Addition | Why (rule) | Look |
|---|---|---|---|
| UA-1 | Mode badge DEMO/LIVE in the top bar | R-DATA-01/07 | pill next to SYS NOMINAL |
| UA-2 | Data-state chips per component | R-DATA-07 | §4.4 |
| UA-3 | Avatar menu (Profile, Sign out) | R-SEC logout | small popover under avatar |
| UA-4 | Login page | auth is mandatory (OQ-01) | centered card on `--bg-app`, same tokens |
| UA-5 | Subnet/Device add dialog with authorization statement | R-SEC-18 | modal, `--bg-card` |
| UA-6 | Device details drawer | PRD FR-DV-06 (OQ-13) | right drawer 480 px: identity, interfaces (status, in/out bps and pps, utilization), 1 h RTT chart, last 10 alerts/events |
| UA-7 | Raw NetFlow diagnostics drawer | TP-15 (OQ-06) | right drawer 560 px |
| UA-8 | Admin context menu on topology | FR-TP-05 | right-click menu, no new visible control |
| UA-9 | Assign-operator picker | AL-17 | small popover listing users |
| UA-10 | Channel **Test** icon; RBAC **+** / edit dialog; Audit Trail drawer content | ST-22, ST-16, ST-03 | icon buttons revealed on hover / header |
| UA-11 | Toasts, skeletons, empty and error states | UX baseline | bottom-right toasts |
| UA-12 | Session-expiry modal (re-login) | idle timeout | modal |
| UA-13 | Active / History segmented toggle in the Triggered Incidents header | FR-AL-07, owner spec §16 "Alert History" (OQ-22) | small segmented control matching the Low/Balanced/Aggressive control |
| UA-14 | Alert Thresholds drawer (opened by the existing Overview **Thresholds** button) | FR-AL-08, owner spec §16 "Alert Thresholds" | right drawer 560 px, rules table with inline parameter editing (Admin) |

## 10. Design inconsistencies and resolutions

The images contain dummy values that contradict each other. **Do not copy these numbers**; use the resolution.

| ID | Inconsistency | Resolution |
|---|---|---|
| I-01 | Network Health 97.9% (PG-1) vs 96.55% (PG-2; = 56/58) | One metric §8.1, one API field for both pages |
| I-02 | Active alerts 0/3/1 (PG-1) vs 4/14/11 (PG-5) | PG-1 reads the same counts as PG-5 (4/14/11 in DEMO) |
| I-03 | PG-2 chip "Critical (0)" while 2 devices are DOWN | Critical = distinct devices with an open critical alert; DEMO seeds critical alerts on 4 devices → chip shows 4 |
| I-04 | Edge-Switch-01/02 IPs `10.0.1.13/.14` (PG-2) vs `10.0.1.2/.3` (PG-3) | PG-2 IPs (Device List is the inventory view) |
| I-05 | Names differ: `DB-Primary` / `Web-Pool-01` / `Firewall-Main (NGFW)` / `AP-01 (Fl 1)` (PG-3) vs `DB-Primary-Cluster` / `Web-App-Pool-01` / `Firewall-Main-HA` / `AP-Cluster-Floor2` (PG-2/5) | canonical `Devices.name`; topology uses optional `topology_meta.label` (DEMO sets the PG-3 strings) |
| I-06 | "Showing 1-9 of 58", Rows 10, 7 pages | "Showing 1–10 of 58", 6 pages at 10/page |
| I-07 | Type chips 8+24+18+8 = 58 but Security Gateway has no chip | Security gateways counted under Servers (OQ-03) |
| I-08 | Ingest "1,420 msgs/sec" vs 630 events in 24 h | raw ingest rate ≠ persisted events (ADR-18); both shown as defined |
| I-09 | "Displaying 8 of 630" | loaded rows of filtered total |
| I-10 | Spike curve dips below zero (spline overshoot) | monotone interpolation, y ≥ 0 |
| I-11 | Auto-sweep `3s` while polling is 5 s | shows the real alert sweep interval |
| I-12 | Static texts ("Core Uplink (100 GbE Trunk)", breadcrumb ASN/VLAN) | generated from data/settings |
| I-13 | "Hardware Security Module (HSM-Cluster-01)" | honest text unless KMS/HSM exists (OQ-14) |
| I-14 | `REV 4.9.2` | integer revision `REV n` |
| I-15 | Topology shows ~12 nodes but "Nodes: 58" | render all nodes; groups collapse/expand when > 12 in a group |
| I-16 | Raw JSON timestamp `2025-02-18…` | current event time |
| I-17 | Overview strip Firewall RTT 3 ms vs PG-2 1 ms | values are live; seed uses PG-2 values |

## 11. Visual-fidelity checklist and QA

**Per page (all must pass):**
- [ ] Layout regions, order, and proportions match the image at 1292 px (±4 px per region edge).
- [ ] Colors match tokens (§2) — sample 10 points per page; ΔE small (tolerance in WORKFLOW §8).
- [ ] Typography: font families, sizes, weights, uppercase micro-labels, letter-spacing.
- [ ] Every element in the DM matrix exists (count the IDs) and every label text matches the image.
- [ ] Icons present and aligned (Material Symbols); active nav glow; status dots.
- [ ] Charts: chart type, fill gradients, annotation markers, axis labels, legends.
- [ ] Interaction states exist (hover/focus/selected/disabled/loading/empty/error).
- [ ] DOWN rows/nodes show red tint and glyphs; severity colors per §2.
- [ ] No horizontal page scroll at 1292 px; tables scroll within their card.
- [ ] `prefers-reduced-motion` disables pulses/particles.

**Automated (T-118):** headless browser at viewport 1292×(image height), DPR 1, DEMO mode with frozen clock/ticker (`DEMO_FREEZE=1` → fixed `as_of`, no live replay), screenshot per page, `pixelmatch` against the image with masks for dynamic regions (clock, timestamps, chart data areas, elapsed timers). Pass when unmasked differing pixels ≤ 8% and no region fails the structural check (bounding boxes of the DM element roots within ±6 px). Diff images are stored under `DOKUMEN INFORMASI/_evidence/visual/` and referenced in the task report.

## 12. Accessibility, responsiveness, performance

- Contrast: `--text-primary`/`--text-muted` on `--bg-card` meet WCAG AA for body text (muted used only for non-essential labels ≥ 11 px; if a measured pair fails 4.5:1, lighten muted by the minimum amount and record the new value).
- Never encode meaning by color alone: severity always has text (CRIT/WARN/INFO) and icons; UP/DOWN have text.
- Keyboard: all controls reachable; focus ring visible; Esc closes drawers/modals; `/` search; ⌘K/Ctrl+K alert filter; table row navigation.
- ARIA: live regions for toasts and the Live Event Log (polite, rate-limited); tables with proper headers; charts have a textual summary (`aria-label`).
- Responsive: designed for ≥ 1280 px. 1100–1279 px: right columns stack below; < 1100 px: sidebar collapses to icons only (already icons+labels at 100 px), single column, tables scroll horizontally. No separate mobile design (out of scope).
- Performance: route-level code splitting (`React.lazy`) per page; chart data decimated to ≤ 600 points; log table virtualized (≥ 200 rows); WebSocket updates batched; no layout thrash on 1-second timers (use `requestAnimationFrame` for elapsed counters).
