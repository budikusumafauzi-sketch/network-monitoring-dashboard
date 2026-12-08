# RULES — Mandatory Project Rules for the Network Monitoring Dashboard

| Item | Value |
|---|---|
| Document version | 1.1 (2 Dec 2026) |
| Applies to | Every coding agent (target: Google Antigravity, Gemini 4 Neon, Extra thinking level) and every contributor |
| Nature | **Normative.** **MUST / MUST NOT** = not negotiable. **SHOULD** = strong default; deviation needs a written reason. |
| Related documents | `AGENTS.md` (how the agent works), `docs/PRD.md`, `docs/ARCHITECTURE.md`, `docs/SCHEMA.md`, `docs/DESIGN.md`, `docs/WORKFLOW.md`, `docs/TASK.md`, `docs/TODO.md`, `.agents/skills/noc-engineering/SKILL.md` |

Every rule has an ID (`R-…`). Agent reports MUST cite the rule IDs behind any non-trivial decision.

---

## 0. Authority hierarchy and conflict resolution

Priority when two sources conflict (lower number wins):

1. The owner's most recent instruction in conversation (this includes the Autonomy Directive, R-GOV-01).
2. `RULES.md` (this document).
3. Images in `docs/DESIGN MASTER/` (visual and UI-feature reference).
4. `docs/PRD.md` (what to build), then `docs/ARCHITECTURE.md` and `docs/SCHEMA.md` (how).
5. `AGENTS.md`, `docs/WORKFLOW.md`, `docs/TASK.md`, `docs/TODO.md`, SKILL.
6. Existing code in the repository (lowest: existing code is **not** a source of truth; much of it is broken — see `docs/ARCHITECTURE.md` §13).

## A. Governance and scope

- **R-GOV-01 (Autonomy Directive — owner order).** The agent MUST NOT ask the owner for confirmation, permission, approval, or clarification before doing any work. Permission for everything within the scope of this project is **already granted**. The agent MUST do the whole job. When something is ambiguous or missing, the agent follows the **Decide-and-Log protocol** (R-GOV-02), never a question. The only planned stops are the phase-gate review checkpoints (R-GOV-14), which are pauses for the owner to review, not questions.
- **R-GOV-02 (Decide-and-Log protocol).** For any open point: (1) use the default stated in `docs/PRD.md` §11 if one exists; (2) otherwise choose the option that is most secure, smallest in scope (File Economy), and most reversible; (3) record the decision, rationale, and date as one line in `docs/TODO.md` §Decision Log; (4) continue immediately. Conflicts between documents are resolved with §0, never by asking.
- **R-GOV-03 (External blockers).** If a task needs something only the owner or the outside world can supply (real device, credentials, domain/certificate, SMTP/Slack/PagerDuty account, S3 bucket, a reference image), the agent MUST NOT ask. It implements everything that does not depend on the missing item, shows the honest UI state (`Not Configured`, `Unsupported`, `No Data`, `Collector Disconnected`), marks the task part `BLOCKED-EXTERNAL: <exact missing item>` in `docs/TASK.md`, lists the exact owner action in `DOKUMEN INFORMASI`, and moves on. A blocked item is never faked.
- **R-GOV-04** The UI/UX of the six pages (PG-1…PG-6) MUST be preserved: no component, information, button, or concept removed, reduced, or replaced. Small additions that other rules require (DEMO/LIVE badge, data-state chips, subnet authorization dialog) are limited to those registered in `docs/DESIGN.md` §9.
- **R-GOV-05** Core technology MUST be kept (the owner's "existing technology to retain" list): React 18, Vite, React Router DOM, Axios, Chart.js, react-chartjs-2, Node.js, Express, Sequelize (ORM and QueryInterface), mysql2, MySQL 8, JWT, bcrypt, node-cron, ping, Pino, Pino Pretty (development output only), express-validator, Docker, Docker Compose, GitHub, GitHub Actions. Replacement requires an ADR in `docs/ARCHITECTURE.md` §14 (the agent writes the ADR itself; it does not ask). **Major** versions of existing dependencies MUST NOT be raised outside an explicit upgrade task.
- **R-GOV-06** The agent MUST NOT create, edit, rename, or overwrite anything in `docs/DESIGN MASTER/` (the owner's assets; the folder holds only the six images named in DESIGN §1, no README) nor the text of the ten project documents, **except**: (a) checkboxes and evidence in `TASK.md`/`TODO.md`, (b) ADRs and the decision log, (c) factual corrections proven wrong (logged in `TODO.md` §Document Corrections), (d) the command table in `AGENTS.md` §11 when real commands differ.
- **R-GOV-07** Every new technology MUST have: a technical reason, the UI need it serves, the result of `npm view <pkg> version license engines peerDependencies`, and an ADR entry. **GPL/AGPL/SSPL licenses are forbidden** (project is MIT). Already rejected: `node-netflowv9` (GPLv2, unmaintained since 2022).
- **R-GOV-08** Features that are not in the six designs MUST NOT be added. Exception: non-visual foundations required by this document (authentication, audit, health, backup).
- **R-GOV-09** Work MUST follow `docs/TASK.md` in dependency order and phase-gate order (G0→G1→G2→G3→GF). Do not skip phases and do not skip tasks: before a gate, every task of the phase is `[x]` with evidence or marked BLOCKED with proof.
- **R-GOV-10** One task = one logical commit (or small PR). Commit format: `T-xxx: imperative summary`.
- **R-GOV-11** Data/table/column deletion requires: a verified backup (or the `pre-rebuild` git tag for code), a reversible migration, and a migration note in the task. With those in place the agent proceeds without asking.
- **R-GOV-12** Limitations caused by devices, protocols, credentials, or infrastructure MUST be documented explicitly (honest status in UI, entry in `DOKUMEN INFORMASI`), not disguised.
- **R-GOV-14 (Phase checkpoints — owner order).** Work runs continuously **inside** a phase. When a phase's gate (G0, G1, G2, G3, GF) is green, or green except documented blockers, the agent records the evidence, tags `checkpoint/G<n>`, writes the Phase Checkpoint Report **in Indonesian** (WORKFLOW §6a), ends its turn with the exact Indonesian stop line, and does **not** start the next phase until the owner replies `CONTINUE`. Owner feedback arrives as `FEEDBACK:` lines in that reply; the agent turns each into a `T-fix` task, completes it with evidence, then proceeds. The checkpoint report contains no questions and no requests for permission.
- **R-GOV-15 (Model identity — owner order).** The target agent is Gemini 4 Neon at the Extra (`xhigh`) thinking level. If any project document mentions "Hydrogen" or any other model name, the agent ignores the name; all rules and instructions apply to it unchanged. Model names never change what a rule requires.
- **R-GOV-13** The six design reference images keep the exact names listed in `docs/DESIGN.md` §1 (they begin with the page number, e.g. `1 Network Overview - Current State.png`). The agent locates each image by its leading number and exact base name; the extension is `.png`, and if a different extension is found the agent simply uses the existing file. It never renames, converts, or recreates them and never asks about them.

## B. File economy and code quality

- **R-CODE-01** Creating files, folders, components, functions, abstractions, dependencies, or configuration without real purpose is forbidden. Before creating a file the agent MUST answer in the report: "What is this file responsible for? Why does it not belong in existing file X?"
- **R-CODE-02** File budget (soft cap; exceeding requires justification in the report): backend `src/` ≤ 75 files, frontend `src/` ≤ 70 files, migrations ≤ 16 files. Target structure: `docs/ARCHITECTURE.md` §12.
- **R-CODE-03** Reuse before writing. Search first (`grep -rn`) for an equivalent function/component. Logic duplication is forbidden (rule of three: extract on the third repetition).
- **R-CODE-04** Merge code that changes together into one file when separation gives no real benefit. Split only when: the file exceeds ~400 lines, it has two different reasons to change, or it is shared across processes (api/worker/collector).
- **R-CODE-05** No dead code, commented-out code, debugging `console.log`, `TODO` without a task number, backup files (`*_backup`, `*.bak`, `*.old`), or stubs that pretend to work (bad existing example: `getDevices` returns a hardcoded array).
- **R-CODE-06** Backend: CommonJS + JavaScript (consistent with the repo), with `// @ts-check` + JSDoc on core modules. Frontend: new modules MUST be TypeScript (`.ts/.tsx`); existing modules are migrated gradually when touched.
- **R-CODE-07** All external input MUST be validated. Boundary (no field is validated twice): **Zod** for JSON request bodies, environment variables, Socket.IO payloads, and frontend runtime data (frontend types come from `z.infer`); **express-validator** (retained core technology) for route params, query strings, and headers. Unverified casts (`as X`, `any`) on external data are forbidden (the equivalent of "unchecked type assertions").
- **R-CODE-08** Naming: files `camelCase.js` (backend) / `PascalCase.tsx` (components) / `camelCase.ts`; tables `PascalCase` plural; columns `snake_case`; constants `UPPER_SNAKE`; domain IDs such as `DEV-001`, `ALT-4019`, `EVT-9042` are formed in the presentation layer from numeric ids (never stored as primary keys).
- **R-CODE-09** Configuration and magic numbers (intervals, timeouts, limits, thresholds) MUST come from `config/env.js` or `SystemSettings`, not scattered literals.
- **R-CODE-10** Linter and formatter MUST pass with no warnings (`npm run lint`). ESLint rules MUST NOT be disabled per file without a reason in a comment.
- **R-CODE-11** Async functions MUST handle errors (try/catch or error middleware) and release resources in `finally` (connections, sockets, timers, listeners).
- **R-CODE-12** Comments explain **why**, not **what**. Code comments are in English.
- **R-CODE-13** Dependencies are installed with `npm ci` in CI/Docker; `package-lock.json` MUST be committed; `node_modules/` MUST NOT be committed.
- **R-CODE-14** Lines touching user data/credentials MUST NOT reach logs (tokens, passwords, SNMP keys, full webhook URLs).

## C. Security

- **R-SEC-01** Public registration MUST NOT accept `role` from the payload. The default role of a self-registered account is `user` (read-only, as the owner specified); public registration is off by default (`allow_public_registration=false`); the first admin is created by a bootstrap command, not over HTTP.
- **R-SEC-02** All endpoints except `/api/auth/login`, `/api/auth/refresh`, `/health/*`, and `/api/meta` MUST be authenticated. The open `GET /api/devices` of the existing repo is a defect and MUST be closed.
- **R-SEC-03** Authorization MUST be enforced in the backend from a single permission matrix (`config/permissions.js`, ARCHITECTURE §7). The UI only hides; the backend decides. Every endpoint MUST have a permission test (allowed/denied roles).
- **R-SEC-04** JWT access token: HS256, `algorithms` pinned at verification, lifetime ≤ 15 minutes, carries `sub`, `sid`, `jti`, `iss`, `aud`; **the role is not trusted from the token**, it is loaded from DB/cache. Refresh token: opaque 256-bit random, stored as SHA-256 hash, rotated on every use, reuse detection (revoke the whole family), cookie `HttpOnly; Secure; SameSite=Strict; Path=/api/auth`.
- **R-SEC-05** The access token MUST NOT be stored in `localStorage`/`sessionStorage`; keep it in application memory. Tokens MUST NOT travel in query strings (including the Socket.IO handshake: use `auth`).
- **R-SEC-06** Passwords: bcrypt cost ≥ 12, length ≥ 12 characters, minimum complexity, not equal to email/username. Lock the account for 15 minutes after 5 consecutive failures (counter in Redis). Login errors MUST be generic.
- **R-SEC-07** Secrets (JWT, encryption key, DB password, SNMP keys, SMTP credentials, PagerDuty routing key, webhook URLs) come ONLY from environment variables or a secret manager. `.env` MUST NOT be committed; only `.env.example` without real secrets. Default secrets such as `supersecret` are forbidden; the server MUST refuse to start in production if `JWT_SECRET` is shorter than 32 bytes or is a well-known weak value.
- **R-SEC-08** Credentials that must be stored (SNMPv3 profiles, notification channels) MUST be encrypted with AES-256-GCM (`APP_ENCRYPTION_KEY`, versioned format `enc:v1:<kid>:…`). Password hashes and refresh-token hashes are not encryption: use bcrypt and SHA-256.
- **R-SEC-09** SNMP: SNMPv3 only with `authPriv` (or `authNoPriv` only when a device provably lacks priv support, with a UI warning). SNMPv1/v2c are forbidden unless an ADR is recorded.
- **R-SEC-10** SQL: Sequelize ORM/QueryInterface only. Raw SQL is allowed only with a measured need and MUST use `replacements`/`bind`. Building SQL by string concatenation from input is forbidden. Dynamic `ORDER BY`/filter columns MUST use an allowlist.
- **R-SEC-11** Regex search in Logs MUST be bounded: pattern length ≤ 200, only within the selected time range, `MAX_EXECUTION_TIME` ≤ 5 s, and a cap on scanned rows (prevents DB load and ReDoS).
- **R-SEC-12** CORS: explicit origin allowlist from `CORS_ORIGINS`. Wildcard `*` is forbidden (the existing bare `cors()` is a defect). Production runs same-origin behind Nginx.
- **R-SEC-13** Helmet MUST be active on the API; strict CSP in Nginx (`default-src 'self'`; `connect-src 'self' wss:`; no `unsafe-inline` for scripts). All fonts and icons are self-hosted (no CDN) so the NOC works offline and CSP stays strict.
- **R-SEC-14** TLS: HTTPS mandatory in every non-local environment; TLS ≥ 1.2 (1.3 recommended); legacy SSL forbidden; HSTS on; `Secure` cookies. Certificate expiry is monitored (T-210). Database connections use TLS (`dialectOptions.ssl`) whenever MySQL is not on the same private Docker network; inside the private `backend` network TLS is optional and documented.
- **R-SEC-15** Layered rate limiting is mandatory (ARCHITECTURE §8) with Redis storage. Per IP+email login limit; dedicated limits for `poll-now`, exports, and per-connection Socket.IO events.
- **R-SEC-16** Application rate limiting is NOT DDoS mitigation. Layered mitigation: Nginx (`limit_req`, `limit_conn`, body size, timeouts), upstream WAF/CDN when available, and request-spike alerts. Document this boundary.
- **R-SEC-17** Webhook/notification URLs MUST be validated (https scheme, host allowlist `WEBHOOK_ALLOWED_HOSTS` when targeting private networks, redirects rejected, timeout) to prevent SSRF. Generic webhook payloads MUST be HMAC-signed.
- **R-SEC-18** Subnet discovery scans ONLY CIDRs that an admin added in Settings together with a recorded authorization statement (`authorized_by`, `authorized_at`), max `/22` per CIDR, bounded rate (default 50 hosts/s, concurrency ≤ 20). Scanning without a recorded authorization is forbidden. (This is a technical guardrail recorded by the application; it is not a question to the owner.)
- **R-SEC-19** Auto-remediation MUST NOT change network device configuration directly (SSH/NETCONF/CLI). It may only trigger a webhook to an external automation system configured by an admin, default OFF, with dry-run support, always audited.
- **R-SEC-20** Audit is mandatory for: login/logout/failed login, user and role changes, settings changes, device/subnet/credential changes, alert actions (ack/assign/escalate/resolve), data exports, notification-channel changes, `poll-now` triggers. `AuditLogs` is append-only (the app account has only `INSERT, SELECT`).
- **R-SEC-21** Log anonymization (Settings → Log Anonymization): IP masking and payload redaction use HMAC with a salt from env; applied in views and exports. Original values stay intact in the DB.
- **R-SEC-22** Dependency scanning (`npm audit --omit=dev`, Dependabot), secret scanning (GitHub secret scanning / gitleaks), and image scanning (Trivy) are mandatory in CI. `high`/`critical` findings that have a fix block merge.
- **R-SEC-23** Containers MUST NOT run as root (except a documented network need), SHOULD use a read-only root filesystem, MUST use `cap_drop: [ALL]`, `no-new-privileges`, and resource limits.
- **R-SEC-24** No default credentials in code, compose, or LIVE seeds. Demo accounts exist only in the DEMO database and MUST be rejected if found in the LIVE database (R-DATA-04).
- **R-SEC-25** Client-facing error messages MUST be generic for 5xx; stack traces MUST NOT leave the server (the existing register handler returns raw `error.message`: defect).
- **R-SEC-26** CSV export MUST neutralize cells starting with `= + - @` (CSV injection).
- **R-SEC-27** Credential rotation MUST have a documented procedure (`DOKUMEN INFORMASI/13-security-and-secrets.md`) and the encryption key supports a version identifier (`kid`) so it can be rotated without downtime.
- **R-SEC-28** The git history contains `node_modules/` and `.env`. Any secret that was ever committed is considered leaked and MUST be rotated (T-002). History rewriting is NOT performed by default (decision OQ-19); the agent may do it only if it proves necessary, after tagging a backup, and logs it.

## D. Data integrity, DEMO and LIVE modes

- **R-DATA-01** Two separate modes: `DATA_MODE=demo` and `DATA_MODE=live`, fixed at deploy time (not a runtime switch). Every process (api, worker, collector) reads the same mode from env.
- **R-DATA-02** Physical isolation: separate database per mode (`DB_NAME` for LIVE, `DB_NAME_DEMO` for DEMO), separate Redis DB index and key prefix (`live:` / `demo:`). Cross-mode queries are forbidden.
- **R-DATA-03** The DEMO seeder is deterministic (fixed-seed PRNG, no uncontrolled `Math.random`/`Date.now()`), idempotent (re-runnable), and anchored to the current time so chart time axes always make sense.
- **R-DATA-04** Startup guard: if `DATA_MODE=live` and the database contains rows with `data_source='seed'` or accounts on the `@noc.demo` domain, the process MUST fail to start with a clear message. DEMO mode does NOT run real collectors.
- **R-DATA-05** Every data point MUST carry its origin: `data_source` ∈ {`icmp`,`snmp`,`netflow`,`ipfix`,`sflow`,`syslog`,`system`,`manual`,`seed`}, the source device (`device_id` / `exporter`), the collector identity (`collector_id`), `collected_at`, `ingested_at`, unit, collection status, demo-or-real classification (implied by the mode, shown by the badge), and a freshness marker.
- **R-DATA-06** In LIVE, random numbers and dummy values are forbidden, including as a fallback when an integration fails (R-DATA-07).
- **R-DATA-07** When a source is unavailable the UI MUST show one honest status: `No Data`, `Stale`, `Unsupported`, `Not Configured`, `Collector Disconnected`, `Collection Error`. The value `0` MUST NOT be used to disguise unsupported data (R-BAN-19). The UI component stays visible.
- **R-DATA-08** Every metric MUST have a written definition (formula, unit, window, validation rule) in `docs/DESIGN.md` §8 and a unit test with fixtures. Network Health, uptime, bandwidth, latency, jitter, packet loss, and MTTR MUST be independently recomputable from raw data (verification queries in `DOKUMEN INFORMASI/15-manual-verification.md`).
- **R-DATA-09** One number = one source of truth. A value shown on several pages (e.g. Network Health on PG-1 and PG-2, node/link counts on PG-1/2/3) MUST come from the same API field. Inconsistencies between design images (DESIGN §10) MUST NOT be copied.
- **R-DATA-10** SNMP counters MUST be computed from deltas using the real collection timestamps; handle 32-bit wrap, counter reset, `Δt ≤ 0`, and impossible rates (> 110% of interface speed → sample dropped and counted).
- **R-DATA-11** ICMP MUST NOT be used to claim bandwidth, CPU, or device health beyond reachability, latency, jitter, and packet loss.
- **R-DATA-12** BGP/OSPF/routing information comes ONLY from SNMP MIBs, NETCONF/RESTCONF, or device APIs. Without support: `Unsupported`/`Not Configured`. Device protocol support MUST be verified (capability probe), not assumed.
- **R-DATA-13** Flow data (NetFlow/IPFIX/sFlow) only claims fields actually exported (IPs, ports, protocol, bytes, packets, duration, interface). Claims about applications/payload are forbidden. Unknown exporters (not registered devices) are REJECTED and counted.
- **R-DATA-14** Idempotency: repeatable ingest, jobs, and status changes MUST use `dedup_hash`/`jobId`/unique constraints so retries never duplicate data.
- **R-DATA-15** Retention: nothing is unbounded. Defaults: events/logs 90 days (setting "Hot Storage Retention"), raw telemetry (checks/metrics) 7 days, flows 7 days, rollups 1m 30 days, 5m 180 days, 1h 2 years, 1d 5 years, audit logs ≥ 365 days. Deletion runs in chunks outside peak hours.
- **R-DATA-16** A successful build/start is NOT proof of valid data. An integration is done only when the full chain is proven: source → collector → DB → processing → API → UI, with evidence in the report (R-TEST-05).

## E. Database

- **R-DB-01** Every schema change MUST go through a versioned migration (`sequelize-cli`), reversible (`down`) where possible, and pass CI validation (up → down → up on a clean MySQL 8). `sequelize.sync()` is forbidden outside tests. A schema-validation test compares the Sequelize models with the migrated database (tables, columns, types, indexes) and runs in CI.
- **R-DB-02** MySQL DDL is not transactional. Migrations MUST be small and idempotent (check with `describeTable`/`showIndex`).
- **R-DB-03** Foreign-key column types MUST be identical to the referenced column (`Users.id`, `Devices.id`, `Alerts.id` are signed `INT`). See SCHEMA §2.
- **R-DB-04** All times are stored in UTC (`DATETIME(3)`), connection session `+00:00`; timezone conversion happens only in presentation.
- **R-DB-05** The connection pool MUST be configured (`max`, `min`, `acquire`, `idle`, `evict`) per process; total connections across processes < MySQL `max_connections` × 0.7. Exactly one Sequelize instance per process. Pool metrics are exported (R-OBS-03).
- **R-DB-06** Transactions MUST be short, table access order consistent (`Devices` → `DeviceStates` → `Alerts` → `AlertEvents`), isolation `READ COMMITTED` on ingest paths, and safe retry on `ER_LOCK_DEADLOCK` **and** `ER_DUP_ENTRY` in a **new** transaction (max 3 retries, exponential backoff + jitter).
- **R-DB-07** The nullable-unique "active" column (`Alerts.active_key`) provides atomic dedup of open alerts; read-then-write patterns without a constraint are forbidden. Pattern (proven under 20 concurrent transactions, SKILL P-10): `UPDATE` the open row first, `INSERT` only if nothing was updated, and on duplicate/deadlock roll back and retry; "insert, then update on duplicate" inside one transaction deadlocks in InnoDB and is forbidden.
- **R-DB-08** Prevent N+1: use `include` (eager) with limited attributes or batch queries (`WHERE id IN`); list endpoints MUST paginate (offset for small tables, **cursor** for `EventLogs`/`MonitoringChecks`). Test: queries-per-endpoint is audited (T-204).
- **R-DB-09** Every query pattern MUST have a supporting index and `EXPLAIN` evidence (no `type=ALL` on tables > 10k rows). Unused indexes are dropped. Index fragmentation is monitored (`information_schema.TABLES.DATA_FREE`); `OPTIMIZE TABLE` only when measured fragmentation > 30% and in a maintenance window.
- **R-DB-10** Telemetry writes MUST be batched (`bulkCreate`, 200–1000 rows) and idempotent; use `ON DUPLICATE KEY UPDATE` for rollups.
- **R-DB-11** The application DB account is least-privilege (no `DROP`, `ALTER`, `SUPER`); a separate migration account exists. `root` MUST NOT be used by the application (the existing config uses `root` with no password: defect; it also triggers the `MYSQL_USER=root` error in the MySQL Docker image).
- **R-DB-12** Backup: scheduled `mysqldump --single-transaction` + periodic restore test (T-209). A backup MUST precede destructive migrations.
- **R-DB-13** The slow query log is enabled (`long_query_time=0.5`) in staging/production and exported to metrics/Loki.
- **R-DB-14** Distributed transactions are forbidden in this architecture. Use local MySQL transactions + transactional outbox (`OutboxEvents`) + idempotent consumers. Saga only if cross-boundary services appear later (ADR).

## F. Reliability, concurrency, and resources

- **R-REL-01** Every external operation has a firm, separate timeout (ARCHITECTURE §9): HTTP, DB query, DB connection, ICMP, SNMP, queue job, notification, syslog processing, WebSocket operation. Unbounded timeouts are forbidden.
- **R-REL-02** Retries use exponential backoff **with jitter** and a maximum attempt count (prevents retry storms). Applies to SNMP, notifications, queue jobs, collector reconnects, and transaction retries.
- **R-REL-03** Shared state MUST live in Redis/MySQL, not in process `Map`/variables. The existing `deviceStatus = new Map()` in `monitoringService.js` MUST be removed (T-102). Read-modify-write on state MUST be atomic (Lua/`INCR`/`SET NX`/`SELECT … FOR UPDATE`).
- **R-REL-04** Every BullMQ job MUST have: deterministic `jobId` (idempotency), `attempts` + jittered exponential backoff, bounded `removeOnComplete`/`removeOnFail`, a timeout, explicit concurrency, failed-job handling (dead-letter via the `failed` set + metric + alert), and graceful shutdown.
- **R-REL-05** Polling MUST have global and per-device concurrency limits; the scheduler is coordinated (a single effective scheduler via BullMQ Job Scheduler + per-time-bucket `jobId`) so multiple instances never run the same work.
- **R-REL-06** Prevent leaks: every `setInterval`, listener, UDP/TCP socket, SNMP session (`session.close()`), and DB connection MUST be cleaned up on completion/error/shutdown. Test: soak test with no sustained heap growth (T-205).
- **R-REL-07** No unbounded buffers, queues, or in-memory caches. All have a maximum size, a full-policy (drop-oldest/backpressure), and metrics.
- **R-REL-08** Graceful shutdown on `SIGTERM`/`SIGINT`: stop accepting connections, finish running jobs (25 s limit), close Socket.IO, BullMQ workers, DB pool, Redis; then exit. Docker `stop_grace_period` ≥ 30 s.
- **R-REL-09** Memory limits: `--max-old-space-size` matched to the container limit (≤ 75% of it), heap and event-loop lag monitored; an OOM-kill MUST trigger an infrastructure alert.
- **R-REL-10** TCP: use `keepAlive` and bounded HTTP agents (`maxSockets`), reuse connections, limit outbound concurrency (SNMP/ICMP/notifications), and monitor `TIME_WAIT`. Prevent ephemeral-port exhaustion.
- **R-REL-11** Disk load: batch writes, rotate logs, scheduled retention and archive, monitor DB write rate and disk write latency; Docker volumes on disks with enough space (alert at 80%).
- **R-REL-12** WebSocket: backpressure (batching + dropping stale updates), payload size limits, per-connection subscription limits, and rate limits on incoming events.
- **R-REL-13** Health: `GET /health/live` (process alive) and `GET /health/ready` (DB, Redis, queue, worker, collectors, WebSocket gateway measured); frontend availability is a Nginx `GET /healthz`; every container `healthcheck` uses the matching endpoint. The UI's `SYS NOMINAL` derives from aggregated readiness.
- **R-REL-14** Graceful degradation: if Redis/collectors are down the API still serves historical data from MySQL with `Stale`/`Collector Disconnected` status; it does not crash.
- **R-REL-15** Race conditions: two workers evaluating the same device MUST produce exactly one alert (unique `active_key`) and one status transition. The only distributed lock allowed is the short per-device overlap guard (`SET NX EX`, ADR-23); everything else relies on `jobId` idempotency, unique constraints, and atomic updates.
- **R-REL-16** Automatic reconnect (Redis, MySQL, Socket.IO client) with jittered backoff and an upper bound.

## G. API and real-time

- **R-API-01** REST for historical data and actions; Socket.IO only for real-time changes. Sending full history over WebSocket is forbidden. WebSocket is not a REST replacement.
- **R-API-02** All inputs are validated per the R-CODE-07 boundary (Zod for bodies, express-validator for params/query/headers), with a size limit (`express.json({limit:'256kb'})`), depth limit, and correct types. Uniform error response `{ success:false, code, message, details? }`.
- **R-API-03** Repeatable mutating endpoints MUST be idempotent: `Idempotency-Key` header (kept 24 h in Redis) for critical `POST`s (create device, `poll-now`, export), and safe-to-repeat `PUT`/`PATCH` semantics.
- **R-API-04** API versioning: prefix `/api/v1` for new endpoints; Socket.IO events prefixed with a version (`v1:alert.updated`).
- **R-API-05** Socket.IO: connections MUST be authenticated (`auth.token` verified as strictly as REST), room subscriptions MUST be authorized per role, heartbeat/ping active, reconnection tested, Redis adapter enabled when more than one api instance exists.
- **R-API-06** Aggregate responses MUST include data-origin metadata: `{ data_mode, as_of, freshness, source }` (DESIGN §8).
- **R-API-07** Exports (CSV/JSON/Snapshot) MUST stream/chunk, be row-limited (default 50,000), and be rate-limited; run as a job above 5,000 rows.
- **R-API-08** Security headers and `X-Request-Id` on every response; the request id flows into logs and traces.
- **R-API-09** Pagination is mandatory on all collections (`limit` ≤ 200, default 50).
- **R-API-10** Correct, consistent HTTP status codes (400 validation, 401 unauthenticated, 403 forbidden, 404, 409 conflict/dedup, 422 semantic, 429 rate limit, 503 dependency down).
- **R-API-11** An API contract change MUST update `DOKUMEN INFORMASI/04-api-endpoints.md` and the contract tests.
- **R-API-12** No endpoint may leak sensitive fields (`password`, `token_hash`, `*_enc`): use explicit serializers (field allowlist).

## H. Infrastructure, Docker, CI/CD

- **R-INF-01** Docker and Docker Compose are mandatory for reproducible environments. Configuration is split: `docker-compose.yml` (base), `docker-compose.override.yml` (dev, automatic), `docker-compose.prod.yml` (production); profiles `demo`, `live`, `observability`.
- **R-INF-02** Images: base `node:22-alpine` (not the end-of-life Node 18), multi-stage, `npm ci --omit=dev` for runtime, mandatory `.dockerignore`, non-root user, `HEALTHCHECK`, no secrets in layers.
- **R-INF-03** Compose: `healthcheck` + `depends_on: condition: service_healthy`, `restart: unless-stopped`, `deploy.resources.limits`, named persistent volumes, separate networks (`edge`, `backend`, `observability`); database/Redis ports are NOT published in production.
- **R-INF-04** ICMP from a non-root container MUST use `sysctls: net.ipv4.ping_group_range` (or a documented `cap_add: NET_RAW`). The image includes `iputils`. For real LIVE tests the collector runs on a Linux host (`network_mode: host`) because Docker Desktop (Windows/macOS) masks UDP source IPs.
- **R-INF-05** Nginx is the single reverse proxy: TLS termination, routing of `/api` and `/socket.io`, WebSocket proxying (`Upgrade`), `client_max_body_size 1m`, `limit_req`/`limit_conn`, proxy timeouts, security headers, static SPA serving with `index.html` fallback.
- **R-INF-06** Load balancing is enabled ONLY when ≥ 2 api instances exist (profile `scale`); requires a stateless backend, Socket.IO Redis adapter, health-aware routing. Forcing it onto a single instance is forbidden.
- **R-INF-07** Kubernetes, a dedicated API Gateway (Kong etc.), VictoriaMetrics, ClickHouse, and gRPC are **P3 roadmap**: MUST NOT be implemented until the measurable triggers in `docs/ARCHITECTURE.md` §15 are met (the agent evaluates the triggers itself and logs the result).
- **R-INF-08** CI (GitHub Actions) MUST: checkout → `npm ci` → lint → unit tests → integration tests (MySQL 8 + Redis services) → frontend build → migration validation (up/down/up) → seeder tests → dependency audit + secret scan → image build → Trivy scan. Merge is blocked on any failure.
- **R-INF-09** CD: deploy only from a tag/release or manual dispatch, only when CI is green; mandatory post-deploy health check and a rollback strategy (previous image tag). Branch protection on `main`.
- **R-INF-10** Per-environment configuration (development, test, staging, production) is separate, following the environment matrix in ARCHITECTURE §10 (`APP_ENV`, compose file set, env file, GitHub environment); production MUST NOT use dev values.
- **R-INF-11** Environment variables: consistent, validated with Zod at startup (fail fast), documented in `.env.example` (required vs optional). The frontend needs no runtime env (it uses a relative `/api`).
- **R-INF-12** Fixed ports: see ARCHITECTURE §10. A port change MUST update compose, Nginx, and `DOKUMEN INFORMASI`.
- **R-INF-13** Backup/restore MUST be tested scripts (`scripts/backup.sh`, `scripts/restore.sh`).
- **R-INF-14** The observability stack is optional (profile `observability`) and does NOT replace the main UI.

## I. Observability

- **R-OBS-01** Application logs: structured Pino JSON to stdout (pretty only in dev), standard fields `time, level, msg, req_id, trace_id, mode, service`, sensitive-field redaction. Collection into Loki through a collector agent (Grafana Alloy).
- **R-OBS-02** OpenTelemetry tracing (HTTP, Express, mysql2, ioredis, manual BullMQ spans) with `trace_id` propagated into `EventLogs` and job context. OTel initialization MUST run before any other module is required.
- **R-OBS-03** Prometheus metrics (`prom-client`) from api/worker/collector on an internal metrics port: the mandatory list is in ARCHITECTURE §11 (heap, event-loop lag, DB pool, queue backlog, ingest rate, poll duration, HTTP error rate, collector status).
- **R-OBS-04** Every service has a health check; infrastructure alerts are provisioned in Prometheus/Grafana (CPU, memory, disk, disk write latency, TCP connections, active DB connections, pool, queue backlog, worker failures, HTTP errors, request-rate spikes against a rolling baseline).
- **R-OBS-05** Platform metrics in the UI (Telemetry Buffer = Redis memory, Control Plane CPU = platform host) come from real process/host metrics, not fixed numbers.
- **R-OBS-06** Grafana dashboards are provisioned as code (JSON files in the repo), not built by hand.
- **R-OBS-07** API latency and error rate are measured per route (bounded labels, avoid high cardinality).
- **R-OBS-08** Log retention and rotation are applied (Docker `max-size`/`max-file`, Loki retention).

## J. Testing and verification

- **R-TEST-01** Tooling: Vitest (frontend and backend), Supertest (API), CI service containers or Testcontainers (MySQL 8, Redis). Minimum coverage: domain logic (metric formulas, alert engine, parsers) ≥ 90%, overall ≥ 70%. If mocking `require` in CommonJS proves unworkable, use real services instead of mocks, or switch the backend to Jest, and log the decision.
- **R-TEST-02** Every metric formula has table-driven tests (normal, boundary, empty data, counter wrap, division by zero).
- **R-TEST-03** Every endpoint has tests: success, validation failure, unauthenticated, forbidden role, rate limit (for protected ones).
- **R-TEST-04** Every telemetry protocol has an integration test with a simulator: SNMPv3 (`snmpd` container), syslog (`logger`/UDP script), NetFlow/IPFIX/sFlow (test packet generator), LLDP/CDP (`lldpd` container/MIB fixture), ICMP (loopback + unreachable host). Tests against real, authorized devices follow WORKFLOW §9.
- **R-TEST-05** The mandatory evidence format in every task report (AGENTS §7): commands run, summarized output, DB query results, and UI screenshot where relevant. Claiming "works" without evidence is forbidden (R-BAN-18).
- **R-TEST-06** Seeder tests: dataset counts and consistency match SCHEMA §10 (58 devices, etc.); running twice yields an identical database (idempotent) and the same number on every endpoint (R-DATA-09).
- **R-TEST-07** Visual similarity test per page against `DESIGN MASTER` (WORKFLOW §8): 1292 px viewport, tolerance and checklist in DESIGN §11.
- **R-TEST-08** Load and soak tests (autocannon + socket clients): targets and thresholds in TASK T-205. Results are attached as evidence.
- **R-TEST-09** Security tests: role matrix, webhook SSRF, JWT (algorithm, expiry, rotation, reuse), login rate limit, security headers, SQL-injection payloads on every filter parameter.
- **R-TEST-10** Resilience tests: stop Redis/MySQL/collectors while running; the system MUST recover without intervention and without data duplication.
- **R-TEST-11** Flaky tests MUST NOT be tolerated; fix them or quarantine them under a numbered task.
- **R-TEST-12** Before declaring a task done, run all related tests and `npm run lint` in each changed package.

## K. Documentation and reporting

- **R-DOC-01** The language of all project documents, code, comments, commits, and per-task reports is **English** (owner order). UI labels follow the design images (English). **Exception (owner order):** the Phase Checkpoint Reports and the final report — everything the owner reads to review the work — are written in **Indonesian**. The folder name `DOKUMEN INFORMASI` is kept exactly as the owner named it; its files are written in English.
- **R-DOC-02** Completing a task MUST include: a checkbox in `docs/TASK.md` + one evidence line, an update of `docs/TODO.md`, and updates of affected documents (API contract, SCHEMA when a migration exists, DESIGN when a visual decision exists).
- **R-DOC-03** `README.md` MUST be rewritten to be accurate (T-904): no claims of features that do not truly work (the existing README claims a 5-second ping that never runs).
- **R-DOC-04** The `DOKUMEN INFORMASI/` folder MUST be created in the final step (T-902), one file per piece of information, with manual verification commands that the agent has already executed.
- **R-DOC-05** Documents containing real secrets MUST NOT be committed. Generated LIVE secrets are stored in `DOKUMEN INFORMASI/_local/` (git-ignored).
- **R-DOC-06** Important decisions are recorded as short ADRs (context, decision, consequences) in ARCHITECTURE §14.

## L. Absolute prohibitions (R-BAN)

Equivalents of the 22 engineering prohibitions from the owner's research. A violation makes the task failed.

1. **R-BAN-01** Changing the approved UI/UX concept or features.
2. **R-BAN-02** Removing existing functions before evaluating their dependencies.
3. **R-BAN-03** Adding technology without a technical reason (R-GOV-07).
4. **R-BAN-04** Generating dummy telemetry in LIVE mode.
5. **R-BAN-05** Assuming a device supports SNMP/LLDP/CDP/NetFlow/other protocols without verification.
6. **R-BAN-06** Storing passwords, tokens, or device credentials as plaintext.
7. **R-BAN-07** Hardcoded credentials.
8. **R-BAN-08** Unsafe queries (string-concatenated SQL).
9. **R-BAN-09** Leaving DB connections, sockets, timers, or listeners without cleanup.
10. **R-BAN-10** Background jobs without idempotency and a retry policy.
11. **R-BAN-11** Polling without a concurrency limit.
12. **R-BAN-12** Making WebSocket a replacement for all REST.
13. **R-BAN-13** Distributed transactions when local transactions + outbox suffice.
14. **R-BAN-14** Changing the schema without migrations.
15. **R-BAN-15** Deleting existing tables/data without backup and a migration plan.
16. **R-BAN-16** Ignoring health checks, error handling, and observability.
17. **R-BAN-17** Deploying without testing and validation.
18. **R-BAN-18** Claiming an integration works merely because the build succeeds.
19. **R-BAN-19** Disguising unsupported data as zero or normal data.
20. **R-BAN-20** Replacing core technology to follow trends.
21. **R-BAN-21** Adding features outside the UI/UX.
22. **R-BAN-22** Reducing features to simplify implementation.

Project-specific additions:
- **R-BAN-23** Copying code/logic from GPL/AGPL-licensed packages.
- **R-BAN-24** Scanning or monitoring networks/devices outside the owner's authorization (R-SEC-18 records it).
- **R-BAN-25** Reckless destructive commands: `DROP DATABASE`/`rm -rf` outside build directories/`git push --force`/`git reset --hard` on shared branches are allowed ONLY when a task truly requires them, after a backup or tag exists, and logged — never as a shortcut and never asking the owner (R-GOV-01).
- **R-BAN-26** Uploading project data, code, or secrets to third-party services not listed in ARCHITECTURE.
- **R-BAN-27** Asking the owner for confirmation or permission (R-GOV-01). Stopping at a phase checkpoint (R-GOV-14) is not asking. Use the Decide-and-Log protocol (R-GOV-02) or the external-blocker procedure (R-GOV-03).

## M. Required-topic map: topic → rules → tasks → phase

The owner's topic list, including terms translated to Node.js/TypeScript equivalents. Duplicates in the original list (Message queue, Variable, SQL Injection) are merged; "Massage queue" is read as *Message queue*; "COR Policy" as *CORS Policy*; "gPPC" as *gRPC*; "Leaked Datake Connections" as *Leaked Database Connections*.

| # | Topic | Rules | Tasks | Phase |
|---|---|---|---|---|
| 1 | Rate limiting | R-SEC-15 | T-012 | P0 |
| 2 | Caching | ARCH §6 · R-API-06 | T-009, T-110 | P0/P1 |
| 3 | Load balancing | R-INF-06 | T-301 | P3 (conditional) |
| 4 | Reverse proxy | R-INF-05 | T-020 | P0 |
| 5 | API Gateway | R-INF-07 | T-303 | P3 (decision record) |
| 6 | CI/CD | R-INF-08, R-INF-09 | T-021, T-207 | P0/P2 |
| 7 | Docker | R-INF-01…04 | T-020 | P0 |
| 8 | Kubernetes | R-INF-07 | T-302 | P3 (checklist only) |
| 9 | Idempotency | R-DATA-14 · R-API-03 | T-015, T-102 | P0/P1 |
| 10 | N+1 Query | R-DB-08 | T-204 | P2 |
| 11 | CORS Policy | R-SEC-12 | T-012 | P0 |
| 12 | Timeouts | R-REL-01 | T-012, T-015 | P0 |
| 13 | SSL/TLS | R-SEC-14 | T-020, T-210 | P0/P2 |
| 14 | JWT tokens | R-SEC-04, R-SEC-05 | T-010 | P0 |
| 15 | Deadlock & Race Condition | R-DB-06, R-REL-15 | T-103, T-204 | P1/P2 |
| 16 | Exponential Backoff | R-REL-02 | T-015 | P0 |
| 17 | DDoS Mitigation | R-SEC-16 | T-020 | P0 |
| 18 | Memory Leak | R-REL-06, R-REL-07 | T-205 | P2 |
| 19 | Log Aggregation & Monitoring | R-OBS-01…08 | T-202 | P2 |
| 20 | Health Check | R-REL-13 | T-014 | P0 |
| 21 | Throttling | R-SEC-15 · R-REL-05 | T-012, T-102 | P0/P1 |
| 22 | SQL Injection | R-SEC-10 | T-013, T-206 | P0/P2 |
| 23 | Message queue / Queue | R-REL-04 | T-015 | P0 |
| 24 | Variables (environment variables) | R-INF-11 · R-SEC-07 | T-004 | P0 |
| 25 | Distributed Transaction | R-DB-14 | T-103 (outbox) | P1 |
| 26 | Database Deadlock Storm | R-DB-06 | T-102, T-205 | P1/P2 |
| 27 | DB Connection Pool Exhaustion | R-DB-05 | T-006, T-205 | P0/P2 |
| 28 | JSON & Payload | R-API-02 · R-SEC-11 | T-013 | P0 |
| 29 | Database Index Fragmentation | R-DB-09 | T-204 | P2 |
| 30 | Missing Database Indexes | R-DB-09 | T-204 | P2 |
| 31 | gRPC | R-INF-07 | T-305 | P3 (not installed) |
| 32 | Leaked DB Connections | R-REL-06 · R-CODE-11 | T-006, T-205 | P0/P2 |
| 33 | Concurrent Map Writes (Go term → cross-process shared state) | R-REL-03 | T-102 | P1 |
| 34 | Unchecked Type Assertions (Go term → unverified casts) | R-CODE-07 | T-013, T-019 | P0 |
| 35 | Hardcoded Credentials / Environment | R-SEC-07, R-BAN-07 | T-002, T-004 | P0 |
| 36 | OOM | R-REL-09 | T-205 | P2 |
| 37 | Disk I/O Bottleneck | R-REL-11 | T-203, T-205 | P2 |
| 38 | TCP Port Exhaustion | R-REL-10 | T-205 | P2 |
| 39 | Disk Write Latency Spikes | R-REL-11 · R-OBS-04 | T-202 | P2 |
| 40 | WebSocket | R-API-05 · R-REL-12 | T-016 | P0 |
| 41 | Database seeder | R-DATA-03 | T-018, T-116 | P0/P1 |
| 42 | Query Builder (Sequelize QueryInterface) | R-SEC-10 · R-DB-01 | T-006 | P0 |

## N. Exceptions and rule changes

- Rule exceptions MUST be written down: rule ID, reason, risk, mitigation, date, recorded as an ADR (ARCHITECTURE §14). The agent writes it itself and proceeds (R-GOV-01); it never asks.
- The content of `RULES.md` is changed only by the owner. An agent that finds a wrong or conflicting rule records it in `TODO.md` §Document Corrections, follows §0, and keeps working.
