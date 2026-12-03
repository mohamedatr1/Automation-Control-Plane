# Real n8n setup and live verification

This document describes how the live n8n integration evidence in this repository
was produced. It is a reproducible procedure, not a fixture guide. A fixture
server is still used by the automated test suite; fixture results are never
presented as live integration evidence.

**Live target used:** n8n **2.17.3**, Windows 11, Node.js **24.14.1**, SQLite,
HTTP on `127.0.0.1:5678`. The control plane ran separately on
`127.0.0.1:4300`.

> Scope: this verifies one n8n version on one machine. It is not a claim that
> every n8n 1.x/2.x release behaves identically. Version-sensitive behavior is
> called out below.

---

## 1. Topology

```
browser ──► control plane :4300 ──► n8n public API :5678/api/v1
                    │
                    └──► SQLite (live test database)

webhook client ──► n8n :5678/webhook/... ──► execution records
```

The control plane never receives n8n workflow credentials. It uses an n8n
public API key with explicit scopes.

## 2. Start n8n with an isolated data folder

Do not reuse a production n8n data directory. Use a dedicated folder and a
dedicated encryption key.

PowerShell (the environment used for the recorded evidence):

```powershell
$env:Path = "F:\MovedFromC\npm-global;$env:Path"   # or wherever n8n is installed
$env:N8N_USER_FOLDER = "D:\n8n"                    # parent folder; n8n creates .n8n inside it
$env:N8N_PORT = "5678"
$env:N8N_HOST = "127.0.0.1"
$env:N8N_PROTOCOL = "http"
$env:N8N_SECURE_COOKIE = "false"
$env:N8N_DIAGNOSTICS_ENABLED = "false"
$env:N8N_VERSION_NOTIFICATIONS_ENABLED = "false"
$env:GENERIC_TIMEZONE = "UTC"
$env:TZ = "UTC"
# On an 8 GB Windows host, n8n can abort with "young object promotion failed"
# when V8 cannot commit its default semi-space. This bounded profile is stable
# for the control-plane test instance:
$env:NODE_OPTIONS = "--max-old-space-size=384 --max-semi-space-size=2"

New-Item -ItemType Directory -Force -Path $env:N8N_USER_FOLDER | Out-Null
n8n start
```

`N8N_USER_FOLDER` is the **parent** directory. Setting it to
`D:\n8n\.n8n` makes n8n create `D:\n8n\.n8n\.n8n`, which looks like a fresh
instance and rejects keys from the real data folder.

Equivalent POSIX invocation:

```bash
N8N_USER_FOLDER=/tmp/n8n-live N8N_PORT=5678 N8N_HOST=127.0.0.1 \
N8N_PROTOCOL=http N8N_SECURE_COOKIE=false N8N_DIAGNOSTICS_ENABLED=false \
n8n start
```

Wait for `Editor is now accessible via: http://127.0.0.1:5678`. On first start
n8n runs its schema migrations; this can take a minute.

For a long-lived local instance, launch it detached instead of tying it to a
terminal with a timeout. On Windows the recorded run used `Start-Process` with
redirected output; on POSIX use `nohup`/`systemd`.

## 3. Create the owner and API key

1. Open `http://127.0.0.1:5678/` and complete **Set up owner account**.
2. Create an API key with the scopes needed for the operations being tested:
   `workflow:list`, `workflow:read`, `workflow:activate`,
   `workflow:deactivate`, `execution:list`, `execution:read`,
   `execution:retry`.
3. Store the key outside the repository, e.g. `D:\n8n-live\api-key.txt`.

The n8n 2.17.3 editor does not expose every API-key screen at the legacy
`/settings/api-keys` path. The key was created through the authenticated
`POST /rest/api-keys` endpoint using a browser session. This is an n8n UI
detail, not a control-plane requirement. In environments where the UI exposes
**Settings → n8n API**, create the key there instead. The same request also
requires the editor's `browser-id` header; a cookie-only request returns
`401 Unauthorized`.

Verify the key independently before involving the control plane:

```bash
curl -s -H "X-N8N-API-KEY: $N8N_API_KEY" \
  http://127.0.0.1:5678/api/v1/workflows
curl -s -H "X-N8N-API-KEY: $N8N_API_KEY" \
  "http://127.0.0.1:5678/api/v1/executions?limit=5"
```

Both must return `200` with a JSON `data` array. A `401` means the key is wrong
or malformed; a `403` means a scope is missing.

## 4. Provision controlled workflows

`scripts/live-n8n/provision.mjs` creates two webhook-triggered workflows and
activates them through the public API:

| Workflow | Webhook | Behavior |
| --- | --- | --- |
| `ACP Live Success` | `GET /webhook/acp-live-success` | Completes successfully. |
| `ACP Live Failure` | `GET /webhook/acp-live-failure` | Throws a deliberate Code-node error. |

```bash
N8N_BASE_URL=http://127.0.0.1:5678 \
N8N_API_KEY="$(cat /path/to/api-key)" \
node scripts/live-n8n/provision.mjs
```

PowerShell:

```powershell
$env:N8N_BASE_URL = "http://127.0.0.1:5678"
$env:N8N_API_KEY = (Get-Content D:\n8n-live\api-key.txt -Raw).Trim()
node scripts/live-n8n/provision.mjs
```

The script is idempotent for its own workflows: it deactivates and deletes
workflows whose names start with `ACP Live` before recreating them. It does not
touch other workflows.

Trigger both webhooks once to create real success and error executions:

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:5678/webhook/acp-live-success
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:5678/webhook/acp-live-failure
```

Both return `200`. The failure execution is recorded by n8n with `status:
"error"` and, on 2.17.3, `finished: false`; the adapter normalizes the status
from `status`, not from `finished`.

## 5. Start the control plane against the live instance

Use a separate database and a dedicated encryption key. The following is the
recorded local configuration:

```powershell
$env:NODE_ENV = "development"
$env:PORT = "4300"
$env:HOST = "127.0.0.1"
$env:APP_ORIGIN = "http://127.0.0.1:4300"
$env:DATABASE_PATH = "D:\automation-control-plane\data\live-n8n.db"
$env:APP_ENCRYPTION_KEY = "<base64-encoded 32-byte key>"
$env:APP_ENCRYPTION_KEY_ID = "live"
$env:ALLOW_INSECURE_HTTP = "true"       # localhost only
$env:ALLOW_PRIVATE_NETWORK = "true"     # localhost only
$env:MIGRATE_ON_START = "true"
$env:WORKER_ENABLED = "true"
$env:SYNC_INTERVAL_SECONDS = "60"

npx tsx src/server/index.ts
```

`ALLOW_INSECURE_HTTP` and `ALLOW_PRIVATE_NETWORK` are required only because the
target is `http://127.0.0.1`. Do not enable them for a public or untrusted
deployment. Generate the key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Complete first-run setup once:

```bash
curl -s -c cookies.txt -H "content-type: application/json" \
  -d '{"name":"Live Admin","email":"live-admin@example.com","password":"<12+ chars>","teamName":"Live Validation"}' \
  http://127.0.0.1:4300/api/setup
```

Then create the environment and connection through the console
(**Environments → Add environment → Add connection**) or the API:

```json
{
  "provider": "n8n",
  "name": "Live n8n 2.17.3",
  "baseUrl": "http://127.0.0.1:5678",
  "apiKey": "<n8n public API key>",
  "allowSelfSignedTls": false
}
```

The adapter normalizes the base URL to `http://127.0.0.1:5678/api/v1`.

## 6. Run the live verification script

`scripts/live-n8n/verify.mjs` exercises the real API and asserts outcomes. It
does not use the fixture server.

```bash
ACP_BASE_URL=http://127.0.0.1:4300 \
ACP_EMAIL=live-admin@example.com \
ACP_PASSWORD='<setup password>' \
ACP_APPROVER_PASSWORD='<separate approver password>' \
N8N_BASE_URL=http://127.0.0.1:5678 \
N8N_API_KEY="$(cat /path/to/api-key)" \
node scripts/live-n8n/verify.mjs
```

PowerShell equivalents are the same environment variables, set with
`$env:NAME = "value"`.

The script checks, in order:

1. Control-plane health and login.
2. n8n workflow cursor pagination with `limit=1` and two distinct pages.
3. n8n execution listing and `nextCursor` presence.
4. Environment and connection creation/reuse, including base-URL normalization.
5. Connection test (`status: healthy`, both workflow and execution listing).
6. A full synchronization; the script waits for a run that started after the
   request, because the scheduler may already have a run queued.
7. Both controlled workflows are present with correct active state.
8. Success and error executions are ingested with provider IDs preserved.
9. Error evidence contains the deliberate Code-node message.
10. A retry action creates a real new n8n execution; the action is accepted
    until reconciliation observes the new execution.
11. An approver user is created and granted environment access.
12. Deactivation requires approval, is confirmed by reading the workflow back
    from n8n, and leaves `active: false`.
13. Reactivation requires approval, is confirmed by reading back, and leaves
    `active: true`.
14. The success webhook still responds after the activation cycle.

A successful run ends with `"ok": true` and prints every checked step. The
script exits non-zero on the first failed assertion; it does not convert an
error into a pass.

### Pagination evidence

The recorded run used `SYNC_PAGE_LIMIT=1` to force real multi-page traversal
against n8n. The control plane reported:

```json
{
  "workflowPages": 2,
  "workflowsSeen": 2,
  "executionPages": 8,
  "executionsSeen": 8,
  "executionsInserted": 8,
  "errorDetailsFetched": 6,
  "executionsFiltered": 0,
  "backfillMode": 0
}
```

This proves the adapter followed n8n's cursor across both workflows and
executions, not just a single page.

## 7. Version-specific findings from the live run

These behaviors were observed on n8n 2.17.3 and are handled by the adapter:

| Finding | Consequence | Handling |
| --- | --- | --- |
| `GET /api/v1/executions` rejects `startedAfter`/`startedBefore` with `400 Unknown query parameter` | Time-filtered sync failed outright | The adapter sends only cursor/limit/filters supported by the list endpoint. The control plane applies the time window locally and stops paging when a page is entirely older than the window. |
| `redactExecutionData=true` replaces the error object with `redactedError: {}` | Error message and node were lost even though the execution was `error` | The adapter first follows the instance's policy with `includeData=true`. If the policy removes the error object, it records "detail unavailable"; `N8N_REVEAL_EXECUTION_DATA=true` explicitly retries with `redactExecutionData=false` and requires `execution:reveal`. |
| Workflow activation on 2.17.3 succeeded through `POST /workflows/{id}/activate` and `/deactivate`, not `/publish` | The first attempted mechanism returned `404` | The adapter probes publish/unpublish, then activate/deactivate, then workflow update, and confirms with a read-back. The observed mechanism is stored in the action result (`"mechanism":"activate"` / `"deactivate"`). |
| An error execution can have `finished: false` | Trusting `finished` would misclassify it as running | Status normalization prioritizes the explicit `status` field; `finished` is only a fallback for releases without a status. |
| Retried execution ends in `error` because the workflow deliberately fails | A retry that produces an execution is not a business success | The action is accepted when the new execution ID is returned, then reconciled to `failed` with `"Retried execution ended in error"`. This is the intended honest outcome. |

## 8. Safety and cleanup

- Use a dedicated n8n data directory, test account and API key.
- Keep n8n bound to `127.0.0.1` for this drill.
- Revoke the API key and stop both processes when finished.
- Do not copy `D:\n8n-live` or the control-plane live database into the
  repository. They contain credentials and test data.
- `ALLOW_PRIVATE_NETWORK=true` and `ALLOW_INSECURE_HTTP=true` are local-test
  settings, not release defaults.

## 9. What this does not prove

- n8n 1.x compatibility, n8n Cloud, queue-mode n8n, or enterprise editions.
- TLS, reverse proxies, SSO, or multi-instance estates.
- Delivery to a real Slack workspace (the notification path is tested against a
  local receiver).
- Long-running soak behavior or high-volume execution estates.
- That every n8n release uses the same activation endpoint; only the probed
  fallback chain is verified.

See [../FINAL_COMPLETION_AUDIT.md](../FINAL_COMPLETION_AUDIT.md) for the
criterion-by-criterion status and [../../FINAL_REPORT.md](../../FINAL_REPORT.md)
for the release summary.

Replay semantics have their own live drill in
[REPLAY_LIVE_VALIDATION.md](REPLAY_LIVE_VALIDATION.md). The tested version matrix
is in [N8N_COMPATIBILITY_MATRIX.md](N8N_COMPATIBILITY_MATRIX.md).
