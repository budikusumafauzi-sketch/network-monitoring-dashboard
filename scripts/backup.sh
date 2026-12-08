#!/usr/bin/env bash
# Atomic compressed MySQL backup script with daily/weekly retention pruning.
# Reads all credentials strictly from environment variables (never printed or passed via -p argv).
# Rules: R-DB-12, R-INF-13, R-SEC-07, R-CODE-14, SCHEMA §15, SKILL P-29.
#
# Required env:
#   BACKUP_USER, BACKUP_PASSWORD
#   DB_NAME (or DB_NAME_DEMO when DATA_MODE=demo)
# Optional env:
#   DB_HOST (default: 127.0.0.1), DB_PORT (default: 3306)
#   BACKUP_DIR (default: <repo>/backups)
#   BACKUP_LABEL (optional filename tag, e.g. "pre-restore")
#   BACKUP_RETENTION_DAILY (default: 14), BACKUP_RETENTION_WEEKLY (default: 8)
#   SKIP_PRUNE (set to 1 to skip retention pruning)
#   BACKUP_DOCKER_CONTAINER (optional running MySQL container name when host lacks mysqldump)

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-3306}"
DATA_MODE="${DATA_MODE:-live}"
if [[ -z "${DB_NAME:-}" && "$DATA_MODE" == "demo" ]]; then
  DB_NAME="${DB_NAME_DEMO:-}"
fi

: "${DB_NAME:?DB_NAME is required}"
: "${BACKUP_USER:?BACKUP_USER is required}"
: "${BACKUP_PASSWORD:?BACKUP_PASSWORD is required}"

# Validate database identifier to prevent command/SQL injection
if [[ ! "$DB_NAME" =~ ^[A-Za-z0-9_]+$ ]]; then
  echo "ERROR: Invalid DB_NAME identifier." >&2
  exit 1
fi
if [[ ! "$DB_PORT" =~ ^[0-9]+$ ]]; then
  echo "ERROR: Invalid DB_PORT." >&2
  exit 1
fi

BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/backups}"
RETENTION_DAILY="${BACKUP_RETENTION_DAILY:-14}"
RETENTION_WEEKLY="${BACKUP_RETENTION_WEEKLY:-8}"
SKIP_PRUNE="${SKIP_PRUNE:-0}"
LABEL_SUFFIX=""
if [[ -n "${BACKUP_LABEL:-}" ]]; then
  if [[ ! "$BACKUP_LABEL" =~ ^[A-Za-z0-9_-]+$ ]]; then
    echo "ERROR: Invalid BACKUP_LABEL." >&2
    exit 1
  fi
  LABEL_SUFFIX="-${BACKUP_LABEL}"
fi

mkdir -p "$BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DOW="$(date -u +%u)" # 7 = Sunday -> weekly snapshot bucket
SUB_TAG=""
if [[ -z "$LABEL_SUFFIX" && "$DOW" == "7" ]]; then
  SUB_TAG="-weekly"
fi

OUT_FILE="${BACKUP_DIR}/${DB_NAME}-${STAMP}${SUB_TAG}${LABEL_SUFFIX}.sql.gz"
TMP_FILE="${OUT_FILE}.tmp.$$"

cleanup() {
  rm -f "$TMP_FILE"
}
trap cleanup EXIT

run_dump() {
  local dump_args=(
    --single-transaction
    --routines
    --triggers
    --set-gtid-purged=OFF
    --no-tablespaces
    -u "$BACKUP_USER"
    "$DB_NAME"
  )

  if [[ -n "${BACKUP_DOCKER_CONTAINER:-}" ]]; then
    MSYS_NO_PATHCONV=1 docker exec -i \
      -e "MYSQL_PWD=${BACKUP_PASSWORD}" \
      "$BACKUP_DOCKER_CONTAINER" \
      mysqldump -h 127.0.0.1 -P 3306 "${dump_args[@]}"
  elif command -v mysqldump >/dev/null 2>&1; then
    MYSQL_PWD="$BACKUP_PASSWORD" mysqldump -h "$DB_HOST" -P "$DB_PORT" "${dump_args[@]}"
  else
    echo "ERROR: mysqldump not found on PATH and BACKUP_DOCKER_CONTAINER is not set." >&2
    exit 1
  fi
}

START_TS="$(date +%s)"
umask 077
run_dump | gzip -c > "$TMP_FILE"

if [[ ! -s "$TMP_FILE" ]]; then
  echo "ERROR: Backup produced an empty file." >&2
  exit 1
fi

gzip -t "$TMP_FILE"
mv -f "$TMP_FILE" "$OUT_FILE"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$BACKUP_DIR" && sha256sum "$(basename "$OUT_FILE")" > "$(basename "$OUT_FILE").sha256")
fi

SIZE_BYTES="$(wc -c < "$OUT_FILE" | tr -d ' ')"
ELAPSED="$(( $(date +%s) - START_TS ))"

if [[ "$SKIP_PRUNE" != "1" && -z "$LABEL_SUFFIX" ]]; then
  # Retain the newest RETENTION_DAILY non-weekly dumps and RETENTION_WEEKLY weekly dumps
  prune_group() {
    local keep="$1"
    shift
    local files=("$@")
    local count="${#files[@]}"
    if (( count > keep )); then
      local i
      for (( i = keep; i < count; i++ )); do
        rm -f "${files[$i]}" "${files[$i]}.sha256"
      done
    fi
  }

  mapfile -t DAILY_FILES < <(
    find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB_NAME}-????????T??????Z.sql.gz" \
      | sort -
  )
  if (( ${#DAILY_FILES[@]} > RETENTION_DAILY )); then
    prune_group "$RETENTION_DAILY" "${DAILY_FILES[@]}"
  fi

  mapfile -t WEEKLY_FILES < <(
    find "$BACKUP_DIR" -maxdepth 1 -type f -name "${DB_NAME}-????????T??????Z-weekly.sql.gz" \
      | sort -
  )
  if (( ${#WEEKLY_FILES[@]} > RETENTION_WEEKLY )); then
    prune_group "$RETENTION_WEEKLY" "${WEEKLY_FILES[@]}"
  fi
fi

echo "BACKUP_OK file=${OUT_FILE} bytes=${SIZE_BYTES} duration_sec=${ELAPSED}"
