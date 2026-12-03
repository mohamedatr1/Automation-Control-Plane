# Troubleshooting

## Startup

**`APP_ENCRYPTION_KEY is required in production`**
Set a base64 32-byte key. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. Keep it stable; changing it without adding the old key to `APP_ENCRYPTION_KEYS` makes existing credentials undecryptable.

**`Another control plane process appears to be running (pid …)`**
SQLite is single-writer. Stop the other process or remove a stale `data/acp.pid` only after confirming the PID is not alive. Do not run two writers on one database.

**`Applied migration … has been modified`**
Migrations are immutable. Do not edit an applied migration; add a new one. Restore the original checksum or restore a backup and deploy the correct release.

**`Database contains migration … which is missing`**
You are running an older release against a newer schema. Deploy the matching or newer release. Restoring a pre-upgrade backup is the rollback path.

**`COOKIE_SECURE=true requires an https:// APP_ORIGIN`**
Set `APP_ORIGIN` to the external HTTPS URL. When behind a proxy, also set `TRUST_PROXY=true`.

## First-run setup

- **403 setup requires loopback** — connect from the server or configure `SETUP_TOKEN` and send `x-setup-token`.
- **Production says SETUP_TOKEN is required** — set it, complete setup, then rotate/remove it.
- **Setup says already complete** — a user exists. Use login or an administrator password reset procedure.

## Login and sessions

- **401 after a proxy change** — `APP_ORIGIN` or `TRUST_PROXY` mismatch; the cookie is rejected or the origin check fails.
- **403 missing CSRF** — the console refreshes CSRF automatically once. API clients must send `x-csrf-token` from `/api/auth/me` for cookie auth.
- **429 login** — per-IP/account rate limit or lockout. Wait, or clear `locked_until` only after investigating the audit log.
- **Read-only token cannot mutate** — expected. Create a read/write token if the user is authorized.

## Connections

- **`auth_failed` / 401** — the n8n API key is invalid, revoked or for the wrong instance. Rotate the credential; the control plane does not retry a rejected key.
- **403 from n8n** — the key lacks a scope. Recreate it with the scopes listed in [n8n-integration.md](n8n-integration.md).
- **`unreachable` / EGRESS_BLOCKED** — DNS, firewall, TLS or private-network policy. For an internal n8n, set `ALLOW_PRIVATE_NETWORK=true`; consider `EGRESS_ALLOWLIST`. Do not disable the policy for a public deployment.
- **`Could not reach the provider: fetch failed` for `http://localhost:...`** — this was a guarded-lookup bug fixed in the current tree: Node passes `all: true` and expects an address array, not a single address. Verify with `curl http://localhost:<port>/api/v1/workflows` using the API key; if curl returns 200 but the console still fails, restart the API process so the fixed lookup code is loaded.
- **`auth_failed` after starting a different n8n data folder** — the API key belongs to the old instance. Recreate the connection with a key from the running n8n instance. The key is not transferable between n8n data folders/encryption keys.
- **n8n exits with `young object promotion failed` / heap out of memory** — on an 8 GB Windows host, start n8n with `NODE_OPTIONS="--max-old-space-size=384 --max-semi-space-size=2"`. Also confirm `N8N_USER_FOLDER` is the parent folder (for example `D:\n8n`), not the `.n8n` directory itself.
- **Self-signed certificate** — enable the per-connection option only for a trusted internal host.
- **Sync queued but nothing happens** — worker disabled or stale. Check `/api/v1/system/status`; heartbeat older than 90s means the worker is not running. Check dead jobs.
- **Partial sync** — provider pagination cap or a resource error. Inspect the run stats/error and retry. A partial run never marks workflows missing.
- **Workflows missing after sync** — they may be archived/outside the API key's project scope, or the listing was partial. Check the connection's capability and sync runs.
- **Old executions absent** — n8n's execution retention may be shorter than `SYNC_EXECUTION_LOOKBACK_DAYS`, or the first sync was capped. Run a full sync; increase the lookback within provider retention limits.

## Actions

- **`NOT_ELIGIBLE` on retry** — only `error`/`crashed` executions are retryable. Canceled executions are not. Another active retry request also blocks duplicates.
- **`PROVIDER_UNSUPPORTED` on retry** — the n8n release does not expose the retry endpoint or the key lacks `execution:retry`.
- **Action says `unknown`** — a timeout or 5xx may have applied the change. Verify provider state before retrying. Do not assume failure.
- **Activation not completing** — the provider accepted the request but a read-back did not confirm the desired state. Check the workflow in n8n; the next sync updates local state.
- **Approval button hidden** — your role is below the policy requirement, or you are the requester and self-approval is off. This is server-enforced.

## Alerts

- **No notification** — rule has no channel, channel disabled, event acknowledged, or cooldown active. Events remain visible as event-only.
- **Repeated notifications** — check the cooldown and whether the condition resolves/reopens. `occurrence_count` reflects cycles, not evaluation ticks.
- **Delivery `unknown`** — timeout or ambiguous 5xx; the receiver may have accepted the message. Check the receiver's logs.
- **Slack 4xx** — invalid/revoked webhook or malformed URL. Recreate the incoming webhook.

## Incidents

- **Resolution required** — resolving/closing needs a resolution summary. This is deliberate.
- **Cannot link an execution** — it belongs to another environment. Link evidence from the correct incident.

## Audit

- **`audit chain verification failed`** — investigate direct database access. Preserve the DB, do not restart writes, and compare the broken entry. A deleted row breaks the next entry's link; a modified row breaks its own hash.
- **Tail truncation not detected** — hashes cannot prove the newest rows still exist. Export the current head hash and count externally if this matters.

## Performance

- **Slow report** — check whether `recovery` or another aggregate is scanning without an index. The included performance test catches the known correlated-subquery regression (~12s → ~450ms).
- **Slow lists** — ensure indexes from `001_init.sql` exist; do not delete them. Use filters and bounded pages.
- **Database growth** — executions dominate. Review retention, archive before delete, and plan `VACUUM` during a maintenance window (requires stopping writes).
- **SQLITE_BUSY** — another process is writing or a long transaction holds the lock. Run one process; avoid manual long transactions during sync.

## Backups and restore

- **Restore refuses: process appears running** — stop the service. Remove a stale PID only after verifying the process is gone.
- **Credentials fail after restore** — the backup was restored without the matching `APP_ENCRYPTION_KEY`/`APP_ENCRYPTION_KEYS`. Restore the key or the credential must be re-entered.
- **Backup integrity failure** — do not use that backup; investigate disk health and take a new backup. The command verifies the copy before reporting success.

## UI and browser

- **Black screen at `localhost:5173`** — confirm the Vite proxy uses `/api/`, not `/api`; the shorter prefix captures the frontend module `/api.ts`. Clear `node_modules/.vite` and restart if the old proxy config is cached. Open **5173** for development, **4000** only after `npm run build && npm start`.
- **Requests to `/api.ts` return HTML** — the same proxy collision. Fix `vite.config.ts` and restart Vite.
- **Fonts look like a fallback** — check the browser console for CSP `font-src` errors. The server permits `self` and `data:` fonts.
- **Typing in a dialog jumps to the close button** — fixed in 1.0.0; ensure the browser is not running an older cached bundle (`Ctrl+Shift+R`). Modal focus is applied only when the dialog opens and prefers the first form control.
- **Create environment does nothing** — the button is disabled until a team, name and team ID are present; use **Environments** in the sidebar. The API returns 201 on success and 403 if the user is not a team owner/admin.

## Still stuck?

Collect: version, `/api/health`, `/api/v1/system/status`, relevant audit entries, the connection status detail, sync run stats/error, and a request ID from the error envelope. Redact secrets and execution data before sharing.
