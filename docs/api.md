# API guide

Base path: `/api`. All responses are JSON unless noted. The console is served from the same origin.

## Authentication

Two modes:

1. **Browser session** — `POST /api/auth/login` sets an `acp_session` cookie. Mutations must include `x-csrf-token` with the value returned by login or `GET /api/auth/me`.
2. **Bearer token** — `Authorization: Bearer acp_...`. Tokens are created under **Settings → Profile & tokens**. They inherit the user's environment roles; read-only tokens are rejected on mutations. CSRF is not required for bearer auth. Creating or rotating a token requires the current password. Tokens have mandatory expiry; expired/revoked tokens return 401.

`GET /api/health` and `GET /api/meta` are public. `POST /api/setup` is available only before any user exists and requires `x-setup-token` in production.

## Error envelope

```json
{
  "error": {
    "code": "NOT_ELIGIBLE",
    "message": "Execution status \"success\" is not retryable",
    "details": { "…": "…" },
    "requestId": "req-3"
  }
}
```

| Status | Meaning |
| --- | --- |
| 400 | malformed request / unsafe URL |
| 401 | no or invalid session/token |
| 403 | authenticated but not authorized, CSRF/origin failure, read-only token mutation |
| 404 | resource not found or outside your access boundary |
| 409 | state conflict or duplicate retry |
| 422 | validation failed or provider capability unavailable |
| 429 | local rate limit or login delay |
| 502/504 | provider failure/timeout |

List endpoints use `limit` (1–200, default 50) and `offset` and return `{ data, total, limit, offset }`.

## Auth and setup

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/meta` | version, `setupRequired`, `demoMode`. |
| POST | `/api/setup` | first admin + team. Requires `x-setup-token` in production. |
| POST | `/api/auth/login` | email + password; sets cookie; returns user + CSRF. |
| POST | `/api/auth/logout` | requires session + CSRF; clears cookie. |
| GET | `/api/auth/me` | user, CSRF token, accessible environments with roles. |
| POST | `/api/auth/password` | current + new password; revokes other sessions. |
| GET | `/api/auth/self` | full profile with teams and environment roles. |

## Environments and access

| Method | Path | Minimum role |
| --- | --- | --- |
| GET | `/api/v1/environments` | authenticated |
| POST | `/api/v1/environments` | team owner / admin |
| GET | `/api/v1/environments/:id` | viewer |
| PATCH | `/api/v1/environments/:id` | manager |
| POST | `/api/v1/environments/:id/archive` | manager (confirmName) |
| GET | `/api/v1/environments/:id/health` | viewer |
| GET | `/api/v1/environments/:id/connections` | viewer |
| POST | `/api/v1/environments/:id/connections` | manager |
| GET | `/api/v1/environments/:id/access` | manager |
| POST | `/api/v1/environments/:id/access` | manager |
| DELETE | `/api/v1/environments/:id/access/:userId` | manager |
| GET | `/api/v1/environments/:id/assignable-users` | viewer |

The API never returns a connection secret. Create/update accept `apiKey` and store only ciphertext.

## Connections

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/connections/:id` | viewer |
| PATCH | `/api/v1/connections/:id` | manager; optional credential rotation/URL change/enable |
| DELETE | `/api/v1/connections/:id?confirmName=…` | manager; cascades registry/execution records |
| POST | `/api/v1/connections/:id/test` | operator; updates status/capabilities |
| POST | `/api/v1/connections/:id/sync` | operator; `{ full?: boolean }`; returns 202 and queues a job |
| GET | `/api/v1/connections/:id/sync-runs` | viewer |
| GET | `/api/v1/connections/:id/capabilities` | viewer |
| GET | `/api/v1/providers` | authenticated; provider descriptors + capability matrix |

Synchronization is asynchronous by design: it can be long and must survive the HTTP request. Poll sync runs or the connection's `lastSyncAt/status`.

## Workflows

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/workflows` | filters: `environmentId`, `search`, `active`, `importance`, `tag`, `businessProcessId`, `ownerUserId`, `health`, `includeArchived`, `includeMissing` |
| GET | `/api/v1/workflows/:id` | workflow + observed versions + stats |
| PATCH | `/api/v1/workflows/:id` | operator; importance, owner, process, description, tags, expected runs/day, SLA |
| GET | `/api/v1/workflows/:id/versions` | observed configuration history |
| GET | `/api/v1/workflows/:id/health` | derived health |
| GET | `/api/v1/workflows/:id/executions` | execution page scoped to workflow |
| GET | `/api/v1/business-processes?environmentId=` | viewer |
| POST | `/api/v1/business-processes` | operator |

`POST` cannot create a workflow; workflows are provider-sourced. Operational metadata is preserved across sync.

## Executions

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/executions` | filters: `environmentId`, `workflowId`, `status`, `from`, `to`, `search`, `errorCategory` |
| GET | `/api/v1/executions/:id` | execution + events + related + actions + optional redacted data |
| GET | `/api/v1/executions/:id/suggestions?hours=6` | related-failure suggestions for deliberate incident grouping |

Execution states: `success`, `error`, `crashed`, `running`, `waiting`, `canceled`, `new`, `unknown`. Raw provider status is included.

## Incidents

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/incidents` | filters status/severity/assignee/search/environment |
| POST | `/api/v1/incidents` | operator; optional `executionIds` and `workflowIds` |
| GET | `/api/v1/incidents/:id` | incident + append-only events + linked executions |
| PATCH | `/api/v1/incidents/:id` | operator; status/severity/assignee/title/summary/resolution |
| POST | `/api/v1/incidents/:id/notes` | operator; append note |
| POST | `/api/v1/incidents/:id/link-execution` | operator; same environment enforced |

Resolving or closing requires a non-empty resolution. Incident events are protected by database triggers.

## Operational actions

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/actions` | filters status/type/mine/environment |
| POST | `/api/v1/actions` | operator; `{ type, environmentId, workflowId?, executionId?, connectionId?, justification?, idempotencyKey? }` |
| GET | `/api/v1/actions/:id` | viewer in the environment |
| POST | `/api/v1/actions/:id/approve` | approver per policy; `{ note? }` |
| POST | `/api/v1/actions/:id/reject` | approver per policy |
| POST | `/api/v1/actions/:id/cancel` | requester or manager, before dispatch |
| GET | `/api/v1/action-policies?environmentId=` | viewer |
| PATCH | `/api/v1/action-policies/:environmentId/:type` | manager |

Action types: `retry_execution`, `replay_execution`, `activate_workflow`, `deactivate_workflow`, `sync_connection`.

Idempotency: supply an `Idempotency-Key` header or `idempotencyKey` body. Repeating the same key for the same target returns the existing action; reusing it for a different target returns `409 IDEMPOTENCY_CONFLICT`.

Statuses and meaning:

- `awaiting_approval` — no provider call yet.
- `approved` — authorized, queued.
- `executing` — dispatch in progress.
- `accepted` — mutating call accepted; for retry, a new execution ID exists.
- `completed` — provider state confirmed (activation) or retried execution observed successful.
- `failed` — definitive failure or retried execution failed/canceled.
- `unknown` — ambiguous provider outcome; verify before retrying.
- `rejected`, `cancelled` — terminal without provider mutation.

## Alerts and notifications

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/alert-rules?environmentId=` | viewer |
| POST | `/api/v1/alert-rules` | operator |
| PATCH | `/api/v1/alert-rules/:id` | operator |
| DELETE | `/api/v1/alert-rules/:id` | operator; cascades event history |
| GET | `/api/v1/alert-events` | filters environment/status/severity |
| POST | `/api/v1/alert-events/:id/acknowledge` | operator; suppresses escalation while acknowledged |
| GET | `/api/v1/notification-channels` | viewer |
| POST | `/api/v1/notification-channels` | **manager** (secret-bearing) |
| PATCH | `/api/v1/notification-channels/:id` | manager |
| DELETE | `/api/v1/notification-channels/:id` | manager |
| POST | `/api/v1/notification-channels/:id/test` | operator |
| GET | `/api/v1/notifications` | viewer; delivery history |

Rule types and config: `consecutive_failures {threshold, windowMinutes}`, `failure_rate {thresholdPercent, minExecutions, windowMinutes}`, `stuck_execution {afterMinutes}`, `sync_failure {staleMinutes}`, `no_recent_success {hours}`.

Channel kinds: `slack_webhook` (incoming webhook URL) and `generic_webhook` (JSON POST). Generic webhooks support a v1 HMAC signature with timestamp, nonce, event ID and key ID. See [testing/WEBHOOK_SIGNATURE_VALIDATION.md](testing/WEBHOOK_SIGNATURE_VALIDATION.md).

## Audit and reports

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/v1/audit` | scoped to accessible environments unless admin; filters action/actor/date |
| POST | `/api/v1/audit/verify` | admin; recomputes keyed chain and checks the anchored head |
| GET | `/api/v1/audit/anchor` | admin; anchor configuration, latest anchor and counts |
| POST | `/api/v1/audit/anchor` | admin; anchor the current audit head now |
| GET | `/api/v1/reports/overview?days=30&environmentId=` | metrics described in [metrics.md](metrics.md) |
| GET | `/api/v1/reports/executions.csv` | CSV download |
| GET | `/api/v1/reports/audit.csv` | CSV download |
| GET | `/api/v1/overview` | console summary (counts, recent failures, pending approvals) |

## Users, teams, tokens, system

| Method | Path | Notes |
| --- | --- | --- |
| GET/POST | `/api/v1/users` | admin |
| PATCH | `/api/v1/users/:id` | admin; cannot deactivate/demote self or the last admin |
| POST | `/api/v1/users/:id/reset-password` | admin; revokes sessions |
| POST | `/api/v1/users/:id/unlock` | admin; clears progressive login delay and failed counters; audited |
| GET | `/api/v1/teams` | authenticated |
| POST | `/api/v1/teams` | admin |
| GET/POST | `/api/v1/teams/:id/members` | team owner or admin |
| DELETE | `/api/v1/teams/:id/members/:userId` | team owner or admin; last owner protected |
| GET/POST | `/api/v1/tokens` | self; creation requires `currentPassword` and `expiresInDays` |
| POST | `/api/v1/tokens/:id/rotate` | self; requires `currentPassword`; revokes old token, returns new secret once |
| DELETE | `/api/v1/tokens/:id` | self or admin; revocation |
| GET | `/api/v1/admin/tokens` | admin; inspect all tokens, including legacy/expired state |
| DELETE | `/api/v1/admin/tokens/:id` | admin; revoke any token |
| GET | `/api/v1/system/status` | admin |
| GET/PATCH | `/api/v1/system/settings` | admin |
| POST | `/api/v1/system/recover-sync` | admin; closes interrupted sync runs |

## Not implemented as API

- Creating workflows (provider-owned).
- Reading execution output in full when `STORE_EXECUTION_DATA=false`.
- Editing provider workflow configuration.
- Stopping running executions.
- Automated incident grouping.
- Encryption key re-wrap.

## Example

```bash
# Login (cookie jar + CSRF)
curl -c cookies.txt -H 'content-type: application/json' \
  -d '{"email":"ops@example.com","password":"…"}' \
  https://control.example.com/api/auth/login

# List failing workflows in an environment
curl -b cookies.txt \
  'https://control.example.com/api/v1/workflows?environmentId=env_…&health=failing'

# Request a retry (operator role; no approval by default)
curl -b cookies.txt -H 'content-type: application/json' \
  -H 'x-csrf-token: <csrf>' -H 'idempotency-key: 8f1d…' \
  -d '{"type":"retry_execution","environmentId":"env_…","executionId":"ex_…","justification":"ERP recovered"}' \
  https://control.example.com/api/v1/actions
```
