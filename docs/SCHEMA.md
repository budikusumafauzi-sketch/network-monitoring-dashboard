# SCHEMA — Database Structure, Relations, Seeder Dataset, Migrations

| Item | Value |
|---|---|
| Version | 1.1 (2 Dec 2026) |
| Purpose | Authoritative description of the MySQL 8 schema, relations, settings catalog, DEMO dataset, migration plan, retention, and integrity checks. |
| Related | Rules `../RULES.md` §D/§E · architecture `ARCHITECTURE.md` · metric formulas `DESIGN.md` §8 · tasks `TASK.md` |
| Tooling | Sequelize ORM + `sequelize-cli` migrations/seeders (R-DB-01). No `sync()`. |

---

## 1. Overview and ERD

~21 domain tables. Entities from the owner's research that were **merged or skipped** (R: "not every entity must exist"): `Roles`/`Permissions` → static permission matrix (ADR-03); `UserSessions` → `RefreshTokens`; `DeviceTags` → not in any design (skipped); `NetworkSegments` → `MonitoredSubnets`; `TopologySnapshots` → `NetworkLinks` timestamps + `EventLogs` (class `topology`); `TrafficAggregates` → `MetricRollups`; `SyslogEvents`+`EventLogs` → single `EventLogs`; `AlertAssignments` → `Alerts.assigned_to` + `AlertEvents`; `MonitoringConfigurations` → `SystemSettings`; `IntegrationConfigs` → `CollectorSources` + `NotificationChannels` + `CredentialProfiles`.

```mermaid
erDiagram
  Users ||--o{ RefreshTokens : has
  Users ||--o{ AuditLogs : performs
  Users ||--o{ WebAuthnCredentials : registers
  DeviceGroups ||--o{ Devices : groups
  MonitoredSubnets ||--o{ Devices : contains
  CredentialProfiles ||--o{ Devices : authenticates
  Devices ||--|| DeviceStates : current
  Devices ||--o{ DeviceInterfaces : has
  Devices ||--o{ MonitoringChecks : probed
  Devices ||--o{ DeviceMetrics : measured
  DeviceInterfaces ||--o{ InterfaceMetrics : measured
  Devices ||--o{ NetworkLinks : endpoint_a
  Devices ||--o{ NetworkLinks : endpoint_b
  Devices ||--o{ EventLogs : emits
  Devices ||--o{ Alerts : concerns
  AlertRules ||--o{ Alerts : triggers
  Alerts ||--o{ AlertEvents : timeline
  Alerts ||--o{ EventLogs : links
  Users ||--o{ Alerts : assigned
  NotificationChannels ||--o{ AlertEvents : delivers
  Devices ||--o{ TrafficFlows : exporter
```

## 2. Conventions

- Engine InnoDB; charset `utf8mb4`, collation `utf8mb4_0900_ai_ci`. Sequelize `underscored: true`; table names `PascalCase` plural; columns `snake_case`.
- Times: `DATETIME(3)` in **UTC**; connection `timezone: '+00:00'` (R-DB-04).
- **Primary-key types (R-DB-03):** `Users.id`, `Devices.id`, `Alerts.id` and every table that is referenced by a foreign key (`DeviceGroups`, `MonitoredSubnets`, `CredentialProfiles`, `DeviceInterfaces`, `NetworkLinks`, `AlertRules`, `NotificationChannels`, `CollectorSources`) are signed `INT AUTO_INCREMENT`. High-volume, unreferenced tables (`MonitoringChecks`, `DeviceMetrics`, `InterfaceMetrics`, `MetricRollups`, `TrafficFlows`, `EventLogs`, `AlertEvents`, `AuditLogs`, `OutboxEvents`, `RefreshTokens`) use `BIGINT UNSIGNED`. Every FK column type MUST equal its target.
- Display codes are **derived, not stored**: `DEV-` + `LPAD(id,3,'0')`, `ALT-` + `id`, `EVT-` + `id`.
- `data_source` ENUM(`icmp`,`snmp`,`netflow`,`ipfix`,`sflow`,`syslog`,`system`,`manual`,`seed`) on every telemetry/event row (R-DATA-05).
- `dedup_hash` = first 16 bytes of SHA-256 over a canonical string (R-DATA-14).
- JSON columns hold only schema-validated documents (Zod); secrets never appear in JSON (use `*_enc`).
- Foreign keys: `ON DELETE` is explicit on every FK; never cascade from `Users` into inventory (D-14).

## 3. Authentication and audit

**Users** (existing, altered)

| Column | Type | Null | Notes |
|---|---|:-:|---|
| id | INT PK AI | | existing |
| username | VARCHAR(64) | N | unique (existing) |
| email | VARCHAR(255) | N | unique, validated |
| password_hash | VARCHAR(100) | N | **renamed** from `password`; bcrypt cost ≥ 12 |
| role | ENUM('admin','operator','triage','user') | N | default `user` (read-only); legacy `user` and `admin` keep their values; `operator`/`triage` are new (OQ-15) |
| display_name | VARCHAR(120) | N | e.g. "Alex Rivera" (demo) |
| job_title | VARCHAR(120) | Y | e.g. "NOC Lead" |
| is_active | TINYINT(1) | N | default 1 |
| last_login_at | DATETIME(3) | Y | |
| password_changed_at | DATETIME(3) | Y | |
| created_at / updated_at | DATETIME(3) | N | **renamed** from `createdAt/updatedAt` |

**RefreshTokens** — sessions and rotation (R-SEC-04)

| Column | Type | Null | Notes |
|---|---|:-:|---|
| id | BIGINT UNSIGNED PK | | |
| user_id | INT FK→Users | N | CASCADE |
| family_id | CHAR(36) | N | rotation family |
| token_hash | CHAR(64) | N | SHA-256, **unique** |
| created_at / last_used_at / expires_at | DATETIME(3) | N | idle timeout uses `last_used_at` |
| revoked_at | DATETIME(3) | Y | |
| revoked_reason | VARCHAR(32) | Y | `logout`,`rotated`,`reuse_detected`,`admin` |
| replaced_by_id | BIGINT UNSIGNED | Y | |
| ip, user_agent | VARCHAR(45), VARCHAR(255) | Y | |

Indexes: `(user_id)`, `(family_id)`, `(expires_at)`.

**WebAuthnCredentials** (P2, T-208): `id`, `user_id` FK, `credential_id` VARBINARY(255) unique, `public_key` BLOB, `counter` BIGINT, `transports` JSON, `label`, `created_at`, `last_used_at`.

**AuditLogs** — append-only (R-SEC-20)

| Column | Type | Notes |
|---|---|---|
| id | BIGINT UNSIGNED PK | |
| user_id | INT NULL FK→Users | SET NULL |
| actor_label | VARCHAR(120) | username snapshot or `system` |
| action | VARCHAR(64) | e.g. `auth.login`, `settings.update`, `alert.ack` |
| entity_type, entity_id | VARCHAR(32), VARCHAR(64) | |
| before_json, after_json | JSON NULL | secrets redacted |
| ip, user_agent, request_id | VARCHAR(45), VARCHAR(255), CHAR(36) | |
| created_at | DATETIME(3) | |

Indexes: `(created_at)`, `(user_id, created_at)`, `(entity_type, entity_id)`. App DB account: `INSERT, SELECT` only.

## 4. Inventory

**Devices** (existing, altered)

| Column | Type | Null | Notes |
|---|---|:-:|---|
| id | INT PK AI | | seeder may set explicit ids (DEV-001…) |
| name | VARCHAR(120) | N | e.g. `Core-Router-01` |
| hostname | VARCHAR(255) | Y | |
| ip_address | VARCHAR(45) | N | unique, IPv4/IPv6 (existing) |
| description | VARCHAR(255) | Y | existing |
| device_type | ENUM('router','switch','firewall','access_point','server') | N | UI "Security Gateway" = `firewall` |
| device_subtype | ENUM('storage','database','application') | Y | for `server` |
| vendor, model | VARCHAR(64), VARCHAR(96) | Y | "Cisco" / "Catalyst 8500" → spec line "Cisco Catalyst 8500" |
| firmware_version | VARCHAR(64) | Y | for Firmware Compliance |
| serial_number | VARCHAR(64) | Y | |
| mac_address | CHAR(17) | Y | shown in Logs Inspector |
| location | VARCHAR(64) | Y | "Rack A-01", "Zone-F2" |
| group_id | INT FK→DeviceGroups | Y | SET NULL |
| subnet_id | INT FK→MonitoredSubnets | Y | SET NULL; provides "Subnet / Fabric" |
| is_key_device | TINYINT(1) | N | Overview "Key Devices Status" |
| is_monitored | TINYINT(1) | N | default 1 |
| icmp_enabled, snmp_enabled | TINYINT(1) | N | |
| snmp_port | SMALLINT UNSIGNED | N | default 161 |
| credential_profile_id | INT FK→CredentialProfiles | Y | SET NULL |
| polling_interval_sec | INT | Y | override |
| impact_note | VARCHAR(500) | Y | "Operational Impact" text |
| topology_meta | JSON | Y | `{x,y,label,sublabel}` (manual layout) |
| discovery_source | ENUM('manual','discovered','seed') | N | |
| first_seen_at, last_seen_at | DATETIME(3) | Y | |
| created_by | INT FK→Users | Y | **replaces `userId`**; SET NULL (D-14) |
| created_at / updated_at | DATETIME(3) | N | renamed |

Indexes: unique `(ip_address)`; `(device_type)`; `(group_id)`; `(subnet_id)`; `(is_key_device)`; `(name)`. Search uses prefix `LIKE` on `name`, `ip_address`, and code match.

**DeviceStates** — hot, 1:1 with Devices (isolates frequently updated columns)

`device_id` INT PK/FK CASCADE · `status` ENUM('unknown','up','down','warning') · `status_since` DATETIME(3) · `last_check_at` · `last_success_at` · `last_rtt_ms` FLOAT · `last_jitter_ms` FLOAT · `last_loss_pct` FLOAT · `consecutive_failures` SMALLINT · `error_code` VARCHAR(32) (`ERR_TIMEOUT`,`UNREACHABLE`…) · `uptime_seconds` BIGINT NULL · `uptime_sampled_at` DATETIME(3) NULL · `cpu_pct`, `mem_pct` FLOAT NULL · `capabilities` JSON (`{icmp,snmp,cpu,memory,lldp,cdp,bgp,ospf,tcp,flows}` each `ok|unsupported|not_configured|error`) · `data_source` · `updated_at`. Indexes: `(status)`, `(status_since)`.

**DeviceInterfaces**: `id` INT PK · `device_id` FK CASCADE · `if_index` INT · `if_name` VARCHAR(64) · `if_alias` VARCHAR(128) NULL · `if_type` SMALLINT · `speed_bps` BIGINT UNSIGNED NULL (`ifHighSpeed`×10⁶) · `mac_address` CHAR(17) NULL · `admin_status`, `oper_status` ENUM('up','down','testing','unknown') · `is_uplink` TINYINT · `poll_class` ENUM('fast','normal','off') default `normal` (ADR-17) · `counter_bits` TINYINT (32/64) · `last_change_at` · `updated_at`. Unique `(device_id, if_index)`; index `(device_id, poll_class)`.

**DeviceGroups** (topology layers/clusters): `id` INT · `name` VARCHAR(80) unique · `kind` ENUM('layer','cluster') · `label` VARCHAR(120) (e.g. "CORE LAYER // DUAL 100GBE MULTI-CHASSIS") · `sort_order` SMALLINT · `meta` JSON NULL (`{ha_sync, mtu, …}`) · `created_at`.

**MonitoredSubnets**: `id` INT · `cidr` VARCHAR(43) unique · `label` VARCHAR(120) · `is_enabled` · `discovery_enabled` · `authorized_by` INT FK→Users NOT NULL · `authorized_at` DATETIME(3) NOT NULL · `authorization_note` VARCHAR(255) NULL · `last_scan_at` NULL · `created_at/updated_at` (R-SEC-18).

**CredentialProfiles** (SNMPv3): `id` INT · `name` unique · `type` ENUM('snmpv3') · `username` VARCHAR(64) · `security_level` ENUM('authPriv','authNoPriv') · `auth_protocol` ENUM('sha','sha224','sha256','sha384','sha512') · `auth_key_enc` TEXT · `priv_protocol` ENUM('aes','aes256b','aes256r') NULL · `priv_key_enc` TEXT NULL · `context_name` VARCHAR(64) NULL · `created_by` · `created_at/updated_at`. Enum values MUST match the constants exported by `net-snmp` (verify in `node_modules/net-snmp`; extend/trim if they differ). Keys encrypted per ADR-09.

## 5. Topology

**NetworkLinks**: `id` INT · `link_key` CHAR(64) unique (SHA-256 of the sorted endpoint pair `device:interface` strings; keeps A↔B and B↔A the same link) · `a_device_id`, `b_device_id` INT FK→Devices CASCADE · `a_interface_id`, `b_interface_id` INT NULL FK→DeviceInterfaces SET NULL · `link_class` ENUM('backbone_100g','distribution_10g','access','redundant') · `speed_bps` BIGINT UNSIGNED NULL · `is_redundant` TINYINT (standby/failover → dashed) · `vlan` VARCHAR(32) NULL · `status` ENUM('up','down','degraded','unknown') · `source` ENUM('lldp','cdp','snmp','manual','seed') · `first_seen_at`, `last_seen_at` · `created_by` NULL · `updated_at`. Indexes: `(a_device_id)`, `(b_device_id)`, `(status)`. Link added/removed/changed → `EventLogs` row (class `topology`) = topology history.

## 6. Telemetry (time series)

**MonitoringChecks** (existing `MonitoringLogs`, renamed and extended)

| Column | Type | Notes |
|---|---|---|
| id | BIGINT UNSIGNED PK | |
| device_id | INT FK→Devices CASCADE | |
| check_type | ENUM('icmp','snmp','tcp') | |
| status | ENUM('up','down','error') | existing `up/down` + `error` |
| latency_ms | FLOAT NULL | renamed from `latency` |
| jitter_ms | FLOAT NULL | |
| packet_loss_pct | FLOAT NULL | renamed from `packet_loss` |
| probes_sent, probes_lost | TINYINT UNSIGNED | |
| error_code | VARCHAR(32) NULL | |
| collected_at | DATETIME(3) | renamed from `timestamp` |
| ingested_at | DATETIME(3) | |
| collector_id | VARCHAR(64) | |
| data_source | ENUM | |

Unique `(device_id, check_type, collected_at)` (idempotent retries); index `(collected_at)`.

**DeviceMetrics**: `id` · `device_id` FK · `metric` VARCHAR(32) · `value` DOUBLE · `unit` VARCHAR(16) · `collected_at` · `data_source`. Unique `(device_id, metric, collected_at)`. Metric catalog: `cpu_pct`, `mem_pct`, `uptime_s`, `tcp_retrans_pct`, `bgp_peers_up`, `bgp_peers_total`, `ospf_nbr_full`, `psu_redundant` (0/1), `temp_c`. Unsupported metrics are **not** stored (status lives in `DeviceStates.capabilities`).

**InterfaceMetrics**: `id` · `interface_id` INT FK CASCADE · `in_bps`, `out_bps` BIGINT UNSIGNED · `in_pps`, `out_pps` BIGINT UNSIGNED NULL (unicast packet rate from `ifHCInUcastPkts`/`ifHCOutUcastPkts`; NULL if unsupported) · `in_errors`, `out_errors`, `in_discards`, `out_discards` INT UNSIGNED (deltas in the interval) · `oper_status` ENUM · `interval_ms` INT (real Δt) · `collected_at` · `data_source`. Unique `(interface_id, collected_at)`.

**MetricRollups** (generic aggregation, replaces `TrafficAggregates`)

| Column | Type | Notes |
|---|---|---|
| id | BIGINT UNSIGNED PK | |
| scope | ENUM('network','device','interface','link','events','alerts') | |
| scope_id | INT UNSIGNED | 0 for `network`; severity code (1 critical, 2 warning, 3 info) for `events`/`alerts` |
| metric | VARCHAR(48) | catalog below |
| resolution | ENUM('1m','5m','1h','1d') | |
| bucket_start | DATETIME | UTC bucket start |
| avg, min, max, p95, sum | DOUBLE | `p95` NULL where not computed |
| count | INT UNSIGNED | samples |
| updated_at | DATETIME(3) | |

Unique `(scope, scope_id, metric, resolution, bucket_start)` → `INSERT … ON DUPLICATE KEY UPDATE` (idempotent). Metric catalog: `network.health`, `network.availability`, `network.rtt_ms`, `network.jitter_ms`, `network.loss_pct`, `network.devices_up`, `network.devices_down`, `network.links_up`, `device.rtt_ms`, `device.availability`, `interface.in_bps`, `interface.out_bps`, `events.rate` (per severity, events/s), `alerts.opened` (per severity), `alerts.mttr_s`.

**TrafficFlows**: `id` BIGINT · `exporter_ip` VARCHAR(45) · `exporter_device_id` INT NULL · `flow_type` ENUM('netflow_v5','netflow_v9','ipfix','sflow') · `src_ip`, `dst_ip` VARCHAR(45) · `src_port`, `dst_port` INT UNSIGNED · `protocol` TINYINT UNSIGNED · `bytes`, `packets` BIGINT UNSIGNED · `tcp_flags` TINYINT UNSIGNED NULL · `input_if_index`, `output_if_index` INT NULL · `sampling_rate` INT NULL · `flow_start`, `flow_end`, `received_at` DATETIME(3) · `dedup_hash` BINARY(16) unique. Indexes: `(flow_start)`, `(exporter_device_id, flow_start)`, `(src_ip)`, `(dst_ip)`. Retention 7 d. Unknown exporters rejected (R-DATA-13).

## 7. Events and alerts

**EventLogs** (unified syslog + monitor + system events)

| Column | Type | Notes |
|---|---|---|
| id | BIGINT UNSIGNED PK | `EVT-{id}` |
| device_id | INT NULL FK→Devices | SET NULL |
| source_type | ENUM('syslog','application','monitor','alert_engine','system','topology') | `application` = Pino warn+ records of api/worker/collector (ADR-24) |
| severity | ENUM('critical','warning','info') | from `logs.severity_map` |
| syslog_facility, syslog_severity | TINYINT NULL | raw RFC 5424 values |
| hostname | VARCHAR(255) NULL | |
| source_ip | VARCHAR(45) NULL | |
| app_name | VARCHAR(64) NULL | |
| event_class | VARCHAR(32) | `bgp`,`ospf`,`interface`,`auth`,`probe`,`system`,`topology`… |
| message | TEXT | "Diagnostic Trace Message" |
| raw_payload | JSON | Inspector JSON (original/parsed fields) |
| trace_id | CHAR(32) NULL | OpenTelemetry trace id |
| alert_id | INT NULL FK→Alerts | SET NULL (Inspector Acknowledge/Escalate target) |
| occurrence_count | INT UNSIGNED | default 1 (collapse, ADR-18) |
| occurred_at | DATETIME(3) | normalized event time |
| ingested_at | DATETIME(3) | |
| dedup_hash | BINARY(16) | unique |
| data_source | ENUM | |

Indexes: `(occurred_at, id)` (cursor), `(severity, occurred_at)`, `(device_id, occurred_at)`, `(alert_id)`, `FULLTEXT (message)`. Retention = `retention.hot_days`.

**AlertRules**: `id` INT · `name` VARCHAR(120) · `rule_type` ENUM('device_down','high_latency','packet_loss','interface_down','interface_utilization','interface_errors','cpu_high','memory_high','bgp_peer_down','ospf_neighbor_down','syslog_pattern','flapping','probe_failure') · `scope` ENUM('all','key','group','device') · `scope_id` INT NULL · `severity` ENUM · `priority` ENUM('P1','P2','P3') · `params` JSON (thresholds, `consecutive_count`, `window_sec`, `pattern`) · `is_enabled` · `impact_note` VARCHAR(500) NULL · `created_by` · `created_at/updated_at`. A default rule set is created by `seeders/initial.js` in both modes (sensitivity presets §9).

**Alerts** (existing, altered)

| Column | Type | Null | Notes |
|---|---|:-:|---|
| id | INT PK AI | | `ALT-{id}`; seeder may set explicit ids |
| rule_id | INT FK→AlertRules | Y | SET NULL |
| device_id | INT FK→Devices | N | CASCADE (existing) |
| interface_id | INT FK→DeviceInterfaces | Y | SET NULL |
| severity | ENUM('critical','warning','info') | N | |
| priority | ENUM('P1','P2','P3') | N | critical→P1, warning→P2/P3, info→P3 |
| title | VARCHAR(160) | N | "Automated Heartbeat Probe failure" |
| message | VARCHAR(500) | N | existing `message` (diagnostic event text) |
| status | ENUM('open','acknowledged','resolved') | N | default `open`; backfill from `resolved` |
| escalated | TINYINT(1) / escalation_level TINYINT | N | |
| assigned_to | INT FK→Users | Y | SET NULL |
| acknowledged_by / acknowledged_at | INT / DATETIME(3) | Y | |
| resolved_by / resolved_at | INT / DATETIME(3) | Y | |
| triggered_at | DATETIME(3) | N | from legacy `created_at` |
| last_seen_at | DATETIME(3) | N | |
| occurrence_count | INT UNSIGNED | N | default 1 |
| dedup_key | VARCHAR(128) | N | `ruleId:targetType:targetId` |
| active_key | VARCHAR(128) | Y | **unique**; equals `dedup_key` while status ≠ resolved, NULL after (MySQL unique allows many NULLs) → atomic dedup of open alerts (R-DB-07) |
| probes | JSON | Y | diagnostic snapshot: ICMP loss `5/5`, TCP listeners, upstream port state |
| topology_parent | JSON | Y | `{device_id,name,port}` |
| service_scope | VARCHAR(120) | Y | |
| sla_due_at / escalated_at | DATETIME(3) | Y | |
| resolved | TINYINT(1) | N | **deprecated** legacy column; dropped in M-015 after code switch |
| created_at / updated_at | DATETIME(3) | N | |

Indexes: unique `(active_key)`; `(status, severity, triggered_at)`; `(device_id, status)`; `(triggered_at)`.

**AlertEvents** (timeline): `id` BIGINT · `alert_id` INT FK CASCADE · `event_type` ENUM('detected','notified','acknowledged','assigned','escalated','resolved','reopened','comment','suppressed') · `actor_user_id` INT NULL · `channel_id` INT NULL FK→NotificationChannels · `detail` JSON · `delivery_key` VARCHAR(128) NULL unique (idempotent notifications) · `created_at` DATETIME(3). Index `(alert_id, created_at)`.

**Alert state machine**

```mermaid
stateDiagram-v2
  [*] --> open: rule fires (unique active_key)
  open --> acknowledged: Acknowledge
  open --> open: Escalate (escalated=1, level+1)
  acknowledged --> acknowledged: Assign / Escalate
  open --> resolved: Mark Resolved / auto-clear
  acknowledged --> resolved: Mark Resolved / auto-clear
  resolved --> open: reopen (new alert row if flapping > damping window)
  resolved --> [*]
```

**OutboxEvents**: `id` BIGINT · `aggregate_type` VARCHAR(32) · `aggregate_id` VARCHAR(64) · `event_type` VARCHAR(48) · `payload` JSON · `status` ENUM('pending','published','failed') · `attempts` SMALLINT · `available_at` DATETIME(3) · `published_at` NULL · `created_at`. Index `(status, available_at)`.

## 8. Settings, integrations, operations

- **SystemSettings**: `setting_key` VARCHAR(64) PK · `value` JSON · `schema_version` SMALLINT · `updated_by` INT NULL · `updated_at` DATETIME(3). Saving settings runs in one transaction that also increments `config.revision` and writes `AuditLogs`.
- **NotificationChannels**: `id` INT · `type` ENUM('email','slack','pagerduty','webhook') · `name` · `is_enabled` · `display_target` VARCHAR(255) (non-secret label, e.g. `#noc-critical-alerts`, `alerts@noc.enterprise.corp`) · `config_enc` TEXT (AES-GCM JSON: URL, routing key, SMTP recipients) · `severities` JSON · `is_escalation_target` TINYINT · `last_status` ENUM('unknown','connected','error') · `last_checked_at` · `last_error` VARCHAR(255) · `created_by` · `created_at/updated_at`.
- **CollectorSources**: `id` INT · `collector_type` ENUM('icmp','snmp','syslog','netflow','ipfix','sflow','topology') · `instance_id` VARCHAR(64) · `is_enabled` · `config` JSON (bind, port, allowlist) · `status` ENUM('running','stale','disconnected','error','not_configured') · `last_heartbeat_at` · `last_data_at` · `last_error` · `stats` JSON · `updated_at`. Unique `(collector_type, instance_id)`.
- **SequelizeMeta / SequelizeData**: migration and seeder tracking (`seederStorage: 'sequelize'`).

## 9. Settings catalog (`SystemSettings` keys)

| Key | Type / allowed | Default | UI binding |
|---|---|---|---|
| `meta.data_mode` | `demo\|live` | set at init | mode guard (R-DATA-04) |
| `config.revision` | int | 1 | "REV n" / SYNCED |
| `general.cluster_name` | string | `NODE-EAST-CLUSTER` | Overview badge |
| `general.breadcrumb` | string[3] | `["NOC-NET","GLOBAL-GRID","PRIMARY_CLUSTER"]` | topbar |
| `general.timezone` | IANA zone | `UTC` | clock, charts |
| `general.theme` | `dark\|light` | `dark` | Interface Visual Profile |
| `general.noc_domain` | hostname | `noc-core.enterprise.internal` | NOC Operations Domain |
| `network.asn` | int | `64512` | PG-2 breadcrumb |
| `network.vlan_label` / `network.fabric_label` | string | `INFRA-VLAN-10` / `CORE_SWITCH_FABRIC` | PG-2 breadcrumb |
| `polling.interval_sec` | `5\|10\|30\|60\|300` | `5` | Telemetry Polling Refresh Rate |
| `polling.snmp_normal_interval_sec` | int ≥ 30 | `60` | |
| `polling.icmp_probes` | 1–5 | `3` | |
| `realtime.flush_ms` | 200–3000 | `1000` | Heartbeat Interval (OQ-07) |
| `discovery.protocols` | `{cdp,lldp,snmpv3,netflow}` bool | all true | Discovery Protocols |
| `discovery.interval_sec` | int ≥ 30 | `60` | "Last Auto-Discovery" |
| `retention.hot_days` | 7–365 | `90` | Hot Storage Retention |
| `retention.raw_days` / `retention.flows_days` | 1–30 | `7` / `7` | |
| `retention.cold_archive_enabled` | bool | `true` | Cold Archive Policy |
| `storage.quota_bytes` | int | 2 TiB | Current Storage Allocation |
| `logs.anonymize` | bool | `true` | Log Anonymization |
| `logs.min_persist_severity` | 0–7 | `6` | ADR-18 |
| `logs.severity_map` | map | `0–2→critical, 3–4→warning, 5–7→info` | Logs severity |
| `security.session_timeout_min` | 5–480 | `30` | Session Timeout |
| `security.mfa_enforced` | bool | `false` | MFA status (FIDO2 in P2) |
| `security.allow_public_registration` | bool | `false` | R-SEC-01 |
| `security.enforcement_mode` | string | `ENFORCING_STRICT` | "Runtime State" |
| `alerting.auto_remediation_enabled` | bool | `false` | Automated Failover Scripts (R-SEC-19) |
| `alerting.remediation_webhook_channel_id` | int\|null | null | where remediation is dispatched |
| `alerting.sensitivity` | `low\|balanced\|aggressive` | `balanced` | Threshold Sensitivity |
| `alerting.flap_damping_enabled` / `alerting.flap_damping_sec` | bool / int | `true` / `60` | Flap Damping |
| `sla.p1_escalation_min` / `sla.p2_escalation_min` | int | `15` / `60` | Status & SLA Policies |
| `sla.auto_escalate` | bool | `true` | Auto-escalate |
| `sla.escalation_target` | string | `L3 Engineering` | escalation label |
| `sla.target_availability_pct` | number | `99.98` | Active Alerts SLA badge |
| `health.weights` | `{availability,links,quality}` sum 1 | `0.70/0.15/0.15` | DESIGN §8.1 |
| `health.rtt_crit_ms` / `health.loss_crit_pct` | number | `100` / `5` | quality term |
| `overview.bandwidth_interface_id` | int\|null | auto | uplink shown in Overview chart |
| `firmware.baselines` | `{ "<vendor> <model>": "<version>" }` | `{}` | Firmware Compliance |

**Sensitivity presets** (applied to default rules at save time):

| Preset | Consecutive failures → down | Latency (× baseline) | Utilization warn / crit | Packet loss warn |
|---|---|---|---|---|
| Low | 5 | 3× | 90% / 98% | 5% |
| Balanced | 3 | 2× | 80% / 95% | 2% |
| Aggressive | 2 | 1.5× | 70% / 90% | 1% |

## 10. DEMO dataset specification (seeder `seeders/demo.js`) — single source of truth

Goal: every UI element is populated **consistently** (R-DATA-09, R-TEST-06). Deterministic PRNG `mulberry32(seed=0x4E4F43)`; time anchored to `DEMO_ANCHOR` (default: now floored to 5 minutes, recorded in `SystemSettings`); re-running yields an identical dataset (delete-and-reinsert inside one transaction per table group, guarded by `meta.data_mode='demo'`). All rows `data_source='seed'`.

**Inventory — 58 devices**

| Group / chip | Count | Notes |
|---|---|---|
| Routers | 8 | includes DEV-001 Core-Router-01, DEV-002 Core-Router-02 |
| Switches | 24 | includes DEV-014 Edge-Switch-01, DEV-015 Edge-Switch-02 |
| Servers chip | 18 | storage, database, application servers **and the 2 firewalls** (OQ-03), includes DEV-028, DEV-041, DEV-042, DEV-050 |
| Access Points | 8 | includes DEV-032 |
| **Total** | **58** | UP 56 · DOWN 2 · WARN 0 |

Fixed named devices (explicit ids; IPs follow the Device List image — the Topology image's different IPs are a design inconsistency, DESIGN §10):

| Code | Name | IP | Vendor / model | Location | Type | Status | RTT |
|---|---|---|---|---|---|---|---|
| DEV-001 | Core-Router-01 | 10.0.0.1 | Cisco / Catalyst 8500 | Rack A-01 | router | UP (key) | 2 ms |
| DEV-002 | Core-Router-02 | 10.0.0.2 | Cisco / Catalyst 8500 | Rack A-02 | router | UP | 2 ms |
| DEV-014 | Edge-Switch-01 | 10.0.1.13 | Juniper / EX4400 | Rack B-04 | switch | UP | 3 ms |
| DEV-015 | Edge-Switch-02 | 10.0.1.14 | Juniper / EX4400 | Rack B-05 | switch | UP (key) | 4 ms |
| DEV-028 | Backup-NAS-01 | 10.0.3.40 | Synology / RackStation | Rack C-02 | server/storage | **DOWN** `ERR_TIMEOUT`, uptime "0m (Offline)" | — |
| DEV-032 | AP-Cluster-Floor2 | 10.0.4.12 | Aruba / AP-555 | Zone-F2 | access_point | **DOWN** `UNREACHABLE`, "0m (No ping)" | — |
| DEV-041 | DB-Primary-Cluster | 10.0.2.5 | Dell / PowerEdge R750 | Rack D-01 | server/database | UP (key) | 1 ms |
| DEV-042 | Web-App-Pool-01 | 10.0.2.11 | Dell / PowerEdge R650 | Rack D-03 | server/application | UP | 2 ms |
| DEV-050 | Firewall-Main-HA | 10.0.0.254 | Fortinet / FortiGate 600E | Rack A-00 | firewall | UP (key) | 1 ms (3 ms in Overview image is within normal jitter) |

Other devices are generated procedurally (names `Core-/Dist-/Access-/DB-/App-/AP-` + sequence, IPs inside the five subnets, vendors from a fixed list, uptimes from the PRNG). Key devices (4): DEV-001, DEV-015, DEV-041, DEV-050.

**Subnets (5)**: `10.0.0.0/24` Core Backbone · `10.0.1.0/24` Distribution Switching · `10.0.2.0/24` Server Farm & DB · `10.0.3.0/24` SAN / Storage Fabric · `10.0.4.0/24` Wireless APs & Access — all enabled, `authorized_by` = demo admin.

**Groups (4)**: Core Layer ("DUAL 100GBE MULTI-CHASSIS", meta `{ha_sync:"ACTIVE-ACTIVE", mtu:9216}`) · Distribution Layer · Access Cluster // Campus Wireless (Floors 1–3) · Server Farm // Hyperconverged SAN/VLAN 20.

**Links — 74 total, 72 up, 2 down** (the two links to the two DOWN devices); ≥ 6 `is_redundant`; classes: `backbone_100g` among core routers/firewall (e.g. Core-Router-02↔Firewall-Main-HA `76.1 Gbps / 100G`, Core-Router-01↔Firewall-Main-HA `88.4 Gbps / 100G`), `distribution_10g` core→distribution, `access` below. "Active Links" = links with `status='up'` = **72**. Auto-discovery timestamp: `last_seen_at = anchor − 42 s` for the discovery run (source `lldp`/`cdp`).

**Telemetry history** (anchor = T): ICMP checks for the last 7 days at the polling interval are **not** inserted individually; instead `MonitoringChecks` holds the last 60 minutes at the polling interval (≈ 12 rows/min × 58) and `MetricRollups` holds 1m (30 d), 5m (180 d), 1h (2 y) history (rolled up programmatically from the same PRNG series) so every range toggle has data.
- Bandwidth (uplink = Core-Router-01 `HundredGigE0/0/0/0`, 100 GbE, `is_uplink`, `poll_class=fast`): DL baseline 1.0–1.6 Gbps with a diurnal curve and PRNG noise; **peak 1.8 Gbps at T−8 min**; current DL ≈ 1.5 Gbps, UL ≈ 650 Mbps (UL baseline 550–800 Mbps).
- Overview strip (computed from the seeded series, not hardcoded): Mean RTT ≈ 1.8 ms, jitter ≈ 0.14 ms, packet loss ≈ 0.001%, TCP retrans ≈ 0.02%, dropped packets 0 /s.
- BGP peers: `14/14` (Core-Router-01/02 `DeviceMetrics`).

**Events — last 24 h: 630 persisted (4 critical, 18 warning, 608 info).** Eight fixed rows at the top of the list (anchored relative to T, newest first): EVT-9042 CRIT Backup-NAS-01 "Connection timeout: ping unreachable…" (T−0:03) · EVT-8114 WARN Edge-Switch-02 "Interface GigabitEthernet0/12 rx e…" · EVT-1022 INFO Core-Router-01 "BGP neighbor 192.168.100.1 state c…" · EVT-9031 CRIT AP-Cluster-Floor2 "Heartbeat lost: POE switch port po…" · EVT-7049 WARN DB-Primary-Cluster "High query latency spike: pool con…" · EVT-1100 INFO Firewall-Main-HA "VPN tunnel ipsec-gw-eu-west keepal…" · EVT-3012 INFO Web-App-Pool-01 "Health probe HTTP GET /healthz 200…" · EVT-8092 WARN Core-Router-02 "OSPF LSA retransmission count reac…" (explicit ids). EVT-9042 `raw_payload`: `{"timestamp","facility":"daemon","severity":"CRIT","host":"backup-nas-01.noc.corp","ip":"10.0.3.40","port":443,"error":"ETIMEDOUT","retries":5,"probe_protocol":"TCP-SYN","trace_id":"tr-88902-991c"}`. The rest are PRNG-generated from a fixed message catalog. Ingest statistics for DEMO (labelled DEMO): rate 1,420 msg/s, peak 2,180 eps, buffer 99.8% clean (constants in `SystemSettings`, because DEMO has no real collectors).

**Alerts — 29 open: 4 critical (13.8%), 14 warning (48.3%), 11 info (37.9%).** Fixed rows (explicit ids, elapsed relative to T): ALT-4019 CRIT Backup-NAS-01 "Ping unreachable (No response)" 04m18s · ALT-4018 CRIT AP-Cluster-Floor2 "PoE switch port link down" 11m02s · ALT-4015 WARN DB-Primary-Cluster "High query latency spike" 24m50s · ALT-4012 WARN Edge-Switch-02 "RX error threshold exceeded" 38m10s · ALT-4009 WARN Core-Router-02 "OSPF retransmission limit" 52m14s · ALT-3998 INFO Firewall-Main-HA "Configuration backup completed" 1h12m · ALT-3992 INFO Web-App-Pool-01 "Auto-scale worker spawned" 1h45m. The remaining 22 (2 critical, 11 warning, 9 info) are generated; the 2 generated critical alerts target Edge-Switch-02 ("Link down toward Backup-NAS-01", port Gi0/8) and Edge-Switch-01 ("PoE port power fault"), so exactly 4 distinct devices have an open critical alert (PG-2 chip `Critical (4)`, DESIGN I-03). ALT-4019 detail: interface IP `10.0.3.40 (VLAN-30)`, topology parent `Edge-Switch-02 : Port Gi0/8`, service scope "SAN Storage Fabric", probes (ICMP 100% loss 5/5, TCP 443/22 Connection Refused, upstream port Link DOWN), impact note "Nightly automated VM snapshot schedule halted…", timeline: detected, dispatched (PagerDuty + #noc-critical). Resolved history over 30 days gives **MTTR(24 h) = 12 m 45 s (765 s)** and baseline (30 d) **15 m 30 s (930 s)** → delta −17.7%. 12-hour spike curve peaks at **8 alerts at T−2 h 28 m** (anchored so the label reads "11:30" when T = 14:00), cause label "WAN Congestion".
*Consequence (deliberate deviation, DESIGN §10): the Overview "Active Alerts" card shows 4/14/11, matching the Alerts page, not the 0/3/1 drawn in the mock-up.*

**Users (demo only, `@noc.demo`)**: `alex.rivera@noc.demo` Admin "NOC Lead" · `jordan.chen@noc.demo` Operator "Senior Operator" · `devops.oncall@noc.demo` Triage "Escalation Pool" · `viewer@noc.demo` User "Read-only viewer" (not drawn in the RBAC panel image; exists so the read-only role is testable). Demo password is documented in `DOKUMEN INFORMASI/01-application-access.md` (demo-only; the guard rejects these accounts in LIVE).

**Settings**: values from the design (5 subnets, retention 90 d, storage 1.42 TiB of 2.00 TiB used shown via DEMO override `storage.demo_used_bytes`, anonymization on, Aggressive sensitivity, flap damping on, P1 15 min / P2 60 min, auto-escalate on, channels: Email `alerts@noc.enterprise.corp`, Slack `#noc-critical-alerts (Connected)`, PagerDuty "Enterprise Core Network", Generic `api.ops.corp/v1/telemetry-hook`; session timeout 30; MFA label `FIDO2 Enforced` only in DEMO). Config revision `4.9.2` is presented as `REV <config.revision>`; DEMO seeds `config.revision` so the label reads consistently (the UI renders the integer revision; the "4.9.2" dotted form is a design placeholder).

**Expected computed values (seeder test asserts)**: devices 58 / up 56 / down 2; chips 8/24/18/8; key devices 4; subnets 5; links 74/72; open alerts 29 (4/14/11); events/24 h 630 (4/18/608); MTTR 765 s; baseline 930 s; BGP 14/14; Network Health ≈ 97.0 ± 0.5% by DESIGN §8.1 (computed, not forced).

## 11. Migration plan from the existing schema

Existing tables (from `backend/sql/init.sql` and models): `Users`, `Devices`, `MonitoringLogs`, `Alerts`. Rule R-GOV-11 applies: backup first (`scripts/backup.sh`), additive migrations, old columns dropped only in M-015.

| ID | Migration | Notes |
|---|---|---|
| M-001 | baseline | create the four legacy tables **if absent** (fresh DBs); no-op on existing DBs |
| M-002 | users | rename `password`→`password_hash`; `createdAt/updatedAt`→`created_at/updated_at`; **extend** the role ENUM (`admin`,`operator`,`triage`,`user`; no data remap, no destructive change); add `display_name`, `job_title`, `is_active`, `last_login_at`, `password_changed_at` |
| M-003 | refresh tokens + audit logs | `RefreshTokens`, `AuditLogs` |
| M-004 | inventory | `DeviceGroups`, `MonitoredSubnets`, `CredentialProfiles`; alter `Devices` (new columns; `userId`→`created_by` with `SET NULL`; timestamp rename) |
| M-005 | device state | `DeviceStates`, `DeviceInterfaces` |
| M-006 | topology | `NetworkLinks` |
| M-007 | telemetry | rename `MonitoringLogs`→`MonitoringChecks` + alter; `DeviceMetrics`, `InterfaceMetrics` |
| M-008 | rollups | `MetricRollups` |
| M-009 | flows | `TrafficFlows` |
| M-010 | events | `EventLogs` |
| M-011 | alerts | `AlertRules`; alter `Alerts` (new columns, backfill `status` from `resolved`, `triggered_at` from `created_at`, build `active_key` for unresolved); `AlertEvents` |
| M-012 | outbox | `OutboxEvents` |
| M-013 | system | `SystemSettings`, `NotificationChannels`, `CollectorSources` |
| M-014 | webauthn (P2) | `WebAuthnCredentials` |
| M-015 | cleanup (P2) | drop `Alerts.resolved` and any leftover legacy columns/`sql/init.sql` references |
| M-016 | reserved | spare within the 16-file budget |

Every migration: `up` and `down`, idempotent checks, runs on MySQL 8 in CI (up→down→up, R-DB-01). Both databases (`DB_NAME`, `DB_NAME_DEMO`) are migrated by the same command with `--env`.

## 12. Retention, rollups, and archive

| Data | Raw retention | Rollup / next tier | Cleanup |
|---|---|---|---|
| `MonitoringChecks`, `DeviceMetrics`, `InterfaceMetrics` | `retention.raw_days` (7) | → `MetricRollups` 1m | chunked `DELETE … LIMIT 5000` by `collected_at`, off-peak |
| `MetricRollups` 1m / 5m / 1h / 1d | 30 d / 180 d / 2 y / 5 y | 1m→5m→1h→1d | chunked delete by `bucket_start` |
| `EventLogs` | `retention.hot_days` (90) | optional cold archive | archive day to `archive/events-YYYY-MM-DD.ndjson.gz` **then** delete |
| `Alerts`, `AlertEvents` | 365 d (resolved) | archive like events | chunked |
| `TrafficFlows` | `retention.flows_days` (7) | — | chunked |
| `AuditLogs` | ≥ 365 d | archive | chunked |
| `RefreshTokens` | until `expires_at` + 7 d | — | daily |
| `OutboxEvents` | published + 7 d | — | daily |

Rollup jobs (`aggregate` queue) are idempotent (upsert by unique key) and recompute the most recent two buckets on each run to absorb late data. "Current Storage Allocation" = `information_schema.TABLES` (data+index) + archive volume usage vs `storage.quota_bytes` (units TiB/GiB, binary).

## 13. Query patterns and indexes per page

| Page | Query | Supporting index / technique |
|---|---|---|
| Overview | latest `network.*` rollups, `DeviceStates` counts by status, open alert counts by severity, key devices, last N events | rollup unique key; `DeviceStates(status)`; `Alerts(status,severity,triggered_at)`; `EventLogs(occurred_at,id)`; one cached payload (3 s) |
| Overview bandwidth | `MetricRollups`/`InterfaceMetrics` for one interface and range | `(interface_id, collected_at)` raw for 1 h; rollups for 6 h–7 d |
| Devices | filtered list + counts per chip | `Devices(device_type)`, `DeviceStates(status)`; **one** query with `include` of `DeviceStates` (no N+1); counts via a single grouped query |
| Topology | nodes + links + latest state | 3 queries total (devices+state, links, groups); cached 10 s |
| Logs | filtered cursor page by `(occurred_at,id)`; counts per severity for the range | composite indexes; counts from `(severity, occurred_at)`; regex bounded (R-SEC-11) |
| Alerts | open alerts sorted by severity then triggered time; distribution; MTTR; 12 h curve | `(status,severity,triggered_at)`; rollups `alerts.opened` |
| Settings | key-value read, users, subnets, channels | PK lookups; cached by revision |

EXPLAIN evidence for each is a T-204 deliverable.

## 14. Integrity and verification queries

Used by tests and by `DOKUMEN INFORMASI/15-manual-verification.md`:

```sql
-- device counts must equal what the UI shows
SELECT s.status, COUNT(*) FROM Devices d JOIN DeviceStates s ON s.device_id = d.id WHERE d.is_monitored = 1 GROUP BY s.status;
-- orphan checks (must all return 0)
SELECT COUNT(*) FROM Alerts a LEFT JOIN Devices d ON d.id = a.device_id WHERE d.id IS NULL;
SELECT COUNT(*) FROM InterfaceMetrics m LEFT JOIN DeviceInterfaces i ON i.id = m.interface_id WHERE i.id IS NULL;
-- one open alert per active_key (must return 0 rows)
SELECT active_key, COUNT(*) c FROM Alerts WHERE active_key IS NOT NULL GROUP BY active_key HAVING c > 1;
-- LIVE guard: must return 0 in live mode
SELECT COUNT(*) FROM EventLogs WHERE data_source = 'seed';
SELECT COUNT(*) FROM Users WHERE email LIKE '%@noc.demo';
-- recompute average RTT (last 5 min) independently of the API
SELECT AVG(latency_ms) FROM MonitoringChecks WHERE check_type='icmp' AND status='up' AND collected_at >= UTC_TIMESTAMP(3) - INTERVAL 5 MINUTE;
-- storage allocation
SELECT SUM(data_length + index_length) FROM information_schema.TABLES WHERE table_schema = DATABASE();
```

## 15. Backup and restore

- Backup: `mysqldump --single-transaction --routines --triggers --set-gtid-purged=OFF -h $DB_HOST -u $BACKUP_USER -p"$BACKUP_PASSWORD" $DB_NAME | gzip > backups/$DB_NAME-$(date -u +%Y%m%dT%H%M%SZ).sql.gz` (script `scripts/backup.sh`, daily via the `maintenance` queue or host cron; keep 14 daily + 8 weekly).
- Restore: `gunzip -c <file> | mysql -h $DB_HOST -u $RESTORE_USER -p"$RESTORE_PASSWORD" $DB_NAME` into an empty database (`scripts/restore.sh` refuses to restore into a non-empty database unless forced and a pre-restore backup was taken).
- A restore drill is part of T-209 (restore into a scratch DB, run integrity queries §14, compare row counts).
- Secrets used by backup/restore come from env, never from the script text.
