# 06 — ICMP Reachability & Latency Integration

## Purpose

Documents how the LIVE `worker` executes bounded ICMP reachability and latency probes (`iputils` `ping`), container non-root `ping_group_range` configuration, alert-transition hysteresis, Docker Desktop limitations, and verification commands.

## Prerequisites

- Stack running in LIVE mode (`DATA_MODE=live`; real ICMP probing is strictly disabled in DEMO mode per `R-DATA-04`).
- Target devices registered with `is_monitored=1`, `icmp_enabled=1`, and recorded authorization (`R-SEC-18`).
- For physical LAN targets (`BLK-05`): Linux host with direct LAN routing (`network_mode: host` or routed Docker subnet).

## Exact values

| Item | Value | Notes |
|---|---|---|
| Binary | `iputils` `ping` inside `noc-backend:local` (`worker`) | Executed via `child_process.execFile` (zero shell interpolation, strict IPv4/IPv6 validation) |
| Container Sysctl | `net.ipv4.ping_group_range: "0 2147483647"` | Allows unprivileged `node` UID 1000 to open ICMP DGRAM sockets without `CAP_NET_RAW` (`R-SEC-23`) |
| Queue & Concurrency | BullMQ `icmp-probe`, `concurrency=20`, `attempts=1`, `timeoutMs=10000` | Per-bucket `jobId` deduplication + short Redis overlap lock (`ADR-23`) |
| Default Schedule | `polling.icmp_interval_sec = 30` (configurable in PG-6 Settings), `3` probes/check, `ICMP_TIMEOUT_MS=2000` | Writes raw rows to `MonitoringChecks` + updates `DeviceStates` |
| Hysteresis (`R-DATA-08`) | `3` consecutive failed checks before `down` + `CRITICAL` alert; `2` consecutive successes to recover & auto-resolve | Prevents transient single-packet flapping |

## How to connect / use

1. Add an authorized subnet or device in **PG-2 Devices** (`Add Device`) or **PG-6 Settings → Monitored Subnets** with an explicit authorization statement (`R-SEC-18`).
2. Ensure `icmp_enabled` is enabled on the device (default `true`).
3. To trigger an immediate probe without waiting for the next 30 s tick, click **Poll Now** in the device drawer or call `POST /api/v1/monitoring/poll-now` with `{ "device_id": <id> }`.
4. Inspect status/RTT on **PG-2 Devices**, **PG-1 Overview**, or `MonitoringChecks`.

### Docker Desktop Limitation (`R-INF-04`, `BLK-05`)

On Windows/macOS Docker Desktop, containers run inside a Linux VM behind NAT. Loopback and Docker-bridge targets (`127.0.0.1`, `snmpd-sim`, internal services) work identically to native Linux, whereas raw ICMP latency to external LAN hosts can reflect VM NAT overhead or drop replies depending on host firewall rules. Validate physical LAN hardware from a native Linux host.

## Manual verification

Executed on `2026-12-17` against commit `143cde3` inside running `worker` container and integration suite (`backend/tests/integration/icmp.test.js`):

```bash
# 1. Verify non-root ICMP ping works inside worker container (zero CAP_NET_RAW)
docker compose --profile demo exec worker ping -n -c 3 -W 2 127.0.0.1

# 2. Verify ICMP probe, hysteresis, alert trigger, and recovery integration tests
cd backend && npx vitest run tests/integration/icmp.test.js
```

Observed output:

```text
PING 127.0.0.1 (127.0.0.1) 56(84) bytes of data.
64 bytes from 127.0.0.1: icmp_seq=1 ttl=64 time=0.045 ms
64 bytes from 127.0.0.1: icmp_seq=2 ttl=64 time=0.041 ms
64 bytes from 127.0.0.1: icmp_seq=3 ttl=64 time=0.043 ms
--- 127.0.0.1 ping statistics ---
3 packets transmitted, 3 received, 0% packet loss
```

(Physical LAN router/switch ping comparison within `±1 ms` is tracked under `BLK-05` — see [`17-external-blockers.md`](17-external-blockers.md).)

## Common failures and fixes

- **`ping: socket: Permission denied`:** verify `sysctls: net.ipv4.ping_group_range: "0 2147483647"` is present on `worker` in `docker-compose.yml` (or Kubernetes `securityContext.sysctls`, `ADR-19`).
- **Device stuck in `unknown`:** confirm `DATA_MODE=live`, `worker` is running (`GET /health/ready`), and `Devices.is_monitored = 1`.
- **Single dropped ping did not raise an alert:** expected behavior (`R-DATA-08`); 3 consecutive failed ICMP cycles are required to transition to `down` and open a `CRITICAL` incident.
