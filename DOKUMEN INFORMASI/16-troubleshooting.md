# 16 — Troubleshooting Runbook

## Purpose

Maps recurring operational symptoms across Docker Compose, networking/UDP, ICMP, TLS certificates, MySQL migrations, Redis/MySQL outages, and FIDO2 MFA lockouts to verified root causes and exact recovery commands.

## Prerequisites

- Shell access to the Docker host running the NOC Compose stack.

## Exact values

| Diagnostic Target | Quick Inspection Command |
|---|---|
| Container health & restarts | `docker compose --profile demo ps` (or `--profile live`) |
| Structured JSON logs | `docker compose logs --tail=100 api worker collector` |
| Readiness & component errors | `curl -fsSk https://localhost/health/ready` |
| Linux UDP kernel buffer limit | `sysctl net.core.rmem_max` (required: `>= 8388608`) |
| Prometheus firing alerts | `curl -fsS http://127.0.0.1:9090/api/v1/alerts` |

## How to connect / use (Symptoms → Causes → Fixes)

### 1. Host Port Already in Use (`80`, `443`, `514`, `2055`, `3000`, `9090`)
- **Symptom:** `docker compose up` fails with `bind: address already in use`.
- **Cause:** Another local service (IIS, Apache, local rsyslogd, or another Grafana/Prometheus) occupies the port.
- **Fix:** Override host port mappings in `.env` (`WEB_HTTP_PORT`, `WEB_HTTPS_PORT`, `SYSLOG_HOST_PORT`, `PROMETHEUS_PORT`, `GRAFANA_PORT`, `LOKI_PORT`, `TEMPO_PORT`). Remember to update `CORS_ORIGINS` if `WEB_HTTPS_PORT` changes.

### 2. UDP Packet Drops or `NocUdpRecvBufferShortfall` Alert (`T-fix-18`)
- **Symptom:** `collector` logs `event: "udp_recv_buffer_shortfall"` at startup, `noc_udp_recv_buffer_shortfall == 1`, or Syslog/NetFlow drops packets during `2,000–5,000 msg/s` bursts.
- **Cause:** Linux default `net.core.rmem_max` (~`212,992` B) silently truncates `SO_RCVBUF` below the requested `4,194,304` B (`4 MiB`).
- **Fix:** Raise `net.core.rmem_max` on the Linux host and persist it:
  ```bash
  sudo sysctl -w net.core.rmem_max=8388608
  echo "net.core.rmem_max = 8388608" | sudo tee /etc/sysctl.d/99-noc-udp.conf
  sudo sysctl --system
  docker compose --profile live restart collector
  ```

### 3. Docker Desktop UDP Source-IP Masking / ICMP Latency (`R-INF-04`, `BLK-05`)
- **Symptom:** External LAN routers send Syslog or NetFlow to Windows/macOS Docker Desktop, yet `collector` drops every packet as `unknown_source`, or LAN ping fails/adds NAT jitter.
- **Cause:** Docker Desktop runs containers inside a NATted Linux VM that rewrites external UDP sender IPs to the bridge gateway IP.
- **Fix:** Expected environment limitation on Windows/macOS Docker Desktop (`R-INF-04`). Use `--profile test` (`snmpd-sim`) for local validation, and deploy LIVE mode on a native Linux host for physical LAN telemetry.

### 4. ICMP Permission Denied Inside `worker`
- **Symptom:** `worker` logs `ping: socket: Permission denied`.
- **Cause:** Missing unprivileged ICMP sysctl in container runtime.
- **Fix:** Ensure `sysctls: net.ipv4.ping_group_range: "0 2147483647"` is configured on `worker` (`docker-compose.yml`).

### 5. TLS Certificate Errors or `NocTlsCertExpirySoon` Alert (`T-210`)
- **Symptom:** `web` fails to boot (`cannot load certificate`) or Prometheus fires `NocTlsCertExpirySoon` (`< 14d`).
- **Cause:** Missing `infra/nginx/certs/server.{crt,key}` on a fresh clone or expiring certificate.
- **Fix:** For local dev run `bash scripts/gen-dev-cert.sh`. For production install renewed CA cert + key atomically and reload without downtime: `docker compose exec web nginx -t && docker compose exec web nginx -s reload`.

### 6. Migration Failures on Boot (`migrate` Exits Non-Zero)
- **Symptom:** `api` waits indefinitely because `migrate` exited with code `1`.
- **Cause:** Mismatched `DB_MIGRATE_PASSWORD` vs existing `mysql_data` volume, or MySQL still initializing.
- **Fix:** Inspect `docker compose logs migrate`. Verify `DB_MIGRATE_USER=noc_migrator` matches the MySQL account; run `docker compose run --rm migrate` once resolved.

### 7. Redis or MySQL Outage Recovery (`T-fix-8`, `R-TEST-10`)
- **Symptom:** `/health/ready` returns `503 DEGRADED` (Redis down) or `503 DOWN` (MySQL down); login/writes return `503`.
- **Cause:** Dependency container stopped or network unreachable.
- **Fix:** Restart the failed service (`docker compose start redis` or `mysql`). `api` and `worker` reconnect automatically via jittered backoff with zero manual restart needed and zero duplicate records; verify `/health/ready` returns `200 NOMINAL`.

### 8. Admin Locked Out by Lost FIDO2 Security Key (`T-fix-13`)
- **Symptom:** Admin lost their hardware security key while `security.mfa_enforced=true`.
- **Cause:** Enforced WebAuthn blocks password-only login for enrolled users.
- **Fix:** Either have another active admin call `DELETE /api/v1/users/<id>/mfa-credentials` in **PG-6 Settings → Users**, OR if it is the last enrolled admin, run the audited break-glass CLI from the host:
  ```bash
  docker compose --profile live exec api \
    npm run admin:reset-mfa -- --email "<admin-email>" --disable-enforcement --reason "<incident-id>"
  ```

### 9. Staging/Production Refuses Startup with Rate-Limit Error (`T-fix-17`)
- **Symptom:** `api` aborts at startup citing `DISABLE_RATE_LIMIT` or `RATE_LIMIT_*_MAX`.
- **Cause:** Production startup guard blocks disabling or lifting rate limits above safe caps (`<= 10,000/min` global/user, `<= 100` login) when `NODE_ENV`/`APP_ENV` is `staging` or `production`.
- **Fix:** Remove any rate-limit bypass flags and restore production rate-limit defaults in `.env.production`.

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:
- Verified Redis-down fail-closed (`login=503`, `poll-now=503`, `GET /devices=200`, auto-recovery `200 NOMINAL`), MySQL-down recovery (`503 DOWN -> 200 NOMINAL`), `admin:reset-mfa` CLI recovery (`webauthn.test.js` `4/4`), `T-fix-17` staging/prod guard (`env.test.js` `13/13`), and `T-fix-18` `NocUdpRecvBufferShortfall` Prometheus rule (`promtool` `15 rules found`).

## Common failures and fixes

- If an issue persists after checking logs and `/health/ready`, capture `docker compose ps`, `docker compose logs --tail=200`, and `/health/ready` JSON output before taking corrective action.
