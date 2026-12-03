# n8n integration

## Verified contract

The adapter was implemented against the **official n8n public API OpenAPI specification** in the n8n repository (`packages/cli/src/public-api/v1`). Endpoints used:

| Operation | Endpoint | Required n8n API scope |
| --- | --- | --- |
| List workflows (cursor pagination) | `GET /api/v1/workflows` | `workflow:list` |
| Read one workflow (for confirmation) | `GET /api/v1/workflows/{id}` | `workflow:read` |
| List executions (cursor; time filters when supported) | `GET /api/v1/executions` | `execution:list` |
| Read execution detail | `GET /api/v1/executions/{id}?includeData=true` | `execution:read` |
| Retry | `POST /api/v1/executions/{id}/retry` `{loadWorkflow}` | `execution:retry` |
| Publish / unpublish (current) | `POST /api/v1/workflows/{id}/publish` and `/unpublish` | `workflow:activate` |
| Activate / deactivate (legacy) | `POST /api/v1/workflows/{id}/activate` and `/deactivate` | `workflow:activate` |

Authentication: `X-N8N-API-KEY: <key>`. Create the key in n8n under **Settings → n8n API**. n8n scopes are selected when creating the key; a key missing a scope produces a `403`, which the control plane reports as a provider error without pretending the operation succeeded.

## Creating the API key

1. In n8n, open **Settings → n8n API** (availability depends on n8n edition/version).
2. Create a key with:
   - `workflow:list`, `workflow:read`
   - `execution:list`, `execution:read`
   - `workflow:activate` if you want activation/deactivation
   - `execution:retry` if you want retry/replay
3. Paste it into **Environments → Add connection**. The key is encrypted immediately and never returned.

The control plane does not request, read or store n8n credentials used inside workflows. It never needs the n8n owner account.

## Capability matrix

The UI shows both what the provider supports and what this release implements. They are separate on purpose.

| Capability | n8n public API | Implemented | Notes |
| --- | --- | --- | --- |
| Workflow discovery | yes | yes | Full listing each sync, cursor paginated, bounded pages. |
| Execution discovery | yes | yes | Watermark + overlap + lookback. |
| Execution detail | yes | yes | `includeData=true`; only sanitized error metadata is retained unless payload storage is enabled. |
| Retry | yes | yes | Requires scope and a server version exposing the endpoint; unsupported is reported at action time. |
| Replay with current workflow | yes | yes | Same endpoint with `loadWorkflow:true`; explicitly labeled as different from retry. |
| Activation / deactivation | yes (publish/unpublish in current releases) | yes | Tries current endpoints, then legacy activate, then workflow update. Confirms with a provider read-back. |
| Workflow version history | unverified / version-dependent | no | Public version endpoints are not a stable cross-version contract. The control plane records observed snapshots instead. |
| Stop running execution | yes | no | Deliberately not exposed in v1; capability shows provider-supported, not implemented. |
| Inbound execution webhooks | no verified public contract | no | Polling only. |
| Credential management | no | no | Public API does not expose workflow credentials. |

## Activation semantics

n8n renamed activation to publish/unpublish in newer releases. The adapter tries:

1. `POST /workflows/{id}/publish` (activate) or `/unpublish` (deactivate).
2. On `404/405`: `POST /workflows/{id}/activate` or `/deactivate`.

It deliberately does **not** fall back to a partial `PUT /workflows/{id}` body:
on servers where that endpoint expects a full workflow, a partial body could
destroy nodes or connections. If neither activation endpoint exists, the action
is reported as unsupported.

A successful mutation is **not** reported as completed until `GET /workflows/{id}` confirms the desired state. The accepted mechanism is stored in the action result and capability display.

## Retry vs replay

- **Retry** (`POST /executions/{id}/retry` with `loadWorkflow:false`) asks n8n to retry from the execution's stored workflow snapshot.
- **Replay** (`loadWorkflow:true`) explicitly uses the **currently saved workflow**, which may be a different version. This can change behavior and side effects. It is a separate action type with separate approval defaults.

A successful retry response returns a **new execution ID**. The action becomes `accepted`, not `completed`. It reconciles only when that execution is observed terminal. If the provider returns 200 without a new ID, the action becomes `unknown`.

Live 2.17.3 evidence is in [testing/REPLAY_LIVE_VALIDATION.md](testing/REPLAY_LIVE_VALIDATION.md). The important nuance: replay resumes from the failed position with the current node definition and preserved upstream data; it is **not** a fresh workflow run. A retry of the same failed execution used the old v1 snapshot and failed after the workflow had been updated to v2.

## Error and pagination behavior

- `401` → credential rejected; connection status `auth_failed`. No blind retry with the same key.
- `403` → scope/permission error; connection degraded with a scope hint.
- `404` on a documented mutation → capability unsupported on this server version, unless it is a missing resource; the action service distinguishes retry endpoint unsupported vs execution not found.
- `429` → client-side bounded retry with `Retry-After` for idempotent requests.
- `5xx`, timeout, connection error → bounded retry only for **GET** requests. Mutating calls are never retried; the action becomes `unknown`.
- Redirects are not followed (prevents SSRF pivot).
- Response bodies are size-capped; provider payloads are validated with Zod before use.
- Pagination is cursor-based and capped per run. A repeated cursor is detected and stopped. A capped run is marked `partial`.

## What was verified, and what was not

Verification status is recorded in [../FINAL_REPORT.md](../FINAL_REPORT.md). The test suite contains:

- a **controlled n8n fixture server** implementing the documented endpoint shapes, pagination, 401, 429, retry, activation fallback and timeout behavior;
- unit tests for normalization, status mapping, activation fallback, capability reporting and error extraction.

A controlled fixture is **not proof of a live integration**. Claims of a live n8n test are only made when a real instance was started and exercised; otherwise the acceptance criterion is marked `NOT VERIFIED` in the final report.

## Limitations

- n8n's execution object exposes no `updatedAt`; out-of-order handling relies on terminal-state precedence and provider timestamps.
- Workflow descriptions are operator-owned; n8n does not expose a stable description field across versions, so synchronization does not overwrite them.
- Workflow tags come from the workflow listing when the server includes them; otherwise provider tags may be empty. Operator tags are separate and always preserved.
- Execution retention at the n8n side determines how far back synchronization can see. Set `SYNC_EXECUTION_LOOKBACK_DAYS` within the provider's retention window.
- `includeData` may be redacted or omitted by n8n for oversized or restricted executions. The control plane records "detail unavailable" rather than inventing an error.
- Execution time filters (`startedAfter`/`startedBefore`) exist on some n8n releases and are rejected by others (2.17.3 rejects them). The adapter probes support once per run. When unsupported, it pages through executions and applies the time window locally; a capped traversal stores a resume cursor.
- If n8n's redaction policy removes the error object, the control plane records the detail as unavailable. Set `N8N_REVEAL_EXECUTION_DATA=true` (and grant `execution:reveal`) only if policy permits reading revealed execution data; a 403 from the reveal request is detected and not retried for every execution.
- Tested version matrix: [testing/N8N_COMPATIBILITY_MATRIX.md](testing/N8N_COMPATIBILITY_MATRIX.md). Only n8n 2.17.3 is live-certified.
