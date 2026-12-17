# 07 — SNMPv3 Telemetry & Capability Probe Integration

## Purpose

Documents encrypted SNMPv3 (`authPriv`) credential profiles, the collected MIB/OID catalog, automatic per-device capability probing (`R-BAN-05`), the `snmpd-sim` Docker simulator for automated verification, and device-side configuration notes for physical routers/switches.

## Prerequisites

- Stack running in LIVE mode (`DATA_MODE=live`).
- `APP_ENCRYPTION_KEY` configured in `.env` (`k1:<base64-32B>`) for AES-256-GCM credential encryption at rest (`ADR-09`).
- For simulator validation: `docker compose --profile test up -d snmpd-sim`.
- For physical hardware validation (`BLK-05`): an authorized router/switch exposing UDP `161` with SNMPv3 `authPriv`.

## Exact values

| Item | Value | Notes |
|---|---|---|
| Protocol | SNMPv3 `authPriv` (SNMPv1/v2c disabled by default; requires explicit opt-in) | Implemented via `net-snmp@3.29.3` (`MIT`) |
| Auth Algorithms | `SHA-256` (recommended), `SHA-512`, `SHA` | Passphrases encrypted with AES-256-GCM (`CredentialProfiles`) |
| Privacy Algorithms | `AES` (`AES-128`), `AES-256B` | Passphrases never returned by API or logged |
| Default Target Port | `161/udp` (simulator `snmpd-sim` listens on `1161/udp`, host `127.0.0.1:11161`) | Configurable per device (`snmp_port`) |
| Queue & Polling Classes (`ADR-17`) | BullMQ `snmp-poll`, `concurrency=10`, `attempts=3`, `timeoutMs=20000` | `fast` uplinks (`<=100` interfaces): 30 s; `normal`: 60 s; capability probe: 6 h |

### Collected OIDs & Counter Handling

| Group | OIDs | Storage / Behavior |
|---|---|---|
| System Identity | `sysDescr` (`1.3.6.1.2.1.1.1.0`), `sysObjectID` (`.1.2.0`), `sysUpTime` (`.1.3.0`), `sysName` (`.1.5.0`) | Updates `Devices` metadata & uptime |
| Interfaces (`IF-MIB`) | `ifDescr` (`.2.2.1.2`), `ifSpeed` (`.2.2.1.5`), `ifAdminStatus` (`.2.2.1.7`), `ifOperStatus` (`.2.2.1.8`), `ifInErrors` (`.2.2.1.14`), `ifOutErrors` (`.2.2.1.20`) | Populates `DeviceInterfaces` |
| 64-bit Traffic (`IF-MIB` `ifXTable`) | `ifHCInOctets` (`1.3.6.1.2.1.31.1.1.1.6`), `ifHCOutOctets` (`.10`), `ifHCInUcastPkts` (`.7`), `ifHCOutUcastPkts` (`.11`), `ifHighSpeed` (`.15`) | 64-bit wrap-safe delta (`R-DATA-06`, counter reset on `sysUpTime` drop) → `InterfaceMetrics` (`in_bps`, `out_bps`, `in_pps`, `out_pps`) |
| Host Resources (`HOST-RESOURCES-MIB`) | `hrProcessorLoad` (`1.3.6.1.2.1.25.3.3.1.2`), `hrStorageTable` (`.25.2.3.1`) | Populates `DeviceMetrics` (`cpu_pct`, `memory_pct`) |
| Neighbor Discovery | `LLDP-MIB` (`1.0.8802.1.1.2.1.4.1.1`), `CISCO-CDP-MIB` (`1.3.6.1.4.1.9.9.23.1.2.1.1`) | Drives automatic topology links (`10-integration-topology-lldp-cdp.md`) |

If an OID subtree returns `noSuchObject` / `noSuchInstance`, the capability probe records `false` in `Devices.capabilities_json` and the UI displays `Unsupported` rather than `0` (`R-BAN-05`, `R-BAN-19`).

## How to connect / use

### 1. Create an SNMPv3 Credential Profile

In **PG-6 Settings** or via API (`POST /api/v1/credentials` as `operator`/`admin`):

```json
{
  "name": "Core-SNMPv3-RO",
  "protocol": "snmpv3",
  "username": "noc_ro",
  "security_level": "authPriv",
  "auth_protocol": "sha256",
  "auth_passphrase": "<your-strong-auth-pass>",
  "priv_protocol": "aes",
  "priv_passphrase": "<your-strong-priv-pass>"
}
```

### 2. Test against the bundled `snmpd-sim` simulator

```bash
docker compose --profile test up -d --build snmpd-sim
docker inspect -f '{{.State.Health.Status}}' network-monitoring-dashboard-snmpd-sim-1
cd backend && SNMP_SIM_REQUIRED=1 npx vitest run tests/integration/protocols.sim.test.js
```

### 3. Example Physical Device Configuration (Read-Only SNMPv3 `authPriv`)

- **Cisco IOS / IOS-XE:**
  ```text
  snmp-server group NOC_RO v3 priv
  snmp-server user noc_ro NOC_RO v3 auth sha <AUTH_PASS> priv aes 128 <PRIV_PASS>
  ```
- **Linux `net-snmp` (`/etc/snmp/snmpd.conf`):**
  ```text
  createUser noc_ro SHA-256 "<AUTH_PASS>" AES "<PRIV_PASS>"
  rouser noc_ro priv
  ```

## Manual verification

Executed on `2026-12-17` against commit `143cde3` (automated simulator suite — **simulator-only**; physical hardware check tracked in `BLK-05`):

- `backend/tests/integration/protocols.sim.test.js` (`SNMP_SIM_REQUIRED=1` on CI run `49991989898` and local suite): verified real `net-snmp` SNMPv3 `authPriv` SHA-256/AES walk against `snmpd-sim` (`127.0.0.1:11161`), capability detection, 64-bit `ifHCInOctets`/`ifHCOutOctets` bps/pps calculation, `hrProcessorLoad`/`hrStorage` persistence in `DeviceMetrics`, and `LLDP-MIB` walk into `NetworkLinks`.

## Common failures and fixes

- **`RequestTimedOutError`:** verify UDP `161` reachability, firewall ACLs allowing the `worker` host IP, and correct `snmp_port`.
- **`AuthorizationError` / `WrongDigest` / `DecryptionError`:** confirm exact SNMPv3 username, auth algorithm (`SHA-256` vs `SHA`), privacy algorithm (`AES` vs `AES-256`), and passphrases match the device.
- **CPU or Memory shows `Unsupported`:** expected when the device does not implement `HOST-RESOURCES-MIB` (`1.3.6.1.2.1.25`); capability probe recorded the absence honestly (`R-DATA-07`).
