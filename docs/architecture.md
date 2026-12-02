# Architecture and domain model

## Design goals

1. **Provider truth vs operator truth.** The provider owns workflow identity, activation and execution state. Operators own importance, ownership, business process, tags, run expectations and incident context. Synchronization updates provider fields; it never overwrites operator metadata.
2. **Evidence over assumptions.** Missing data is `unknown`, not `success`. A retry response means `accepted`, not `completed`. A terminal execution state is not silently regressed by stale provider data.
3. **Durable operations in one process by default.** A self-hosted operations team should be able to run this with Node and a file, without operating Kafka, Redis or Postgres on day one. The job queue, leases and recovery are real, not in-memory.
4. **Boundaries at the server.** UI affordances are hints; every mutation goes through service-layer authorization and validation.

## Runtime components

| Component | Responsibility |
| --- | --- |
| HTTP API (Fastify) | Authentication, CSRF/origin checks, security headers, rate limiting, Zod validation, route-level authorization, static SPA serving. |
| Domain services | Environment access, connections, synchronization, ingestion, workflows, executions, health, incidents, actions, alert evaluation, notification delivery, reports, audit. |
| Worker | Claims durable jobs with leases, executes sync/actions/alerts/delivery/retention, retries with bounded backoff, dead-letters exhausted jobs, recovers expired leases. |
| SQLite (WAL) | Single source of truth. Foreign keys enforced, migrations checksummed, append-only triggers for audit/incident events. |
| Provider adapters | Translate a provider's API into a small capability-oriented interface. The n8n adapter is the only released implementation. |

Both API and worker can run in one process (`npm start`) or the worker can be disabled on a serving node. The database is the coordination point.

## Tenancy and authorization

```
User ── team_members ── Team ── environments ── connections ── workflows ── executions
  │                              │
  └── environment_access ────────┘  (viewer < operator < approver < manager)
```

- Global administrators bypass environment checks.
- Team owners are implicit **managers** of the team's environments; team members are implicit **viewers**.
- Explicit `environment_access` grants override the team default for that environment. They can elevate or restrict.
- Permission checks happen in services (`assertEnvRole`) and are repeated at action decision/dispatch time.
- API tokens inherit the user's permissions. Read-only tokens are rejected on every mutating request at the HTTP boundary.

Least-privilege intent:

| Role | Can |
| --- | --- |
| viewer | Read environments, workflows, executions, incidents, reports. |
| operator | Viewer + create/update incidents/notes, create action requests, manage alert rules, edit workflow operational metadata. |
| approver | Operator + decide approval requests requiring the approver role. |
| manager | Approver + manage connections/credentials, environment access, approval policies, notification channels (secrets), archive environments. |

Self-approval is denied unless the environment policy explicitly allows it.

## Data model (principal tables)

| Table | Notes |
| --- | --- |
| `users`, `sessions`, `api_tokens` | scrypt password hashes, hashed session tokens, hashed API tokens. |
| `teams`, `team_members`, `environments`, `environment_access` | tenancy and role boundaries. |
| `connections` | per-environment provider config, encrypted credential envelope, status, observed capabilities, sync watermark. Unique `(environment_id, name)`. |
| `workflows` | provider identity + operator metadata. Unique `(connection_id, provider_workflow_id)`. Soft `is_present` for provider deletion; never hard-deleted by sync. `workflow_tags` supports operational filtering. |
| `workflow_versions` | observed configuration snapshots with checksum and human-readable diff summary. |
| `executions` | Unique `(connection_id, provider_execution_id)`, normalized + raw status, error category/node/message, timing, optional redacted data. |
| `execution_events` | append-only observation timeline (status transitions, ignored stale states, terminal conflicts, error detail). |
| `incidents`, `incident_workflows`, `incident_executions`, `incident_events` | deliberate incident investigation. Events are protected by update/delete triggers. |
| `action_policies`, `action_requests`, `approval_decisions` | policy-driven operations, approval history and idempotency. |
| `alert_rules`, `alert_events`, `notifications`, `notification_attempts`, `notification_channels` | deduplicated alert lifecycle and delivery evidence. |
| `jobs` | durable queue with partial unique index on active dedupe keys, leases and attempt bounds. |
| `audit_log` | append-only hash chain; update/delete triggers. |

Migrations are immutable files in `migrations/`. Applied checksums and downgrade protection are enforced at boot.

## Synchronization model

Workflows:

- Every sync performs a **full workflow listing** (paginated, cursor-aware, bounded pages). This detects activation drift, renames and deletions.
- Upsert is keyed by `(connection_id, provider_workflow_id)`, so repeats never duplicate.
- A checksum over name, activation, archived state, node identity/type/disabled and connections detects configuration changes. A change creates an observed version with a diff summary.
- If a provider snapshot is older than the stored `provider_updated_at` and changes content, it is ignored as out-of-order and counted in sync stats.
- After a *complete* listing, workflows absent from the provider are marked `is_present = 0`. A partial/capped listing never marks anything missing.

Executions:

- Incremental fetch uses a persisted watermark with an overlap window (`SYNC_OVERLAP_MINUTES`) and a lookback floor.
- Each page is a transaction; ingestion is idempotent by provider execution ID.
- **Terminal states are sticky.** A later non-terminal snapshot for a terminal execution is recorded as `ignored_stale_state`, not applied. A conflicting terminal state is recorded as `terminal_state_conflict`; the first observed terminal state is retained.
- Error detail is fetched separately for a bounded number of failures per run. Provider error text is validated, sanitized, redacted and truncated. A definitive "detail unavailable" is recorded once; transient failures can retry on a later sync.
- Pagination is capped per run. Reaching a cap marks the run `partial`. A capped **normal** run records a `backfillBefore` boundary at the oldest fetched execution and does not advance past unfetched history. The next runs use `startedBefore` to walk older pages until complete, then normal incremental synchronization resumes. An explicit full sync clears the backfill and restarts from the lookback floor.
- A process death mid-sync is recovered: stale `running` sync runs are closed as failed with `INTERRUPTED` and a later job continues from committed data.

Limitations: execution ordering relies on provider timestamps and state precedence because the n8n public API does not expose an execution `updatedAt`. No public n8n execution webhook is used; latency equals the polling interval.

## Operational action state machine

```
                 policy requires approval
requested ─────────────────────────────► awaiting_approval
   │                                          │ approve            reject
   │ policy does not require                  ▼                      ▼
   └──────────────────────────────► approved ──dispatch──► executing   rejected
                                                    │
                          provider confirms ────────┼──── ambiguous ──► unknown
                                                    │
                          mutation accepted ────────┼──── definitive ─► failed
                                                    ▼
                                                 accepted ──observed terminal──► completed | failed
```

- **Retry** uses `POST /executions/{id}/retry {loadWorkflow:false}`. **Replay** uses `{loadWorkflow:true}` and is explicitly a different operation.
- **Activation** tries current `publish/unpublish`, then legacy `activate/deactivate`, then legacy workflow update. The accepted mechanism is recorded. Completion requires a provider read-back confirming desired state.
- Mutating provider calls are **not retried automatically**. Timeout/5xx → `unknown`. The operator must verify provider state before retrying.
- Retry actions become `accepted` with the new provider execution ID and reconcile to `completed`/`failed` only when that execution is observed terminal. A background reconciliation job and each sync drive this.
- Duplicate retries for the same execution are rejected while an earlier request is awaiting/approved/executing/accepted/completed. Idempotency keys make request submission itself safe to repeat.

## Alert lifecycle

1. Worker evaluates enabled rules on a schedule and after sync.
2. A trigger key identifies the target (`rule + workflow/connection/execution`).
3. An open event is updated in place; `occurrence_count` increments only when a new cooldown cycle fires, not on every evaluation tick.
4. Cooldown suppresses re-notification; acknowledged events update evidence but do not re-notify.
5. When the condition is no longer observed, the event auto-resolves.
6. Notifications are queued per channel with a unique `(event, channel)` constraint. Delivery states are `pending → sending → accepted | delivered | failed | unknown`.
7. Delivery retries are bounded with exponential backoff for 429/5xx. Permanent 4xx fails immediately. Timeouts/ambiguous network outcomes become `unknown` rather than guessed.
8. Slack 2xx is **accepted by Slack**, not proof of human delivery. A generic receiver can return `{"delivered": true}` for an explicit receipt.

## Health semantics

Workflow health uses the last 24 hours of observed executions plus the latest sequence of terminal states:

- Success rate = `success / (success + error + crashed)`. Canceled/in-flight/unknown are excluded.
- Consecutive failures come from terminal state order, not from the raw provider event stream.
- Stuck = `running`/`waiting` older than the configured threshold.
- Run expectations can mark an otherwise healthy workflow degraded when no success occurred in 24h.
- Inactive workflows are `paused`, not failing.
- No finished executions in the window is `unknown`, not healthy.

Environment health aggregates active workflow evidence, stuck executions, connection state, sync freshness and open incidents. See [metrics.md](metrics.md) for the exact definitions and non-definitions.

## Reliability mechanics

- **Job leases** (`jobs.lease_until`) with heartbeat extension. Expired leases are requeued; exhausted attempts dead-letter.
- **Bounded restarts**: exponential backoff with jitter; `JOB_MAX_ATTEMPTS` cap. Non-retryable errors dead-letter immediately.
- **Recovery at boot**: interrupted syncs, stuck actions, stuck notification sends and expired jobs.
- **Concurrency caps** per job kind prevent a sync storm from starving alert delivery.
- **Partial unique indexes** prevent duplicate pending jobs for the same key while still allowing recurring jobs after completion.
- **Idempotent ingestion** and deterministic keys make retries safe.
- **Transactions** cover workflow page ingestion, execution page ingestion, incident updates, approvals and audit appends.
- **SQLite** runs WAL, foreign keys, busy timeout and synchronous=NORMAL. Backups use the online backup API and verify integrity of the copy.
