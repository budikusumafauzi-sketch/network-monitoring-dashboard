# 14 — DEMO Mode vs LIVE Mode Isolation

## Purpose

Explains the physical deployment-level isolation between DEMO MODE and LIVE MODE (`ADR-02`, `R-DATA-01..04`), startup fail-fast guards, how to start each mode cleanly, and how to confirm which mode is currently active.

## Prerequisites

- Docker Compose v2 and generated secrets file (`.env` for DEMO, `.env.production` for LIVE).

## Exact values

| Dimension | DEMO MODE (`DATA_MODE=demo`) | LIVE MODE (`DATA_MODE=live`) |
|---|---|---|
| MySQL Database | `noc_demo` (`DB_NAME_DEMO`) | `noc_live` (`DB_NAME`) |
| Redis DB Index & Key Prefix | DB `1` · prefix `demo:` | DB `0` · prefix `live:` |
| Compose Profile | `--profile demo` | `-f docker-compose.yml -f docker-compose.prod.yml --profile live` |
| Data Source | Deterministic PRNG seeder (`seeders/demo.js`: `58` devices, `74` links, `630` events, `29` open alerts) + deterministic `demo-replay` ticker | Real ICMP, SNMPv3, Syslog, NetFlow/IPFIX/sFlow, LLDP/CDP only; **ZERO dummy data** |
| Real Collectors (`collector` service, ICMP/SNMP/discovery) | **Disabled** (`collectors.status: "disabled_in_demo"`) | **Enabled** (active `collector` container + LIVE BullMQ pollers) |
| Seeded Users | 4 `@noc.demo` accounts (password `DemoNoc!2026#Pass`, **demo-only**) | **None** — bootstrap first real admin via `npm run admin:create` |
| UI Visual Indicator (`SH-9`) | Amber **`DEMO MODE`** banner & topbar pill (`R-DATA-01`) | Clean production header (no DEMO badge) |
| Empty-State Honesty | Pre-populated for design/UAT demo | Empty DB shows honest `No Data` / `Not Configured` / `Unsupported` states (`R-DATA-07`, `R-BAN-19`) |

### Enforced Startup Guards (`backend/src/services/modeGuard.js`)

1. **LIVE startup aborts immediately** if `noc_live` contains any `@noc.demo` user or any `data_source='seed'` telemetry row.
2. **DEMO seeder (`npm run db:seed:demo`) aborts (`exit 1`)** if `DATA_MODE=live`.
3. **LIVE startup aborts** if `DB_NAME === DB_NAME_DEMO` or `REDIS_DB_LIVE === REDIS_DB_DEMO`.
4. **No runtime mode toggle exists** in the UI or API (`ADR-02`). Switching modes requires stopping one profile and starting the other.

## How to connect / use

### Start DEMO MODE

```bash
# From repository root (after scripts/gen-secrets.sh and scripts/gen-dev-cert.sh)
docker compose --profile demo up -d --build
# Optional deterministic frozen state for screenshots/visual QA:
# Set DEMO_FREEZE=true in .env before running up -d
```

### Switch cleanly from DEMO MODE to LIVE MODE

```bash
# 1. Stop DEMO containers (volumes stay separate and intact)
docker compose --profile demo down

# 2. Prepare .env.production with DATA_MODE=live, APP_ENV=production, real CORS_ORIGINS, and CA cert (BLK-01)
bash scripts/gen-secrets.sh .env.production

# 3. Start LIVE stack (creates empty noc_live schema + default settings only)
docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.prod.yml --profile live up -d --build

# 4. Bootstrap first LIVE admin (one-time)
docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.prod.yml --profile live exec \
  -e BOOTSTRAP_ADMIN_EMAIL="admin@your-domain.example" \
  -e BOOTSTRAP_ADMIN_PASSWORD="<strong-password>" \
  api npm run admin:create
```

### Verify active mode

```bash
curl -fsSk https://localhost/api/meta
curl -fsSk https://localhost/health/ready
```

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

```bash
# 1. Confirm active DEMO metadata & disabled real collectors
curl -fsSk https://localhost/api/meta
# -> {"data_mode":"demo","version":"1.0.0","revision":23,"server_time":"2026-12-17T06:35:36.531Z"}

# 2. Confirm DEMO seeder refuses DATA_MODE=live
DATA_MODE=live npm --prefix backend run db:seed:demo
# -> Refused with exit code 1 (verified on GitHub Actions CI run 49991989898 & seeder.test.js)

# 3. Confirm noc_live has 0 seed events and 0 @noc.demo users while DEMO runs
# -> live_seed_events=0, live_demo_users=0, Redis DB 0 DBSIZE=0, Redis DB 1 DBSIZE=277
```

## Common failures and fixes

- **`api` exits on LIVE boot with `LIVE_CONTAMINATION_DETECTED`:** someone imported a DEMO dump into `noc_live`. Point `DB_NAME` at a clean LIVE database and re-run migrations + `db:seed:init`.
- **UI shows `DEMO MODE` when you intended LIVE:** check `GET /api/meta` (`data_mode`); verify `.env.production` sets `DATA_MODE=live` and you started Compose with `--env-file .env.production --profile live`.
- **DEMO changes disappear after switching to LIVE:** expected — DEMO (`noc_demo` / Redis DB 1) and LIVE (`noc_live` / Redis DB 0) are physically isolated databases.
