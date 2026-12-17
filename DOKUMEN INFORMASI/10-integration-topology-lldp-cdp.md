# 10 — Topology Discovery (LLDP/CDP & Authorized Subnet Sweep)

## Purpose

Documents automatic Layer-2 neighbor topology discovery (LLDP/CDP over SNMPv3), bounded authorized subnet discovery & device auto-registration (`T-121`), manual link overrides, canvas node position persistence, and verification commands.

## Prerequisites

- Stack running in LIVE mode (`DATA_MODE=live`).
- Authorized CIDR ranges entered in **PG-6 Settings → Monitored Subnets** with explicit `authorization_statement` (`R-SEC-18`) and `discovery_enabled = true`.
- Devices configured with SNMPv3 `authPriv` profiles and LLDP (`lldp enable`) or CDP (`cdp run`) enabled.

## Exact values

| Item | Value | Notes |
|---|---|---|
| Topology Discovery Queue | BullMQ `discovery` (`concurrency=2`, `timeoutMs=120000`) | Scheduled every `discovery.interval_sec` (default `60 s`) |
| Subnet Sweep Job (`T-121`) | BullMQ `discovery` (`subnet-sweep`) | Triggered on subnet add/enable, via `POST /api/v1/subnets/:id/discover`, and every `discovery.subnet_sweep_interval_min` (default `60 min`) |
| Subnet Sweep Safety Caps (`R-SEC-18`) | Max prefix `/22` (`<= 1,022` host IPs), rate `<= 50 hosts/s`, concurrency `<= 20`, skips already-known IPs | Disabled or unauthorized CIDRs receive **zero** probes; auto-discovery **never** auto-deletes devices |
| Protocols Queried | `LLDP-MIB` (`1.0.8802.1.1.2.1.4.1.1`), `CISCO-CDP-MIB` (`1.3.6.1.4.1.9.9.23.1.2.1.1`), `IF-MIB` | Auto-registers unknown LLDP/CDP neighbors ONLY if their management IP falls inside an authorized `MonitoredSubnet` |
| Link Storage | MySQL `NetworkLinks` (`discovery_source`: `lldp` \| `cdp` \| `manual`) | Canonicalized pair ordering prevents duplicate bidirectional edges |

## How to connect / use

### 1. Register an Authorized Subnet for Auto-Discovery (`T-121`)

In **PG-6 Settings → Monitored Subnets** (or `POST /api/v1/subnets` as `operator`/`admin`):

```json
{
  "cidr": "10.20.30.0/24",
  "label": "Core Lab VLAN 30",
  "discovery_enabled": true,
  "credential_profile_id": 1,
  "authorized": true,
  "authorization_note": "Authorized by network owner on 2026-12-17 for lab NOC monitoring"
}
```

Click **Discover Now** (`POST /api/v1/subnets/:id/discover`) to trigger an immediate sweep. Responding hosts are probed via SNMPv3 (falling back to ICMP-only if SNMP is unavailable) and created with `discovery_source='discovered'`, `is_monitored=1`, `name = sysName || ip_address`, and conservative `device_type` inference.

### 2. Trigger LLDP/CDP Topology Discovery & Manual Links

- Click **Rediscover** on **PG-3 Topology** (`POST /api/v1/topology/discover`) to refresh neighbor links immediately.
- Add or remove manual links via `POST /api/v1/topology/links` / `DELETE /api/v1/topology/links/:id`.
- Drag nodes on **PG-3 Topology** to persist coordinates via `PUT /api/v1/topology/nodes/:id/position` or batch `PUT /api/v1/topology/positions`.

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

- **`backend/tests/integration/discovery.test.js` (`T-121`):** verified `/28` sweep with 3 SNMPv3 + 2 ping-only hosts registers exactly `5` devices on run 1 and `0` duplicates on re-run; disabled or unauthorized CIDRs receive `0` probes; unknown LLDP neighbor auto-registers only when inside an authorized CIDR.
- **`backend/tests/integration/topology.test.js` & `protocols.sim.test.js`:** verified real `snmpd-sim` LLDP MIB walk creating canonical `NetworkLinks` rows and serving them on `GET /api/v1/topology` (and live DEMO `GET /api/v1/topology` returned `58` nodes, `74` links).

## Common failures and fixes

- **`400 VALIDATION_ERROR` when adding a subnet:** CIDR must be valid IPv4/IPv6, prefix must be `>= /22` for discovery sweeps, and `authorization_statement` (≥ 10 characters) is mandatory (`R-SEC-18`).
- **Neighbors appear on switches via `show lldp neighbors` but not on PG-3 Topology:** ensure both ends have SNMPv3 read access to `1.0.8802.1.1.2` (`LLDP-MIB`) and that the remote neighbor's management IP is registered in `Devices` (or inside an authorized `MonitoredSubnet` for auto-registration).
- **DEMO mode shows no live sweep activity:** expected (`R-DATA-04`); `discovery` jobs run only in `DATA_MODE=live`.
