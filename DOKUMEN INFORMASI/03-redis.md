# 03 — Redis 7 Operations & Key Namespace

## Purpose

Documents Redis 7 connectivity, strict LIVE/DEMO database index separation, BullMQ `noeviction` memory policy, key-naming patterns (`ARCHITECTURE §6.1`), and operational inspection commands.

## Prerequisites

- Running Docker Compose stack (`network-monitoring-dashboard-redis-1` healthy).

## Exact values

| Item | Value | Notes |
|---|---|---|
| Image | `redis:7-alpine` | Non-root capabilities dropped (`cap_drop: [ALL]` + minimal file caps) |
| Internal Host & Port | `redis:6379` on Docker `backend` network | **Not published to host** (`R-INF-03`) |
| LIVE DB Index | `0` (`REDIS_DB_LIVE=0`) | Isolated from DEMO |
| DEMO DB Index | `1` (`REDIS_DB_DEMO=1`) | Isolated from LIVE |
| Persistence | AOF enabled (`--appendonly yes --appendfsync everysec`) | Stored on `redis_data` volume |
| Memory Cap & Eviction Policy | `--maxmemory 256mb --maxmemory-policy noeviction` | `noeviction` is required by BullMQ (`Decision Log 2026-12-08`); all cache keys carry short TTLs (3–30 s) |

### Key Patterns (`mode` = `live` or `demo`)

| Pattern | Purpose | TTL |
|---|---|---|
| `<mode>:cache:overview:<range>` | Stampede-safe cached Overview payload | 3 s (`cached()` + single-flight lock) |
| `<mode>:cache:topology` | Cached Topology graph snapshot | 10 s |
| `<mode>:cache:settings` | Cached `SystemSettings` bundle (invalidated on `config.revision`) | 30 s |
| `<mode>:state:device:<id>` | Fast current-status snapshot & poll overlap lock (`ADR-23`) | Bounded per interval |
| `<mode>:rl:<limiter>:<key>` | `express-rate-limit` Redis counters (`global`, `authUser`, `login`, `refresh`, `write`, `sensitive`) | Window duration (1–15 min) |
| `<mode>:lockout:<email>` | Login brute-force counter & 15-minute lockout key (`R-SEC-06`) | 15 min |
| `<mode>:sess:rev:<sid>` | Revoked JWT session IDs (cross-checked against MySQL when Redis is down, `T-fix-8`) | Access token TTL (15 min) |
| `<mode>:mfa:chal:<token>` | Single-use WebAuthn registration/authentication challenge (`T-208`) | 300 s (`GETDEL`) |
| `<mode>:idem:<key>` | HTTP `Idempotency-Key` response cache (`R-API-03`) | 24 h |
| `<mode>:bull:<queue>:*` | BullMQ queues (`icmp-probe`, `snmp-poll`, `discovery`, `ingest-events`, `ingest-flows`, `alert-eval`, `notify`, `aggregate`, `maintenance`, `demo-replay`) | Bounded (`removeOnComplete: 1000`, `removeOnFail: 5000`) |
| `<mode>:events:*` | Redis Pub/Sub channels (`config.revision`, Socket.IO worker broadcasts) | Pub/Sub (no storage) |

## How to connect / use

```bash
# Ping Redis and inspect DB sizes (DB 0 = LIVE, DB 1 = DEMO)
docker compose --profile demo exec redis redis-cli PING
docker compose --profile demo exec redis redis-cli -n 0 DBSIZE
docker compose --profile demo exec redis redis-cli -n 1 DBSIZE

# Inspect memory usage and policy
docker compose --profile demo exec redis redis-cli INFO memory

# Sample DEMO keys safely (use SCAN, never KEYS * in production)
docker compose --profile demo exec redis redis-cli -n 1 --scan --count 25 | head -n 25
```

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

```bash
docker exec network-monitoring-dashboard-redis-1 redis-cli -n 0 DBSIZE
docker exec network-monitoring-dashboard-redis-1 redis-cli -n 1 DBSIZE
docker exec network-monitoring-dashboard-redis-1 redis-cli INFO memory | grep -E "used_memory_human|maxmemory_human|maxmemory_policy"
```

Observed output:

```text
0
277
used_memory_human:31.78M
maxmemory_human:256.00M
maxmemory_policy:noeviction
```

(DB `0` has `0` keys while running in DEMO mode, proving strict LIVE/DEMO Redis isolation.)

## Common failures and fixes

- **`OOM command not allowed when used memory > 'maxmemory'`:** check BullMQ failed/waiting job counts via Prometheus (`NocQueueBacklogHigh`) or `redis-cli -n <db> --scan --pattern "*:bull:*"` and raise `--maxmemory` if sustained queue volume exceeds 256 MB.
- **Redis stops or becomes unreachable (`T-fix-8`):** `/health/ready` transitions to `503 DEGRADED` within 2 s; `login`, `refresh`, lockout checks, MFA challenges, and all write endpoints (`POST`/`PUT`/`PATCH`/`DELETE`) **fail closed with `503`**; safe read-only `GET` endpoints continue serving historical MySQL data with Pino warning `rate_limit_redis_degraded` and Prometheus metric `noc_rate_limit_redis_degraded_total` while session revocation falls back to MySQL `RefreshTokens`.
- **Host port `6379` conflict during local non-Docker tests:** Compose Redis is internal-only (`redis:6379`). For host-side tests, bind your local test Redis to an unused loopback port (e.g. `REDIS_URL=redis://127.0.0.1:6380` in git-ignored `.env`).
