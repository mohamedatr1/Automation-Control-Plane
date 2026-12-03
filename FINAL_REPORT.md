# Final engineering report

**Project:** Automation Control Plane
**Version:** 1.0.0
**Date:** 2026-12-03
**Runtime used for verification:** Windows 11, Node.js v24.14.1, npm 11.11.0,
SQLite via better-sqlite3 12.x
**Live provider:** n8n 2.17.3, public API on `127.0.0.1:5678`

This report distinguishes what was **executed and observed** from what is
designed or intended. A passing test is evidence for the tested behavior, not
proof of production capacity, security certification or compatibility with every
n8n release. The detailed audit is in
[docs/FINAL_COMPLETION_AUDIT.md](docs/FINAL_COMPLETION_AUDIT.md).

---

## 1. What was built

An independent, self-hosted operations and governance layer for n8n estates. It
is not a workflow builder and does not store workflow credentials.

Delivered workflows:

1. **Connect and govern environments.** Teams own environments; users receive
   viewer/operator/approver/manager roles; global admins exist. Connection
   credentials are encrypted per connection.
2. **Synchronize an n8n estate.** Full workflow listing and incremental
   execution ingestion; provider identity preserved; operator metadata preserved
   across sync; observed change history.
3. **Investigate operations.** Workflow and environment health, execution
   explorer, error categorization, execution timeline, related-execution
   suggestions, deliberate incidents with append-only notes and resolution.
4. **Operate safely.** Retry, replay, activation, deactivation and
   synchronization through policy-gated action requests with idempotency,
   approval separation, provider read-back where possible and honest
   `accepted`/`completed`/`failed`/`unknown` states.
5. **Alert and prove.** Configurable alert rules, deduplication, cooldowns,
   Slack-compatible and signed generic webhook delivery, attempt history, audit
   hash chain, reports and CSV exports.
6. **Run it.** Checksummed migrations, durable job queue with leases, bounded
   retries, dead-letter visibility, recovery after interruption, retention and
   archival, backup/restore, CLI tooling, CI workflow and browser tests.

Actual user value: an operator can answer "what is broken, since when, what
evidence, who owns it, what changed, can I safely retry, who approved it, and can
I prove it later" without reading raw n8n execution lists across multiple
instances.

---

## 2. Architecture

### Components

- **Fastify API** — cookie sessions + CSRF, bearer API tokens, security
  headers, Zod validation, per-environment authorization in services, rate
  limits, static SPA.
- **Domain services** — connections, sync, ingestion, workflows, executions,
  health, incidents, actions, alerts, notifications, reports, audit,
  users/teams/environments.
- **Worker** — SQLite-backed durable queue; leases and heartbeats; per-kind
  concurrency caps; exponential backoff; dead-letter; boot recovery for
  interrupted syncs, actions and notification sends; scheduler for syncs, alert
  evaluation, delivery, reconciliation, retention and cleanup.
- **Provider adapter layer** — `ProviderAdapter` with declared capabilities and
  runtime observation. n8n is the only shipped adapter.
- **React console** — dense operations UI, responsive layout, explicit
  loading/empty/error/permission states, dark/light themes, keyboard-visible
  focus.
- **SQLite** — WAL, foreign keys, busy timeout, immutable checksummed
  migrations, append-only triggers for audit and incident events.

### Domain model

Environments belong to teams; connections belong to environments; workflows are
unique by `(connection, provider_workflow_id)`; executions by `(connection,
provider_execution_id)`. Operator metadata (importance, owner, business process,
tags, expectations) lives on the workflow and is never overwritten by
synchronization. Observed versions, execution events, incidents, approvals,
alert events, delivery attempts, jobs and audit are separate histories.

### Data flow

1. Scheduler enqueues a sync per due, non-archived connection.
2. Adapter lists all workflows (cursor-paginated, bounded) and upserts by
   provider identity. Changes create observed versions. A complete listing marks
   missing workflows.
3. Adapter lists executions from a watermark with an overlap window. Time
   filtering is delegated to the provider when supported; otherwise the control
   plane filters locally and resumes a capped traversal from a saved cursor.
4. Failed executions are enriched with provider error detail within a per-run
   budget, following the n8n instance's redaction policy.
5. Health, alert evaluation, reports and action reconciliation read the
   normalized store.
6. Actions are requested, authorized, optionally approved, dispatched once, and
   reconciled from observed provider evidence.

### Key design decisions

- **Provider truth and operator truth are separate fields.** Sync writes
  provider fields; operators own context.
- **State transitions are explicit.** `execution_events` records transitions,
  ignored stale states and terminal conflicts.
- **Every consequential operation is an action request**, not a direct
  route-to-provider call. This centralizes eligibility, policy, idempotency,
  dispatch and audit.
- **SQLite is deliberate for v1.** It removes database operations from
  small-team self-hosting while providing real ACID and constraints. The scale
  ceiling and migration path are documented.
- **Polling, not unverified webhooks.** No public n8n execution event contract
  was relied on.
- **Ambiguity is preserved.** A lost mutation response becomes `unknown`, never
  success.
- **No partial workflow overwrite.** Activation uses documented
  publish/activate endpoints; the old partial `PUT` fallback was removed.

### Rejected alternatives

| Alternative | Why rejected |
| --- | --- |
| n8n clone / embedded workflow builder | Out of scope; duplicates a mature editor and increases risk. |
| React only with client-side authorization | Violates least privilege; server enforcement is required. |
| In-memory queue / `setTimeout` retries | Loses work on restart and cannot bound retries. |
| Postgres + Redis from day one | Operationally heavy for the target self-hosted team; not needed for v1 volume. |
| Docker-only deployment | Not mandatory; Node + systemd is reproducible and simpler for many teams. |
| Direct provider calls from UI/API routes | No central eligibility, approval, audit or ambiguity handling. |
| Pretending an operation succeeded on HTTP 2xx | Unsafe; retries can duplicate side effects and activations may not apply. |
| Auto-merging failures into incidents | Hides evidence and creates false narratives. Grouping is operator-driven with suggestions. |
| Partial `PUT /workflows/{id}` activation fallback | Could replace a workflow with an incomplete definition on some versions. |

---

## 3. Technology choices

| Choice | Reason | Alternatives considered |
| --- | --- | --- |
| TypeScript everywhere | Shared correctness at validation and domain boundaries; one language for API, worker, UI. | JavaScript + JSDoc; Python backend. |
| Node.js 24 | Current LTS line; required by current n8n; built-in crypto, fetch and Web Streams. | Node 22 (supported by app but older for n8n 2.x). |
| Fastify 5 | Fast, explicit hooks, good error/headers control, testable via `inject`. | Express, Hono, NestJS. |
| better-sqlite3 | Native synchronous SQLite with transactions, backups, pragmas and predictable performance. | `node:sqlite` (experimental), libSQL, Postgres. |
| Zod 4 | Runtime validation at every trust boundary, including provider payloads. | Manual validators, io-ts, TypeBox. |
| React + Vite | Fast SPA with no server-rendering requirement; static assets served by the API. | Next.js (extra runtime complexity for an authenticated console), server-rendered templates. |
| Vitest + Playwright | Fast unit/integration, real browser E2E. | Jest + Cypress. |
| scrypt (`node:crypto`) | Memory-hard password KDF without native dependencies. | Argon2id (stronger but native), bcrypt. |
| AES-256-GCM | Authenticated encryption with key IDs for rotation. | ChaCha20-Poly1305, libsodium sealed boxes. |
| undici | Custom DNS lookup to validate the address actually connected to; response streaming and dispatcher control. | Global `fetch` without address validation. |

---

## 4. Live n8n verification

Live target: n8n **2.17.3**, isolated data folder, public API key with explicit
scopes. Procedure and findings:
[docs/testing/REAL_N8N_SETUP.md](docs/testing/REAL_N8N_SETUP.md).

### Verified live

- Connection test: healthy; workflow and execution listing both accessible.
- Workflow synchronization: 2 controlled workflows; cursor pagination verified
  independently and through a forced `SYNC_PAGE_LIMIT=1` run (2 workflow pages).
- Execution synchronization: success and deliberate-error executions ingested;
  a forced page-size-1 run traversed 8 execution pages with no duplicates.
- Error evidence: the deliberate Code-node message and node name were retained.
- Retry: n8n created a new execution; the action was `accepted` until observed,
  then reconciled to `failed` because the test workflow deliberately fails.
  Business success was not fabricated.
- Activation/deactivation: approval-gated, completed with provider read-back;
  2.17.3 used the `activate`/`deactivate` endpoints (`publish` returned 404).
- Ambiguous mutation: a fault-injection proxy let n8n apply a retry and then
  dropped the response. n8n created a new execution and the control plane
  recorded the action as **`unknown`**.
- Webhook reachability after the activation cycle.

### Version-specific handling

- n8n 2.17.3 rejects `startedAfter`/`startedBefore` on execution listing. The
  adapter probes support per run; when unsupported it pages without an ordering
  assumption and applies the time window locally, with resume state for capped
  runs.
- Requesting `redactExecutionData=true` removes the error object. Error detail
  first follows the instance policy; explicit reveal is opt-in
  (`N8N_REVEAL_EXECUTION_DATA=true`, `execution:reveal`) and a 403 is handled
  once, not retried per execution.
- An error execution can have `finished: false`; status normalization prioritizes
  the explicit `status` field.

### Not verified live

- n8n 1.x, n8n Cloud, queue mode, enterprise editions.
- Replay with the current workflow (`loadWorkflow:true`) as a separate live
  drill. The endpoint and flags are covered by tests, but the live run exercised
  retry, not replay.
- TLS, reverse proxies, multiple n8n instances.

---

## 5. Security and reliability assessment

The independent review found and drove fixes for one high-impact SSRF bypass and
several reliability gaps. Full findings and residual risk:
[docs/SECURITY_ASSESSMENT.md](docs/SECURITY_ASSESSMENT.md).

### Fixed in this pass

- **IPv4-mapped IPv6 SSRF bypass** — IPv6 private/reserved detection now uses
  `net.BlockList`, including `::ffff:0:0/96`, NAT64, 6to4, Teredo, ULA, link-local,
  multicast and loopback. Tests cover URL-normalized forms.
- **Execution reveal safety** — default detail follows instance redaction; reveal
  is explicit and 403-aware; redacted placeholders no longer become fabricated
  errors.
- **Archived environments** — direct-ID access is denied; sync, actions, alerts
  and approvals honor archive state.
- **Expired job leases** — recovered at worker startup and during maintenance;
  sync/alert work can no longer be blocked forever by a crashed lease.
- **Action state integrity** — late results cannot overwrite `unknown`; disabled
  policies are enforced at decision and execution time.
- **Activation safety** — no partial workflow PUT fallback.
- **CSV formula injection** — formula-leading cells are neutralized.
- **Token/session lifecycle** — password change/reset revokes API tokens;
  duplicate password route revokes other sessions.
- **Login enumeration** — generic failure messages; consistent email
  normalization.
- **Cache headers** — `/api/*` responses are `no-store`.
- **Malformed timestamps** — provider date values are validated before use.
- **Sync-run retention** — scheduled pruning added.

### Verified reliability behavior

- Idempotent ingestion keyed by provider identity.
- Transactions per page and per incident/approval/audit operation.
- Terminal-state protection, stale observation logging, conflict recording.
- Durable job queue with leases, heartbeat, bounded retries, backoff,
  dead-letter, boot recovery and expired-lease recovery.
- Per-kind concurrency caps and scheduler dedupe.
- Sync pagination caps, resume state and partial status; no silent truncation.
- Action duplicate protection and idempotency keys; ambiguity → `unknown`.
- Retention batching/archival; audit never deleted; backups integrity-checked.
- Backup → restore drill: 2 users, 2 workflows, 13 executions, 23 audit entries;
  encrypted n8n connection tested healthy after restore; audit chain verified
  with 0 gaps.

### Residual security limits

- Audit hash chain is unkeyed; a DB writer can recompute it. It detects naive
  edits/deletions, not a capable writer, without an external anchor.
- Account lockout can be abused to deny access; rate limits are in-process.
- API tokens do not expire; minting does not require password re-entry.
- Notification HMAC has no timestamp/nonce, so signed deliveries are replayable.
- Error text is pattern-sanitized, not guaranteed free of sensitive data. Keep
  reveal and payload storage off unless policy permits.
- `ALLOW_PRIVATE_NETWORK=true` intentionally widens outbound reach; treat
  connection creation as privileged.
- No MFA/SSO/SCIM, email password reset or third-party penetration test.

---

## 6. Testing evidence

### Exact commands and latest results

```
npm run typecheck
  → passed (server, web, e2e configs)

npx vitest run
  → 15 files, 134 tests passed (~30s)

npx playwright test
  → 9 tests passed (Chromium, isolated :4200 instance)

npx vitest run --config vitest.perf.config.ts
  → 5 tests passed

npm audit
  → 0 vulnerabilities

npm run backup; npm run restore -- <file>
  → passed; integrity checked, migrations verified, row counts printed
```

Performance at 20,000 executions / 200 workflows (single process, local SQLite):

```
execution list (50 of 20k):      15 ms
environment health (200 wfs):    12 ms
workflow health batch (100):     10 ms
30-day report (20k executions): 284 ms
filtered error query:             2 ms
```

These are local measurements, not a capacity guarantee.

### Coverage highlights

- 32 egress/private-address tests, including normalized IPv4-mapped IPv6.
- Session/CSRF/role/team/archive authorization tests.
- Audit tamper/deletion detection (with the threat-model caveat above).
- Action eligibility, idempotency, approval separation, ambiguity and policy
  tests.
- Provider contract tests for pagination, 401/429, mutation no-retry,
  unsupported time filters, reveal/403 fallback and activation endpoints.
- Sync resume/window tests with out-of-order timestamps and cursor loops.
- Backup/restore, retention, notification retry/signature tests.
- Browser journeys for login, overview, workflows, executions, approvals,
  incidents, alerts, settings, environment creation/focus and themes.

### Not tested

- Hosted GitHub Actions execution (local `npm run ci` passed).
- Real Slack workspace delivery (local receiver only).
- Formal accessibility/WCAG audit or screen readers.
- Multi-process/shared-database workers.
- Postgres (not implemented).
- Soak testing over days or estates above 20k executions.
- n8n 1.x / Cloud / queue mode / enterprise scopes.

---

## 7. Deployment validation

- Production bundle built with Vite + tsup.
- Production boot with `NODE_ENV=production`, `COOKIE_SECURE=true`,
  `APP_ENCRYPTION_KEY` and `SETUP_TOKEN`:
  - `/api/health` → 200;
  - static console `/` → 200, `text/html`;
  - setup with a valid body but no token → 403;
  - setup with the token → 201.
- Backup/restore CLI drill completed; credentials decrypted after restore with
  the same key.
- CI workflow is present; it was **not executed on a hosted runner** in this
  environment.
- Docker is not required and no image is shipped.

---

## 8. OCX engineering evaluation

Summary: OCX handled the full loop (code, tests, browser automation, real n8n,
fault injection, backup/restore, docs) in one session. The main friction was
operational: background-command lifetimes, process-tree cleanup, PowerShell
quoting and secret redaction display. The key lesson: the fixture suite was green
while the live provider rejected two core assumptions; run the real integration
before claiming the contract.

Full evaluation: [docs/OCX_ENGINEERING_EVALUATION.md](docs/OCX_ENGINEERING_EVALUATION.md).

---

## 9. Public release readiness

| Item | Status |
| --- | --- |
| Apache-2.0 license | Included. |
| README with problem/users/features/architecture/limitations/setup | Included. |
| Installation/config reference | Included. |
| Migration/upgrade instructions | Included; checksums and downgrade guard. |
| Integration guide | Included, with n8n 2.17.3-specific findings. |
| Security/deployment/backup/troubleshooting/metrics/API/testing docs | Included. |
| Contribution guide, security policy, issue/PR templates | Included. |
| CI workflow | Included; **not executed on GitHub Actions** in this environment. Local equivalent passed. |
| Reproducible build/test | Verified locally. |
| Live n8n evidence | **Verified for n8n 2.17.3.** Other versions unverified. |
| Real Slack delivery | Not verified; local receiver only. |
| Formal security/accessibility certification | Not performed. |
| Public git tag/release | Not created here; no remote push performed. |
| Docker image | Not provided; deployment documented without Docker. |

---

## 10. Known limitations and production blockers

1. **n8n 2.17.3 is the only live-certified version.** Do not claim "all n8n
   versions". 1.x, Cloud, queue mode and enterprise features are untested.
2. **Large-estate pagination performance is unproven.** When a provider rejects
   time filters, the control plane pages through executions and applies the
   window locally. Capped runs resume, but a very large history may take several
   runs. Load-tested only at 20k executions in SQLite.
3. **SQLite single writer** — no horizontal scaling; one process per database.
4. **In-process rate limiting/lockout** — not shared across processes; lockout
   can be abused for denial of service.
5. **No SSO/MFA/SCIM/email reset.**
6. **Audit chain is not keyed/anchorable** — detects naive edits, not a
   determined DB writer.
7. **No provider event webhooks** — polling latency.
8. **No stop-execution action**, no workflow editing, no credential management.
9. **Workflow versions are observed snapshots**, not provider canonical versions.
10. **No formal accessibility/WCAG audit**; keyboard/focus/contrast reviewed
    manually.
11. **No hosted CI run, no Docker image, no multi-process test.**
12. **Execution reveal/payload storage** are opt-in and pattern-redacted, not a
    data-classification guarantee.
13. **Notification HMAC is replayable** without a timestamp/nonce.

### Acceptance criteria status

Status vocabulary: **VERIFIED**, **PARTIALLY VERIFIED**, **NOT VERIFIED**,
**NOT IMPLEMENTED**.

| Criterion | Status | Evidence / reason |
| --- | --- | --- |
| User can install and configure | **VERIFIED** | Fresh migration, setup 201, production setup token 403/201, browser E2E. |
| Real n8n can be connected | **VERIFIED** | n8n 2.17.3 live; connection test healthy. |
| Workflows and execution info synchronize | **VERIFIED** | Live sync; forced page-size-1 run traversed workflow and execution pages; error detail retained. |
| Operational failures can be investigated | **VERIFIED** | Execution detail, error evidence, timeline, related failures, incidents, E2E. |
| Supported actions with authorization and audit | **VERIFIED** | Live retry + approval-gated activation/deactivation with read-back; integration/E2E tests. |
| Replay with current workflow | **PARTIALLY VERIFIED** | Same endpoint with `loadWorkflow:true`; tested in fixtures, not a separate live drill. |
| Ambiguous outcomes are never reported as success | **VERIFIED** | Live fault injection: provider applied mutation, response lost, action `unknown`. |
| Alerts configured and delivered via real integration | **PARTIALLY VERIFIED** | Local receiver tests; no real Slack workspace. |
| Users and permissions work at server boundary | **VERIFIED** | API auth/CSRF/role/team/archive tests and E2E separation of duties. |
| Failure and recovery paths tested | **PARTIALLY VERIFIED** | Duplicate/out-of-order/conflict, resume, lease recovery, action ambiguity, notification failures, audit tamper, backup tests. No multi-day soak. |
| Backup and restore verified | **VERIFIED** | Core tests and CLI drill; post-restore encrypted connection healthy; audit chain intact. |
| Documentation enables reproduction | **VERIFIED** | README + docs + live n8n procedure; commands exercised locally. |
| Security controls tested | **PARTIALLY VERIFIED** | Independent review, 134 tests, `npm audit` 0; no third-party penetration test. |
| CI passes | **PARTIALLY VERIFIED** | Local `npm run ci` passed; GitHub Actions not executed remotely. |
| Accessibility (WCAG 2.2 AA) | **NOT VERIFIED** | No formal audit. |
| n8n version matrix | **NOT VERIFIED** | Only 2.17.3 live-certified. |
| Hosted deployment (TLS/reverse proxy) | **NOT VERIFIED** | Local production bundle smoke passed; no hosted run. |
| Docker image | **NOT IMPLEMENTED** | Not required; Node/static deployment documented. |
| Multi-process/horizontal scaling | **NOT IMPLEMENTED** | Single-writer SQLite; in-process rate limits. |
| MFA/SSO/SCIM/email reset | **NOT IMPLEMENTED** | Not part of v1. |

---

## 11. Next milestones (risk/value order)

1. **Certify a version matrix** (n8n 1.x LTS and current 2.x) with the same live
   harness; publish exact supported versions.
2. **Harden audit integrity**: keyed HMAC plus externally anchored head hash.
3. **Token and identity lifecycle**: token expiry/rotation, password
   re-authentication for token minting, MFA/SSO.
4. **Shared rate limiting and admin-unlockable lockout**; edge/proxy guidance
   that overwrites client `X-Forwarded-For`.
5. **Hosted CI + TLS/reverse-proxy deployment drill**; publish signed tags.
6. **Notification receiver contract**: timestamp/nonce HMAC and real Slack test.
7. **Capacity/soak testing** at larger execution volumes; document pagination
   cost when time filters are unsupported.
8. **Accessibility certification** and browser matrix; automated axe checks.
9. **Postgres adapter** and multi-process workers if scale requires it.
10. **Optional execution stop** and richer action eligibility.

---

## Appendix: evidence files

- Completion audit: `docs/FINAL_COMPLETION_AUDIT.md`
- Live n8n procedure: `docs/testing/REAL_N8N_SETUP.md`
- Security assessment: `docs/SECURITY_ASSESSMENT.md`
- OCX evaluation: `docs/OCX_ENGINEERING_EVALUATION.md`
- Test suite: `tests/` (unit, integration, API, provider, performance, e2e)
- Provider fixture: `tests/helpers/mock-n8n.ts` (fixture, not live evidence)
- Live harness: `scripts/live-n8n/`
- Migrations: `migrations/001_init.sql`
- Core services: `src/server/services/`
- Worker: `src/server/worker.ts`
- UI: `src/web/`
- CI: `.github/workflows/ci.yml`
- License: `LICENSE` (Apache-2.0)
