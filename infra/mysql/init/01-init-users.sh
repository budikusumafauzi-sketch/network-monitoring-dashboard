#!/usr/bin/env bash
# MySQL 8 container initialization script (mounted in /docker-entrypoint-initdb.d/).
# Provisions separate LIVE and DEMO databases plus least-privilege app & migrator users.
# Migrations grant table-level write privileges so AuditLogs stays append-only (SELECT, INSERT only; R-SEC-20).
# All credentials come strictly from environment variables (R-DB-11, R-DATA-02, R-BAN-07).

set -euo pipefail

LIVE_DB="${DB_NAME:-noc_live}"
DEMO_DB="${DB_NAME_DEMO:-noc_demo}"
APP_USER="${DB_USER:-noc_app}"
APP_PASS="${DB_PASSWORD:?DB_PASSWORD must be set}"
MIG_USER="${DB_MIGRATE_USER:-noc_migrator}"
MIG_PASS="${DB_MIGRATE_PASSWORD:-$APP_PASS}"

if [[ "${APP_USER,,}" == "root" ]]; then
  echo "FATAL: DB_USER must not be root (R-DB-11)." >&2
  exit 1
fi

mysql --protocol=socket -uroot -p"${MYSQL_ROOT_PASSWORD}" <<SQL
CREATE DATABASE IF NOT EXISTS \`${LIVE_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE DATABASE IF NOT EXISTS \`${DEMO_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

CREATE USER IF NOT EXISTS '${APP_USER}'@'%' IDENTIFIED BY '${APP_PASS}';
GRANT SELECT ON \`${LIVE_DB}\`.* TO '${APP_USER}'@'%';
GRANT SELECT ON \`${DEMO_DB}\`.* TO '${APP_USER}'@'%';

CREATE USER IF NOT EXISTS '${MIG_USER}'@'%' IDENTIFIED BY '${MIG_PASS}';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES
  ON \`${LIVE_DB}\`.* TO '${MIG_USER}'@'%' WITH GRANT OPTION;
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES
  ON \`${DEMO_DB}\`.* TO '${MIG_USER}'@'%' WITH GRANT OPTION;

FLUSH PRIVILEGES;
SQL

echo "Provisioned databases (${LIVE_DB}, ${DEMO_DB}) and non-root accounts (${APP_USER}, ${MIG_USER})."
