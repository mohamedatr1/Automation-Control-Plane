# Configuration reference

Copy `.env.example` to `.env`. Never commit `.env`. Unknown environment variables are ignored; invalid values fail startup with a specific message.

## Core

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test` or `production`. Production adds security validation and stricter egress expectations. |
| `PORT` | `4000` | HTTP port. |
| `HOST` | `127.0.0.1` | Bind address. Put a TLS reverse proxy in front for public exposure. |
| `APP_ORIGIN` | `http://localhost:4000` | Public origin used for cookies, CSRF-origin checks and links in notifications. Must be `https://` when `COOKIE_SECURE=true`. |
| `COOKIE_SECURE` | `false` | Required `true` in production. |
| `TRUST_PROXY` | `false` | Set `true` only behind a trusted reverse proxy that overwrites `X-Forwarded-For`. Affects client IP and rate limiting. |
| `TRUST_PROXY_HOPS` | `0` | Exact trusted proxy hop count when `TRUST_PROXY=true`. `0` keeps the boolean behavior. The immediate peer must be loopback or listed in `TRUST_PROXY_ADDRESSES`. |
| `TRUST_PROXY_ADDRESSES` | empty | Comma-separated exact proxy IPs allowed to supply `X-Forwarded-*` when `TRUST_PROXY_HOPS > 0`. Loopback is always allowed; CIDR is not supported. |
| `API_TOKEN_DEFAULT_DAYS` | `30` | Default API token lifetime. Tokens cannot be non-expiring. |
| `API_TOKEN_MAX_DAYS` | `365` | Maximum permitted token lifetime. |
| `LOGIN_MAX_DELAY_SECONDS` | `60` | Maximum progressive delay after repeated failed logins. No permanent unauthenticated lockout. |
| `LOGIN_IP_LIMIT` | `20` | Login attempts per IP per 15-minute window. Increase only behind a trusted, shared-NAT-aware proxy. |
| `LOGIN_EMAIL_LIMIT` | `10` | Login attempts per normalized account per 15-minute window. |
| `ORGANIZATION_ID` | `default` | Organization identifier used in external audit anchors. |
| `DATABASE_PATH` | `./data/acp.db` | SQLite file. Directory is created. Use a local disk, not a network filesystem. |
| `BACKUP_DIR` | `./backups` | Backup output directory. |
| `ARCHIVE_DIR` | `./archives` | JSONL archive directory for retention. |
| `MIGRATE_ON_START` | `true` | Apply migrations at boot. Recommended `false` in production with an explicit `npm run migrate` deploy step. |
| `BACKUP_BEFORE_MIGRATE` | `true` | Create and verify a database backup before applying pending migrations at boot. |
| `DEMO_MODE` | `false` | UI hint only; does not create data. |
| `STATIC_DIR` | `./dist/web` | Built web console directory. |
| `MIGRATIONS_DIR` | `./migrations` | Migration directory. |

## Security

| Variable | Default | Description |
| --- | --- | --- |
| `APP_ENCRYPTION_KEY` | dev key file | Base64 32-byte key encrypting provider credentials and webhook URLs. **Required in production.** Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. |
| `APP_ENCRYPTION_KEY_ID` | `k1` | Key ID written into new credential envelopes. Must exist in the configured key set. |
| `APP_ENCRYPTION_KEYS` | empty | JSON map of `keyId -> base64 key` for decryption of older envelopes during rotation. |
| `SESSION_TTL_HOURS` | `12` | Session lifetime. |
| `SETUP_TOKEN` | empty | One-time token required by `POST /api/setup` when not loopback; **required in production**. Send as `x-setup-token`. |
| `ALLOW_INSECURE_HTTP` | `false` | Allow `http://` provider/webhook URLs. Development only; must be false in production. |
| `ALLOW_PRIVATE_NETWORK` | `false` | Allow provider/webhook connections to loopback/private/link-local addresses. Required for a self-hosted n8n on a private network; increases SSRF exposure. |
| `EGRESS_ALLOWLIST` | empty | Comma-separated hostnames/domains. When set, all outbound provider/webhook hosts must match. |
| `AUDIT_HMAC_KEY` | derived from encryption keys | Base64 32-byte key for keyed audit entries. Dedicated key recommended; if absent, a domain-separated key is derived from each configured encryption key. |
| `AUDIT_HMAC_KEY_ID` | `audit-v1` | Active audit key ID written into new entries. |
| `AUDIT_HMAC_KEYS` | empty | JSON map of `keyId -> base64 key` for verifying older keyed audit entries during rotation. |
| `AUDIT_ANCHOR_URL` | empty | Independent external anchor sink. Requires `AUDIT_ANCHOR_SECRET`. |
| `AUDIT_ANCHOR_SECRET` | empty | HMAC secret used to sign anchor deliveries. |
| `AUDIT_ANCHOR_KEY_ID` | `anchor-v1` | Anchor signing key identifier. |
| `AUDIT_ANCHOR_TIMEOUT_MS` | `10000` | Anchor delivery timeout. |

Generate a key and keep it outside the database and backups:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Key rotation outline: add the old key under `APP_ENCRYPTION_KEYS`, set `APP_ENCRYPTION_KEY_ID` to the new key, restart. Existing envelopes remain decryptable. There is no automated re-wrap UI in v1; see [security.md](security.md#credential-rotation).

## Synchronization and provider calls

| Variable | Default | Description |
| --- | --- | --- |
| `SYNC_INTERVAL_SECONDS` | `120` | Scheduled synchronization cadence per connection. |
| `SYNC_OVERLAP_MINUTES` | `15` | Re-fetch overlap to absorb late/out-of-order executions. |
| `SYNC_EXECUTION_LOOKBACK_DAYS` | `30` | Backfill floor for executions. |
| `SYNC_PAGE_LIMIT` | `100` | Provider page size (1–250). |
| `SYNC_MAX_EXECUTION_PAGES` | `100` | Per-run execution page cap. A capped run stores a resume cursor instead of advancing past unfetched history. |
| `SYNC_MAX_WORKFLOW_PAGES` | `200` | Per-run workflow page cap; a capped run is partial and never marks workflows missing. |
| `PROVIDER_TIMEOUT_MS` | `15000` | Per-request timeout (minimum 1000). |
| `PROVIDER_MIN_REQUEST_INTERVAL_MS` | `120` | Client-side spacing between provider calls. |
| `SYNC_ERROR_DETAIL_LIMIT` | `20` | Maximum per-execution detail fetches per sync run. |
| `STORE_EXECUTION_DATA` | `false` | Store redacted/truncated execution data payloads. Off by default because payloads may contain customer data. |
| `N8N_REVEAL_EXECUTION_DATA` | `false` | If an n8n instance policy-redacts execution detail and omits the error object, retry once with `redactExecutionData=false`. Requires the `execution:reveal` API-key scope. Keep off unless error diagnostics justify revealing payloads. |
| `EXECUTION_DATA_MAX_BYTES` | `16384` | Byte cap for stored/truncated payloads. |

## Worker and retention

| Variable | Default | Description |
| --- | --- | --- |
| `WORKER_ENABLED` | `true` | Run the background worker in this process. |
| `WORKER_CONCURRENCY` | `4` | Maximum jobs claimed per loop. |
| `JOB_LEASE_SECONDS` | `60` | Job lease. Long jobs heartbeat. |
| `JOB_MAX_ATTEMPTS` | `5` | Bounded attempts per job. |
| `ALERT_EVAL_INTERVAL_SECONDS` | `60` | Alert evaluation cadence. |
| `RECONCILE_INTERVAL_SECONDS` | `120` | Reserved/documented reconciliation cadence for accepted actions. |
| `EXECUTION_RETENTION_DAYS` | `90` | Execution retention. Older rows are optionally archived to JSONL then deleted in batches. |
| `AUDIT_RETENTION_DAYS` | `365` | Displayed retention policy. **Audit rows are never deleted by the retention job** because the hash chain is the integrity evidence. |
| `NOTIFICATION_RETENTION_DAYS` | `90` | Terminal notification history retention. |
| `ARCHIVE_BEFORE_DELETE` | `true` | Write JSONL before deleting old executions. |

## Alert defaults

| Variable | Default | Description |
| --- | --- | --- |
| `DEFAULT_STUCK_EXECUTION_MINUTES` | `30` | Default stuck threshold, also used for health badges. |
| `DEFAULT_CONSECUTIVE_FAILURES` | `3` | Default consecutive-failure threshold for new rules. |
| `DEFAULT_FAILURE_RATE_PERCENT` | `25` | Default failure-rate threshold. |
| `DEFAULT_ALERT_COOLDOWN_MINUTES` | `30` | Default cooldown. |

## Database pragmas

Set in code, not configuration:

- `journal_mode=WAL` — concurrent readers while a writer commits.
- `foreign_keys=ON` — referential integrity.
- `busy_timeout=5000` — bounded lock wait.
- `synchronous=NORMAL` — durable WAL commits with good performance for this workload.

## Validation and failure behavior

- Production refuses to start without `APP_ENCRYPTION_KEY`, with `COOKIE_SECURE=false`, or with `ALLOW_INSECURE_HTTP=true`.
- `COOKIE_SECURE=true` requires an `https://` `APP_ORIGIN`.
- Invalid numeric values fail startup instead of silently reverting to defaults.
- Encryption key rotation configuration is validated: every key must decode to 32 bytes and the active key ID must exist.
