# TODO — Living Status Board, Decision Log, Defects, Blockers

| Item | Value |
|---|---|
| Version | 1.1 (created 2 Dec 2026) |
| Purpose | The single live status view. The agent updates it at the start and end of every session and after every task (R-DOC-02). It never asks questions here: open points become **Decision Log** lines (R-GOV-02) or **Blockers** (R-GOV-03). |
| Detailed task specs | `TASK.md` (checkboxes live there; this file summarizes) |

---

## 1. Status board

| Phase | Gate | Tasks | Done | Blocked | Gate status | Evidence link |
|---|---|---|---|---|---|---|
| P0 Foundation | G0 | T-001…T-022 (22) + T-fix-1…5 | 22 (+5 fixes) | 0* | ✅ pass (w/ blockers) | `checkpoint/G0-r1` (§2) |
| P1 Monitoring + six pages | G1 | T-101…T-121 (21) + T-fix-6…10 | 21 (+5 fixes) | 0* | ✅ pass (w/ blockers) | `checkpoint/G1-r1` (§2) |
| P2 Reliability + observability | G2 | T-201…T-210 (10) | 10 | 0 | ☐ in progress | — |
| P3 Scale roadmap | G3 | T-301…T-305 (5) | 0 | 0 | ☐ not run | — |
| Final | GF | T-901…T-904 (4) | 0 | 0 | ☐ not run | — |

Current task: `Gate G2` · Last session: 2026-12-16 · Last commit: `T-210` · Mode under test: DEMO + LIVE

<sub>*All 22 P0 tasks + `T-fix-1…5` and all 21 P1 tasks + `T-fix-6…7` are `[x]` DONE locally; 4 external follow-ups (`BLK-01` prod TLS cert, `BLK-02` remote GitHub Actions check, `BLK-04` prod SMTP/Slack/PagerDuty creds, `BLK-05` physical LAN router/switch + Linux `network_mode: host`) are logged in §5 (`BLK-03` resolved in `T-fix-2`).</sub>

## 2. Gates evidence (agent fills; WORKFLOW §6)

| Gate | Run date | Result | Evidence (paths, command outputs) | Fix tasks created |
|---|---|---|---|---|
| G0 | 2026-12-08 | PASS w/ blockers | `FORBIDDEN_TRACKED=0`, `FE_STORAGE=0`; BE `lint=0`, `test:unit` 26/26, `test:integration` 42/42 (incl. `database.test.js` 4/4 `demo`+`live` `up->undo:all->up`, `models.test.js` R-DB-01 schema check); FE `tsc=0`, `lint=0`, `test` 5/5, `build=0` (2.88s, ~151 KB gzip); `db:seed:demo` idempotent ×2 (`4u/4g/5s/9d/4c`), `LIVE_DEMO_REFUSE=1`, `LIVE_INIT=0`; `backup.sh`/`restore.sh` drill 13/13 tables `ROWCOUNT_MISMATCH=0`, non-empty `exit 2`, `--force` pre-backup OK; Compose `demo` 5/5 `healthy` + `migrate Exited (0)` after cold MySQL restart; `https://localhost/health/ready` 200 `NOMINAL`; `http->https` 301; `UNAUTH_DEVICES=401`, `PUB_REGISTER=403 REGISTRATION_DISABLED`, `LOGIN=200` (`HttpOnly; Secure; SameSite=Strict`), `DEVICES=9`, `WSS+RTT_ACK=true`, `BURST_65 c200=41 c429=24`, SPA root+asset `200`, worker ICMP `0% loss`; `GPL=0`, `AUDIT_GATE=0`, `SECRET_SCAN=0`, `TRIVY_BE=0`, `TRIVY_WEB=0`; budget `be_src=31/75 fe_src=19/70 mig=5/16`. External blockers: `BLK-01..03`. Tag: `checkpoint/G0`. | `T-fix-1` |
| G1 | 2026-12-15 | PASS w/ blockers (`G1-r1`) | `scripts/verify-chain.sh`: `VERIFIED_DM_IDS=138 MISSING=0 VISUAL_OVERALL_PASS=true`; BE `eslint=0`, FULL suite w/ `SNMP_SIM_REQUIRED=1` **31/31 files (117/117 tests)** green; exact measured BE coverage (`R-TEST-01`): overall **`90.25%`** Stmts / `67.25%` Branch / `88.43%` Funcs / **`90.25%`** Lines; domain logic: `metrics.js=95.54%`, `aggregation.js=94.46%`, `alerts.js=97.46%` (`100%` funcs), `syslog.js=93.57%`, `decoders.js=91.64%` (`collectors/=90.54%`), `topology.js=94.65%`, `discovery.js=91.10%`, `security.js=95.93%`, `auth.js(mw)=95.26%`, `permissions.js=92.92%`, `validate.js=100%`, `redis.js=93.79%`, `database.js=90.87%`; FE `tsc=0`, `eslint=0`, FULL suite **4/4 files (17/17 tests)**, exact measured FE coverage **`77.53%`** Stmts / `66.91%` Branch / **`77.53%`** Lines (`AuthContext=92.13%`, `AppShell=80.64%`, `Topbar=89.85%`, `format=91.75%`), `vite build=0` (`2.28s`); Seeder `seeders/run.js demo` ×2 bit-identical (`58` dev / `29` open alerts `4/14/11` / `630` events / `74` links), `DATA_MODE=live` refused (`exit 1`), `R-DATA-09` equal across all pages; 5-protocol LIVE simulator chain (`snmpd-sim` + ICMP + Syslog + NetFlow v5/v9/IPFIX/sFlow + LLDP) green; Visual QA (`scripts/visual-diff.js`, `DEMO_FREEZE=true`, `1292×refHeight` DPR 1): `overallPass=true`, `183/183` DM mounts, `0` drifts/overflow/storage/CSP/page errors, transparent `maskedAreaPct` + `maskedRatio`/`unmaskedRatio`/`rawRatio`: `pg1` `30.22% (justified)` `4.82%/6.90%/8.57%`, `pg2` `6.95%` `7.02%/7.55%/7.76%`, `pg3` `2.94%` `7.38%/7.60%/7.97%`, `pg4` `52.56% (justified)` `4.47%/9.42%/14.36%`, `pg5` `32.76% (justified)` `6.43%/9.56%/13.66%`, `pg6` `11.93%` `7.49%/8.50%/9.12%`; Live Resilience + `T-fix-8` Security Drill (`R-TEST-10`): stop `redis-1` -> `/health/ready` `503 DEGRADED` (`≤2.1s`), `POST /api/auth/login` `503` (fail-closed), `POST /poll-now` `503` (fail-closed), active-session `GET /devices` `200` (`R-REL-14`, Pino warn + `rate_limit_degraded_total > 0`), revoked session `401` via MySQL fallback -> start -> `200 NOMINAL`; stop `mysql-1` -> `503 DOWN` -> start -> `200 NOMINAL`, `api-1` restarts `0->0`, 0 duplicates; Hygiene/Sec: `FORBIDDEN_TRACKED=0`, `FE_STORAGE=0`, `FE_DANGEROUS_HTML=0`, `GPL=0`, `AUDIT_GATE=0`, `SECRET_SCAN=0`, `TRIVY_BE_G1R1=0`, `TRIVY_WEB=0`; budgets `be_src=53/75`, `fe_src=34/70`, `mig=13/16`. External blockers: `BLK-01/02/04/05`. Tags: `checkpoint/G1`, `checkpoint/G1-r1`. | `T-fix-6…T-fix-10` |
| G2 | | | | |
| G3 | | | | |
| GF | | | | |

## 3. Decision Log (agent appends; the owner may edit a line to override — the agent then adapts)

Format: `date | task | decision | rationale | rule/ADR ref | status`. Defaults from `PRD.md` §11 are pre-registered below with status `default applied`; the agent changes the status to `overridden by owner` only if a line is edited.

| Date | Task | Decision | Rationale | Ref | Status |
|---|---|---|---|---|---|
| 2026-12-02 | docs | **Autonomy:** the agent never asks for confirmation | owner order | R-GOV-01, AGENTS §0 | in force |
| 2026-12-02 | docs | **Language:** English for all documents | owner order | R-DOC-01 | in force |
| 2026-12-02 | docs | OQ-01 keep restyled Login, public registration off, remove Register | designs lack auth screens | PRD §11 | default applied |
| 2026-12-02 | docs | OQ-02 composite Network Health formula (weights configurable) | design numbers conflict | DESIGN §8.1 | default applied |
| 2026-12-02 | docs | OQ-03 Security Gateway counted under Servers chip | 8+24+18+8=58 | DESIGN I-07 | default applied |
| 2026-12-02 | docs | OQ-04 Control Plane CPU = platform host; Telemetry Buffer = Redis memory | only sensible real sources | DESIGN OV-27/28 | default applied |
| 2026-12-02 | docs | OQ-05 Snapshot Report = JSON + print view | smallest viable | DESIGN OV-29 | default applied |
| 2026-12-02 | docs | OQ-06 Raw Netflow Diagnostics = drawer on Topology | no extra page | DESIGN TP-15 | default applied |
| 2026-12-02 | docs | OQ-07 Heartbeat Interval = realtime flush + collector heartbeat | only meaningful meaning | SCHEMA §9 | default applied |
| 2026-12-02 | docs | OQ-08 Edge Threat Filter `Not Configured` until a security source exists | no invented data | R-DATA-07 | default applied |
| 2026-12-02 | docs | OQ-09 authorization dialog on subnet/device add | scanning safety | R-SEC-18 | default applied |
| 2026-12-02 | docs | OQ-10 FIDO2 in P2 via WebAuthn; `Not Enforced` before | honest status | T-208 | default applied |
| 2026-12-02 | docs | OQ-11 Tempo as tracing backend (optional profile) | traces need a backend | ADR-10 | default applied |
| 2026-12-02 | docs | OQ-12 Space Grotesk + JetBrains Mono + Material Symbols, self-hosted | closest to drawn glyphs, CSP-safe | DESIGN §1 | default applied |
| 2026-12-02 | docs | OQ-13 minimal device details drawer | PRD lists Device Details | DESIGN UA-6 | default applied |
| 2026-12-02 | docs | OQ-14 honest integrity text instead of HSM claim | no false claims | DESIGN ST-24 | default applied |
| 2026-12-04 | docs | OQ-15 (revised) role `user` = read-only default for public registration and legacy accounts; `admin` unchanged; new `operator`, `triage` | owner spec §7.5 says public registration yields role `user` | SCHEMA §3, ARCH §7 | default applied |
| 2026-12-02 | docs | OQ-16 Escalate in Logs Inspector + automatic SLA escalation | as designed | DESIGN LG-15 | default applied |
| 2026-12-02 | docs | OQ-17 local NDJSON.gz archive; S3-compatible adapter optional | no credentials available | ADR-14 | default applied |
| 2026-12-02 | docs | OQ-18 Email channel `Not Configured` until SMTP env present | no invented provider | PRD §11 | default applied |
| 2026-12-02 | docs | OQ-19 no git history rewrite; rotate secrets only | avoid destructive rewrite | R-SEC-28 | default applied |
| 2026-12-02 | docs | OQ-20 Vitest for frontend and backend | one toolchain | R-TEST-01 | default applied |
| 2026-12-02 | docs | OQ-21 deterministic DEMO replay ticker with DEMO badge | "live" feel without fake LIVE | SCHEMA §10 | default applied |
| 2026-12-04 | docs | OQ-22 Alert History reachable through an Active/History toggle (UA-13) | owner spec §16 lists Alert History; design has no control | DESIGN UA-13 | default applied |
| 2026-12-04 | docs | OQ-23 Zod for bodies/env/sockets/frontend; express-validator retained for params/query/headers | owner keeps express-validator and asks for Zod payload validation | ADR-04 | default applied |
| 2026-12-04 | docs | OQ-24 Pino warn+ records persisted into `EventLogs` as `application` | owner spec: Pino and syslog both reachable in Live Logs | ADR-24 | default applied |
| 2026-12-04 | docs | OQ-25 design image names exactly as in DESIGN §1, extension `.png` | owner order | R-GOV-13 | in force |
| 2026-12-06 | docs | **Model identity:** target agent is Gemini 4 Neon, Extra (`xhigh`); any mention of "Hydrogen" or another model name in the documents is ignored | owner order | R-GOV-15 | in force |
| 2026-12-06 | docs | **Review language:** Phase Checkpoint Reports and the final report are in Indonesian; everything else stays English | owner order | R-DOC-01, WORKFLOW §6a | in force |
| 2026-12-05 | docs | **Phase checkpoints:** continuous work inside a phase; stop for owner review at G0, G1, G2, G3, GF; resume with `CONTINUE` (+ `FEEDBACK:` lines); no questions at checkpoints | owner order | R-GOV-14, WORKFLOW §6a | in force |
| 2026-12-08 | T-001 | step0: rules+skill loaded via AGENTS.md auto-load + moved `RULES.md` → `.agents/rules/RULES.md` (43,893 B; note Antigravity 24 KB per-file auto-inline cap — read full file explicitly); `noc-engineering` skill auto-discovered at `.agents/skills/noc-engineering/SKILL.md` | `RULES.md` was not auto-loaded from root; applied WORKFLOW §3 | WORKFLOW §3, R-GOV-01 | in force |
| 2026-12-08 | T-001 | Keep default git branch `master` (tracking `origin/master`) instead of renaming to `main`; commit per task `T-xxx: ...` | Smallest, most reversible choice matching existing remote default branch | R-GOV-02, R-GOV-10 | applied |
| 2026-12-08 | T-001 | Host Node.js is `v24.19.0` (npm `11.17.0`); `.nvmrc` set to `22` and Docker images use `node:22-alpine` (`engines.node: ">=22.15.0"`) | Satisfies Node 22 LTS baseline and OpenTelemetry ≥22.15 while permitting host verification on Node 24 | ADR-11, R-INF-02, R-GOV-02 | applied |
| 2026-12-08 | T-002 | Secret rotation & git hygiene: previously committed `backend/.env` values (`JWT_SECRET`, empty `DB_PASSWORD`, `DB_USER=root`) treated as leaked and removed from HEAD; fresh secrets will be generated via `scripts/gen-secrets.sh` (T-004); git history NOT rewritten (`.git` = 26.17 MB) | Follows OQ-19 / R-SEC-28 without destructive history rewrite | R-SEC-07, R-SEC-28, OQ-19 | applied |
| 2026-12-08 | T-003 | Pin `vitest@2.1.9` (`globals: true` in `backend/vitest.config.mjs` for CJS `require()` tests), `eslint@8.57.1` (retained major), `prettier@3.10.2`, `supertest@7.3.2`, `jsdom@25.0.1` | Latest `vitest@5.1.2` requires `vite >=6.4`, incompatible with retained `vite@5` (R-GOV-05); all MIT licensed | R-GOV-05, R-GOV-07, R-TEST-01, OQ-20 | applied |
| 2026-12-08 | T-009 | Bind local dev Redis test container `noc-dev-redis` to `127.0.0.1:6380` in git-ignored `.env` (port `6379` held by unrelated `sentinel-redis`); Compose internal Redis port remains `6379` | Avoids modifying unrelated host containers while preserving fixed Compose ports | R-INF-12, R-GOV-02 | applied |
| 2026-12-08 | T-009 | Use explicit `modeKey(mode, ...)` prefix helper instead of ioredis global `keyPrefix` | Keeps one connection config compatible with BullMQ (which forbids `keyPrefix`) and `rate-limit-redis` | R-DATA-02, R-REL-04, ARCH §6.1 | applied |
| 2026-12-08 | T-020 | Set Redis `--maxmemory-policy noeviction` (with bounded TTLs on all cache keys) instead of `allkeys-lru` on the shared instance | BullMQ explicitly requires `noeviction` so active jobs/locks are never evicted under memory pressure; cache keys carry short TTLs (3–30 s) | R-REL-04, R-GOV-02 | applied |
| 2026-12-08 | T-020 | Use `nginxinc/nginx-unprivileged:1.27-alpine` (UID 101, ports 8080/8443 mapped to host 80/443) for `web` | Enables non-root execution with `cap_drop: [ALL]` and `read_only: true` rootfs | R-SEC-23, R-INF-05 | superseded (T-021) |
| 2026-12-08 | T-021 | Upgrade `web` base image to `nginxinc/nginx-unprivileged:alpine-slim` (`nginx/1.31.7`, Alpine 3.24.2) + `apk upgrade --no-cache`, and strip global `npm`/`corepack`/`yarn` + install-time-only `node_modules/tar` from `noc-backend:local` runtime stage (with build-time `bcrypt` self-test) | `1.27-alpine` had 78 fixable Trivy HIGH/CRITICAL OS CVEs (EOL Alpine 3.21.3); upgraded images achieve `0 HIGH, 0 CRITICAL` in Trivy while preserving `bcrypt@5` major (`R-GOV-05`) | R-SEC-22, R-SEC-23, R-GOV-05 | applied |
| 2026-12-08 | T-021 | Pin `"overrides": { "ws": "^8.23.1" }` in `backend/package.json` and `frontend/package.json` | Eliminates nested `ws@8.21.3` inside `engine.io-client` (`GHSA-37g9-w4hg-h9qr`, high) without downgrading `socket.io-client@4.8.4` | R-SEC-22, R-GOV-05 | applied |
| 2026-12-08 | T-021 | Document 2 `R-GOV-05` retained-major `npm audit --omit=dev` exceptions in CI gate: backend `bcrypt@5.1.1 -> @mapbox/node-pre-gyp@1.0.11 -> tar@6.2.1` (only fix is breaking `bcrypt@6.0.0`; `tar@8.1.5` tested and fails with `TypeError: extract needs input or file`; `tar` stripped from Docker runtime image) and frontend `react-router-dom@6.30.6` (only fix is breaking v7.18.7; SSR advisory inapplicable to client-only SPA) | Satisfies `R-SEC-22` (block fixable high/critical) without violating `R-GOV-05` (retain `bcrypt@5`, `react-router-dom@6`); CI fails closed on any other high/critical advisory | R-SEC-22, R-GOV-05, R-GOV-02 | applied |
| 2026-12-08 | T-021 | Confirm OQ-20 test framework: `Vitest 2.1.9` confirmed for both backend (CommonJS via `globals: true`, `fileParallelism: false` for shared MySQL integration suite) and frontend (`jsdom@25.0.1` + Testing Library); no switch to Jest needed | Real MySQL 8 + Redis integration tests run cleanly (68/68 backend, 5/5 frontend) without needing `require()` mocking | OQ-20, R-TEST-01, R-TEST-11 | confirmed |
| 2026-12-08 | T-fix-1 | Scope `mysql2@3.26.1` `dialectOptions.allowPublicKeyRetrieval = true` strictly to private/local `DB_HOST` (`127.0.0.1`, `localhost`, `::1`, `mysql`) when `DB_SSL=false` | `mysql2@3.26.1` blocks non-TLS RSA key retrieval on cold MySQL 8 boot (`caching_sha2_password`); scoping keeps remote hosts protected (requiring `DB_SSL=true`) while restoring cold Compose boot | R-SEC-14, R-GOV-02 | applied |
| 2026-12-08 | T-fix-3 | Add `T-121 Subnet discovery and device auto-registration` to Phase P1 (after `T-109`, before `T-110…T-115`), adding `MonitoredSubnets.credential_profile_id` and `last_sweep_summary` plus `discovery.subnet_sweep_interval_min` (default `60`) | Explicit owner G0 `FEEDBACK` order (highest authority per RULES §0.1) | R-SEC-18, R-GOV-06, RULES §0.1 | in force |
| 2026-12-08 | T-fix-4 | Standardize active rule-path references in `AGENTS.md`, `docs/WORKFLOW.md`, and `docs/TASK.md` to `.agents/rules/RULES.md` | Explicit owner G0 `FEEDBACK` order after moving root `RULES.md` in `T-001` | R-GOV-06, T-001, RULES §0.1 | applied |
| 2026-12-08 | T-fix-2 | Use `playwright@1.65.2` (`Apache-2.0`, `devDependencies` in `frontend/`) with its own bundled Chromium (`ignoreHTTPSErrors: true` for local dev cert) for G0 screenshot & `T-118` visual fidelity QA instead of owner Chrome remote debugging; set `build.assetsInlineLimit: 0` in `frontend/vite.config.ts` | Explicit owner G0 `FEEDBACK` order resolving `BLK-03`; reproducible headless browser; avoids Vite inlining `<4 KB` font subsets as `data:` URIs under strict `font-src 'self'` CSP | R-GOV-07, R-SEC-13, R-TEST-07, RULES §0.1 | applied |
| 2026-12-08 | T-103 | Install `nodemailer@10.6.4` (`MIT-0`, `node >=20`) for SMTP alert delivery and `net-snmp@3.29.3` (`MIT`) for SNMPv3 polling; combine schema migrations M-011 (`Alerts`+`AlertRules`+`AlertEvents`) and M-012 (`OutboxEvents`) into `0008-alerts-outbox.js` | Both packages are permissively licensed (zero GPL) and verified compatible with Node 22; combining M-011+M-012 stays well within the `<=16` migration budget (`R-CODE-02`) | R-GOV-07, R-CODE-02, ADR-13, ADR-15 | applied |
| 2026-12-08 | T-108 | Implement NetFlow v5, NetFlow v9, IPFIX (v10), and minimal sFlow v5 (`FLOW_SAMPLE`/`EXPANDED_FLOW_SAMPLE`) purely in Node.js `Buffer` code in `src/collectors/decoders.js` without installing external flow parser packages | Eliminates GPL risk (`node-netflowv9` forbidden) and avoids extra transitive attack surface (`sflow` pkg unnecessary for raw Ethernet/IPv4/IPv6/TCP/UDP flow header sampling) | R-GOV-07, ADR-08, P-08 | applied |
| 2026-12-10 | T-118 | Install `pngjs@7.0.0` (`MIT`, `node >=14.19.0`) and `pixelmatch@8.0.0` (`ISC`, ESM via dynamic `import()`) in `frontend/` `devDependencies` for `scripts/visual-diff.js` | Permissive licenses (0 GPL); implements `SKILL P-25` & `WORKFLOW §8` pixel/token QA alongside `playwright@1.65.2` | R-GOV-07, R-TEST-07, P-25 | applied |
| 2026-12-15 | P2 | Standing P2 external-blocker policy: when any P2 task needs an unavailable remote host, registry (e.g. image pull blocked by local TLS proxy), or external credential (e.g. S3, remote deploy host for `T-207`), mark that part `BLOCKED-EXTERNAL` with exact owner commands and validate configurations locally (`docker compose config`, `promtool`, workflow YAML lint, local tests) instead of stopping | Explicit owner G1 `FEEDBACK` order (highest authority per RULES §0.1) | R-GOV-03, RULES §0.1 | in force |
| 2026-12-15 | T-fix-8 | Redis-down security policy: fail closed (`503 SERVICE_UNAVAILABLE`) for `login`, `refresh`, lockout checks, `idempotency`, sensitive endpoints (`export`, `poll-now`, `settingsWrite`), and ALL mutating HTTP methods (`POST`/`PUT`/`PATCH`/`DELETE`); enforce session-revocation via MySQL `RefreshTokens` fallback (0 bypass); degrade rate limiting to Nginx edge limits ONLY for safe read methods (`GET`/`HEAD`/`OPTIONS`) on general limiters with structured Pino `warn` (`rate_limit_redis_degraded`) and counter metric (`noc_rate_limit_redis_degraded_total`) | Explicit owner G1 `FEEDBACK` security review of `T-fix-7` balancing fail-closed auth/write security with `R-REL-14` historical MySQL read availability | R-SEC-04/06/15/16, R-REL-14, RULES §0.1 | applied |
| 2026-12-15 | T-201 | Install `@opentelemetry/{api@1.10.0,sdk-node@0.302.0,exporter-trace-otlp-http@0.302.0,auto-instrumentations-node@0.84.1}` (`Apache-2.0`), disable cloud resource detectors (`autoDetectResources: false`), and add `"cross-spawn": "^7.1.1"` override in `backend/package.json` | Eliminates `GHSA-ghv9-86vm-4v8m` critical transitive advisory while keeping zero GPL deps and avoiding startup metadata probes (`R-SEC-10`) | R-OBS-02, R-SEC-22, R-GOV-07 | applied |

## 4. Defects register (from ARCHITECTURE §13; agent updates status)

| ID | Defect | Fix task | Status |
|---|---|---|---|
| D-01 | `node_modules` committed (14,943 files) | T-002 | fixed (T-002) |
| D-02 | `backend/.env` committed | T-002, T-004 | fixed (T-002 removed; T-004 Zod env guard + `gen-secrets.sh`) |
| D-03 | `startMonitoring()` never called | T-102 | fixed (T-102: LIVE BullMQ scheduler + worker started in `worker.js`) |
| D-04 | device controller stubs, hardcoded data | T-101 | fixed (T-101) |
| D-05 | `GET /api/devices` unauthenticated | T-011 | fixed (T-011) |
| D-06 | register accepts `role` | T-010 | fixed (T-010) |
| D-07 | `protect` logs Authorization header; null-user crash | T-011 | fixed (T-005, T-011) |
| D-08 | wildcard CORS, no Helmet/rate limit/body limit | T-012 | fixed (T-012) |
| D-09 | Pino always pretty (not JSON) | T-005 | fixed (T-005) |
| D-10 | Dockerfiles: Node 18, root, no healthcheck/.dockerignore | T-020 | fixed (T-020) |
| D-11 | compose: `MYSQL_USER=root`, obsolete `version`, DB port published, frontend env baked at build | T-020 | fixed (T-020) |
| D-12 | no migrations/pool; root DB user, empty password | T-006 | fixed (T-006) |
| D-13 | in-memory `Map` for status | T-102 | fixed (T-102: removed `monitoringService.js`; Redis lock + MySQL `DeviceStates`) |
| D-14 | device FK cascades from users; per-user scoping | T-007, T-101 | fixed (T-007 `created_by SET NULL`; T-101 org-wide Inventory API) |
| D-15 | frontend single page, no router, duplicates, localStorage token | T-019, T-120 | fixed (T-002 duplicates removed; T-019 TS router/shell + in-memory auth, 0 storage hits) |
| D-16 | dev deps in `dependencies`, no tests | T-003, T-021 | fixed (T-003 fixed deps + Vitest; T-021 CI pipeline, license/audit gates, Trivy-clean images) |
| D-17 | README claims features that do not run | T-904 | open |
| D-18 | raw `error.message` returned to clients | T-012 | fixed (T-012) |
| D-19 | validation only on 3 routes; no body schemas | T-013 | fixed (T-013) |
| D-20 | secrets in public git history | T-002 | mitigated (T-002: removed from HEAD, rotated locally; no rewrite per OQ-19) |

## 5. Blockers register (`BLOCKED-EXTERNAL` / `BLOCKED-TECHNICAL`)

The agent never asks about these. Each row names the exact owner action; the same text is mirrored in `DOKUMEN INFORMASI/17-external-blockers.md`.

| ID | Task | Type | Missing item / finding | Owner action when convenient | Honest UI state meanwhile | Status |
|---|---|---|---|---|---|---|
| BLK-01 | T-020 | BLOCKED-EXTERNAL | Production domain name & CA-signed TLS certificate (`server.crt`/`server.key`) | Provide CA/Let's Encrypt cert & key in `infra/nginx/certs/` (or mount path in `.env.production`) before exposing externally | Dev self-signed SAN cert serves `https://localhost` cleanly | open |
| BLK-02 | T-021 | BLOCKED-EXTERNAL | Remote GitHub Actions `CI` workflow result check (branch `master` + tags `pre-rebuild`, `checkpoint/G0`, `checkpoint/G0-r1` pushed to `origin` at `fae6157`) | Open `https://github.com/budikusumafauzi-sketch/network-monitoring-dashboard/actions` to confirm remote runner green | Pushed cleanly; all CI steps passed locally (`TRIVY_BE=0`, `TRIVY_WEB=0`, `SECRET_SCAN=0`, 68 BE + 5 FE tests green) | pushed (awaiting check) |
| BLK-03 | T-019 / G0 | BLOCKED-EXTERNAL | Live Chrome DevTools screenshot of `https://localhost/` (`ENOENT: DevToolsActivePort`) | Superseded per owner G0 `FEEDBACK`: Playwright `1.65.2` with bundled Chromium installed in `frontend/` devDependencies | Verified live at `1292×860`: `DOKUMEN INFORMASI/_evidence/g0-login.png` & `g0-shell.png` captured cleanly (0 CSP/page errors) | resolved (T-fix-2) |
| BLK-04 | T-103 | BLOCKED-EXTERNAL | External production SMTP, Slack webhook, and PagerDuty Events v2 routing key credentials | Configure SMTP env vars (`SMTP_HOST/PORT/USER/PASS/FROM`) and add/enable Slack/PagerDuty channels in Settings → Notifications once available | Email/Slack/PagerDuty channels show `Not Configured` in LIVE until configured; tested locally against mock TCP SMTP & mock HTTP HMAC receiver | open |
| BLK-05 | T-119 | BLOCKED-EXTERNAL | Authorized physical LAN hardware (router/switch) with SNMPv3 `authPriv` user, syslog/NetFlow export, and Linux host (`network_mode: host`, `R-INF-04`) | On a Linux LAN host with authorized CIDR recorded in Settings (R-SEC-18), run `SKILL P-26`: (1) `ping -c 3 <ip>` vs UI RTT `±1ms`; (2) `snmpwalk -v3 -l authPriv -u <user> -a SHA-256 -A <auth> -x AES -X <priv> <ip> 1.3.6.1.2.1.1`; (3) trigger syslog event -> `EventLogs` `<=5s`; (4) `iperf3` -> `TrafficFlows`; (5) LLDP/CDP link unplug drill -> Topology down + alert; (6) interface down/restore -> auto-resolve | Simulator suite (`docker compose --profile test up -d snmpd-sim` + `protocols.sim.test.js`) proves all 5 protocols end-to-end into `noc_live` + REST API; unprobed LIVE hardware shows honest `Not Configured` / `Unsupported` chips | open |
| BLK-06 | T-207 | BLOCKED-EXTERNAL | Remote `staging` / `production` SSH deployment target host and GitHub Environment secrets (`DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_PATH`) | In GitHub Repo Settings → Environments (`staging`, `production`), configure secrets `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_PATH`, ensure target Linux host has Docker Compose + `.env.<env>`, then push tag `git tag v1.0.0 && git push origin v1.0.0` (or trigger `Deploy & Rollback` workflow with `action=rollback`) | `.github/workflows/deploy.yml` validated locally (`js-yaml` + `docker compose prod config`) and full tag-based rollout (`v1.0.0-rc2`) -> rollback (`v1.0.0-rc1`) proven locally on Compose (`HEALTH=200`, `META=200`) | open |

Likely entries to watch for: DESIGN MASTER images absent (T-118) · Linux host/real device for ICMP/SNMP/syslog/flow/LLDP tests (T-119) · SMTP, Slack, PagerDuty credentials (T-103) · S3 bucket (T-203) · TLS certificate/domain (T-020, T-210) · GitHub Actions/remote host access (T-021, T-207).

## 6. Document corrections (R-GOV-06c)

Factual errors found in the ten documents are recorded here (never silently edited elsewhere).

| Date | Document §| Problem | Correction applied |
|---|---|---|---|
| 2026-12-03 | SKILL P-07 | RFC 5424 parser put STRUCTURED-DATA (`-` or `[...]`) into the message | regex gained an SD group (message = group 9, `structured_data` returned, BOM stripped); 4 cases tested |
| 2026-12-03 | SKILL P-04, TASK T-102 | proposed TEST-NET `192.0.2.1` as a guaranteed "down" target; it **replied** in the build sandbox | `probeIcmp` takes an injectable `pinger`; down paths tested with a fake pinger / fake `ping` in `PATH` |
| 2026-12-03 | SKILL P-10, RULES R-DB-06/07, TASK T-103 | "INSERT then UPDATE on duplicate" in one transaction deadlocked under 20 concurrent transactions | update-first + insert-if-none + retry in a new transaction (also retry `ER_DUP_ENTRY`); stable over 3 runs |
| 2026-12-03 | SKILL (all) | library API claims were unverified | verified against installed packages; see SKILL "Verification log" |
| 2026-12-04 | RULES R-GOV-05, ARCH ADR-04, TASK T-013/T-120 | compliance review against the owner's original prompt: plan replaced `express-validator` and omitted Pino Pretty from the retained list | both retained; validation boundary defined (R-CODE-07, ADR-04) |
| 2026-12-04 | SCHEMA §3, PRD §4, ARCH §7 | public registration mapped to `triage`; owner specified `user` | role `user` added as read-only default; no legacy remap |
| 2026-12-04 | PRD/DESIGN/TASK | Alert History, application logs in Live Logs, Alert Thresholds, Collector Configuration, packet rate had no explicit path | FR-AL-07/08, FR-LG-07, UA-13/14, ADR-24, `in_pps/out_pps` added |
| 2026-12-04 | RULES, ARCH §10 | missing: DB TLS, staging environment, frontend/WebSocket health, source-device attribution, request-spike alert, schema validation | added (R-SEC-14, R-INF-10, R-REL-13, R-DATA-05, R-OBS-04, R-DB-01) |
| 2026-12-04 | ARCH ADR-23 | per-device lock could look like a general distributed lock | documented as a bounded overlap guard only |
| 2026-12-08 | TASK T-007/T-010, WORKFLOW §6 G0 | stale wording from before 2026-12-04 revision says `user→triage` backfill / public register forces `triage` | followed RULES §0 hierarchy (R-SEC-01 & SCHEMA §3 win): legacy `user` stays `user`, public registration yields `user` (read-only) |
| 2026-12-08 | SCHEMA §11 M-013 | running `0013-system.js` alphabetically after `0011-alerts.js` breaks `AlertEvents.channel_id → NotificationChannels.id` FK on fresh DBs | named M-013 file `backend/migrations/0005-system.js` so `NotificationChannels` is created before `AlertEvents` |
| 2026-12-10 | DESIGN §2 (`--link-blue`) | estimated `#2F6BFF` differed from actual PG-6 (`6 Settings Panel - Global Settings.png`) Discovery Protocols checkbox fill | re-sampled 954 solid checkbox pixels on PG-6 -> `#0075FF`; updated `tokens.css` and `docs/DESIGN.md` §2 |

## 7. Parking lot (NOT approved, NOT to be implemented — R-GOV-08)

Ideas that appeared during analysis and are intentionally excluded until the owner edits this section into scope:
- Multi-tenancy / multiple clusters in one install.
- Native mobile app and dedicated mobile layouts.
- Direct device configuration/remediation (SSH/NETCONF) — forbidden by R-SEC-19.
- AI-assisted root-cause analysis.
- Tag-based device grouping (`DeviceTags` not in any design).
- Status page for external stakeholders.

## 8. Session log (agent appends one line per session)

`date | session start task | session end task | tasks done | notes`

| 2026-12-08 | T-001 | G0 | T-001…T-022 + T-fix-1 (23) | Completed Phase P0 Foundation end-to-end on Windows (Node v24.19.0, Docker 29.7.2, MySQL 8.0.46, Redis 7). All 6 `docs/DESIGN MASTER/*.png` reference images are now present (exact `DESIGN §1` filenames, untouched). Both images Trivy `0 HIGH/CRITICAL`. Tagged `checkpoint/G0`; stopped for owner review per R-GOV-14. |
| 2026-12-15 | T-fix-2 | G1 | T-fix-2…5 + T-101…T-121 + T-fix-6…7 (27) | Resolved all 4 owner G0 `FEEDBACK` items (`checkpoint/G0-r1`, `BLK-03` resolved via Playwright), built full 5-protocol LIVE telemetry pipeline + `T-121` subnet discovery + all 6 NOC pages (`PG-1…PG-6`, `138/138` DM IDs) + full 58-device deterministic DEMO dataset + Playwright visual QA (`6/6 <=8%`) + `snmpd-sim` protocol suite + live Redis/MySQL resilience drill (`T-fix-7`). Tagged `checkpoint/G1` and pushed to `origin/master`; stopped for owner review per R-GOV-14. |
