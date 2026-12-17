# 02 — MySQL 8 Database Operations

## Purpose

Documents MySQL 8 connection details, database isolation (`noc_live` vs `noc_demo`), least-privilege user roles, the 25-table schema, tuned ACID-safe InnoDB configuration, migration/seeder commands, verification queries (`SCHEMA §14`), and backup/restore scripts.

## Prerequisites

- Running Docker Compose stack (`network-monitoring-dashboard-mysql-1` healthy).
- Credentials populated in git-ignored `.env` (`MYSQL_ROOT_PASSWORD`, `DB_PASSWORD`, `DB_MIGRATE_PASSWORD`).

## Exact values

| Item | Value | Notes |
|---|---|---|
| Engine / Image | `mysql:8.0` (verified `8.0.46`) | Charset `utf8mb4`, collation `utf8mb4_0900_ai_ci`, session timezone `+00:00` (UTC) |
| Internal Host & Port | `mysql:3306` on Docker `backend` network | **Not published to host** (`R-INF-03`, fixes `D-11`) |
| LIVE Database | `noc_live` (`DB_NAME`) | Zero seed/demo rows allowed (`modeGuard`) |
| DEMO Database | `noc_demo` (`DB_NAME_DEMO`) | Deterministic 58-device dataset (`seeders/demo.js`) |
| Runtime Account | `noc_app` (password in `.env` `DB_PASSWORD`) | DML only (`SELECT, INSERT, UPDATE, DELETE` on app tables; zero DDL) |
| Migration Account | `noc_migrator` (password in `.env` `DB_MIGRATE_PASSWORD`) | DDL + `GRANT` privileges used solely by `migrate` container / CLI |
| Connection Limit | `--max_connections=150` | Scale profile total pools `2×20 + 2×15 + 1×5 = 75` (`50.0% <= 70%`, `R-DB-05`) |
| Tuned InnoDB Config (`T-fix-16`) | `innodb_buffer_pool_size=512M`, `innodb_redo_log_capacity=536870912` (512 MiB), `innodb_io_capacity=1000`, `innodb_io_capacity_max=4000`, `binlog_expire_logs_seconds=604800` (7d) | Full ACID durability preserved: `innodb_flush_log_at_trx_commit=1`, `sync_binlog=1` |

### Tables (25 total: 24 application tables + `SequelizeMeta`)

`Users`, `RefreshTokens`, `WebAuthnCredentials`, `AuditLogs`, `DeviceGroups`, `MonitoredSubnets`, `CredentialProfiles`, `Devices`, `DeviceInterfaces`, `DeviceStates`, `MonitoringChecks`, `DeviceMetrics`, `InterfaceMetrics`, `MetricRollups`, `NetworkLinks`, `EventLogs`, `TrafficFlows`, `AlertRules`, `Alerts`, `AlertEvents`, `OutboxEvents`, `NotificationChannels`, `SystemSettings`, `CollectorSources`, `SequelizeMeta`.

## How to connect / use

### Interactive SQL shell (inside Docker network)

```bash
# Connect as runtime app user to DEMO database
docker compose --profile demo exec mysql sh -c 'mysql -u"$DB_USER" -p"$DB_PASSWORD" "$DB_NAME_DEMO"'

# Connect as runtime app user to LIVE database
docker compose --profile live exec mysql sh -c 'mysql -u"$DB_USER" -p"$DB_PASSWORD" "$DB_NAME"'
```

### Run migrations & seeders

```bash
# Run migrations (automatically executed by one-shot `migrate` service on compose up)
docker compose --profile demo exec api npm run db:migrate

# Roll back last migration (all 15 migrations are reversible)
docker compose --profile demo exec api npm run db:migrate:undo

# Re-seed DEMO database idempotently (refuses DATA_MODE=live)
docker compose --profile demo exec api npm run db:seed:demo

# Seed LIVE initial system defaults (settings + default alert rules only; 0 fake devices/events)
docker compose --profile live exec api npm run db:seed:init
```

### Backup & restore (`T-209`, `R-DB-12`)

```bash
# Take a verified gzipped logical backup + SHA-256 checksum sidecar
bash scripts/backup.sh

# Restore into an EMPTY target database (refuses non-empty DB unless --force is passed with pre-restore backup)
bash scripts/restore.sh backups/<filename>.sql.gz
```

Daily scheduled backups also run automatically on the `maintenance` BullMQ queue at `02:00 UTC` (retaining 14 daily + 8 weekly backups).

## Manual verification

Executed on `2026-12-17` against commit `143cde3`:

```bash
docker exec -i network-monitoring-dashboard-mysql-1 sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD"' <<'SQL'
SHOW VARIABLES WHERE Variable_name IN (
  'innodb_buffer_pool_size','innodb_redo_log_capacity',
  'innodb_flush_log_at_trx_commit','sync_binlog',
  'innodb_io_capacity','innodb_io_capacity_max','max_connections'
);
USE noc_demo;
SELECT s.status, COUNT(*) AS cnt FROM Devices d JOIN DeviceStates s ON s.device_id = d.id WHERE d.is_monitored = 1 GROUP BY s.status;
SELECT COUNT(*) AS orphan_alerts FROM Alerts a LEFT JOIN Devices d ON d.id = a.device_id WHERE d.id IS NULL;
SELECT COUNT(*) AS orphan_if_metrics FROM InterfaceMetrics m LEFT JOIN DeviceInterfaces i ON i.id = m.interface_id WHERE i.id IS NULL;
SELECT COUNT(*) AS dup_active_keys FROM (SELECT active_key FROM Alerts WHERE active_key IS NOT NULL GROUP BY active_key HAVING COUNT(*) > 1) t;
SELECT SUM(data_length + index_length) AS storage_bytes FROM information_schema.TABLES WHERE table_schema = DATABASE();
USE noc_live;
SELECT COUNT(*) AS live_seed_events FROM EventLogs WHERE data_source = 'seed';
SELECT COUNT(*) AS live_demo_users FROM Users WHERE email LIKE '%@noc.demo';
SQL
```

Observed output:

```text
innodb_buffer_pool_size         536870912
innodb_flush_log_at_trx_commit  1
innodb_io_capacity              1000
innodb_io_capacity_max          4000
innodb_redo_log_capacity        536870912
max_connections                 150
sync_binlog                     1

status  cnt
up      56
down    2
orphan_alerts       0
orphan_if_metrics   0
dup_active_keys     0
storage_bytes       2752512
live_seed_events    0
live_demo_users     0
```

Backup-and-restore drill evidence (`DOKUMEN INFORMASI/_evidence/backup-restore-drill.json`): `25/25` tables restored into scratch DB with `rowcount_mismatches=0`, `restore_rto_sec=4.421s`, non-empty DB guard refused (`exit 2`).

## Common failures and fixes

- **`ER_ACCESS_DENIED_ERROR` on `noc_app` after regenerating `.env`:** `infra/mysql/init` runs only on an empty `mysql_data` volume. Either keep existing passwords or recreate the volume (`docker compose down -v` only in dev/demo after backup).
- **`ER_TABLEACCESS_DENIED_ERROR` when running `db:migrate`:** ensure `DB_MIGRATE_USER=noc_migrator` and `DB_MIGRATE_PASSWORD` are set; `noc_app` intentionally lacks DDL privileges.
- **`restore.sh` exits `2` ("target database is not empty"):** expected safety guard (`R-DB-12`). Restore into a clean scratch DB or explicitly pass `--force` (which writes a pre-restore safety backup first).
