# 17 — External Blockers Register (`BLOCKED-EXTERNAL`)

## Purpose

Mirrors `docs/TODO.md §5` and lists every external dependency outside this local repository environment (`R-GOV-03`), distinguishing **open owner actions** from **resolved blockers**, along with exact commands to verify resolution once the owner supplies each external resource.

## Prerequisites

- Owner-owned infrastructure/credentials (domain & CA certificate, SMTP/Slack/PagerDuty accounts, authorized physical LAN router/switch on Linux, and remote SSH staging/production server).

## Exact values

### Open External Blockers

| ID | Task | Missing External Dependency | Current Honest Behavior |
|---|---|---|---|
| **BLK-01** | `T-020`, `T-210` | Production domain name & CA-signed TLS certificate (`server.crt`, `server.key`) | Self-signed SAN dev cert serves `https://localhost`; `noc_tls_cert_expiry_seconds` monitors mounted cert live |
| **BLK-04** | `T-103` | Production SMTP credentials, Slack webhook URL, and PagerDuty Events v2 routing key | Email/Slack/PagerDuty channels show honest `Not Configured` in LIVE until configured; end-to-end delivery & HMAC-SHA256 verified against local mock SMTP/HTTP receivers |
| **BLK-05** | `T-119` | Authorized physical LAN router/switch (SNMPv3 `authPriv`, Syslog, NetFlow/IPFIX/sFlow, LLDP/CDP) + native Linux host (`network_mode: host`, `R-INF-04`) | All 5 protocols proven end-to-end against Docker `snmpd-sim` + local UDP generators (**simulator-only**); unprobed LIVE hardware shows honest `Not Configured`/`Unsupported` states; **zero claim of physical-device validation** |
| **BLK-06** | `T-207` | Remote `staging` / `production` Linux SSH host & GitHub Environment secrets (`DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_PATH`) | `.github/workflows/deploy.yml` 100% SHA-pinned, `actionlint` 0 errors, and tag rollout/rollback drill proven locally on Compose |

### Resolved Blockers (For Audit Trail)

| ID | Task | Resolution Summary | Evidence |
|---|---|---|---|
| **BLK-02** | `T-021`, `T-fix-20` | **RESOLVED (`2026-12-17`):** Fixed CI ephemeral cert, CI Redis `maxmemory=0`, and `gitleaks` `fetch-depth: 0` + synthetic test allowlist; pushed `143cde3` to `origin/master` and verified live GitHub Actions `CI` run **`49991989898`** concluded **`success`** across all 4 jobs | `DOKUMEN INFORMASI/_evidence/github-actions-ci.json` |
| **BLK-03** | `T-019`, `T-fix-2` | **RESOLVED (`2026-12-08`):** Switched visual QA from owner Chrome remote debugging to `playwright@1.65.2` bundled Chromium (`T-118` / `T-fix-9` `6/6` pages passing) | `DOKUMEN INFORMASI/_evidence/visual/report.json` |

## How to connect / use (Exact Owner Actions & Confirmation Commands)

### Resolve `BLK-01` (Production TLS Certificate)
1. Provision a CA / Let's Encrypt certificate for your domain and copy fullchain to `infra/nginx/certs/server.crt` (`0644`) and private key to `infra/nginx/certs/server.key` (`0600`).
2. Update `CORS_ORIGINS=https://<your-domain>` in `.env.production` and reload `web`.
3. **Confirm:**
   ```bash
   curl -fsS https://<your-domain>/health/ready
   openssl s_client -connect <your-domain>:443 -servername <your-domain> </dev/null 2>/dev/null | openssl x509 -noout -subject -dates
   ```

### Resolve `BLK-04` (Production Notification Credentials)
1. Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, and `WEBHOOK_ALLOWED_HOSTS` in `.env.production` and restart `api` + `worker`.
2. Add Slack / PagerDuty / Webhook channels in **PG-6 Settings → Notification Channels**.
3. **Confirm:** click **Send Test** (or `POST /api/v1/channels/<id>/test`) and verify delivery in your inbox/Slack/PagerDuty and `AlertEvents`.

### Resolve `BLK-05` (Physical LAN Device Validation on Linux — `SKILL P-26`)
1. Deploy LIVE on a native Linux host with `sysctl -w net.core.rmem_max=8388608` (`08-integration-syslog.md`) and direct LAN routing to an authorized switch/router.
2. Add the authorized CIDR (`R-SEC-18`) and SNMPv3 `authPriv` profile in **PG-6 Settings**.
3. **Confirm (all 6 hardware checks):**
   ```bash
   # (1) ICMP RTT parity (within +-1 ms of UI PG-2)
   ping -c 3 <DEVICE_IP>
   # (2) SNMPv3 walk parity (sysName/ifHCInOctets/LLDP)
   snmpwalk -v3 -l authPriv -u <USER> -a SHA-256 -A '<AUTH>' -x AES -X '<PRIV>' <DEVICE_IP> 1.3.6.1.2.1.1
   # (3) Syslog ingest <= 5s -> trigger a config/link log on device -> check PG-4 Live Logs
   # (4) Flow ingest -> generate traffic (iperf3) -> verify PG-3 Raw NetFlow Diagnostics drawer
   # (5) LLDP/CDP topology -> confirm discovered link on PG-3 Topology
   # (6) Down/recovery alert drill -> unplug or shut test port -> verify CRITICAL alert on PG-5 & auto-resolve on restore
   ```

### Resolve `BLK-06` (Remote Staging / Production CD Target)
1. In GitHub Repository → **Settings → Environments**, create `staging` and `production` environments with secrets `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, and `DEPLOY_PATH`.
2. Prepare Docker Compose and `.env.staging` / `.env.production` on the target Linux host.
3. **Confirm:** push a release tag (`git tag v1.0.0 && git push origin v1.0.0`) or dispatch `.github/workflows/deploy.yml` (`action=deploy` / `action=rollback`) and confirm green workflow + `https://<host>/health/ready` returns `200 NOMINAL`.

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:
- Confirmed `BLK-02` resolved via live public GitHub REST API: `https://api.github.com/repos/budikusumafauzi-sketch/network-monitoring-dashboard/actions/runs/49991989898` → `status: "completed"`, `conclusion: "success"` (`4/4` jobs green).
- Confirmed `BLK-01`, `BLK-04`, `BLK-05`, `BLK-06` have local equivalents validated (`gen-dev-cert.sh` + `T-210`, mock SMTP/webhook + HMAC, `snmpd-sim` + 5-protocol suite + `T-903` LIVE walkthrough, local Compose tag rollout/rollback + `actionlint=0`).

## Common failures and fixes

- **Attempting `BLK-05` physical LAN tests from Windows Docker Desktop:** UDP source IPs are NAT-rewritten by the VM (`R-INF-04`); always run `BLK-05` physical hardware verification from a native Linux host.
