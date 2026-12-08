#!/usr/bin/env bash
# Safe MySQL restore script from gzip-compressed dump produced by scripts/backup.sh.
# Refuses to restore into a non-empty database unless --force is passed, in which case
# a mandatory pre-restore safety backup is taken first (R-BAN-15, SCHEMA §15).
# Reads all credentials strictly from environment variables (never printed or passed via -p argv).
# Rules: R-DB-12, R-INF-13, R-SEC-07, R-CODE-14, SCHEMA §15, SKILL P-29.
#
# Usage:
#   scripts/restore.sh <backup.sql.gz> [--force]
#
# Required env:
#   DB_NAME, RESTORE_USER, RESTORE_PASSWORD
# Optional env:
#   DB_HOST (default: 127.0.0.1), DB_PORT (default: 3306)
#   BACKUP_DIR (default: <repo>/backups — used for pre-restore backup when --force)
#   BACKUP_USER / BACKUP_PASSWORD (default to RESTORE_USER / RESTORE_PASSWORD for --force)
#   BACKUP_DOCKER_CONTAINER (optional running MySQL container name when host lacks mysql CLI)

set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: $0 <backup.sql.gz> [--force]" >&2
  exit 1
fi

BACKUP_FILE="$1"
FORCE=0
if [[ "${2:-}" == "--force" ]]; then
  FORCE=1
elif [[ -n "${2:-}" ]]; then
  echo "ERROR: Unknown option '$2'. Expected --force." >&2
  exit 1
fi

if [[ ! -f "$BACKUP_FILE" || ! -s "$BACKUP_FILE" ]]; then
  echo "ERROR: Backup file does not exist or is empty: $BACKUP_FILE" >&2
  exit 1
fi

DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"
: "${DB_NAME:?DB_NAME is required}"
: "${RESTORE_USER:?RESTORE_USER is required}"
: "${RESTORE_PASSWORD:?RESTORE_PASSWORD is required}"

# Strict identifier validation so schema checks are injection-safe
if [[ ! "$DB_NAME" =~ ^[A-Za-z0-9_]+$ ]]; then
  echo "ERROR: Invalid DB_NAME identifier." >&2
  exit 1
fi
if [[ ! "$DB_PORT" =~ ^[0-9]+$ ]]; then
  echo "ERROR: Invalid DB_PORT." >&2
  exit 1
fi

# Verify gzip integrity and optional SHA-256 sidecar before touching the database
gzip -t "$BACKUP_FILE"
if [[ -f "${BACKUP_FILE}.sha256" ]] && command -v sha256sum >/dev/null 2>&1; then
  (cd "$(dirname "$BACKUP_FILE")" && sha256sum -c "$(basename "${BACKUP_FILE}.sha256")" >/dev/null)
fi

run_mysql() {
  if [[ -n "${BACKUP_DOCKER_CONTAINER:-}" ]]; then
    MSYS_NO_PATHCONV=1 docker exec -i \
      -e "MYSQL_PWD=${RESTORE_PASSWORD}" \
      "$BACKUP_DOCKER_CONTAINER" \
      mysql -h 127.0.0.1 -P 3306 -u "$RESTORE_USER" "$@"
  elif command -v mysql >/dev/null 2>&1; then
    MYSQL_PWD="$RESTORE_PASSWORD" mysql -h "$DB_HOST" -P "$DB_PORT" -u "$RESTORE_USER" "$@"
  else
    echo "ERROR: mysql client not found on PATH and BACKUP_DOCKER_CONTAINER is not set." >&2
    exit 1
  fi
}

SCHEMA_EXISTS="$(printf "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE schema_name = '%s';\n" "$DB_NAME" | run_mysql -N -B)"
if [[ "${SCHEMA_EXISTS:-0}" != "1" ]]; then
  echo "ERROR: Target database '${DB_NAME}' does not exist. Create an empty database first." >&2
  exit 1
fi

TABLE_COUNT="$(printf "SELECT COUNT(*) FROM information_schema.TABLES WHERE table_schema = '%s';\n" "$DB_NAME" | run_mysql -N -B)"
TABLE_COUNT="${TABLE_COUNT//[[:space:]]/}"

if [[ "$TABLE_COUNT" != "0" ]]; then
  if [[ "$FORCE" != "1" ]]; then
    echo "REFUSED: Target database '${DB_NAME}' is not empty (${TABLE_COUNT} table(s)). Pass --force to take a pre-restore backup and overwrite." >&2
    exit 2
  fi

  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  echo "Target '${DB_NAME}' has ${TABLE_COUNT} table(s); taking mandatory pre-restore safety backup..."
  DB_HOST="$DB_HOST" \
  DB_PORT="$DB_PORT" \
  DB_NAME="$DB_NAME" \
  BACKUP_USER="${BACKUP_USER:-$RESTORE_USER}" \
  BACKUP_PASSWORD="${BACKUP_PASSWORD:-$RESTORE_PASSWORD}" \
  BACKUP_LABEL="pre-restore" \
  SKIP_PRUNE=1 \
  BACKUP_DOCKER_CONTAINER="${BACKUP_DOCKER_CONTAINER:-}" \
    "${BASH:-bash}" "${SCRIPT_DIR}/backup.sh"
fi

START_TS="$(date +%s)"
gunzip -c "$BACKUP_FILE" | run_mysql "$DB_NAME"
ELAPSED="$(( $(date +%s) - START_TS ))"

AFTER_COUNT="$(printf "SELECT COUNT(*) FROM information_schema.TABLES WHERE table_schema = '%s';\n" "$DB_NAME" | run_mysql -N -B)"
AFTER_COUNT="${AFTER_COUNT//[[:space:]]/}"
if [[ "${AFTER_COUNT:-0}" == "0" ]]; then
  echo "ERROR: Restore finished but target database '${DB_NAME}' still has 0 tables." >&2
  exit 1
fi

echo "RESTORE_OK db=${DB_NAME} tables=${AFTER_COUNT} duration_sec=${ELAPSED}"
