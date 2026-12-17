# 09 — Flow Telemetry Integration (NetFlow v5/v9, IPFIX, sFlow v5)

## Purpose

Documents pure-JavaScript passive flow decoding (`ADR-08`, zero GPL code) for NetFlow v5, NetFlow v9, IPFIX (v10), and sFlow v5, UDP ports, Linux kernel `net.core.rmem_max` requirements (`T-fix-18`), empirical `ADR-21` sampling & storage guidance, exporter examples, and verification evidence.

## Prerequisites

- Stack running in LIVE mode (`DATA_MODE=live`, running `collector` and `worker`).
- Exporting router/switch IP registered in `Devices` (`R-DATA-13`: packets from unregistered exporters are dropped and counted).
- **Linux host kernel tuning:** `net.core.rmem_max >= 8388608` (see below and [`08-integration-syslog.md`](08-integration-syslog.md)).

## Exact values

| Protocol | Host / Container UDP Port | Decoder Implementation | Notes |
|---|---|---|---|
| NetFlow v5 | `2055/udp` (`NETFLOW_UDP_PORT`) | `decodeNetflowV5` (`backend/src/collectors/decoders.js`) | Fixed 48-byte records, sampling header scaled |
| NetFlow v9 | `2055/udp` (`NETFLOW_UDP_PORT`) | `decodeNetflowV9` + bounded `TemplateLruCache` (max 10,000 templates, 24 h TTL) | Uncached data records counted as `noTemplate` until template arrives |
| IPFIX (v10, RFC 7011) | `4739/udp` (`IPFIX_UDP_PORT`) | `decodeIpfix` + `TemplateLruCache` | Supports enterprise Information Elements (`0x8000` flag) |
| sFlow v5 | `6343/udp` (`SFLOW_UDP_PORT`) | `decodeSflowV5` | `FLOW_SAMPLE` (type 1) & `EXPANDED_FLOW_SAMPLE` (type 3), 802.1Q/QinQ VLAN + IPv4/IPv6 + TCP/UDP, scales bytes/packets by `sampling_rate` |
| Queue & Storage | BullMQ `ingest-flows` (`concurrency=4`, `500`-row chunks) → MySQL `TrafficFlows` | 7-day retention (`retention.flows_days=7`), idempotent via unique `dedup_hash` | Feeds **PG-3 Topology → Raw NetFlow Diagnostics** drawer (`TP-15`) |
| UDP Receive Buffer (`T-fix-18`) | Requests `4,194,304` bytes (`4 MiB`) on each UDP socket (`netflow`, `ipfix`, `sflow`) | Logs `udp_recv_buffer_shortfall` and exports `noc_udp_recv_buffer_bytes` & `noc_udp_recv_buffer_shortfall` | Alerts: `NocUdpRecvBufferShortfall`, `NocUdpIngestDropsHigh` |

### Mandatory Linux Host Kernel Tuning (`T-fix-18`)

Apply the same `net.core.rmem_max = 8388608` setting documented in [`08-integration-syslog.md`](08-integration-syslog.md):

```bash
sudo sysctl -w net.core.rmem_max=8388608
```

Verify in `collector` startup logs that `netflow`, `ipfix`, and `sflow` all report `shortfall: false` and `granted_bytes >= 4194304`.

### Exporter Sampling Guidance (`ADR-21`, `T-304`)

Based on empirical benchmarking (`1,000,000` NetFlow rows = `316.08 MiB`, **`331.4 B/row`** in `DOKUMEN INFORMASI/_evidence/p3-scale-benchmark.json`):

| Sustained Persisted Rate | 7-Day MySQL `TrafficFlows` Size | Recommendation |
|---|---|---|
| `100 flows/s` (e.g. `1:1000` sampled campus core) | `18.67 GiB` | Ideal for MySQL 8 (`TP-15` 1 h top-talkers `p95 = 15.82 ms`) |
| `500 flows/s` | `93.34 GiB` | Upper comfortable steady-state on MySQL 8 |
| `> 500 flows/s` sustained 24×7 or `> 20,000 flows/s` ingest | `> 93 GiB` (`931.55 GiB` @ `4,990 flows/s`) | Increase router sampling ratio (`1:1000`–`1:4096`) OR evaluate ClickHouse per `ADR-21` |

## How to connect / use

### Example Exporter Configurations

- **Cisco IOS-XE (Flexible NetFlow v9, 1:1000 sampling):**
  ```text
  flow exporter NOC-EXP
    destination <NOC_HOST_IP>
    transport udp 2055
    export-protocol netflow-v9
    template data timeout 60
  sampler NOC-1000
    mode random 1 out-of 1000
  ```
- **sFlow v5 (Arista EOS / Cumulus / Host `hsflowd`):**
  ```text
  sflow destination <NOC_HOST_IP> 6343
  sflow sample 1024
  sflow run
  ```

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

1. **Protocol Decoder & UDP Ingest Suite (`backend/tests/integration/flows.test.js`):** `2/2` passed (`BE_LINT=0`). Verified NetFlow v5, v9 (template + `noTemplate` drop before template), IPFIX with enterprise IE, sFlow v5 802.1Q + sampling scale, `dedup_hash` idempotency, unknown exporter rejection (`R-DATA-13`), `TP-15` diagnostics top-talkers, and `udpRecvBuffers.{netflow,ipfix,sflow}` startup logging.
2. **Sustained End-to-End Load (`DOKUMEN INFORMASI/_evidence/load-soak.json`):** `300,000` real UDP NetFlow v5 flows (`4,990 flows/s` over 60 s) processed end-to-end into MySQL `TrafficFlows` with `0` dropped (`p50=144 ms`, `p95=350 ms`).

## Common failures and fixes

- **NetFlow v9 / IPFIX shows `0` flows for the first minute:** exporters send template definitions periodically (commonly every 60 s). Configure `template data timeout 60` on the router; packets arriving before the template increment `noTemplate` safely without crashing.
- **All flows dropped on Docker Desktop:** same NAT source-IP masking limitation as Syslog (`R-INF-04`, `BLK-05`). Use a native Linux host for physical LAN exporters.
- **High disk growth in `TrafficFlows`:** verify exporter sampling ratio (`ADR-21`) and confirm the daily `maintenance` retention job (`retention.flows_days=7`) is running.
