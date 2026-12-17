# 13 — Security Architecture, Secrets & Hardening

## Purpose

Documents secret file locations (zero secret values printed), key generation and AES-256-GCM rotation procedures, the 4-role RBAC permission matrix, FIDO2 WebAuthn MFA enforcement and lockout-safe recovery, TLS cert-only container mounting and renewal, and staging/production startup fail-fast guards.

## Prerequisites

- Access to host shell for secret generation, rotation, TLS renewal, or break-glass MFA recovery.
- Git-ignored `.env` / `.env.production` never committed (`gitleaks` enforces full-history hygiene in CI).

## Exact values

### Secret Storage Locations (Values NEVER Stored in Git)

| Secret | Runtime Env Var | Location | Generation / Rotation |
|---|---|---|---|
| MySQL Root / App / Migrator Passwords | `MYSQL_ROOT_PASSWORD`, `DB_PASSWORD`, `DB_MIGRATE_PASSWORD` | `.env*` (git-ignored) + `DOKUMEN INFORMASI/_local/` | `scripts/gen-secrets.sh` |
| JWT Signing Key (HS256, ≥ 32 B) | `JWT_SECRET` | `.env*` (git-ignored) | `scripts/gen-secrets.sh`; rotate + restart `api` (invalidates active 15m tokens) |
| Device Credential Master Keyring (AES-256-GCM) | `APP_ENCRYPTION_KEY` (`k1:<b64>,k2:<b64>`) | `.env*` (git-ignored) | Append new key id as first entry (`k2:...,k1:...`), re-encrypt rows, then drop `k1` |
| Log IP Anonymization Salt | `LOG_ANON_SALT` | `.env*` (git-ignored) | `scripts/gen-secrets.sh` |
| Grafana Admin Credentials | `GRAFANA_ADMIN_USER`, `GRAFANA_ADMIN_PASSWORD` | `.env*` (git-ignored; fail-fast if missing) | `scripts/gen-secrets.sh` (`T-fix-12`) |
| TLS Private Key | `infra/nginx/certs/server.key` | Host bind-mount into `web` ONLY (never mounted in `api`!) | `scripts/gen-dev-cert.sh` (dev) or Let's Encrypt / internal CA (`BLK-01`) |
| TLS Public Cert (expiry telemetry) | `TLS_CERT_PATH=/etc/nginx/certs/server.crt` | Read-only public cert mount into `api` (`T-210`) | Feeds `noc_tls_cert_expiry_seconds` gauge & `< 14d` alert |

### 4-Role RBAC Matrix (`backend/src/config/permissions.js`, `OQ-15`)

| Role | Scope |
|---|---|
| `admin` | Full access: all `operator` + `triage` permissions plus `devices:delete`, `settings:write`, `users:write`, `audit:read`, MFA policy & peer-admin MFA reset |
| `operator` | View all + `devices:write`, `credentials:write`, `subnets:write`, `topology:write`, `discovery:run`, `poll:trigger`, `alerts:triage`, `logs:ack`, `logs:escalate`, `export` |
| `triage` | View all + `alerts:triage`, `logs:ack`, `logs:escalate`, `export` |
| `user` | Read-only (`view`) across all 6 pages; default role assigned on public registration if ever enabled |

### Security Hardening Controls Verified

- **Auth & Tokens (`T-010`, `T-011`):** HS256 JWT (15 min TTL, **no `role` claim** — role always loaded fresh from DB), opaque 32-byte rotating `HttpOnly; Secure; SameSite=Strict` refresh cookie (7 d TTL, family revocation on reuse), `X-Requested-With: noc` CSRF header, 5-attempt / 15-min lockout (`R-SEC-06`), **zero** `localStorage`/`sessionStorage` token storage (`R-SEC-05`).
- **FIDO2 WebAuthn MFA & Lockout Safety (`T-208`, `T-fix-13`, `T-fix-19`):** `@simplewebauthn/server@14.2.0` + `@simplewebauthn/browser@14.2.0`; single-use Redis challenges (`300s` TTL), monotonic counter replay/regression rejection, `origin` & `rpID` validation; refuses enabling `security.mfa_enforced=true` unless acting admin has ≥ 1 enrolled key (`409 MFA_ENROLLMENT_REQUIRED`); refuses revoking/demoting the last enrolled admin (`409 MFA_LOCKOUT_PREVENTED`); peer-admin reset (`DELETE /api/v1/users/:id/mfa-credentials`) + audited CLI `npm run admin:reset-mfa`.
- **Rate-Limit Production Guard (`T-fix-17`):** When `NODE_ENV` or `APP_ENV` is `staging` or `production`, startup rejects `DISABLE_RATE_LIMIT`, `RATE_LIMIT_DISABLED`, `RATE_LIMIT_BYPASS`, and any lifted caps (`RATE_LIMIT_GLOBAL_MAX > 10,000`, `RATE_LIMIT_AUTH_USER_MAX > 10,000`, `RATE_LIMIT_LOGIN_MAX > 100`). All bypass flags are omitted from `.env.example`.
- **Redis-Down Fail-Closed Policy (`T-fix-8`):** `login`, `refresh`, lockout, MFA challenges, `idempotency`, sensitive actions, and all mutating methods fail closed (`503`); session revocation falls back to MySQL `RefreshTokens`; safe `GET` reads degrade to Nginx edge limits with Pino `warn` + `noc_rate_limit_redis_degraded_total`.
- **HTTP Headers (`infra/nginx/nginx.conf`, `T-fix-5`):** TLS 1.2/1.3, HSTS, strict CSP (`default-src 'self'`, zero inline scripts), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`.

## How to connect / use

### Rotate AES-256-GCM Credential Key (`APP_ENCRYPTION_KEY`)

1. Generate a new 32-byte base64 key: `openssl rand -base64 32`.
2. Prepend it to `APP_ENCRYPTION_KEY` in `.env.production`: `APP_ENCRYPTION_KEY=k2:<new_b64>,k1:<old_b64>`.
3. Restart `api` and `worker`; new writes encrypt with `k2`, existing `k1` rows decrypt seamlessly.
4. Re-save credential profiles and notification channels, verify zero `k1:` ciphertexts remain in MySQL, then remove `k1:<old_b64>` and restart.

### Zero-Downtime TLS Certificate Renewal (`T-210`)

```bash
# 1. Replace infra/nginx/certs/server.crt and server.key atomically (0644 cert, 0600 key)
# 2. Validate Nginx syntax and reload without dropping active connections
docker compose --profile live exec web nginx -t
docker compose --profile live exec web nginx -s reload
# 3. Confirm Prometheus noc_tls_cert_expiry_seconds updated on next scrape (<= 15s)
```

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

- `backend/tests/unit/env.test.js` (`13/13`): proved staging/production startup rejection of all rate-limit bypass switches and excessive caps (`T-fix-17`).
- `backend/tests/integration/security.test.js` (`8/8`) + `webauthn.test.js` (`4/4`): proved 4-role RBAC matrix, 6 JWT attacks, 10-target SSRF blocklist, SQLi/CSV neutralization, Redis-down fail-closed matrix, FIDO2 MFA ceremonies/error paths (`services/webauthn.js` `91.08%` branch, `controllers/auth.js` `89.58%` branch), and audited break-glass `admin:reset-mfa`.
- `gitleaks v8.30.1` full git history scan (`86 commits`, `98.98 MB`): **`0 leaks found`**.
- GitHub Actions CI run `49991989898`: `Hygiene & Secret Scan` + `Trivy HIGH/CRITICAL` on `noc-backend:ci` and `noc-web:ci` -> **`success` (`0` fixable HIGH/CRITICAL CVEs)**.

## Common failures and fixes

- **`409 MFA_ENROLLMENT_REQUIRED` when enabling MFA in PG-6 Settings:** enroll at least one FIDO2 security key on your own admin account first before toggling `security.mfa_enforced = true`.
- **Lost last enrolled admin security key:** run `npm run admin:reset-mfa -- --email <admin> --disable-enforcement --reason "<ticket>"` inside the `api` container (see [`01-application-access.md`](01-application-access.md)).
- **`Policy checksum` shows unverified in Settings footer:** re-save Settings as `admin` (or run `npm run db:seed:demo` in DEMO) to recompute the HMAC-SHA256 checksum across `SystemSettings`.
