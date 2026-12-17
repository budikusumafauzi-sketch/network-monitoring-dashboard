# 08 — Syslog Ingestion (UDP/TCP RFC 5424 & RFC 3164)

## Purpose

Documents passive Syslog ingestion in the LIVE `collector` container, UDP/TCP ports, RFC 5424/3164 parsing and deduplication rules (`ADR-18`), Linux kernel `net.core.rmem_max` tuning (`T-fix-18`), Prometheus UDP buffer/drop alerts, device exporter examples, and verification procedures.

## Prerequisites

- Stack running in LIVE mode (`DATA_MODE=live`, which starts the `collector` container).
- Sending device IP registered in `Devices` (`R-DATA-13`: packets from unknown source IPs are dropped and counted to prevent log flooding).
- **Linux host kernel tuning required for high-rate bursts:** `net.core.rmem_max >= 8388608` (see below).

## Exact values

| Item | Value | Notes |
|---|---|---|
| Host Port → Container Port | `514/udp -> 5514/udp` (`SYSLOG_HOST_PORT=514`, `SYSLOG_UDP_PORT=5514`) | Unprivileged `collector` binds `5514/udp` internally (`R-SEC-23`) |
| Optional TCP Syslog | `SYSLOG_TCP_PORT` (disabled by default; newline-framed) | Set env var to enable |
| Formats Supported | RFC 5424 (with multi-element `STRUCTURED-DATA` & UTF-8 BOM stripping) and RFC 3164 | Malformed packets counted as `parseErrors` |
| Persistence Policy (`ADR-18`) | Severity `0–6` persisted (`logs.min_persist_severity=6`); debug `7` dropped from DB (counted in ingest rate) | Identical `(device, normalized message)` within 60 s collapsed via unique `dedup_hash` (`occurrence_count += N`) |
| Batch & Queue Settings (`T-fix-16`) | `SYSLOG_BATCH_SIZE=1000`, `SYSLOG_FLUSH_MS=500`, `SYSLOG_MAX_QUEUE=50000`, `ingest-events` `concurrency=2`, `timeoutMs=10000` | Single `READ COMMITTED` transaction per batch; preserves MySQL ACID (`flush=1`, `sync_binlog=1`); micro-batch draining suppressed |
| Requested UDP Receive Buffer | `4,194,304` bytes (`4 MiB` `SO_RCVBUF`) | Actual kernel-granted size logged at startup (`T-fix-18`) |
| Prometheus Metrics (`collector:9103/metrics`) | `noc_udp_recv_buffer_bytes{source="syslog",kind="requested"|"granted"}`, `noc_udp_recv_buffer_shortfall{source="syslog"}`, `noc_ingest_messages_total{source="syslog",outcome="ok"|"dropped"}` | Alerts: `NocUdpRecvBufferShortfall` (`5m`), `NocUdpIngestDropsHigh` (`2m`) |

### Mandatory Linux Host Tuning (`net.core.rmem_max`, `T-fix-18`)

By default, Linux caps `SO_RCVBUF` at `net.core.rmem_max` (often `212,992` bytes / ~208 KiB), which silently truncates the collector's 4 MiB request and causes kernel UDP packet drops under `2,000–5,000 msg/s` bursts. At startup, `collector` calls `sock.getRecvBufferSize()` and:
- Logs `event: "udp_recv_buffer_shortfall"` at `warn` level if `grantedBytes < 4,194,304`,
- Sets `noc_udp_recv_buffer_shortfall{source="syslog"} = 1`, firing the **`NocUdpRecvBufferShortfall`** Prometheus alert.

On every Linux deployment host, raise the kernel ceiling permanently before starting `collector`:

```bash
# Apply immediately
sudo sysctl -w net.core.rmem_max=8388608
sudo sysctl -w net.core.rmem_default=4194304

# Persist across reboots
cat <<'EOF' | sudo tee /etc/sysctl.d/99-noc-udp.conf
net.core.rmem_max = 8388608
net.core.rmem_default = 4194304
EOF
sudo sysctl --system

# Verify
sysctl net.core.rmem_max net.core.rmem_default
```

*(Note: Linux doubles the requested value internally for bookkeeping, so `rmem_max = 8388608` safely guarantees a full `4,194,304`-byte receive buffer.)*

## How to connect / use

### Device-side configuration examples

- **Cisco IOS / IOS-XE:**
  ```text
  logging host <NOC_HOST_IP> transport udp port 514
  logging trap informational
  logging origin-id hostname
  ```
- **Linux `rsyslog` (`/etc/rsyslog.d/50-noc.conf`):**
  ```text
  *.* action(type="omfwd" target="<NOC_HOST_IP>" port="514" protocol="udp" template="RSYSLOG_SyslogProtocol23Format")
  ```
- **MikroTik RouterOS:**
  ```text
  /system logging action add name=noc target=remote remote=<NOC_HOST_IP> remote-port=514 bsd-syslog=yes
  /system logging add topics=info,warning,error,critical action=noc
  ```

### Send a test RFC 5424 packet (from an authorized/registered host IP)

```bash
# Using Linux logger or netcat (replace <NOC_HOST_IP> and ensure sender IP exists in Devices)
printf '<134>1 %s test-router bgpd 100 - - BGP neighbor 10.0.0.2 Up\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  | nc -u -w1 <NOC_HOST_IP> 514
```

## Manual verification

Executed on `2026-12-17` against commit `143cde3` (integration + load soak evidence):

1. **Unit & Integration (`backend/tests/integration/syslog.test.js` + `observability.test.js`):** `3/3` syslog tests + `3/3` observability tests passed (`BE_LINT=0`, `promtool check rules /etc/prometheus/rules.yml -> SUCCESS: 15 rules found`). Confirmed RFC 5424 multi-SD/BOM parsing, RFC 3164 parsing, unknown-source drop (`R-DATA-13`), 60 s collapse (`occurrence_count=3`), debug-7 filter, `udpRecvBuffer` startup log (`requestedBytes=4194304`, `grantedBytes=4194304`), and Prometheus `noc_udp_recv_buffer_shortfall` gauge.
2. **Sustained High-Rate Soak (`DOKUMEN INFORMASI/_evidence/load-soak.json`, `T-fix-16`):** 10-minute (`600.08 s`) sustained `2,000 msg/s` end-to-end (`1,200,000` sent -> `1,200,000` processed, `0` dropped, **`p50=545 ms`, `p95=787 ms <= 2,000 ms`, `p99=5,513 ms`**, `Innodb_log_waits=0`) + 15-second `5,000 msg/s` burst (`75,000/75,000`, `0` dropped, **`p50=253 ms`, `p95=304 ms`, `p99=385 ms`**) verified with full MySQL 8 ACID durability (`innodb_flush_log_at_trx_commit=1`, `sync_binlog=1`, `512M` buffer pool & redo log).

## Common failures and fixes

- **Syslog packets sent but nothing appears in PG-4 Live Logs:**
  1. Check `Devices` — sender IP **must** match a registered device's `ip_address` (`R-DATA-13`).
  2. On Docker Desktop (Windows/macOS), Docker's UDP NAT may rewrite LAN sender IPs to the bridge gateway IP (`R-INF-04`, `BLK-05`). Deploy LIVE on a native Linux host for real LAN source-IP preservation.
  3. Confirm message severity is `<= 6` (severity `7` debug is filtered by `logs.min_persist_severity=6`).
- **`NocUdpRecvBufferShortfall` alert firing:** apply `sysctl -w net.core.rmem_max=8388608` on the Linux host and restart `collector`.
- **`NocUdpIngestDropsHigh` alert firing:** inspect `collector` logs for `unknown_source`, `rate_limit` (default `SYSLOG_MAX_PER_SOURCE_PER_SEC=5000`), or `overload` (`SYSLOG_MAX_QUEUE=50000`).
