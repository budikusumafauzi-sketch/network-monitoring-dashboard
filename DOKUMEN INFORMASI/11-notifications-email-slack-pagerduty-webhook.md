# 11 — Alert Notifications (Email, Slack, PagerDuty, Webhook)

## Purpose

Documents alert notification channel setup (Email SMTP, Slack Incoming Webhook, PagerDuty Events API v2, and custom HTTPS Webhook), SSRF allowlist enforcement (`R-SEC-10`), HMAC-SHA256 webhook signature verification, transactional outbox delivery (`ADR-15`), and test-send verification.

## Prerequisites

- Alert engine active (`worker` running `alert-eval`, `outbox` dispatcher, and `notify` BullMQ queue).
- For production external delivery (`BLK-04`): real SMTP credentials and/or Slack, PagerDuty, or webhook endpoints configured by the owner.

## Exact values

| Channel Type | Config Storage / Env | Security & Delivery Controls |
|---|---|---|
| Email (`email`) | `SMTP_HOST`, `SMTP_PORT` (`587`), `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` in `.env` + recipient list in `NotificationChannels` | Shows `Not Configured` in UI until `SMTP_HOST` & `SMTP_FROM` are set (`OQ-18`); sent via `nodemailer@10.6.4` (`MIT-0`) |
| Slack (`slack`) | Encrypted webhook URL in `NotificationChannels` (AES-256-GCM) | HTTPS-only, validated against SSRF blocklist & `WEBHOOK_ALLOWED_HOSTS` |
| PagerDuty (`pagerduty`) | Encrypted Events v2 routing key in `NotificationChannels` | Sends `trigger` / `resolve` events to `https://events.pagerduty.com/v2/enqueue` |
| Webhook (`webhook`) | Encrypted URL + signing secret in `NotificationChannels` | Signed with `X-NOC-Signature: sha256=<hex>` HMAC-SHA256 over raw JSON payload + `X-NOC-Event`, `X-NOC-Delivery` headers |
| Delivery Reliability | Transactional `OutboxEvents` → BullMQ `notify` (`concurrency=4`, `attempts=5`, jittered backoff `2s..60s`) | Idempotent per `(alert_id, channel_id, kind, event_id)`; every delivery recorded in `AlertEvents` |

### SSRF Protection (`R-SEC-10`, `T-206`)

Outbound webhook/Slack requests unconditionally reject:
- Non-HTTPS URLs (`http://`, `file://`, `ftp://`),
- Loopback (`127.0.0.0/8`, `::1`, `localhost`), RFC 1918 private networks (`10/8`, `172.16/12`, `192.168/16`), link-local/cloud IMDS (`169.254.169.254`), and ULA IPv6 (`fc00::/7`),
- Any hostname not listed in `WEBHOOK_ALLOWED_HOSTS` (when configured).

*(For local automated testing only, the internal integration test suite passes an explicit test allowlist; production defaults remain strictly deny-by-default for private/metadata IPs.)*

## How to connect / use

### 1. Configure SMTP (for Email channels)

Set in your git-ignored `.env` / `.env.production` (never commit):

```ini
SMTP_HOST=smtp.your-provider.example
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=noc-alerts@your-domain.example
SMTP_PASS=<your-smtp-app-password>
SMTP_FROM="NOC Alerts <noc-alerts@your-domain.example>"
```

Restart `api` and `worker` (`docker compose up -d api worker`).

### 2. Add & Test a Channel in PG-6 Settings / API

1. Set `WEBHOOK_ALLOWED_HOSTS=hooks.slack.com,events.pagerduty.com,hooks.your-domain.example` in `.env.production`.
2. Create the channel in **PG-6 Settings → Notification Channels** or `POST /api/v1/channels` (`admin`).
3. Send a test alert:

```bash
curl -fsSk -X POST "https://localhost/api/v1/channels/<CHANNEL_ID>/test" \
  -H "Authorization: Bearer $TOKEN"
```

### 3. Verify Webhook HMAC-SHA256 Signature on Your Receiver

```javascript
const crypto = require('crypto');
function verifyNocSignature(rawBodyUtf8, headerValue, sharedSecret) {
  const expected = 'sha256=' + crypto.createHmac('sha256', sharedSecret).update(rawBodyUtf8).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(headerValue || '')));
}
```

## Manual verification

Executed on `2026-12-17` against commit `143cde3` (local mock channels — external prod SMTP/Slack/PagerDuty credentials tracked in `BLK-04`):

- **`backend/tests/integration/alerts.test.js` & `security.test.js`:** verified real transactional outbox alert delivery to local mock SMTP server & local mock HTTP webhook receiver with valid `X-NOC-Signature` HMAC-SHA256 verification, 20-way concurrent `active_key` deduplication (`0` duplicates), SLA auto-escalation, and 10-target SSRF blocklist (`169.254.169.254`, `127.0.0.1`, `[::1]`, `10.0.0.1`, `http://` all rejected).
- **LIVE simulator down-alert walkthrough:** verified in `T-903` (`DOKUMEN INFORMASI/_evidence/uat-live-sim/`).

## Common failures and fixes

- **Email channel displays `Not Configured`:** `SMTP_HOST` or `SMTP_FROM` is unset (`OQ-18`, `BLK-04`). Set them in `.env` and restart `api` + `worker`.
- **Webhook creation or test returns `400 SSRF_BLOCKED`:** ensure the URL uses `https://`, resolves to a public/allowlisted IP, and its hostname is listed in `WEBHOOK_ALLOWED_HOSTS`.
- **Duplicate alert emails:** prevented by `Alerts.active_key` unique open-alert constraint and per-event `deliveryKey` BullMQ job IDs; check `AlertEvents` table for delivery audit history.
