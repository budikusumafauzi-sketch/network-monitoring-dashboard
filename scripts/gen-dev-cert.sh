#!/usr/bin/env bash
# Generate a local self-signed TLS certificate with SANs (localhost, 127.0.0.1, ::1)
# for development and test HTTPS termination in Nginx (R-SEC-14, ARCH §10).
# For staging/production, replace with a real/CA-issued certificate.
#
# Renewal & zero-downtime reload procedure (R-SEC-14, T-210):
#   Dev:  FORCE=1 bash scripts/gen-dev-cert.sh && docker compose exec web nginx -s reload
#   Prod: install renewed fullchain PEM -> infra/nginx/certs/server.crt (0644) and private key
#         -> infra/nginx/certs/server.key (0640, owned by nginx UID 101), validate with
#         `docker compose exec web nginx -t && docker compose exec web nginx -s reload`,
#         then verify `noc_tls_cert_expiry_seconds` on Prometheus resets above 1,209,600 s (14d).

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CERT_DIR="${1:-$ROOT_DIR/infra/nginx/certs}"
CERT_FILE="$CERT_DIR/server.crt"
KEY_FILE="$CERT_DIR/server.key"
DAYS="${CERT_DAYS:-365}"

mkdir -p "$CERT_DIR"

if [[ -f "$CERT_FILE" && -f "$KEY_FILE" && "${FORCE:-0}" != "1" ]]; then
  echo "TLS dev certificate already exists at $CERT_FILE (set FORCE=1 to overwrite)."
  exit 0
fi

TMP_CONF="$CERT_DIR/.openssl-dev.cnf"
trap 'rm -f "$TMP_CONF"' EXIT

cat > "$TMP_CONF" <<'EOF'
[req]
default_bits = 2048
prompt = no
default_md = sha256
x509_extensions = v3_req
distinguished_name = dn

[dn]
CN = localhost
O = NOC Dev Self-Signed

[v3_req]
subjectAltName = @alt_names
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth

[alt_names]
DNS.1 = localhost
IP.1 = 127.0.0.1
IP.2 = ::1
EOF

OPENSSL_BIN="openssl"
if ! command -v "$OPENSSL_BIN" >/dev/null 2>&1 && [[ -x "/usr/bin/openssl" ]]; then
  OPENSSL_BIN="/usr/bin/openssl"
fi

"$OPENSSL_BIN" req -x509 -nodes -days "$DAYS" \
  -newkey rsa:2048 \
  -keyout "$KEY_FILE" \
  -out "$CERT_FILE" \
  -config "$TMP_CONF"

# Dev-only key readable by unprivileged nginx container user (UID 101) via read-only bind mount
chmod 644 "$CERT_FILE" "$KEY_FILE" 2>/dev/null || true
echo "Generated self-signed dev certificate (${DAYS}d) at $CERT_FILE"
