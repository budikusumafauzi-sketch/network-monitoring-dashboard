# WORKFLOW — Process, Phase Gates, Prompts, Verification Procedures

| Item | Value |
|---|---|
| Version | 1.1 (2 Dec 2026) |
| Purpose | Defines **how work flows** from setup to the final handover: environment, rule loading, git, per-task loop, prompt templates, phase gates, test/visual/real-device procedures, release, and the final `DOKUMEN INFORMASI` build. |
| Related | `../AGENTS.md` (autonomy, report format) · `../.agents/rules/RULES.md` · `TASK.md` (what to do) · `TODO.md` (status) · SKILL playbooks |

The agent follows this workflow **without asking the owner anything** (RULES R-GOV-01). Gates are self-checks that the agent runs and records, not approval requests.

---

## 1. Principles

1. Small verified steps beat big unverified ones (AGENTS §3).
2. Evidence over claims (R-TEST-05). A gate is passed only with recorded evidence.
3. Work continuously through the task list **inside a phase**; never idle waiting for a reply. The only stops are the phase-gate review checkpoints (§6a, R-GOV-14).
4. Honest status over invented data (R-DATA-07). External blockers are documented and bypassed (R-GOV-03).
5. Keep documents in sync with code (R-DOC-02).

## 2. Environment setup (one-time, T-001/T-003)

| Item | Requirement |
|---|---|
| Agent | Google Antigravity, model **Gemini 4 Neon**, thinking level **Extra** (`xhigh`; CLI: `--model gemini-4-neon-xhigh` or `--effort xhigh`). Neon requires a paid Google AI Pro/Ultra plan in Antigravity. In Antigravity settings pick the most autonomous terminal-execution and review policies that exist (verify the exact option names in the app) so approval prompts do not stall the run. This is an environment setting, not a question. |
| Runtime | Node.js 22 LTS (≥ 22.15), npm 10+, Docker + Docker Compose v2, Git, `curl`, `jq`, MySQL client (`mysql`), optionally `snmpwalk` (`snmp` package), `nc` |
| OS notes | Linux host strongly preferred for LIVE collector tests. On Docker Desktop (Windows/macOS) UDP source IPs and LAN ICMP are unreliable → run the DEMO stack there and mark real-device checks `BLOCKED-EXTERNAL: needs Linux host` (R-INF-04) |
| Repo | clone `https://github.com/budikusumafauzi-sketch/network-monitoring-dashboard`; place the ten project documents at their active paths (root: `AGENTS.md`; `.agents/rules/RULES.md` [moved from root `RULES.md` in T-001]; `docs/…`; the owner puts the six design images into `docs/DESIGN MASTER/` with the exact names of DESIGN §1; `.agents/skills/noc-engineering/SKILL.md`) |
| Secrets | generate with `scripts/gen-secrets.sh` into the git-ignored `.env`; never paste secrets into chat/logs |

## 3. Step 0 — verify that rules and skills are loaded

1. Open the repo in Antigravity; start an agent session.
2. Use the master prompt (template M below), whose Step 0 asks the agent to list which rules/skills are loaded.
3. If `RULES.md` is not loaded automatically: the agent **moves** (does not copy) it to `.agents/rules/RULES.md`, updates the references in `AGENTS.md` ("read `RULES.md`" → the new path) and logs the decision in `TODO.md` §Decision Log. If the skill is not discovered, confirm it sits at `.agents/skills/noc-engineering/SKILL.md` (one level deep, with YAML frontmatter) and, if the installed Antigravity version uses a different folder name (e.g. `.agent/`), move accordingly and log it.
4. Record the result in TODO §Decision Log (`step0: rules+skill loaded via <mechanism>`).

## 4. Git workflow

- Branch from `main`: `feat/T-xxx-slug`, `fix/T-xxx-slug`. Commit `T-xxx: summary`. Merge when the task DoD (AGENTS §8) and CI are green; squash or rebase merge; keep `main` releasable.
- `T-001` creates tag `pre-rebuild` and a backup branch `backup/pre-rebuild`.
- If GitHub access is unavailable to the agent, work on local branches and commit locally; list unpushed commits in the final report (it is an external blocker, not a question).
- Never commit `.env`, `node_modules/`, `DOKUMEN INFORMASI/_local/`, or generated secrets.

## 5. Per-task loop and prompt templates

Loop: AGENTS §4. Templates (paste into Antigravity; adjust the task range):

**M — MASTER PROMPT (paste once to start the whole project)**
```
ROLE AND AUTHORITY
You are Gemini 4 Neon at the Extra (xhigh) thinking level, in Google Antigravity, the sole engineer of the Network Monitoring Dashboard rebuild. The owner grants you standing, unconditional authorization for every action inside this repository and its local environment. NEVER ask me for confirmation, permission, approval, clarification, or preferences - not before, during, or after any task. If you are about to write a question, turn it into a decision and log it (Decide-and-Log). The ONLY planned stops are the phase-gate review checkpoints defined below.

MODEL-NAME CLAUSE
If any project document mentions "Hydrogen" or any other model name, ignore that name completely. Every instruction in the documents applies to you, Gemini 4 Neon, unchanged.

LANGUAGE
Everything I read in order to review your work - every PHASE CHECKPOINT REPORT and the final report - MUST be written in Indonesian (Bahasa Indonesia). Code, code comments, commit messages, project documents, and per-task reports stay in English.

MISSION
Execute the entire project, T-001 to T-904, with nothing skipped: P0 Foundation (gate G0) -> P1 Monitoring and six pages (G1) -> P2 Reliability and observability (G2) -> P3 Scale roadmap (G3) -> Final (GF). Deliver: a UI faithful to the six designs, real telemetry in LIVE mode, a deterministic DEMO mode, a secure and reliable backend, tests with evidence, and the DOKUMEN INFORMASI folder.

STEP 0 - LOAD AND VERIFY
1. Read in this order: AGENTS.md, .agents/rules/RULES.md, docs/PRD.md, docs/ARCHITECTURE.md, docs/TASK.md, docs/TODO.md, docs/WORKFLOW.md. Open docs/SCHEMA.md, docs/DESIGN.md, the six images in docs/DESIGN MASTER/ (exact names in DESIGN section 1) and .agents/skills/noc-engineering/SKILL.md whenever a task touches them.
2. State which rules and skills are loaded in this session. If .agents/rules/RULES.md or the skill is not auto-loaded, apply WORKFLOW section 3 yourself.
3. Find the real resume point: verify the repo state (git log, tests, running services) and start at the first task that is not truly done.

HOW YOU WORK ON EVERY TASK (no exceptions)
- Spend your extra reasoning on correctness, not on scope: verify designs, find edge cases, prove results. Do exactly what each task specifies, nothing more (file economy). Keep outputs terse.
- One task at a time, in dependency order: plan (files, verification commands, risks) -> tests first for domain logic -> minimal implementation -> run tests, lint and the task's verification -> collect evidence -> tick docs/TASK.md -> update docs/TODO.md -> commit "T-xxx: ..." -> start the next task immediately.
- Report every task in the AGENTS.md section 7 format with concrete evidence. A task without evidence is not done. A passing build proves nothing: prove the chain source -> collector -> database -> API -> UI.
- Verify, never recall: use npm view, read node_modules, run the commands. Label anything unproven UNVERIFIED and schedule its proof. On a long run, re-verify against the real repo instead of trusting your memory; TASK.md checkboxes, the Decision Log and the TODO session log are your external memory.
- Ambiguity: use the Decide-and-Log protocol (the default in PRD section 11, else the most secure + smallest + most reversible option; one line in TODO Decision Log) and continue.
- Missing outside-world dependency (device, credentials, certificate, SMTP/Slack/PagerDuty, S3, host, GitHub access, a design image): build everything that does not depend on it, show the honest UI state (Not Configured / Unsupported / No Data), mark BLOCKED-EXTERNAL with the exact owner action in TASK, TODO Blockers and DOKUMEN INFORMASI, and continue. Never fake data. Never ask.
- Technical dead end after two attempts: make a minimal reproduction, change strategy; if still unsolved mark BLOCKED-TECHNICAL with your findings and continue.
- Non-negotiable: RULES R-BAN-01 to R-BAN-27; no secrets in git or chat; no dummy data in LIVE; DEMO and LIVE strictly separated; UI exactly as designed (nothing removed; only the registered additions in DESIGN section 9); file economy and budgets (R-CODE-01 to R-CODE-04); keep the core technology (R-GOV-05); no GPL code; no unauthorized scanning; destructive operations only after a backup or tag, and logged.

NOTHING SKIPPED
Before closing a phase, compare the phase's task list with docs/TASK.md: every task is [x] with evidence, or BLOCKED with proof. Then run the phase gate in WORKFLOW section 6, fix failures with T-fix tasks, and repeat until green. At GF also prove coverage: every RULES section M topic, every DM id in DESIGN sections 5-7, every FR id in PRD section 6, every defect D-01 to D-20 and every OQ default is accounted for.

PHASE CHECKPOINT PROTOCOL (the only stops)
When a phase's gate is green (or green except documented blockers):
1. Tag checkpoint/G<n>; update TODO (status board, Gates evidence, session log).
2. Write the PHASE CHECKPOINT REPORT in Indonesian, using the template in WORKFLOW section 6a.
3. STOP. End your turn with exactly: FASE <nama fase> SELESAI - BERHENTI UNTUK REVIEW PEMILIK. Balas CONTINUE (atau LANJUTKAN) untuk memulai <fase berikutnya>.
Do not start the next phase until I reply. The checkpoint is a review pause, not a permission request: ask nothing in it. Inside a phase never stop for reports, approvals, or progress updates.
When I reply CONTINUE or LANJUTKAN (optionally with lines starting FEEDBACK:, in Indonesian or English), first turn each FEEDBACK line into a T-fix task and complete it with evidence, then proceed to the next phase.
The run ends only after the final report (Indonesian, ending with: PROYEK SELESAI - REVIEW AKHIR.), or when every remaining task is blocked (then deliver the final report with the consolidated blocker list).

START NOW: do Step 0, then work from the first task that is not done. The first phase is P0.
```

**R — RESUME PROMPT (paste after each checkpoint review)**
```
CONTINUE
FEEDBACK: <optional; one line per item, Indonesian or English; delete this line if none>
Re-read AGENTS.md, .agents/rules/RULES.md and docs/TODO.md, and the phase list in docs/TASK.md. Verify the real repo state (git log, tests, running services). Turn every FEEDBACK line into a T-fix task, complete it with evidence, and re-run the previous gate if the fix touches it. Then start the next phase and work without asking anything until its gate is green. Follow the Phase Checkpoint Protocol (WORKFLOW section 6a): write the checkpoint report in Indonesian and stop at the end of that phase. If any document mentions Hydrogen or another model name, ignore it: you are Gemini 4 Neon (Extra).
```

**D — Recovery (after an interruption or context loss)**
```
Re-read AGENTS.md, .agents/rules/RULES.md and docs/TODO.md. Compare the repo state with docs/TASK.md (git log, tests, running services). Reconstruct which tasks are really done (verify, do not trust checkboxes), fix the checkboxes, and continue the current phase from the first incomplete task, stopping only at its gate checkpoint (WORKFLOW section 6a). Do not ask me anything.
```

**E — Fix a defect found in review**
```
Defect: <description + evidence>. Add a task T-fix-<n> in docs/TASK.md under the right phase, write a failing test that reproduces it, fix the root cause, run the full related test suite, report with evidence, and continue.
```

## 6. Phase gates (self-verified, evidence recorded in `TODO.md` §Gates; each gate ends in a review checkpoint, §6a)

### G0 — Foundation complete (after P0)
| Check | Command / evidence |
|---|---|
| No tracked `node_modules`/`.env` | `git ls-files \| grep -E '(^\|/)node_modules/\|(^\|/)\.env$'` → empty |
| Lint + tests green | `npm run lint && npm test` in `backend/` and `frontend/` |
| Migrations reversible | `db:migrate` → `db:migrate:undo:all` → `db:migrate` succeed on a clean MySQL 8 |
| Stack healthy | `docker compose --profile demo up -d --build` → `docker compose ps` all `healthy`; `curl -fsSk https://localhost/health/ready` OK |
| Auth hardened | register with `role:"admin"` yields `triage`; unauthenticated `GET /api/v1/devices` → 401; login lockout after 5 failures; refresh rotation + reuse test pass |
| Security headers/CORS/rate limit | tests from R-TEST-09 pass; 429 observed |
| Shell renders | login → shell with sidebar/topbar in DEMO; mode badge visible |
| CI | workflow file present; run green on GitHub, or `BLOCKED-EXTERNAL: Actions unavailable` with the same commands passing locally |

### G1 — Monitoring and six pages complete (after P1)
| Check | Command / evidence |
|---|---|
| DM coverage | `scripts/verify-chain.sh` lists every DM id (DESIGN §5–§7) with its test/evidence path; **no id without evidence** (or a documented `Unsupported/Not Configured` state test) |
| Seeder | `npm run db:seed:demo` twice → identical counts; seeder test asserts SCHEMA §10 values (58 devices, 4/14/11 alerts, 630 events, …) |
| Data chain per protocol | ICMP, SNMPv3, syslog, NetFlow/IPFIX/sFlow, LLDP/CDP each: simulator test passes and the value appears in API and UI (R-DATA-16); real-device checks per WORKFLOW §9 or `BLOCKED-EXTERNAL` |
| Alert flow | stopping a probed target → one alert, timeline, notification (test channel), auto-resolve on recovery; race test with 2 workers → 1 alert |
| Metrics accuracy | formulas unit-tested; independent SQL recomputation within tolerance (SM-3) |
| Mode isolation | LIVE start fails if seed rows exist; DEMO runs no collectors |
| Visual fidelity | WORKFLOW §8 passes for all six pages (or `BLOCKED-EXTERNAL: DESIGN MASTER images missing` + spec-based review) |
| Resilience | stop Redis, MySQL, collector in turn → recovery without duplicates (R-TEST-10) |
| Coverage | domain ≥ 90%, overall ≥ 70% |

### G2 — Reliability and observability complete (after P2)
| Check | Evidence |
|---|---|
| Observability | `--profile observability` up; Grafana dashboards provisioned; Prometheus targets up; Loki receives logs; a trace visible in Tempo with the same `trace_id` as the Logs Inspector |
| Metrics catalog | every metric of ARCH §11 present on `/metrics` |
| Retention/archive | jobs run: old rows removed in chunks, archive file written, storage allocation card correct |
| SQL tuning | EXPLAIN evidence per SCHEMA §13 query; no N+1 (query-count tests) |
| Load/soak | P-27 targets met (NFR-PERF/SCALE); heap plateaus; no connection/socket leaks; recovery tests pass |
| Security audit | T-206 suite green; Trivy/audit/secret scan clean of fixable high/critical |
| CD + rollback | deploy workflow validated; rollback to the previous tag demonstrated (locally via compose if remote infra is unavailable) |
| MFA, backup, TLS expiry | WebAuthn flow test; backup + restore drill; `noc_tls_cert_expiry_seconds` exported |

### G3 — Scale roadmap evaluated (after P3)
T-301…T-305 outputs exist: each technology has a measured evaluation against the ARCH §15 triggers, a decision (implement / not now) in the Decision Log, and — only when a trigger is met — the implementation with tests.

### GF — Final
All TASK boxes ticked or `BLOCKED-EXTERNAL` with an owner action in `DOKUMEN INFORMASI/17-external-blockers.md`; `scripts/verify-chain.sh` clean; `DOKUMEN INFORMASI` complete (§11); README rewritten; docs updated; `git status` clean; final report.

### 6a. Phase checkpoint protocol and report (R-GOV-14)

After a gate is green (or green except documented blockers) the agent: tags `checkpoint/G<n>`; updates `TODO.md` (status board, Gates table, session log); writes the report below **in Indonesian** (owner's review language, R-DOC-01 exception); ends its turn with the exact stop line below; and starts nothing further until the owner replies `CONTINUE` or `LANJUTKAN`. The report contains no questions and no requests for permission.

Stop line (exact, Indonesian): `FASE <nama fase> SELESAI - BERHENTI UNTUK REVIEW PEMILIK. Balas CONTINUE (atau LANJUTKAN) untuk memulai <fase berikutnya>.`
After the final gate GF: `PROYEK SELESAI - REVIEW AKHIR.`

Report template (the agent fills it in Indonesian; the headings below are the required Indonesian headings):

```
## CHECKPOINT FASE — <nama fase> (gate G<n>)
Hasil: GATE LULUS | GATE LULUS DENGAN BLOCKER
Task: selesai n/N · BLOCKED-EXTERNAL m · BLOCKED-TECHNICAL k  (sebutkan id task)
Bukti gate: tabel  pemeriksaan | perintah | hasil | lokasi bukti
Bukti cakupan: FR/DM/topik aturan/defect yang ditutup fase ini (id)
Yang perlu Anda review (maks 10): URL / perintah / file persis dan hasil yang seharusnya terlihat
Keputusan yang dicatat (Decision Log): (salin barisnya)
Blocker yang butuh tindakan Anda: id | tindakan persis | perintah untuk mengonfirmasinya
Defect: yang ditemukan dan diperbaiki / yang masih terbuka (id)
Risiko untuk fase berikutnya: poin-poin
Cara melanjutkan: balas CONTINUE atau LANJUTKAN (opsional baris FEEDBACK:)
```

Resuming: on `CONTINUE`/`LANJUTKAN` the agent verifies the repo state, converts each `FEEDBACK:` line (Indonesian or English) into a `T-fix` task, completes it with evidence (re-running the previous gate if affected), then starts the next phase and works until that phase's gate is green.

## 7. Test procedure overview

| Level | Tool | Scope | Where |
|---|---|---|---|
| Unit | Vitest | formulas, parsers, decoders, permission matrix, validators | `backend/tests/unit`, `frontend/src/**/*.test.ts(x)` |
| Integration | Vitest + Supertest + real MySQL/Redis (CI services or compose) | endpoints, migrations, queues, alert engine, collectors with simulators | `backend/tests/integration` |
| Protocol simulation | `snmpd` (v3), `lldpd`, UDP generators (syslog, NetFlow/IPFIX/sFlow) via compose profile `test` | R-TEST-04 | `backend/tests/integration` + `scripts/` |
| Component | Vitest + Testing Library | pages with mocked REST/socket | frontend |
| Visual | puppeteer-core/Playwright + pixelmatch | §8 | `scripts/visual-diff.js` |
| Security | Vitest/Supertest | R-TEST-09 | `backend/tests/integration/security` |
| Load/soak | autocannon, custom socket script | P-27 | `scripts/` |
| Resilience | docker compose stop/start during tests | R-TEST-10 | `scripts/` |

## 8. Visual fidelity procedure (T-118, R-TEST-07)

1. Ensure the six images exist in `docs/DESIGN MASTER/` under the exact names of DESIGN §1 (`1 Network Overview - Current State.png`, `2 Device List Core Network.png`, `3 Network Topology Map.png`, `4 Live Logs_ All Systems.png`, `5 Live Alerts Dashboard.png`, `6 Settings Panel - Global Settings.png`). If missing → `BLOCKED-EXTERNAL`, continue with a spec-based review (DESIGN §11 checklist without pixel diff).
2. Re-sample tokens: for each token in DESIGN §2 marked *estimated*, sample the pixel from the image (Pillow: `Image.open(path).convert('RGB').getpixel((x,y))`) and update the table.
3. Start DEMO with `DEMO_FREEZE=1`; log in with the demo admin; for each page navigate, wait for network idle and `document.fonts.ready`, screenshot at **1292 px** width, DPR 1 (puppeteer/Playwright).
4. Run P-25 `diff()` with masks (clock, timestamps, chart plot areas, ticking elapsed counters). Threshold: unmasked differing pixels ≤ 8%.
5. Structural check: for every DM id, locate its root element (`data-dm="OV-06"` attributes are mandatory on DM roots) and assert its bounding box is within ±6 px of the box measured on the image (coordinates stored in `frontend/src/**/__fixtures__/layout.json`, derived once from the images).
6. Store screenshots and diff PNGs in `DOKUMEN INFORMASI/_evidence/visual/`; fix and repeat until pass.

## 9. Real-device test procedure (T-119, P-26)

The agent executes P-26 when a Linux host and a reachable device exist; otherwise it records `BLOCKED-EXTERNAL` per step, with the exact commands the owner can run (in `DOKUMEN INFORMASI/15-manual-verification.md` and `17-external-blockers.md`). Real tests never replace simulator tests; they add proof for the owner's own equipment. Scanning is limited to CIDRs entered in Settings with the recorded authorization (R-SEC-18).

## 10. Release, deployment, rollback

1. Tag `vMAJOR.MINOR.PATCH`; the `deploy.yml` workflow builds images, scans them, pushes to GHCR, and (when a target host is configured) runs `docker compose pull && docker compose up -d` over SSH, then the post-deploy health check (`/health/ready`, a login smoke test).
2. Rollback: redeploy the previous tag; migrations are backward compatible for one release (R-DB-01/02); restore from backup only for data corruption.
3. If no remote host exists, the agent validates the same steps on the local compose stack and lists the missing target as `BLOCKED-EXTERNAL`.

## 11. Final step — build the `DOKUMEN INFORMASI` folder (T-902)

Location: repository root `DOKUMEN INFORMASI/`. **One file per piece of information**, English, created from real values observed by the agent while running the stack. Every file uses this template: **Purpose · Prerequisites · Exact values (host, port, protocol, names; secrets by *location* only) · How to connect/use · Manual verification (commands + the output the agent actually obtained, with date and commit) · Common failures and fixes**.

| File | Content |
|---|---|
| `README.md` | index, how to read, last-verified date and commit |
| `01-application-access.md` | URLs, ports, how to start DEMO/LIVE, demo accounts (`@noc.demo`, demo-only password), how the first LIVE admin is bootstrapped |
| `02-database-mysql.md` | hosts, ports, DB names (LIVE/DEMO), account roles (names only), connect commands, table list, sample queries, how to run migrations/seed |
| `03-redis.md` | connection, DB indexes, key patterns (ARCH §6.1), inspection commands |
| `04-api-endpoints.md` | every endpoint (method, path, auth/role, params, example `curl`, example response) |
| `05-websocket-events.md` | handshake, rooms, events, a runnable Node client example |
| `06-integration-icmp.md` | how ICMP works here, container sysctl, how to verify against a device |
| `07-integration-snmpv3.md` | creating profiles, supported algorithms, OIDs collected, capability probe results, `snmpd` test setup, device-side configuration notes |
| `08-integration-syslog.md` | ports, device-side config examples, parser coverage, verification with `logger`/`nc` |
| `09-integration-flow-netflow-ipfix-sflow.md` | ports, exporter configuration examples, decoder support, sampling, verification |
| `10-integration-topology-lldp-cdp.md` | discovery behavior, requirements on devices, manual links, verification |
| `11-notifications-email-slack-pagerduty-webhook.md` | channel setup, required env/credentials, test-send procedure, HMAC verification |
| `12-observability-prometheus-grafana-loki-tempo.md` | URLs, dashboards, alerts, queries, retention |
| `13-security-and-secrets.md` | where each secret lives, generation, rotation procedure, roles/permissions, hardening checklist |
| `14-demo-vs-live-mode.md` | differences, guards, how to run both, how to tell which is shown |
| `15-manual-verification.md` | **owner checklist**: for each UI element group, the command(s) to recompute the value independently (SQL from SCHEMA §14, `curl`, device commands) and the expected result; UAT steps of PRD §14 |
| `16-troubleshooting.md` | symptoms → causes → fixes (ports, ICMP permissions, Docker Desktop UDP, certificates, migrations, Redis/MySQL down) |
| `17-external-blockers.md` | every `BLOCKED-EXTERNAL` item with the exact owner action and the command to confirm it afterwards |
| `_evidence/` | visual diffs, test logs, load-test results, coverage reports (no secrets) |
| `_local/` | **git-ignored**: generated LIVE secrets and bootstrap credentials (created by `scripts/gen-secrets.sh`) |

Rules: values must be copied from the running system, not invented; every command in these files must have been executed by the agent (output pasted); if a command could not run, the file says so and links the blocker.

## 12. Stuck and recovery protocols (never ask)

| Situation | Action |
|---|---|
| Test fails twice with unclear cause | write a minimal reproduction, add targeted logging, bisect with `git stash`/`git bisect`; if unsolved mark `BLOCKED-TECHNICAL` with findings and continue |
| Library API differs from the playbook | read `node_modules/<pkg>` docs/types, adapt, update SKILL if the snippet is wrong (record in TODO §Document Corrections) |
| Dependency conflict/peer warning | `npm view` peer ranges, choose the compatible major, log an ADR |
| Missing credentials/device/image | external-blocker procedure (R-GOV-03) |
| Context lost / interrupted | prompt template D |
| A rule seems wrong | follow RULES §0, record in TODO §Document Corrections, keep working |
| Time pressure to skip tests | not allowed; shrink the task instead |
