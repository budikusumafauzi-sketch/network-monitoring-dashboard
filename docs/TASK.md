# TASK — Numbered Work Backlog (Executable Specification)

| Item | Value |
|---|---|
| Version | 1.1 (2 Dec 2026) |
| How to use | Work top to bottom, respecting `deps` and gates (WORKFLOW §6). One task at a time. Tick `[x]` only with evidence in the report (AGENTS §7). Never ask the owner (AGENTS §0). Work continues without stops **inside** a phase; at each GATE line stop at the review checkpoint (WORKFLOW §6a, R-GOV-14). |
| Status tags | `[ ]` todo · `[x]` done · `BLOCKED-EXTERNAL: <item>` · `BLOCKED-TECHNICAL: <finding>` (add inline next to the task title) |
| Size | S ≤ 0.5 day · M ≈ 1 day · L ≈ 2–3 days (guide only) |
| Notation | `Refs` = documents/rules to read first (rules live at `.agents/rules/RULES.md`, moved from root in T-001) · `AC` = acceptance criteria (all must hold) · `Verify` = how evidence is produced |

Dependency spine: **T-001 → T-002 → T-003 → T-004 → (T-005, T-006) → T-007 → T-008 → T-009 → T-010 → T-011 → T-012 → T-013 → T-014 → T-015 → T-016 → T-017 → T-018 → T-019 → T-020 → T-021 → T-022 → G0 → P1 …**

---

# PHASE P0 — FOUNDATION (gate G0)

- [x] **T-001 Baseline and safety net** · S — *Evidence (2026-12-08): tag `pre-rebuild` & branch `backup/pre-rebuild` at `d7f3f45`; 10 project docs verified; `RULES.md` moved to `.agents/rules/RULES.md` per WORKFLOW §3; `step0` + branch/Node decisions logged in `TODO.md`.*
  Refs: AGENTS §10, WORKFLOW §2–§4, R-GOV-11.
  Do: tag `pre-rebuild`, branch `backup/pre-rebuild`; place the ten documents at the ARCHITECTURE §12 paths; add the Decision Log table to `TODO.md`; run Step 0 (WORKFLOW §3).
  AC: tag/branch exist; documents in place; `step0` line in Decision Log.
  Verify: `git tag`, `git branch`, `ls`.

- [x] **T-002 Repository hygiene and secret rotation** · M · deps T-001 — *Evidence (2026-12-08): `.gitignore` added; 14,943 tracked `node_modules` files untracked; deleted `backend/.env`, `backend/structure.txt`, `frontend/src_backup/`, `frontend/{App,main}.{jsx}`, `frontend/{App,index}.css`, `frontend/src/main.js`; `git ls-files` matches for `node_modules/` and `.env` = 0; `.git` size 26.17 MB (no rewrite per OQ-19); `npm ci` ok in both packages + `vite build` ok (1.24s); secret rotation logged.*
  Refs: D-01, D-02, D-15, D-20, R-SEC-07/28, R-CODE-13.
  Do: add `.gitignore` (`node_modules`, `.env`, `dist`, `coverage`, `backups`, `DOKUMEN INFORMASI/_local`); `git rm -r --cached` backend/frontend `node_modules`; remove tracked `backend/.env`, `backend/structure.txt`, `frontend/src_backup/`, root-level duplicate frontend files (`App.jsx`, `main.jsx`, `App.css`, `index.css`, `src/main.js`) **after grepping that nothing imports them**; treat every previously committed secret as leaked: generate new values (never reuse `supersecret`); no history rewrite (OQ-19).
  AC: `git ls-files` has no `node_modules`/`.env`; `npm ci` works in both packages from a clean checkout; dev/build still start; log entry on rotation.
  Verify: `git ls-files | grep -E '(^|/)node_modules/|(^|/)\.env$'` empty; `du -sh .git` noted.

- [x] **T-003 Node baseline and tooling** · M · deps T-002 — *Evidence (2026-12-08): `.nvmrc` (`22`), `engines.node >=22.15.0`, moved `nodemon`/`sequelize-cli`/`pino-pretty` to `devDependencies`, added ESLint 8 + Prettier + Vitest 2.1.9 + smoke tests + full npm scripts, updated `AGENTS.md` §11. `BE_LINT=0 BE_TEST=0 FE_LINT=0 FE_TEST=0 FE_BUILD=0`.*
  Refs: ADR-11, R-CODE-10/13, AGENTS §11.
  Do: `.nvmrc` 22; `engines` fields; move `nodemon`/`sequelize-cli` to devDependencies; regenerate lockfiles; ESLint + Prettier configs; Vitest with a smoke test in both packages; npm scripts (`lint`, `test`, `db:migrate`, `db:migrate:undo`, `db:migrate:undo:all`, `db:seed:demo`, `admin:create`); update the AGENTS §11 table to real commands.
  AC: `npm run lint && npm test` pass in both packages; scripts documented.
  Verify: command output.

- [x] **T-004 Configuration and secrets generation** · M · deps T-003 — *Evidence (2026-12-08): `backend/src/config/env.js` (Zod 4.6.7 fail-fast + weak-secret/root/CORS guards), `backend/src/utils/crypto.js` (AES-256-GCM keyring), root `.env.example`, `scripts/gen-secrets.sh` (tested via Git Bash, output git-ignored, zero secrets printed), removed legacy `.env.example` files. `npm test` 13/13 passed, `npm run lint` clean, bad env `node server.js` exit 1.*
  Refs: R-INF-11, R-SEC-07, ARCH §10 env groups, D-02.
  Do: `config/env.js` (Zod, fail fast, mode-aware DB names); root `.env.example` listing every variable (required vs optional); production guard rejecting weak/short `JWT_SECRET`; `scripts/gen-secrets.sh` (writes `.env` and `DOKUMEN INFORMASI/_local/secrets.generated.md`, git-ignored); remove hardcoded ports.
  AC: invalid/missing env → process exits with a clear list; tests cover guard; `.env.example` contains no real secret.
  Verify: unit tests + run server with a bad env.

- [x] **T-005 Logging** · S · deps T-004 — *Evidence (2026-12-08): `backend/src/utils/logger.js` emits Pino JSON (`time,level,msg,mode,service,trace_id,req_id`), pretty only in TTY `development`, redacts auth/password/token/`*_enc`/webhook/key, wired `pino-http@9.0.0` with `X-Request-Id`, removed `console.*` and enabled ESLint `no-console: error`. `npm test` 17/17 passed, `npm run lint` clean.*
  Refs: D-09, R-OBS-01, R-CODE-14.
  Do: Pino JSON to stdout, pretty only when `NODE_ENV=development`; redaction paths (`authorization`, `password`, `token`, `*_enc`, `key`); `pino-http` with `X-Request-Id`; replace all `console.log`.
  AC: no `console.log` in `src`; test proves redaction; fields `time, level, msg, req_id, mode, service` present.
  Verify: run a request; grep logs for a test token → none.

- [x] **T-006 Database layer** · M · deps T-004 — *Evidence (2026-12-08): `.sequelizerc`, `backend/src/config/database.js` (single lazy Sequelize instance, mode DB `noc_demo`/`noc_live`, pool config, UTC `+00:00` + `max_execution_time`, TLS `DB_SSL`, `pingDb`, `getPoolStats`, `withTxRetry`), `infra/mysql/init/01-init-users.sh` (non-root `noc_app` + `noc_migrator`), `migrations/0001-baseline.js` (M-001). Verified on MySQL 8.0.46: `up -> undo:all -> up` passed on both `demo` and `live`, `@@session.time_zone = +00:00`, `SHOW GRANTS` = `SELECT, INSERT, UPDATE, DELETE` only.*
  Refs: D-12, R-DB-01…05/11, ADR-02.
  Do: `.sequelizerc`; `config/database.js` (mode → DB name, pool `max/min/acquire/idle/evict`, `timezone '+00:00'`, utf8mb4, `dialectOptions` timeouts, single instance); app DB user (non-root) created by compose/init; migration **M-001**; remove `sql/init.sql` reliance and any `sync()`; DB ping helper.
  AC: migrations run on a clean MySQL 8 for both DB names; app connects as non-root; pool config visible; no raw `root`.
  Verify: `db:migrate` output; `SHOW GRANTS`; `SELECT @@time_zone`.

- [x] **T-007 Core schema migrations** · L · deps T-006 — *Evidence (2026-12-08): added idempotent/reversible `0002-users.js` (M-002), `0003-refresh-tokens-audit-logs.js` (M-003, append-only grants via `grantAppTable`), `0004-inventory.js` (M-004, fixes D-14 `created_by SET NULL`), `0005-system.js` (M-013 ordered before P1 `AlertEvents` FK). `database.test.js` 4/4 passed on MySQL 8.0.46 (up/undo:all/up on both DBs, legacy row upgrade preserving `role='user'`, zero FK type mismatches, `DATETIME(3)`, all indexes, `noc_app` `UPDATE`/`DELETE` denied on `AuditLogs`). Schema-vs-model validation test completed with T-008.*
  Refs: SCHEMA §2–§4, §8, §11 (M-002, M-003, M-004, M-013), R-DB-02/03.
  Do: implement M-002 (users), M-003 (RefreshTokens, AuditLogs), M-004 (DeviceGroups, MonitoredSubnets, CredentialProfiles, Devices alter), M-013 (SystemSettings, NotificationChannels, CollectorSources); data backfill for legacy roles (`user`→`triage`).
  AC: up/down/up passes on empty and on a DB seeded with legacy rows; FK types equal targets; columns match SCHEMA; all indexes of SCHEMA §3–§8 exist (owner P0 item "database indexes"); a schema-validation test compares the models with the migrated DB (R-DB-01).
  Verify: `DESCRIBE`, migration round-trip, legacy-data fixture test.

- [x] **T-008 Models** · M · deps T-007 — *Evidence (2026-12-08): added grouped models `auth.js` (`User`, `RefreshToken`, `AuditLog`), `inventory.js` (`DeviceGroup`, `MonitoredSubnet`, `CredentialProfile`, `Device`), `system.js` (`SystemSetting`, `NotificationChannel`, `CollectorSource`) + `models/index.js` (explicit `onDelete` associations, field-allowlist serializers, derived `DEV-`/`ALT-`/`EVT-` formatters); deleted 4 legacy model files. `models.test.js` 3/3 passed (100% table/column/type/nullability schema validation against migrated MySQL 8 per R-DB-01, associations, append-only hooks, secret stripping); lint clean.*
  Refs: SCHEMA, R-CODE-04, D-14.
  Do: grouped model files (`auth`, `inventory`, `system` now; `telemetry`, `events` later) + `models/index.js` associations (explicit `onDelete`); remove legacy model files; serializers allowlist helpers.
  AC: association tests pass; no model exposes `password_hash`/`*_enc` via default `toJSON`.
  Verify: Vitest.

- [x] **T-009 Redis module and cache helper** · S · deps T-004 — *Evidence (2026-12-08): `backend/src/config/redis.js` (`ioredis@5.11.1` MIT, DB 0/1 mode isolation, `modeKey()`, jittered reconnect backoff, `pingRedis`, `getRedisMemory`, Lua-locked `cached()` stampede guard + graceful degradation). `redis.test.js` 5/5 passed (100 concurrent `cached()` -> 1 loader call); `docker restart noc-dev-redis` -> `after_restart: PONG reconnected=true` (delay 148ms); lint clean.*
  Refs: ARCH §6.1, P-12, R-REL-16.
  Do: `config/redis.js` (mode DB index, key prefix builder, backoff reconnect, ping); cache helper with stampede lock; `.env` wiring.
  AC: 100 concurrent `cached()` calls → one loader execution; reconnect after Redis restart.
  Verify: test + manual restart.

- [x] **T-010 Authentication** · L · deps T-007, T-008, T-009 — *Evidence (2026-12-08): added `src/services/auth.js`, `src/controllers/auth.js`, `src/routes/auth.js`, `src/scripts/createAdmin.js`; removed legacy `authController.js`/`authRoutes.js`. `auth.test.js` 4/4 passed on MySQL 8 + Redis 7 (register closed by default, forged `role:"admin"` yields `user` w/ bcrypt cost 12, HS256 JWT w/o `role`, `X-Requested-With: noc` CSRF, refresh rotation + family reuse revocation, 5-failure lockout w/ generic 401, `alg:none` rejected, one-time `bootstrapAdmin`, redacted `AuditLogs`); lint clean.*
  Refs: D-06, R-SEC-01/04/05/06/20, P-14, ARCH §7.
  Do: `/api/auth/login|refresh|logout|me`; bcrypt cost 12; password policy; lockout (Redis); refresh rotation + reuse detection; cookie flags; `X-Requested-With` check; `npm run admin:create` bootstrap (env creds, once); registration endpoint disabled unless `security.allow_public_registration` and then **forces `triage`**; audit entries.
  AC: register with `role:"admin"` ignored and the new account gets role `user`; 5 failed logins lock 15 min; reused refresh revokes family; `alg:none` rejected; generic login error.
  Verify: Supertest suite (R-TEST-09 auth subset).

- [x] **T-011 Authorization and middleware fixes** · M · deps T-010 — *Evidence (2026-12-08): added `src/config/permissions.js` (single ARCH §7 matrix for 4 roles + Socket.IO room policy), `src/middleware/auth.js` (`authenticate`, `authorize`, `verifyAndLoadUser`, Redis 30 s permission cache w/ invalidation, null-safe, no token logging, query-string tokens rejected), hardened `backend/app.js` factory closing all open routes (`GET /api/v1/devices` authenticated); removed legacy `authMiddleware.js`, `deviceRoutes.js`, `alertRoutes.js`, `monitoringRoutes.js`, `deviceController.js`, `alertController.js`. `rbac.test.js` 4/4 passed (25 routes × 4 roles + unauth + dynamic DB role promotion + deleted-user 401); lint clean.*
  Refs: D-05, D-07, R-SEC-02/03, ARCH §7 matrix.
  Do: `config/permissions.js`; `authenticate` (verify token, load user from cache/DB, null-safe, session-revoked check); `authorize(permission)`; remove token logging; close every unauthenticated route except allowed list.
  AC: every route has a permission test (allowed/denied per role); unauthenticated `GET /api/v1/devices` → 401.
  Verify: generated matrix test over the route table.

- [x] **T-012 HTTP security stack** · M · deps T-005, T-009 — *Evidence (2026-12-08): `backend/src/middleware/security.js` (`helmet@8.3.0`, strict CORS allowlist, `requestTimeout`, `checkJsonDepth`, Redis-backed `express-rate-limit@8.7.5` + `rate-limit-redis@6.0.2` suite with IPv6-safe `ipKeyGenerator`, `idempotency` 24h replay) and `backend/src/middleware/errorHandler.js` (uniform error JSON, generic 5xx, no stacks). `security.test.js` 5/5 passed (429 verified across limiter re-creation, 403 denied CORS, 413 >256kb, 400 depth/JSON, generic 500); lint clean.*
  Refs: D-08, D-18, R-SEC-12/13/15/16/25, R-API-08, P-13.
  Do: Helmet; CORS allowlist; Redis-backed rate limiters per ARCH §8; `express.json({limit:'256kb'})`; request timeout; `trust proxy`; central error handler (no leaks); `X-Request-Id`.
  AC: wildcard CORS gone; 429 behavior proven; 5xx bodies generic; headers present.
  Verify: Supertest + `curl -I`.

- [x] **T-013 Validation layer** · M · deps T-012 — *Evidence (2026-12-08): added `backend/src/middleware/validate.js` (`validateBody` Zod 4 + `checkRequest`/chains using retained `express-validator`, `resolveSort` SQL allowlist), removed legacy `validationMiddleware.js`, wired into `routes/auth.js` & `app.js`, created `frontend/src/lib/schemas.ts` (Zod 4 + TypeScript ESLint 7). `validate.test.js` 4/4 passed; `BT=0 BL=0 FL=0 FT=0`.*
  Refs: D-19, R-CODE-07, R-API-02, P-02, ADR-04.
  Do: `middleware/validate.js` with two helpers per R-CODE-07 / ADR-04: `validateBody(zodSchema)` and `checkRequest` for **express-validator** chains on params/query/headers (express-validator is retained core technology); Zod schemas for every existing route body and for env; unified `VALIDATION_ERROR` mapping; frontend `lib/schemas.ts` skeleton for response types.
  AC: every route validates its inputs under the boundary rule (no field validated twice); `express-validator` still in `package.json` and used; invalid payloads → 400 with details.
  Verify: tests per route.

- [x] **T-014 Health, meta, graceful shutdown** · S · deps T-009, T-013 — *Evidence (2026-12-08): added `src/platform/health.js` (`evaluateReadiness`, `readMeta`, idempotent `installShutdown`), `src/routes/system.js` (`/health/live`, `/health/ready`, `/api/meta`, auth `/api/v1/platform/status`), wired into `app.js` & `server.js` w/ `requestTimeout`. `health.test.js` 3/3 passed (200 NOMINAL when healthy; 503 DEGRADED when Redis down while MySQL serves; deterministic shutdown order exit 0); lint clean.*
  Refs: R-REL-08/13, P-28.
  Do: `/health/live`, `/health/ready` (DB, Redis, queue ping, worker/collector heartbeats), `/api/meta`, `/api/v1/platform/status` (`NOMINAL|DEGRADED|DOWN`), shutdown handler in `server.js`.
  AC: stopping Redis flips ready to 503 and status to `DEGRADED`/`DOWN` appropriately; SIGTERM exits cleanly < 30 s.
  Verify: tests + `docker stop` timing.

- [x] **T-015 Queue infrastructure** · M · deps T-009, T-014 — *Evidence (2026-12-08): added `src/queue/{queues,workers,schedulers,outbox}.js` and `worker.js` (`bullmq@6.7.13` MIT, all 10 ARCH §9 queues, bounded retention 1000/5000, hard job timeout, capped jittered backoff, `upsertJobScheduler`, `FOR UPDATE SKIP LOCKED` outbox dispatcher, Redis heartbeat + config-revision subscriber). `queue.test.js` 4/4 passed in 614ms (dedup + distinct `poll-now`, 3-attempt jittered retry + failed count, coordinated scheduler, graceful close drain); lint clean.*
  Refs: R-REL-02/04/05, ARCH §9 queue catalog, P-03, ADR-15.
  Do: `queue/queues.js`, `workers.js`, `schedulers.js`, `outbox.js` (dispatcher), `worker.js` entry; jittered backoff; bounded retention; failed-job metric/log; scheduler via Job Scheduler API with deterministic ids.
  AC: duplicate `jobId` ignored; failed job retried with jitter and finally recorded; worker shutdown waits for jobs.
  Verify: integration tests.

- [x] **T-016 Socket.IO gateway** · M · deps T-011, T-015 — *Evidence (2026-12-08): added `src/realtime/socket.js` (`socket.io@4.8.4` + `@socket.io/redis-adapter@8.3.0`, MIT; WS-only, `auth.token` handshake verification, Zod inbound payload validation, room authorization <=20 rooms, 20 ev/s token bucket, bounded 5,000-item coalescing batch buffer, `v1:rtt.ping`, `v1:auth.refresh`, `v1:config.revision`, `v1:health.status`), wired into `server.js`. `socket.test.js` 3/3 passed (unauth & `?token` rejected, 2-server cross-replica delivery via Redis adapter, flood/backpressure bounded, bad refresh disconnects); lint clean.*
  Refs: R-API-05, R-REL-12, ARCH §6.2, P-11.
  Do: `realtime/socket.js`: auth handshake, room authorization, batching, Redis adapter, `v1:rtt.ping`, `v1:config.revision`, health events; limits.
  AC: unauthenticated connect rejected; cross-replica delivery works; flood test bounded.
  Verify: `socket.io-client` tests with two servers.

- [x] **T-017 Settings service and API** · L · deps T-013, T-016 — *Evidence (2026-12-08): added `src/services/settings.js` (full SCHEMA §9 Zod catalog + sensitivity presets + default alert rules + canonical-JSON HMAC-SHA256 checksum + parameterized `CAST(:json AS JSON)` upsert + worker sync check), `src/controllers/settings.js`, `src/routes/settings.js`, `seeders/initial.js`, mounted in `app.js`. `settings.test.js` 3/3 passed (idempotent initial seed, RBAC/validation guards incl. R-SEC-19 webhook check, atomic rev bump, audit log, tamper detection -> `Checksum mismatch`, live 2-process `worker.js` revision sync in ~1.1s <= 10s); lint clean.*
  Refs: SCHEMA §9, FR-ST-09, R-SEC-20, DESIGN ST-01…25 (backend part).
  Do: settings catalog (Zod) with defaults; `GET/PUT /api/v1/settings`, reset-to-defaults, audit listing; atomic save + revision bump + `AuditLogs`; publish revision to workers/collectors; cache by revision; `seeders/initial.js` (defaults + default alert rules + sensitivity presets); integrity checksum (HMAC) for ST-24.
  AC: invalid values rejected; revision increments once per save; workers observe the new revision ≤ 10 s; secrets never returned.
  Verify: integration tests + two-process revision test.

- [x] **T-018 Seeder framework and mode guards** · M · deps T-008, T-017 — *Evidence (2026-12-08): added `src/utils/prng.js` (`mulberry32`, `anchorTime`), `src/services/modeGuard.js` (startup guards for DEMO marker and LIVE contamination across `@noc.demo`, `discovery_source='seed'`, and dynamic `data_source` columns), `seeders/demo.js` (deterministic idempotent skeleton: 4 `@noc.demo` users, 4 groups, 5 subnets, 9 fixed devices, 4 channels), `seeders/run.js`. `seeder.test.js` 4/4 passed; `npm run db:seed:demo` exit 0; `DATA_MODE=live npm run db:seed:demo` exit 1 (`FATAL R-DATA-04`); lint clean.*
  Refs: R-DATA-01…04, P-16, ADR-02.
  Do: `utils/prng.js`; seeder runner for `db:seed:demo`; `meta.data_mode` marker; startup guards for both modes; demo users (`@noc.demo`); refusal when run in LIVE.
  AC: guard test: LIVE start fails with seed rows or demo users; DEMO seed refuses if mode ≠ demo; seeding twice is idempotent (skeleton dataset).
  Verify: tests.

- [x] **T-019 Frontend foundation and app shell** · L · deps T-016, T-017 — *Evidence (2026-12-08): strict TypeScript + `vite.config.ts` proxy (`/api`, `/health`, `/socket.io`), self-hosted `@fontsource/{space-grotesk,jetbrains-mono,material-symbols-outlined}`, `styles/{tokens,global}.css` (DESIGN §2 dark + light theme, `prefers-reduced-motion`), in-memory-only auth (`lib/api.ts`, `app/AuthContext.tsx`, zero `localStorage`/`sessionStorage`), Socket.IO RTT & revision provider (`app/providers.tsx`), `Sidebar`, `Topbar`, `AppShell`, UI primitives (`DataStateChip`, `ModeBadge`, etc.), dark HUD `LoginPage`, lazy 6 routes w/ `data-dm` roots; removed legacy JSX files. `tsc --noEmit` 0 errors, `eslint` 0 warnings, `vitest` 5/5 passed, `vite build` 1.58s (~151 KB gzip <= 500 KB). Live browser screenshot collected at T-020/G0.*
  Refs: DESIGN §1–§4, §9 (UA-1…4), D-15, R-SEC-05, ADR-12.
  Do: TypeScript + Vite config with proxy for `/api` and `/socket.io`; self-hosted fonts/icons; `tokens.css`; providers (React Query, in-memory auth with silent refresh, socket); React Router with six routes + `/login`; AppShell (Sidebar, Topbar with breadcrumb, search stub, Live Sync, RTT, clock, SYS pill, ModeBadge, avatar menu); UI primitives; lazy page placeholders with `data-dm` roots; Login page; remove `localStorage` token usage.
  AC: shell matches DESIGN §3; unauthenticated → login; token not in storage; `npm run build` passes; component tests for shell states.
  Verify: Vitest + screenshot of shell.

- [x] **T-020 Docker, Compose, Nginx** · L · deps T-014, T-019 — *Evidence (2026-12-08): multi-stage `backend/Dockerfile` (`node:22-alpine`, `iputils`, `tini`, non-root `node` UID 1000) & `frontend/Dockerfile` (`node:22-alpine` -> `nginxinc/nginx-unprivileged:1.27-alpine` UID 101), `.dockerignore` (root/backend/frontend), `docker-compose.{yml,override.yml,prod.yml}` (no `version:`, no `MYSQL_USER=root`, `cap_drop:[ALL]`, `read_only:true`, `ping_group_range` sysctl, 10m×3 JSON log rotation, prod publishes only 80/443), `infra/nginx/nginx.conf` (TLS 1.2/1.3, HSTS, strict CSP, `limit_req`/`limit_conn` 429, WS upgrade, `/healthz`), `scripts/gen-dev-cert.sh` (365d SAN cert, git-ignored), `seeders/run.js migrate`. Verified: all 5 services `healthy` + `migrate` exit 0; `https://localhost/health/ready` 200 NOMINAL (`worker.active=1`); `http://localhost/` 301->HTTPS; HTTPS login 200 (`Secure` cookie) + `/api/v1/devices` 9 rows (unauth 401); `wss://localhost/socket.io/` connected + `v1:rtt.ping` ack; burst 70 req -> `200=44 429=26`; non-root ICMP in worker `0% packet loss`; `docker compose stop api` `0.73s exit 0`. Note: Trivy binary runs in CI (`ci.yml`) / local container check pending in T-021; prod CA cert logged as `BLOCKED-EXTERNAL`.*
  Refs: D-10, D-11, R-INF-01…05, P-20, ARCH §10.
  Do: environment matrix (ARCH §10: development/test/staging/production → compose file set + `.env.*` documented in `.env.example`; staging reuses the prod compose file with its own env file and GitHub environment); Nginx `/healthz`; backend + web Dockerfiles (multi-stage, non-root, healthcheck, `iputils`, tini); `.dockerignore`; compose base/override/prod with profiles `demo|live|observability|test|scale`, networks, volumes, resource limits, `sysctls` for ICMP, MySQL non-root user (no `MYSQL_USER=root`), Redis, healthchecks; `infra/nginx/nginx.conf` (TLS, WS, limits, CSP, SPA fallback); `scripts/gen-dev-cert.sh`.
  AC: `docker compose --profile demo up -d --build` → all healthy; login works through Nginx over HTTPS; WebSocket connects; burst gets throttled; images pass Trivy for critical issues.
  Verify: `docker compose ps`, curl, wscat.

- [x] **T-021 Continuous integration** · M · deps T-003, T-013 — *Evidence (2026-12-08): added `.github/workflows/ci.yml` (hygiene, tracked-file guard, browser-storage guard, gitleaks, backend lint/migrations up-down-up/seeders/unit+integration w/ MySQL 8+Redis/license/audit gate, frontend typecheck/lint/test/build/license/audit gate, compose config + Docker builds + Trivy HIGH/CRITICAL) and `.github/dependabot.yml`; patched lockfiles (`npm audit fix --omit=dev` + `overrides.ws: ^8.23.1`); fixed runtime Docker images to Trivy 0 (`noc-backend:local` 0 OS/pkg CVEs via global npm strip + install-only `tar` strip after bcrypt self-test; `noc-web:local` 0 CVEs via `nginxinc/nginx-unprivileged:alpine-slim` 1.31.7 + `apk upgrade`); fixed deterministic sequential test execution (`fileParallelism: false` + `auth.test.js` seeded-admin isolation + `models.test.js` unique hash + `seeder.test.js` cleanup/timeout + `database.test.js` timeouts). All CI steps passed locally: BE lint 0, BE unit 26/26, BE integration 42/42 (incl. `database.test.js` 4/4), FE tsc/lint/test(5/5)/build 0, `LIVE_DEMO_REFUSE=1`, `LIVE_INIT=0`, GPL=0, audit gate=0 (2 `R-GOV-05` retained-major exceptions logged), Trivy secret scan=0, `TRIVY_BE=0`, `TRIVY_WEB=0`, Compose demo/prod valid. Remote GitHub Actions run logged as `BLK-02` (`BLOCKED-EXTERNAL`: commits kept local pending owner push).*
  Refs: R-INF-08, P-21, OQ-20.
  Do: `.github/workflows/ci.yml` (lint, tests with MySQL+Redis, build, migration up/down/up, seeder test, audit, secret scan, image build + Trivy); `dependabot.yml`; record test-framework decision (OQ-20).
  AC: pipeline green on GitHub (or `BLOCKED-EXTERNAL: Actions unavailable` with all steps passing locally).
  Verify: Actions run link or local command log.

- [x] **T-022 Backup and restore scripts** · S · deps T-006 — *Evidence (2026-12-08): added `scripts/backup.sh` (atomic temp-file + `gzip -t` + `.sha256` sidecar + 14 daily / 8 weekly retention pruning + `MYSQL_PWD` env-only auth + `--single-transaction --routines --triggers --set-gtid-purged=OFF --no-tablespaces` + optional `BACKUP_DOCKER_CONTAINER`) and `scripts/restore.sh` (identifier validation, gzip/sha256 check, refuses non-empty target with exit `2` unless `--force` which takes mandatory pre-restore safety backup first). Live MySQL 8 drill: backed up `noc_demo` (`6968` B, `1s`), restored into empty `noc_restore_test` (`13` tables, `8s`), `ROWCOUNT_MISMATCH=0` across all 13 tables (`Users:4, Devices:9, DeviceGroups:4, MonitoredSubnets:5, NotificationChannels:4, SystemSettings:46, AuditLogs:18, SequelizeMeta:5, Alerts/CollectorSources/CredentialProfiles/MonitoringLogs/RefreshTokens:0`), refused non-empty without `--force` (`exit 2`), `--force` created pre-restore backup (`6980` B) and restored (`3s`), scratch DB & temp files cleaned.*
  Refs: R-INF-13, R-DB-12, SCHEMA §15, P-29.
  Do: `scripts/backup.sh`, `scripts/restore.sh` (refuse non-empty target); secrets from env only.
  AC: backup → restore into scratch DB → row counts equal.
  Verify: script output.

- [x] **T-fix-1 Cold-boot `mysql2@3.26.1` `caching_sha256_password` RSA key retrieval** · S · deps T-021 — *Evidence (2026-12-08): after `npm audit fix` bumped `mysql2` to `3.26.1`, cold MySQL 8 restart caused `migrate` exit 1 (`allowPublicKeyRetrieval` disabled by default without TLS). Reproduced with failing unit test (`RED_TEST_RC=1`), scoped `dialectOptions.allowPublicKeyRetrieval = true` strictly to local/private `DB_HOST` (`127.0.0.1`, `localhost`, `::1`, `mysql`) when `DB_SSL=false` (remote hosts remain protected and require `DB_SSL=true` per `R-SEC-14`). Verified: `LINT=0`, `test:unit` 26/26 green, rebuilt `noc-backend:local`, restarted `mysql` cold -> `migrate` `Exited (0)`, all 5 services healthy.*
  Refs: R-SEC-14, T-006, T-021.
  Do: reproduce with failing unit test; set `allowPublicKeyRetrieval: true` only for loopback/`mysql` when `DB_SSL=false`; verify cold MySQL restart.

- [x] **T-fix-4 Consistent `.agents/rules/RULES.md` references in `AGENTS.md`, `WORKFLOW.md`, `TASK.md`** · S · deps T-001 — *Evidence (2026-12-08): updated all active rule-path references in `AGENTS.md` (line 57), `docs/WORKFLOW.md` (lines 7, 28, 64, 65, 97, 102), and `docs/TASK.md` (notation header) to `.agents/rules/RULES.md` per owner G0 feedback; only historical T-001 move notes mention root `RULES.md`.*
  Refs: owner G0 `FEEDBACK`, R-GOV-06, T-001.
  Do: update `AGENTS.md`, `docs/WORKFLOW.md`, and `docs/TASK.md` to reference `.agents/rules/RULES.md` consistently.

- [x] **T-fix-3 Add `T-121 Subnet discovery and device auto-registration` to P1 backlog** · S · deps G0 — *Evidence (2026-12-08): inserted `T-121` into `docs/TASK.md` immediately after `T-109` (deps `T-101`, `T-104`, `T-109`, scheduled before `T-110..T-115` page tasks) with exact owner AC; updated `docs/TODO.md` §1 P1 task count (`21`) and §3 Decision Log.*
  Refs: owner G0 `FEEDBACK`, R-SEC-18, R-GOV-06, R-DATA-04.
  Do: register `T-121` in `docs/TASK.md` and update `docs/TODO.md` status board.

- [x] **T-fix-5 Add `Referrer-Policy` and `Permissions-Policy` to every Nginx header-setting `location` block** · S · deps T-020 — *Evidence (2026-12-08): added `Referrer-Policy: strict-origin-when-cross-origin` and `Permissions-Policy: geolocation=(), camera=(), microphone=()` to `location /assets/` and `location /` in `infra/nginx/nginx.conf` (server block already carried them for proxied `/api/` & `/health/`). Rebuilt `noc-web:local` (`BUILD_WEB=0`, `TRIVY_WEB=0`), recreated `web`, verified both headers returned on `https://localhost/`, `https://localhost/assets/index-*.js`, and `https://localhost/api/meta`.*
  Refs: owner G0 `FEEDBACK`, R-SEC-13, T-020.
  Do: repeat `Referrer-Policy` and `Permissions-Policy` in every Nginx `location` block declaring `add_header`; rebuild and re-verify live headers.

- [x] **T-fix-2 Resolve `BLK-03` using Playwright with bundled Chromium & fix font CSP inlining** · S · deps T-019, T-020 — *Evidence (2026-12-08): installed `playwright@1.65.2` (Apache-2.0, `engines.node >=20`, `devDependencies` in `frontend/package.json`) + bundled Chromium (`PW_INSTALL=0 PW_CHROMIUM=0`), added `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` in `frontend/Dockerfile` build stage, and set `build.assetsInlineLimit: 0` in `frontend/vite.config.ts` after Playwright caught Vite inlining `<4 KB` `@fontsource` subsets against strict CSP `font-src 'self'`. Re-verified live `https://localhost/` (`1292×860`, DPR 1): `/login` redirect, dark HUD, `DEMO DATA` badge, no Register link, all 3 self-hosted fonts loaded, authenticated AppShell (`6` nav links, `Live Sync`, `RTT`, UTC clock, `SYS NOMINAL`, `DEMO DATA`, `AR` avatar), `localStorage=0` & `sessionStorage=0` pre/post-login, `/devices` & `/settings` lazy transitions, 0 CSP console errors, 0 page errors, 0 failed requests. Screenshots saved to `DOKUMEN INFORMASI/_evidence/g0-login.png` and `g0-shell.png`; `BLK-03` marked `resolved`.*
  Refs: owner G0 `FEEDBACK`, R-GOV-07, R-SEC-05, R-SEC-13, R-TEST-07.
  Do: adopt Playwright + bundled Chromium for visual QA (`T-118` & G0 shell check), log decision, mark `BLK-03` resolved, store G0 screenshots.

**GATE G0** (WORKFLOW §6) — run the gate, record in `TODO.md` §Gates, write the checkpoint report, **STOP for owner review** (WORKFLOW §6a).

---

# PHASE P1 — MONITORING AND SIX PAGES (gate G1)

- [x] **T-101 Inventory API** · L · deps G0 — *Evidence (2026-12-08): added M-005 migration `0006-device-state.js` (`DeviceStates`, `DeviceInterfaces`, idempotent backfill + `grantAppTable`), `src/models/telemetry.js`, `src/utils/metrics.js` (CSV `R-SEC-26`, IPv4 CIDR `/22` `R-SEC-18`, counter rates & health formulas), `src/services/inventory.js`, `src/controllers/inventory.js`, `src/routes/inventory.js` (`/api/v1/devices`, `/api/v1/subnets`, `/api/v1/credentials`, `/api/v1/groups`), mounted in `app.js`. Verified: `0006-device-state` `up->down->up` clean on `demo` (`0.456s`/`0.110s`) & `live` (`0.436s`/`0.118s`); `eslint` 0 warnings; `metrics.test.js` 12/12, `models.test.js` 3/3 (`R-DB-01`), `inventory.test.js` 3/3 (org-wide visibility, `<=3` SQL queries on list, OQ-03 firewall-in-servers chip, `Idempotency-Key` replay, encrypted write-only SNMPv3 keys, mandatory subnet auth + `/22` cap, SQLi sort guard, CSV formula neutralization, cascade delete, RBAC), `rbac.test.js` 4/4, `seeder.test.js` 4/4 — total 26/26 passed (`11.95s`). Closed `D-04`, `D-14`.*
  Refs: SCHEMA §4, FR-DV, DM DV-01…22 (backend), R-SEC-17/18, P-15.
  Do: Devices CRUD (+ `DeviceStates` default `unknown`), list with search/filters/chips/pagination/sort allowlist (one query + grouped counts), summary endpoint, details endpoint (interfaces, recent alerts/events), CSV/JSON export (CSV-injection safe, streaming, ≤ 50k), CredentialProfiles CRUD (encrypted), subnets CRUD with mandatory authorization fields; Idempotency-Key on create.
  AC: ≤ 3 SQL queries for the list endpoint (test); cascade rules per SCHEMA; secrets never returned; admin-only mutations.
  Verify: integration tests + query-count test.

- [x] **T-102 ICMP collector and status engine** · L · deps T-101, T-015 — *Evidence (2026-12-08): added M-007 migration `0007-telemetry.js` (`MonitoringLogs->MonitoringChecks` + `DeviceMetrics` + `InterfaceMetrics` incl. `in_pps/out_pps`), extended `src/models/telemetry.js` & `index.js`, added `src/collectors/icmp.js` (injectable pinger over `ping@0.4.4`, hard timeout, Redis `SET NX PX` per-device overlap guard w/ Lua release, sensitivity-preset consecutive-failure engine, idempotent `INSERT IGNORE` checks, BullMQ `jobId` fan-out, `CollectorSources` heartbeat, `v1:device.state` pub/sub) and `src/routes/monitoring.js` (`POST /api/v1/monitoring/poll-now` rate-limited/idempotent/DEMO-guarded, `GET /collectors`), wired LIVE scheduler & worker in `worker.js` and realtime pub/sub in `server.js`, deleted unreferenced legacy `src/services/monitoringService.js` (0 refs). Verified: `0007-telemetry` `up->down->up` clean on `demo` (`1.47s`/`1.02s`) & `live` (`1.68s`/`1.00s`); `eslint` 0 warnings; `icmp.test.js` 4/4 (real `127.0.0.1` loopback up, 3-failure `ERR_TIMEOUT` down + recovery, `UNREACHABLE`, partial loss warning, 2-worker lock race -> 1 transition, 58-device cycle `<4s`, BullMQ `jobId` dedup, poll-now RBAC/idempotency/DEMO guard), `settings.test.js` 3/3 (2-process `worker.js`), `models.test.js` 3/3 (`R-DB-01`) in `8.25s`. Closed `D-03`, `D-13`. Note: 10-min continuous soak runs in P2 `T-205`.*
  Refs: D-03, D-13, R-REL-03/05/15, R-DATA-11, P-04, ARCH §4, migrations M-005 (+ M-007 part).
  Do: tables `DeviceStates`, `DeviceInterfaces`, `MonitoringChecks`; scheduler fan-out with `jobId` per bucket; probe job (3 probes, 0.2 s); state in Redis + DB, per-device lock; consecutive-failure transitions with sensitivity presets; remove the in-memory `Map`; `POST /api/v1/monitoring/poll-now` (idempotent, rate-limited); collector heartbeat into `CollectorSources`; metrics; `v1:device.state` events; **`startMonitoring` equivalent actually started in `worker.js`**.
  AC: stopping a target → `down` after N cycles with `ERR_TIMEOUT`; recovery → `up`; two workers → one transition; cycle for 58 devices ≤ 80% of 5 s; no leaked handles in a 10-min test.
  Verify: integration with loopback (up) and an injected fake pinger / fake `ping` in `PATH` for the down path (never rely on TEST-NET addresses: they answered in the build sandbox); race test; metrics.

- [x] **T-103 Alert engine and notifications** · L · deps T-102 — *Evidence (2026-12-08): installed `nodemailer@10.6.4` (`MIT-0`) & `net-snmp@3.29.3` (`MIT`); added combined M-011+M-012 migration `0008-alerts-outbox.js` (`AlertRules`, additive `Alerts` alter w/ unique nullable `active_key`, `AlertEvents` w/ unique `delivery_key`, `OutboxEvents`), `src/models/events.js`, `src/services/notifier.js` (SSRF guard blocking `http:` & private/loopback/link-local/metadata IPs unless `WEBHOOK_ALLOWED_HOSTS`, `redirect:'error'`, timeout, Email/Slack/PagerDuty v2/HMAC-SHA256 webhook, idempotent `delivery_key`, Channel CRUD + test), `src/services/alerts.js` (P-10 update-first + insert-if-none + retry `openAlert`, Redis flap damping, auto-resolve, SLA escalation sweep, default-OFF webhook-only remediation `R-SEC-19`, Alerts API w/ `view=active|history|all` `UA-13`, summary MTTR 24h vs 30d & 12h spike curve, actions `ack/assign/escalate/resolve/ack-warnings`, AlertRules CRUD), `src/controllers/alerts.js`, `src/routes/alerts.js`, wired into `app.js` & `worker.js`. Verified: `0008-alerts-outbox` `up->down->up` clean on `demo` (`2.51s`/`0.93s`) & `live` (`2.23s`/`0.66s`); `db:seed:init` seeded 9 default `AlertRules` in both `demo` & `live`; `eslint` 0 warnings; `models.test.js` 3/3 (`R-DB-01`, 19 models); `alerts.test.js` + `inventory.test.js` + `icmp.test.js` 10/10 passed (`10.05s`, incl. 20-concurrent-tx InnoDB race -> 1 alert `occurrence_count=20` & 0 deadlocks, transactional outbox, flap damping, SSRF blocks, HMAC-SHA256 local HTTP webhook + retry dedup, local mock TCP SMTP, default-OFF remediation, SLA sweep, Active/History view, AlertRules CRUD, 4-role RBAC proving `triage` cannot assign/resolve/ack-warnings). Note: production SMTP/Slack/PagerDuty credentials logged as `BLK-04` (`Not Configured` in LIVE).*
  Refs: FR-AE, SCHEMA §7, P-10, R-SEC-17/19, ADR-13/15, migrations M-011, M-012.
  Do: `AlertRules`, `Alerts` alter, `AlertEvents`, `OutboxEvents`; engine (dedup with `active_key`, flap damping, SLA sweep, escalation); outbox dispatcher; notifier: Email (nodemailer), Slack webhook, PagerDuty Events API v2, generic webhook (HMAC) with SSRF guard + timeouts + jittered retry + `delivery_key`; channel CRUD + `POST /:id/test`; Alerts API (list/summary/detail/ack/assign/escalate/resolve/ack-warnings) + `v1:alert.*`; remediation = webhook dispatch only, default OFF.
  AC: one open alert per target under 20 concurrent transactions (`occurrence_count` = 20, no deadlock error surfaced, using the update-first + retry pattern of SKILL P-10); timeline complete; retries idempotent; private-IP webhook blocked unless allowlisted; Triage cannot resolve/assign.
  Verify: integration tests with a local mock HTTP receiver and a mock SMTP (e.g. a local test SMTP sink).

- [x] **T-104 SNMPv3 collector** · L · deps T-101, T-015 — *Evidence (2026-12-08): added `src/collectors/snmp.js` (strict SNMPv3 `authPriv`/`authNoPriv` via `net-snmp@3.29.3`, `APP_ENCRYPTION_KEY` decrypt, guaranteed `session.close()` in `finally`, bounded subtree walks, jittered retry w/ fast-fail on auth errors, `P-30` capability probe, `ENTITY-MIB` identity, conservative vendor/type inference reusable by `T-121`, interface discovery w/ `poll_class` `fast|normal|off` & 64/32-bit detection, Redis-backed counter delta polling using `rateBps`/`ratePps` into `InterfaceMetrics` incl. `in_pps/out_pps`, `DeviceMetrics` CPU/mem/TCP retrans/BGP/OSPF only when `ok`) and wired LIVE-only `snmp-poll` schedulers/worker (`fast`/`normal`/`probe` 300s) + heartbeat in `worker.js`. Verified: `eslint` 0 warnings; `tests/integration/snmp.test.js` 3/3 passed (`4.42s`) against a real local RFC-3414 UDP SNMPv3 `authPriv` (SHA-256+AES) agent (identity/ENTITY-MIB, `ok`/`unsupported`/`not_configured`, 4-interface `poll_class`, 64-bit bps/pps/err/disc deltas, 32-bit wrap, 64-bit reset drop, CPU/mem/TCP/BGP/OSPF metrics, wrong-key `error` w/o crash, 50-session UDP handle leak check `opened===closed`). Note: `snmpd` container test also runs in `T-119`.*
  Refs: R-SEC-09, R-DATA-10/12, P-05, P-06, P-30, migration M-007 rest.
  Do: capability probe; identity/model/firmware; interface discovery with `poll_class`; fast/normal polling; counters in Redis → `InterfaceMetrics` (bps, **pps**, errors, discards); CPU/memory/TCP/BGP/OSPF where `ok`; `DeviceMetrics`; sessions always closed; jittered retries.
  AC: against `snmpd` v3: identity and interface counters correct; wrong credentials → `error` capability, no crash; unsupported OID → `unsupported`; wrap/reset tests pass.
  Verify: container test + unit tests.

- [x] **T-105 Aggregation and Network Health** · M · deps T-102, T-104 — *Evidence (2026-12-08): added M-008 migration `0009-rollups.js` (`MetricRollups` w/ unique `(scope, scope_id, metric, resolution, bucket_start)` + lookup/retention indexes + `grantAppTable`), added `MetricRollup` to `src/models/telemetry.js` & `index.js`, added `src/services/aggregation.js` (idempotent `INSERT ... ON DUPLICATE KEY UPDATE` rollups for `1m`/`5m`/`1h`/`1d` recomputing last 2 buckets, traffic aggregation `interface.in_bps`/`out_bps`, `device.*`, `network.*`, `alerts.opened`/`mttr_s`, `events.rate`, authoritative `DESIGN §8.1` `computeAuthoritativeHealth` & `computeCurrentNetworkHealth`, decimated `<=600` pt `getBandwidthSeries`, independent raw-SQL `recomputeBucketIndependent`), wired `GET /api/v1/monitoring/bandwidth` & `/health-metrics` in `src/routes/monitoring.js` and LIVE `aggregate` worker/schedulers in `worker.js` (also fixed `SystemSetting` PK attr `setting_key` in `readSnmpSettings`). Verified: `0009-rollups` `up->down->up` on `demo` (`0.348s`/`0.077s`) & `live` (`0.348s`/`0.078s`); `eslint` 0 warnings; `models.test.js` 3/3 (`R-DB-01`, 20 models); `aggregation.test.js` 3/3 (`996ms`: empty->`null`, all-down->`0`, ideal->`100`, DEMO 56/58 & 72/74 target `97.0±0.5`, double-run rollup idempotency, traffic avg `1.5 Gbps` / max `1.8 Gbps`, independent SQL diff `<=0.01%` / `<=1 bps`, bandwidth/health-metrics API + 400 validation).*
  Refs: SCHEMA §6 (`MetricRollups`), DESIGN §8.1–§8.4, migration M-008.
  Do: rollup jobs 1m/5m/1h/1d (upsert, recompute last 2 buckets) including **traffic aggregation** (interface in/out bandwidth per bucket); `network.*`, `device.*`, `interface.*` metrics; health formula; availability; bandwidth endpoint; independent SQL recomputation helpers.
  AC: formula tests (normal, boundary, empty); recomputation within tolerance; rollups idempotent.
  Verify: Vitest + SQL queries.

- [x] **T-106 Syslog collector and ingest** · L · deps T-015, T-101 — *Evidence (2026-12-08): added M-010 migration `0010-events.js` (`EventLogs` w/ cursor `(occurred_at, id)`, severity/device/alert/source_type indexes, `FULLTEXT(message)`, unique `dedup_hash BINARY(16)`, `grantAppTable`), added `EventLog` to `src/models/events.js` & `index.js`, added `src/collectors/syslog.js` (verified RFC 5424 regex w/ STRUCTURED-DATA group 8 & BOM strip per `TODO §6` + RFC 3164, bounded UDP & optional TCP receiver w/ known-device IP allowlist `R-DATA-13`, per-source 1s rate limiter, drop-newest overload cap, `logs.severity_map` & `logs.min_persist_severity` filtering dropping severity 7 by default, atomic 60s duplicate collapse via `ON DUPLICATE KEY UPDATE occurrence_count`, Redis raw ingest counters `I-08`, `v1:log.batch` pub/sub), created `backend/collector.js` entry point (strictly idle in DEMO `R-DATA-04`), wired LIVE `ingest-events` worker in `worker.js`. Verified: `0010-events` `up->down->up` on `demo` (`3.005s`/`0.364s`) & `live` (`1.327s`/`0.199s`); `eslint` 0 warnings; `models.test.js` 3/3 (`R-DB-01`, 21 models); `syslog.test.js` 3/3 (`902ms`: RFC 5424/3164 + malformed, real UDP+TCP packets -> `EventLogs` in `364ms`, 3 identical collapsed -> `occurrence_count=3`, debug-7 filtered, unknown source dropped & counted, flood strictly bounded).*
  Refs: R-DATA-13/14, ADR-18, P-07, migration M-010.
  Do: `collector.js` entry; UDP (and optional TCP) listener with allowlist by device IP; parser; queue `ingest-events`; collapse duplicates; severity map; `EventLogs` writes; raw ingest counters → `events.rate` rollups; heartbeat; per-source rate limit.
  AC: `nc -u` message → row within 5 s; unknown source dropped and counted; flood bounded; parse errors counted.
  Verify: integration tests + flood test.

- [x] **T-107 Logs API and event sources** · M · deps T-106, T-103 — *Evidence (2026-12-08): added `src/services/logs.js` (Pino warn+ bounded non-blocking sink `ADR-24` into `EventLogs` `source_type='application'`, `recordEventLog`, keyset cursor `(occurred_at, id)` pagination, inline `source:`/`class:`/`host:`/`sev:` token parsing, ReDoS guard `len<=200` + mandatory `<=7d` window + `MAX_EXECUTION_TIME(5000)` `R-SEC-11`, HMAC-SHA256 IP/payload anonymization when `logs.anonymize=true` leaving DB intact `R-SEC-21`, stats separating raw ingest msg/s from persisted counts `I-08` + 24-bucket velocity, detail w/ Device & Alert joins, Inspector ack/escalate `OQ-16`, formula-safe CSV/JSON export `<=50k` rows) and `src/routes/logs.js` (`/api/v1/logs`); wired monitor transition & alert-engine writes to `EventLogs` and installed app log sink in `server.js`/`worker.js`/`collector.js` (skipped in test/`DEMO_FREEZE=1`); aligned `v1:log.batch` pub/sub envelope `{rooms,event,payload}`. Verified: `eslint` 0 warnings; `alerts.test.js` 3/3 (`2.47s`) & `logs.test.js` 4/4 (`1.82s`: cursor stability under concurrent inserts, inline tokens, SQLi/ReDoS/length/window guards + valid bounded regex, anonymization toggle on list/detail/CSV w/ DB intact, Pino warn+ sink ignoring `info`, stats velocity, Inspector escalation & RBAC).*
  Refs: FR-LG, DM LG-01…16 (backend), R-SEC-11, R-SEC-21.
  Do: Pino application-log sink (warn+, non-blocking, bounded, ADR-24) into `EventLogs` (`source_type='application'`); list with cursor `(occurred_at,id)`, filters (including `source:` and `class:` tokens), bounded regex, stats (counts, ingest rate, buffer, velocity), detail with joins, export (anonymization), status transitions and alert events written to `EventLogs`; `v1:log.batch`.
  AC: SQL-injection and ReDoS payloads handled; anonymization toggles masking; cursor pagination stable under inserts.
  Verify: tests.

- [x] **T-108 NetFlow/IPFIX/sFlow collector** · L · deps T-106 — *Evidence (2026-12-08): added M-009 migration `0011-flows.js` (`TrafficFlows` w/ unique `dedup_hash BINARY(16)` + time/exporter/src/dst indexes + `grantAppTable`), added `TrafficFlow` to `src/models/telemetry.js` & `index.js`, added pure-JS zero-GPL `src/collectors/decoders.js` (NetFlow v5 w/ sampling, NetFlow v9 & IPFIX v10 w/ enterprise IE skipping + bounded `TemplateLruCache` max 1,000 / TTL 30m + `noTemplate` counter, minimal sFlow v5 `FLOW_SAMPLE`/`EXPANDED_FLOW_SAMPLE` Ethernet+802.1Q+IPv4/IPv6+TCP/UDP scaled by sampling rate, bounded UDP listeners `2055`/`4739`/`6343`, known-device exporter allowlist `R-DATA-13`, 5,000 flows/s per-exporter cap, `INSERT IGNORE` batch ingest, `getNetflowDiagnostics`), wired `collector.js`, `worker.js` (`ingest-flows`), and `GET /api/v1/monitoring/flows` (plus fixed `TrafficFlow.received_at` check in `snmp.js`). Verified: `0011-flows` `up->down->up` on `demo` (`0.466s`/`0.075s`) & `live` (`0.442s`/`0.072s`); `eslint` 0 warnings; `models.test.js` 3/3 (`R-DB-01`, 22 models); `flows.test.js` 2/2 (`662ms`: all 4 formats decoded from synthetic binary packets, real UDP ingest + dedup replay = 0, template-less counted, LRU evicted, unknown exporter dropped, diagnostics top talkers); `GPL_COUNT=0`.*
  Refs: ADR-08, R-GOV-07, R-DATA-13, P-08, migration M-009.
  Do: decoders (v5, v9, IPFIX, sFlow decision) in `collectors/decoders.js`; bounded template cache; exporter allowlist; rate caps; `TrafficFlows` batch ingest; raw diagnostics API.
  AC: fixture packets decode to expected values; unknown exporter rejected; template-less data counted; no GPL dependency (`npm ls` license check).
  Verify: fixtures + generator script.

- [x] **T-109 Topology service** · L · deps T-104 — *Evidence (2026-12-08): added M-006 migration `0012-topology.js` (`NetworkLinks` w/ symmetric unique `link_key CHAR(64)` + indexes + `grantAppTable`), added `NetworkLink` to `src/models/telemetry.js` & `index.js`, added `src/services/topology.js` (symmetric SHA-256 `computeLinkKey`, real SNMPv3 LLDP-MIB + CISCO-CDP-MIB neighbor walks incl. management IP extraction, `reconcileDiscoveredLinks` w/ `onUnknownNeighbor` hook for `T-121`, 3-cycle stale aging preserving `source='manual'`, topology `EventLogs` rows, `v1:topology.updated` pub/sub, `CollectorSources` heartbeat, full `TP-01..14` `getTopologyMap`, manual link CRUD, node position saves) and `src/routes/topology.js` (`/api/v1/topology`, `/flows`, `/netflow`, `/links`, `/nodes/:id/position`, `/positions`, `/discover`); wired `app.js` & LIVE `discovery` worker/scheduler in `worker.js`. Verified: `0012-topology` `up->down->up` on `demo` (`0.565s`/`0.100s`) & `live` (`0.495s`/`0.095s`); `eslint` 0 warnings; `models.test.js` 3/3 (`R-DB-01`, 23 models); `topology.test.js` 3/3 (`5.53s`: symmetric `linkKey`, real SNMPv3 LLDP/CDP agent -> `source='lldp'` `backbone_100g` link + unknown CDP neighbor callback, UP at 2 cycles / DOWN at 3 cycles while `source='manual'` stays UP, topology `EventLogs`, position persistence, RBAC `403`, DEMO `/discover` guard).*
  Refs: FR-TP, SCHEMA §5, P-09, migration M-006.
  Do: LLDP/CDP discovery job; link upsert/aging; manual links and positions API; groups; link status/utilization; `GET /api/v1/topology`; topology events; discovery age tracking.
  AC: `lldpd` fixture creates correct link; stale link goes `down` after 3 cycles; manual link flagged `source='manual'`.
  Verify: integration tests.

- [x] **T-121 Subnet discovery and device auto-registration** · L · deps T-101, T-104, T-109 *(complete before PG-1…PG-6 page tasks T-110…T-115)* — *Evidence (2026-12-08): added single-ALTER migration `0013-subnet-discovery.js` (`MonitoredSubnets.credential_profile_id` FK `SET NULL` + `last_sweep_summary` JSON), updated `MonitoredSubnet` model & `serializeSubnet`, added `discovery.subnet_sweep_interval_min` (default `60`, `5..1440`) to `settings.js` & seeded in both DBs (`settings_inserted: 1`), added `src/services/discovery.js` (strict `checkSubnetSweepEligibility` requiring enabled+discovery_enabled+authorized+note+`<= /22`, paced bounded worker `<=50 hosts/s` & `concurrency <=20`, skips known IPs, SNMPv3 identity+capability probe via subnet credential profile, conservative type inference defaulting to `server` w/ explanatory note, ICMP-only fallback, `registerUnknownNeighborIfAuthorized` callback wired into `runTopologyDiscovery`, never auto-deletes, `AuditLogs` + topology `EventLogs` + discovery metrics, strict DEMO zero-sweep guard `R-DATA-04`), added `POST /api/v1/subnets/:id/discover` (`discovery:run`), wired auto-enqueue on subnet create/enable in `app.js` & LIVE `discovery` worker/scheduler in `worker.js`. Verified: `0013-subnet-discovery` `up->down->up` on `demo` (`0.372s`/`0.297s`) & `live` (`0.417s`/`0.226s`); `eslint` 0 warnings; `models.test.js` 3/3 (`R-DB-01`, 23 models); `discovery.test.js` 3/3 (`/28` simulator w/ 3 real RFC-3414 UDP SNMPv3 agents + 2 ping-only hosts registered 5 devices once [3 SNMPv3 router/switch/firewall + 2 ICMP-only server w/ note], 0 on re-run w/ 9 unknown probed & offline host preserved, 0 probes on disabled/discovery_disabled/unauthorized/`/21`/DEMO, LLDP neighbor inside `/28` registered & outside skipped, RBAC `403`/`409`/`202`).*
  Refs: owner G0 `FEEDBACK`, R-SEC-18, R-DATA-04/05/12, R-REL-04/05, R-SEC-20, SCHEMA §4, §9, P-04, P-05, P-30.
  Do: migration adds `MonitoredSubnets.credential_profile_id` (nullable FK → `CredentialProfiles.id`, `ON DELETE SET NULL`) and `MonitoredSubnets.last_sweep_summary` (`JSON NULL`); `discovery`-queue job for each `MonitoredSubnet` that is enabled, discovery-enabled, and authorized (`authorized_by`/`authorized_at`/`authorization_note` set), triggered on add/enable and scheduled every `discovery.subnet_sweep_interval_min` (default `60`); bounded ICMP sweep (max `/22`, ≤ 50 hosts/s, concurrency ≤ 20, skip known IPs); for each responder run the SNMPv3 identity + capability probe using the subnet's credential profile and auto-create `Devices` (`discovery_source='discovered'`, `is_monitored=1`, `name=sysName` else IP, `device_type` inferred conservatively else `'server'` with an explanatory note, ICMP-only if no SNMP); unknown LLDP/CDP neighbors auto-registered only if their management IP falls inside an enabled authorized subnet; **never auto-delete** existing devices; record `AuditLogs` and Prometheus/internal discovery metrics; DEMO mode executes zero real sweeps.
  AC: simulator `/28` with 3 `snmpd`-v3 + 2 ping-only hosts registers 5 devices once and 0 on re-run; a disabled or unauthorized CIDR receives zero probes.
  Verify: integration tests with simulator/fake pinger + `snmpd` v3 fixture + idempotent re-run + unauthorized/disabled CIDR zero-probe assertion.

- [x] **T-110 Overview API and page (PG-1)** · L · deps T-105, T-107, T-109, T-019 — *Evidence (2026-12-08): added `backend/src/routes/overview.js` (`GET /api/v1/overview` 3s Redis-cached, `GET /api/v1/overview/bandwidth`, `GET /api/v1/reports/snapshot` audited `OV-29`, `GET /api/v1/search` `SH-3`, real `os.cpus()` tick delta & Redis `INFO memory` `OQ-04`, shared `computeCurrentNetworkHealth` & `Alerts` queries `R-DATA-09`/`I-01`/`I-02`), shared `frontend/src/components/ui/{overlays,charts}.tsx` (Drawer, Modal, Toggle, SegmentedControl, ToastViewport, SVG `HealthGauge`, `DeviceSparkbars`, Chart.js 4 `BandwidthAreaChart` w/ PEAK marker plugin, `VelocityAreaChart`, monotone `SpikeCurveChart`, `SeverityDonutChart`), `frontend/src/pages/overview/index.tsx` (`OV-01…OV-30` matching `1 Network Overview - Current State.png`), and `ThresholdsDrawer.tsx` (`OV-30`/`UA-14` backed by `GET/PUT /api/v1/alert-rules`). Verified: BE `eslint` 0, `overview.test.js` 1/1 (`1.22s`: MISS->HIT 3s cache, alert counts equal `/alerts/summary`, snapshot RBAC `403`/`200`, global search); FE `tsc=0`, `eslint=0`, `vitest` 6/6 (`OverviewPage.test.tsx` asserts all 30 `OV-01..OV-30` `data-dm` IDs + opens Thresholds drawer), `vite build` clean.*
  Refs: DESIGN §5 (OV-01…30), P-17/P-18.
  Do: aggregated `/api/v1/overview` (cached 3 s) + socket events; page with all OV elements; Poll Now; Snapshot Report; platform metrics (CPU, Redis memory).
  AC: every OV id present with `data-dm` root and honest states; numbers equal PG-2/PG-5 where shared; the **Thresholds** button opens the Alert Thresholds drawer (OV-30, UA-14) backed by `GET/PUT /api/v1/alert-rules`.
  Verify: component tests + API tests.

- [x] **T-111 Devices page (PG-2) and details drawer** · L · deps T-101, T-019 — *Evidence (2026-12-08): enriched `getDevicesSummary` in `backend/src/services/inventory.js` with shared authoritative `computeCurrentNetworkHealth` (`I-01`/`R-DATA-09`), dynamic breadcrumb `crumbs`, Dual-PSU/Firmware-Compliance (Core vs Edge)/Incident-Tickets cards (`DV-20..22`), and enriched `getDeviceDetails` interfaces w/ latest `in_bps`/`out_bps`/`in_pps`/`out_pps`/utilization + 1h ICMP RTT history (`UA-6`). Built `frontend/src/pages/devices/{index,DeviceDrawer,DeviceModal}.tsx` matching `2 Device List Core Network.png` (`DV-01…DV-22`, `/` search shortcut, 8 chips incl. `Critical` & `Servers` incl. firewalls `OQ-03`, sortable table, red `.is-down` tint w/ warning/`wifi_off` glyphs, `0m (Offline)`/`0m (No ping)` & `ERR_TIMEOUT`/`UNREACHABLE`, pagination `I-06`, CSV/JSON export, 480px `UA-6` slide-over drawer, Admin `UA-5` Add/Edit modal w/ `R-SEC-18` authorization attestation). Verified: BE `eslint` 0, `inventory.test.js` 3/3 passed; FE `tsc=0`, `eslint=0`, `vitest` 7/7 passed (`pages.test.tsx` confirms all 22 `DV-01..22` IDs, `.is-down` styling, and exactly 1 fetch per page change), `vite build` clean.*
  Refs: DESIGN §6.1 (DV-01…22), UA-6.
  AC: all DV ids; export works; DOWN row styling; one data fetch per page change.

- [x] **T-112 Topology page (PG-3)** · L · deps T-109, T-019 — *Evidence (2026-12-08): built `frontend/src/pages/topology/{index,NetflowDrawer}.tsx`, wired lazy route in `App.tsx`, appended `.tp-*` full-bleed dark HUD canvas CSS to `global.css` (`TP-01…TP-16`, floating 268 px Topology Matrix, 3 layer toggles w/ `prefers-reduced-motion` guard disabling SVG `<animateMotion>`, zoom/pan, 4 collapsible group frames rendering 58 nodes smoothly, glowing 100G/10G/dashed redundant/red down links, bottom status strip w/ `DataStateChip` for empty discovery, `UA-7` 560 px Raw NetFlow/IPFIX/sFlow drawer, Admin-only `UA-8` right-click context menu + manual link modal). Verified: FE `tsc=0`, `eslint=0`, `vitest` 9/9 (`pages.test.tsx` asserts all 16 `TP-01..16` IDs, 58-node expansion, `prefers-reduced-motion` 0 particles, `UA-7` drawer fetch, Admin vs read-only `UA-8` menu), `vite build` clean (`2.04s`).*
  Refs: DESIGN §6.2 (TP-01…16), P-19, UA-7/8.
  AC: all TP ids; reduced-motion respected; 58 nodes smooth; admin context menu works.

- [x] **T-113 Logs page (PG-4)** · L · deps T-107, T-019 — *Evidence (2026-12-08): enriched `backend/src/{services,routes}/logs.js` (`dev:`/`trace:` tokens, `range=15m..7d`, `buffer_clean_pct`, `peak_eps`, Inspector `mac_address`/`subnet_label`/`incident_state`/`response_status`/`sla`), created `frontend/src/pages/logs/index.tsx` (`LG-01…LG-16` matching `4 Live Logs_ All Systems.png`), wired lazy route in `App.tsx`, and appended `.lg-*` CSS to `global.css` (severity chips, `/regex/` + token search w/ inline `R-SEC-11` validation, windowed table virtualization, auto-scroll ON/OFF pausing on scroll w/ buffered `"N new events"` chip, CSV/JSON export w/ `X-Log-Anonymized` toast, safe React syntax-colored JSON payload viewer, live SLA timer, role-aware Acknowledge/Escalate buttons, stacked `VelocityAreaChart`). Verified: BE `eslint` 0, `logs.test.js` 4/4 (`1.68s`); FE `tsc=0`, `eslint=0`, `vitest` 10/10 (`pages.test.tsx` confirms all 16 `LG-01..16` IDs, 220 rows virtualized to `<40` DOM rows, scroll pauses auto-scroll, Inspector `/ack` & `/escalate` wired), `vite build` clean (`2.20s`).*
  Refs: DESIGN §7.1 (LG-01…16).
  AC: all LG ids; virtualization; auto-scroll behavior; Inspector actions wired.

- [x] **T-114 Alerts page (PG-5)** · L · deps T-103, T-019 — *Evidence (2026-12-09): enriched `backend/src/{services,controllers,routes}/alerts.js` & `models/index.js` (`delta_1h`, `sweep_interval_sec`, 15-min 12 h severity spike buckets w/ peak cause, `scope`/`view=active|history`, `target` sort, `/assignees`), updated `charts.tsx` (`SpikeCurveChart` peak marker & `SeverityDonutChart` delta), created `frontend/src/pages/alerts/index.tsx` (`AL-01…AL-20` matching `5 Live Alerts Dashboard.png`), wired `App.tsx`, and appended `.al-*` CSS to `global.css` (chips, `⌘K` filter, `Ack Warnings`, donut + MTTR bar, `Active/History` `UA-13` toggle, live 1 s ticking elapsed timers, probe/impact/timeline detail, `UA-9` assign picker, strict 4-role RBAC w/ 0 enabled buttons for `user`, monotone spike curve `I-10`). Verified: BE `eslint` 0, `alerts.test.js` 3/3 (`2.31s`); FE `tsc=0`, `eslint=0`, `vitest` 12/12 (`pages.test.tsx` asserts all 20 `AL-01..20` IDs, `Active/History` toggle, monotone curve, `user` vs `triage` RBAC), `vite build` clean (`2.14s`).*
  Refs: DESIGN §7.2 (AL-01…19).
  AC: all AL ids including the Active/History toggle (AL-20, UA-13); live elapsed timers; actions respect roles (the `user` role sees no action buttons enabled); spike curve monotone.

- [x] **T-115 Settings page (PG-6) and user management** · L · deps T-017, T-101, T-103, T-019 — *Evidence (2026-12-09): added `backend/src/routes/users.js` (`GET/POST/PATCH/DELETE /api/v1/users` w/ `R-SEC-06` password complexity, `serializeUser` secret stripping, last-admin/self-lockout guard, & `invalidateUserPermCache` eviction), mounted in `backend/app.js`, extended `getSettings` in `backend/src/services/settings.js` with `storage` & honest `mfa` status (`OQ-10`), wired live `/api/v1/search` in `Topbar.tsx`, created `frontend/src/pages/settings/{index,SettingsModals}.tsx` (`ST-01…ST-25` matching `6 Settings Panel - Global Settings.png`, integer `REV n` + worker `SYNCED` `I-14`, dirty-state `Cancel / Reset to Defaults / Save`, `T-121` sweep interval & Discover Now button, Audit Trail drawer, write-only secrets), wired `App.tsx`, and appended `.st-*` CSS. Verified: BE `eslint` 0, `users.test.js` + `settings.test.js` 4/4 passed; FE `tsc=0`, `eslint=0`, `vitest` 13/13 (`ST-01..25` + dirty-patch `PUT /api/v1/settings`), `vite build` clean (`2.23s`).*
  Refs: DESIGN §7.3 (ST-01…25), UA-5/9/10.
  Do: nine panels, dirty-state form, Save/Cancel/Reset; users CRUD API + dialogs; subnets/devices add dialog with authorization; channels with Test; audit drawer.
  AC: all ST ids; revision/SYNCED reflects workers; secrets write-only.

- [ ] **T-116 Complete DEMO dataset and replay** · L · deps T-102…T-109
  Refs: SCHEMA §10, R-DATA-03, OQ-21.
  Do: implement the full seeder; deterministic replay ticker in worker (DEMO only); `DEMO_FREEZE=1`.
  AC: seeder test asserts every "Expected computed values" item; two runs identical; all pages show consistent numbers (R-DATA-09).
  Verify: seeder tests + cross-endpoint consistency test.

- [ ] **T-117 Data-quality states end to end** · M · deps T-110…T-115
  Refs: R-DATA-07, DESIGN §4.4, §8.8.
  Do: freshness calculation, `meta` on aggregates, chips wired in every DM element, collector status propagation.
  AC: stopping each collector flips the relevant chips; LIVE with no sources shows honest empty states (no zeros).
  Verify: resilience/UI tests.

- [ ] **T-118 Visual fidelity pass** · L · deps T-110…T-117
  Refs: WORKFLOW §8, DESIGN §11, P-25. (`BLOCKED-EXTERNAL` if images missing.)
  AC: all six pages pass pixel/structural checks; tokens re-sampled; evidence stored.

- [ ] **T-119 Protocol integration suite and real-device run** · M · deps T-104…T-109
  Refs: R-TEST-04, P-26, compose profile `test`.
  AC: simulator suite green in CI; real-device steps executed or recorded as `BLOCKED-EXTERNAL` with exact owner commands.

- [ ] **T-120 Legacy cleanup** · M · deps T-110…T-115
  Refs: R-CODE-02/05, R-BAN-02.
  Do: remove obsolete pages/routes (`RegisterPage`, old Dashboard/DeviceManagement) after confirming their functions exist in the new pages; remove unused dependencies (**not** `express-validator` or `pino-pretty`, which are retained core technology); verify file budget.
  AC: no dead code; budget met; build/tests green.

**GATE G1** (WORKFLOW §6) — then the checkpoint report and **STOP for owner review** (§6a).

---

# PHASE P2 — RELIABILITY AND OBSERVABILITY (gate G2)

- [ ] **T-201 OpenTelemetry** · M · Refs: R-OBS-02, P-22, OQ-11. Do: SDK bootstrap for api/worker/collector, BullMQ manual spans, `trace_id` into logs and `EventLogs`. AC: end-to-end trace visible; disabled via env cleanly.
- [ ] **T-202 Observability stack** · L · Refs: R-OBS-01/03…08, ARCH §11, P-23. Do: Prometheus config + rules, Grafana provisioning + dashboards JSON, Loki + Alloy, Tempo, exporters (node, mysqld, redis, cAdvisor), compose profile, `prom-client` metrics catalog on internal ports, `/metrics` isolation. AC: all ARCH §11 metrics and alerts present; dashboards load from files.
- [ ] **T-203 Retention, rollup retention, archive** · L · Refs: SCHEMA §12, R-DATA-15, R-REL-11. Do: `maintenance` jobs: chunked deletes, cold archive NDJSON.gz (+S3-compatible adapter when env present), storage allocation calculation, off-peak scheduling. AC: data older than limits removed in chunks; archive file valid; storage card correct.
- [ ] **T-204 SQL tuning and N+1 audit** · M · Refs: R-DB-08/09, P-24, SCHEMA §13. Do: EXPLAIN every pattern, index fixes via migrations, query-count tests, fragmentation check. AC: no `type=ALL` on large tables; before/after evidence.
- [ ] **T-205 Load, soak, leak, resource tests** · L · Refs: P-27, R-REL-06/09/10/11, NFR-PERF/SCALE. Do: run load/soak profiles; tune pools, buffers, limits; document results. AC: targets met or documented with measured limits and tuned settings; heap plateau; no TIME_WAIT/socket exhaustion; recovery tests pass.
- [ ] **T-206 Security audit suite** · M · Refs: R-SEC-*, R-TEST-09. Do: automated suites (role matrix, SSRF, JWT, headers, injection), dependency/secret/image scans in CI. AC: green; no fixable high/critical.
- [ ] **T-207 Continuous deployment and rollback** · M · Refs: R-INF-09, WORKFLOW §10. Do: `deploy.yml` (build, scan, push to GHCR, deploy hook, health check, rollback job). AC: workflow validated; rollback demonstrated on compose.
- [ ] **T-208 FIDO2 MFA (WebAuthn)** · L · Refs: OQ-10, ST-18, SCHEMA §3. Do: `@simplewebauthn/server` + browser lib (verify licenses/engines), registration/authentication ceremonies, `WebAuthnCredentials`, policy `security.mfa_enforced`. AC: ceremony tests; label shows `FIDO2 Enforced` only when enforced and enrolled.
- [ ] **T-209 Backup automation and restore drill** · M · Refs: R-DB-12, P-29. Do: scheduled backup job + retention; restore drill into scratch DB with integrity queries; RTO measured. AC: drill evidence stored.
- [ ] **T-210 TLS expiry and certificate monitoring** · S · Refs: R-SEC-14. Do: `noc_tls_cert_expiry_seconds` gauge + alert < 14 d; renewal procedure documented. AC: metric correct for the dev cert.

**GATE G2** (WORKFLOW §6) — then the checkpoint report and **STOP for owner review** (§6a).

---

# PHASE P3 — SCALE ROADMAP (gate G3; evaluation outputs only unless a trigger is met)

- [ ] **T-301 Multi-instance validation** · S · Refs: R-INF-06. Do: profile `scale` with 2 api replicas **and 2 worker replicas** + Nginx upstream; prove WebSocket delivery across replicas, one probe per device per bucket across workers (distributed worker scaling), and stateless behavior. AC: evidence; default deployment stays single-instance.
- [ ] **T-302 Kubernetes readiness checklist** · S · Refs: ARCH §15. Do: ADR-19 listing readiness gaps (probes, config, secrets, volumes, UDP exposure); **no manifests**. AC: ADR written.
- [ ] **T-303 API Gateway decision** · S · Do: ADR-20 evaluating triggers; decision recorded. AC: ADR + Decision Log line.
- [ ] **T-304 Time-series/analytics store thresholds** · M · Do: measure rollup query p95, storage growth, flow ingest ceiling; ADR-21 (VictoriaMetrics/ClickHouse: not now / trigger plan). AC: measurements attached.
- [ ] **T-305 gRPC decision** · S · Do: ADR-22 (no service boundary → not adopted). AC: ADR written.

**GATE G3** (WORKFLOW §6) — then the checkpoint report and **STOP for owner review** (§6a).

---

# FINAL PHASE (gate GF)

- [ ] **T-901 Final verification** · M · deps all. Do: run every gate again; `scripts/verify-chain.sh` (every DM id mapped to evidence); check R-BAN list; confirm file budget; confirm no secrets; coverage thresholds; update TODO. AC: clean report.
- [ ] **T-902 `DOKUMEN INFORMASI` folder** · L · deps T-901 (can start earlier per file). Refs: WORKFLOW §11, R-DOC-04/05. Do: create every file in the WORKFLOW §11 table with real, executed values. AC: each file has the template sections and executed verification outputs; `17-external-blockers.md` lists all `BLOCKED-EXTERNAL`.
- [ ] **T-903 Owner UAT dry run** · M · deps T-902. Do: perform PRD §14 steps yourself with `15-manual-verification.md`; fix any mismatch; store evidence. AC: all steps pass or are documented as blockers.
- [ ] **T-904 README rewrite** · S · Refs: R-DOC-03, D-17. Do: accurate README (what works, how to run DEMO/LIVE, links to docs, license, security notes, status). AC: no unverified claims.

**GATE GF** — final checkpoint report in Indonesian (WORKFLOW §6a) that also contains (AGENTS §7 evidence style): summary of tasks, blockers list, Decision Log highlights, how to start DEMO and LIVE.

---

## Defect task template (use for anything found during review)

```
- [ ] **T-fix-<n> <title>** · <size> · deps <task>
  Refs: <evidence, rule, doc>
  Do: <reproduce with a failing test, fix root cause>
  AC: <test passes; related suites pass; docs updated>
```
