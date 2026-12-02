# Final Engineering Report

**Project:** Automation Control Plane
**Version:** 1.0.0
**Date:** 2026-12-02
**Runtime used for verification:** Windows 11, Node.js v24.14.1, npm 11.11.0, SQLite via better-sqlite3 12.x

This report distinguishes what was **executed and observed** from what is designed or intended. A passing test is evidence for the tested behavior, not proof of production capacity.

---

## 1. What was built

An independent, self-hosted operations and governance layer for n8n estates. It is not a workflow builder and does not store workflow credentials.

Delivered workflows:

1. **Connect and govern environments.** Teams own environments; users receive viewer/operator/approver/manager roles; global admins exist. Connection credentials are encrypted per connection.
2. **Synchronize an n8n estate.** Full workflow listing and incremental execution ingestion; provider identity preserved; operator metadata preserved across sync; observed change history.
3. **Investigate operations.** Workflow and environment health, execution explorer, error categorization, execution timeline, related-execution suggestions, deliberate incidents with append-only notes and resolution.
4. **Operate safely.** Retry, replay, activate, deactivate and synchronize through policy-gated action requests with idempotency, approval separation, provider read-back where possible and honest `accepted`/`completed`/`failed`/`unknown` states.
5. **Alert and prove.** Configurable alert rules, deduplication, cooldowns, Slack-compatible and signed generic webhook delivery, attempt history, audit hash chain, reports and CSV exports.
6. **Run it.** Checksummed migrations, durable job queue with leases, bounded retries, dead-letter visibility, recovery after interruption, retention/archival, backup/restore, CLI tooling, CI workflow and a real browser test suite.

Actual user value: an operator can answer "what is broken, since when, what evidence, who owns it, what changed, can I safely retry, who approved it, and can I prove it later" without reading raw n8n execution lists across multiple instances.

---

## 2. Architecture

### Components

- **Fastify API** — cookie sessions + CSRF, bearer API tokens, security headers, Zod validation, per-environment authorization in services, rate limits, static SPA.
- **Domain services** — connections, sync, ingestion, workflows, executions, health, incidents, actions, alerts, notifications, reports, audit, users/teams/environments.
- **Worker** — SQLite-backed durable queue; leases and heartbeats; per-kind concurrency caps; exponential backoff; dead-letter; boot recovery for interrupted syncs, actions and notification sends; scheduler for syncs, alert evaluation, delivery, reconciliation, retention and cleanup.
- **Provider adapter layer** — `ProviderAdapter` with declared capabilities and runtime observation. n8n is the only shipped adapter.
- **React console** — dense operations UI, responsive layout, explicit loading/empty/error/permission states, dark/light themes, keyboard-visible focus.
- **SQLite** — WAL, foreign keys, busy timeout, immutable checksummed migrations, append-only triggers for audit and incident events.

### Domain model

Environments belong to teams; connections belong to environments; workflows are unique by `(connection, provider_workflow_id)`; executions by `(connection, provider_execution_id)`. Operator metadata (importance, owner, business process, tags, expectations) lives on the workflow and is never overwritten by synchronization. Observed versions, execution events, incidents, approvals, alert events, delivery attempts, jobs and audit are separate histories.

### Data flow

1. Scheduler enqueues a sync per due connection.
2. Adapter lists all workflows (cursor-paginated, bounded) and upserts by provider identity. Changes create observed versions. A complete listing marks missing workflows.
3. Adapter lists executions from a persisted watermark minus overlap. Pages are ingested transactionally with terminal-state protection and duplicate suppression.
4. Failed executions are enriched with provider error detail within a per-run budget.
5. Health, alert evaluation, reports and action reconciliation read the normalized store.
6. Actions are requested, authorized, optionally approved, dispatched once, and reconciled from observed provider evidence.

### Key design decisions

- **Provider truth and operator truth are separate fields.** Sync writes provider fields; operators own context.
- **State transitions are explicit.** `execution_events` records transitions, ignored stale states and terminal conflicts. UI and reports never imply certainty the data does not have.
- **Every consequential operation is an action request**, not a direct route-to-provider call. This centralizes eligibility, policy, idempotency, dispatch and audit.
- **SQLite is deliberate for v1.** It removes database operations from small-team self-hosting while providing real ACID and constraints. The scale ceiling and migration path are documented.
- **Polling, not unverified webhooks.** No public n8n execution event contract was relied on.

### Rejected alternatives

| Alternative | Why rejected |
| --- | --- |
| n8n clone / embedded workflow builder | Out of scope; duplicates a mature editor and increases risk. |
| React only with client-side authorization | Violates least privilege; server enforcement is required. |
| In-memory queue / setTimeout retries | Loses work on restart and cannot bound retries. |
| Postgres + Redis from day one | Operationally heavy for the target self-hosted team; not needed for v1 volume. |
| Docker-only deployment | Not mandatory; Node + systemd is reproducible and simpler for many teams. |
| Direct provider calls from UI/API routes | No central eligibility, approval, audit or ambiguity handling. |
| Pretending an operation succeeded on HTTP 2xx | Unsafe; retries can duplicate side effects and activations may not apply. |
| Auto-merging failures into incidents | Hides evidence and creates false narratives. Grouping is operator-driven with suggestions. |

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
| scrypt (node:crypto) | Memory-hard password KDF without native dependencies. | Argon2id (stronger but native), bcrypt. |
| AES-256-GCM | Authenticated encryption with key IDs for rotation. | ChaCha20-Poly1305, libsodium sealed boxes. |
| undici | Custom DNS lookup to close SSRF DNS-rebinding gaps; response streaming and dispatcher control. | Global fetch without address validation. |

---

## 4. Engineering decisions and unexpected problems

### 4.1 Terminal-state protection vs provider corrections

Providers should not rewrite terminal execution states, but data can be delayed or inconsistent. The chosen rule: **first observed terminal state wins**; later non-terminal snapshots are ignored; a different terminal state is recorded as a conflict. This preserves evidence rather than allowing history to flicker. Trade-off: if a provider genuinely corrects a state, the UI shows a conflict event instead of adopting the correction automatically.

### 4.2 Retry is not "run again and mark success"

A retry API returns a new execution ID. Marking the action `completed` at that point would repeat the original sin of treating acceptance as success. Actions become `accepted`; reconciliation requires observing the new execution terminal. If the provider returns 200 without an ID, the action becomes `unknown`.

### 4.3 Mutations are never auto-retried

A timeout after `POST /executions/{id}/retry` may mean the retry was created. Automatically retrying could duplicate side effects or executions. The action becomes `unknown`; the operator verifies provider state. This is intentionally less "available" and more truthful.

### 4.4 Activation mechanism drift

n8n renamed activate/deactivate to publish/unpublish. The adapter probes current endpoints, falls back to legacy activate, then legacy workflow update. Completion requires a read-back; a 2xx alone is not enough. The accepted mechanism is stored and displayed.

### 4.5 Out-of-order execution timestamps

n8n's execution object does not expose an `updatedAt`. Ordering relies on terminal-state precedence and provider `startedAt`/`stoppedAt`. Stale workflow snapshots are compared on `updatedAt`; stale execution snapshots are handled by state precedence and recorded.

### 4.6 Alert occurrence counting

The first implementation incremented `occurrence_count` on every evaluation tick (every minute), inflating "repeats". Fixed: count increments only when a new cooldown cycle fires, not on each evaluation. Evaluation now logs at info only when events change.

### 4.7 Scheduler re-enqueue bug

Bucket-keyed periodic jobs were re-enqueued after completion every scheduler tick because the partial unique index only covers pending/running jobs. Fixed with an existence check across any state for bucket keys. This was found from runtime logs (alert evaluation every 20 seconds) during the build.

### 4.8 Performance regression found by the performance suite

The 30-day recovery metric used a correlated `EXISTS` with `julianday()` on both sides, taking **12.4 seconds** for 20k executions. Rewritten to compare ISO strings with a per-row `strftime` upper bound, using the `(workflow_id, started_at)` index. Result: **432 ms**. This is exactly why the performance suite exists.

### 4.9 Raw SQL `DELETE ... LIMIT`

Retention used `DELETE ... LIMIT`, which depends on a non-default SQLite compile option. Replaced with `DELETE WHERE id IN (SELECT ... LIMIT ...)` to avoid a runtime failure on standard builds.

### 4.10 UI authoring accident (honest recording)

A bulk regex repair run through PowerShell mangled 95 JSX conditions (`Boolean()` with the identifier lost). The cause was shell interpolation of `$1` in an inline Node command, not a product bug. Recovery used an explicit line-by-line repair map and TypeScript to verify. Lesson recorded in the OCX evaluation: use a file-based script for bulk edits, never inline JS with `$1` through PowerShell.

### 4.11 n8n live installation constraints

Repeated attempts to install n8n 2.50.6 for a live provider test failed in this environment: the first hit `ENOSPC` on the system drive (~159 MB free); retries on another drive stalled in dependency resolution and exhausted disk/memory before producing a runnable CLI. No live n8n test is claimed. The adapter is verified against the official OpenAPI specification and a controlled fixture server only. This is recorded as `NOT VERIFIED` in the acceptance matrix.

### 4.12 Production bundle failure found by the production smoke test

The first server bundle used tsup with dependencies bundled. pino's CommonJS dynamic `require('os')` broke the ESM output at startup. Fixed with `skipNodeModulesBundle: true` in `tsup.config.ts`, leaving installed Node dependencies external. The production boot was then verified: health 200, static console 200, setup without a token 403, and setup with the configured token 201 under `NODE_ENV=production`.

### 4.13 Sync backfill data-integrity gap

Reviewing the pagination cap exposed a real risk: a capped normal sync advanced the watermark past older executions it never fetched, so backlog could be permanently skipped. Fixed with a `backfillBefore` state and the provider's `startedBefore` filter: capped runs walk older pages until complete, then incremental sync resumes. Covered by `tests/integration/sync-backfill.test.ts` (three capped runs ingest three executions with no duplicates).

### 4.14 Development black screen found after delivery

The first user run of `npm run dev` produced a black browser screen. Root cause: Vite's proxy key was `/api`, which also matched the frontend module request `/api.ts`, proxying the source module to Fastify and returning HTML instead of JavaScript. Fixed by proxying only `/api/` (trailing slash). Verified in a browser: `/api.ts` returns `text/javascript`, `/api/health` proxies, and the console renders. This was a real verification gap: production E2E used the built static console and did not exercise Vite's dev proxy. The README now also warns that Windows PowerShell 5.1 does not support `&&`.

### 4.15 Visual redesign after user feedback

The initial console used a generic dark-teal card layout. It was replaced with a monochrome, typography-led control surface: Geist Sans/Geist Mono, black canvas, white primary actions, hairline borders, minimal radii, color reserved for operational state, a single estate-status band, compact attention queue and a full-width failure table. Both dark and light themes are included. The screenshot is in `docs/overview.png`. This is a design improvement, not a substitute for a formal accessibility audit.

### 4.16 Dependency audit

The first `npm ci` reported four advisories, including two critical ones in Vitest's worker tooling. Vitest was upgraded to 5.1.2 and an `overrides` entry pins esbuild to 0.28.2, outside the vulnerable range. `npm audit` now reports **0 vulnerabilities** across production and development dependencies, and the full 121-test suite and E2E suite were rerun after the upgrade.

### 4.17 Dialog focus and environment creation

A second user run exposed that typing in the create-environment dialog moved focus to the close button after every character. The modal focus effect depended on an inline `onClose` callback, so it tore down and re-focused on every parent render. Fixed by storing the callback in a ref and running the focus effect only when `open` changes; initial focus now prefers the first form control. The Environments page was also missing from the primary navigation, so it was added. The complete create-environment flow was reproduced in a browser: typing stays in the name field, the team is preselected, `POST /api/v1/environments` returns 201, the modal closes and the new environment appears. This is covered by a new Playwright test.

### 4.18 Font CSP

The Vite font pipeline emitted some font sources as data URIs, which the original `font-src 'self'` policy blocked in production. `font-src` now allows `self` and `data:`. This keeps locally bundled fonts working without allowing remote font origins.

---

## 5. OCX evaluation

### Capabilities that helped

- **Code Mode + `gh_grep.searchGitHub`** retrieved the authoritative n8n public API OpenAPI fragments, confirming retry, publish/unpublish, execution fields and scopes. This prevented guessing at provider behavior.
- **Shell with background jobs** allowed dependency installation, server runs, Playwright, and long test suites without blocking design work.
- **File write/edit** handled large services and migrations efficiently.
- **Playwright browser installation and E2E** were available and worked; Playwright exposed real selector/accessibility issues that unit tests could not.
- **Node runtime inspection** was essential to verify file contents when tool output redacted secret-like strings.

### Where it struggled or required care

- **Secret redaction in tool output** displayed real passwords/signing secrets as `[REDACTED:secret-assignment]`. This is a good security feature but made it ambiguous whether the file contained a placeholder. I verified with Node reading bytes. Human operators should know that displayed redaction is not necessarily file content.
- **Windows/PowerShell quoting** is hazardous for inline scripts containing `$1`, `&&`, quotes and `<>`. This caused the JSX corruption noted above. File-based `.mjs` repair scripts and the edit tool were reliable.
- **Long-running disk-heavy installs** (n8n unpack, Playwright) slowed the whole machine and made test timings unstable. One full test run under that contention took 185s and had one failure; the suite was rerun in a quiet state (see section 7).
- **Verification gap caught by the user:** production-build E2E passed, but the Vite development proxy was not exercised until the user ran `npm run dev`; it returned a black screen. A later browser run also caught a modal focus loop and a missing Environments nav link. All three were fixed and covered by browser checks. This is recorded rather than hidden.
- **No subagents were used.** The task could have parallelized UI/docs/test writes, but the domain coupling and the risk of conflicting edits favored direct work. This was a deliberate orchestration choice, not a tool limitation.
- **The loaded Vercel plugin context was not applicable.** The deployment target is self-hosted Node/SQLite, not Vercel. Its suggestion to install the Vercel CLI was ignored; no product behavior depends on Vercel. This is a context mismatch rather than an OCX error.

### Human intervention

No external human action was required to build or test the product. Missing capabilities that would require a human/operator: a real Slack workspace webhook, a real n8n instance with an API key, and GitHub Actions execution on a hosted runner. These are recorded as unverified rather than simulated.

---

## 6. Implementation summary

### Database

One immutable migration (`001_init.sql`) defines 25+ tables including users/sessions/tokens, teams/environments/access, connections, workflows/versions/tags, business processes, executions/events, sync runs, incidents/workflows/executions/events, action policies/requests/decisions, audit log, alert rules/events, channels/notifications/attempts, jobs, settings. Foreign keys, checks, unique constraints, partial indexes, and append-only triggers are defined.

### API

Approximately 60 routes under `/api` and `/api/v1` for auth/setup, environments, access, connections, sync runs, capabilities, workflows, versions, business processes, executions, suggestions, incidents, actions, policies, alert rules/events, channels, notifications, audit/verify, reports/CSV, users, teams, tokens, system status/settings/recovery. Validation via Zod; consistent error envelope; security headers; CSRF/origin checks; rate limiting.

### Worker jobs

`connection.sync`, `connection.test`, `alerts.evaluate`, `notifications.dispatch`, `action.execute`, `action.reconcile`, `actions.reconcile`, `actions.reconcile.all`, `retention.apply`, `jobs.prune`, `sessions.cleanup`. Lease recovery, bounded attempts, dead-letter, per-kind caps, idempotent scheduler buckets.

### Console

A monochrome, typography-led control surface (Geist Sans/Geist Mono, black/white, hairline borders, minimal radii). Pages: setup/login, overview, environments + detail (connections, capability matrix, sync runs, access, danger zone), workflows + detail (metadata, health, executions, observed history), executions + detail (error evidence, timeline, related, actions, incident grouping), incidents + detail, approvals + action detail, alerts (rules/events/channels/deliveries), reports, audit, settings (profile/tokens, users, teams, approval policies, system). Responsive layout, dark/light themes and screenshots in `docs/`.

### CLI and ops

`migrate`, `seed:demo`, `verify:audit`, `backup`, `restore`, `e2e-server`. Backup writes an integrity-checked copy and manifest; restore validates source, backs up current, replaces, removes stale WAL/SHM, rechecks and migrates.

---

## 7. Testing evidence

### Exact commands and latest results

```
npm run typecheck
  → passed (server, web, e2e configs)

npx vitest run
  → 14 files, 121 tests passed (~21s in quiet state)

npx playwright test
  → 9 tests passed (Chromium, isolated :4200 instance)

npx vitest run --config vitest.perf.config.ts
  → 5 tests passed

npm run backup; npm run restore -- <file>
  → passed; integrity checked, migrations verified, row counts printed
```

A full run performed while the n8n npm install was saturating disk I/O took 185s and had one failure; it was rerun after the machine was quiet. The reported pass is the rerun. This is recorded because test stability under I/O contention is itself an operational concern.

Performance (20,000 executions, 200 workflows):

```
execution list (50 of 20k)      21 ms
environment health (200 wfs)    16 ms
workflow health batch (100)     58 ms
30-day report                   432 ms
filtered error query             4 ms
```

### Real provider tests

- **n8n fixture server:** pagination, 401, 429 retry, mutating no-retry, retry response semantics, execution detail, publish activation, legacy fallback, unsupported capabilities, timeout, connection test — all passed.
- **Live n8n:** see the status matrix below. Fixture tests do not constitute live verification.

### E2E coverage

Login and CSRF session; overview + sample banner + redesigned status band; workflow filtering, detail, metadata and observed history; execution error evidence and timeline; approval separation with two users; approver decision and dispatch failure on a disabled connection; incident note and status transition; alert rules/events; approval policy/system state; environment creation with focus-stability assertion; dark/light theme persistence; tablet width layout.

### Not tested

- Live Slack workspace delivery (local receiver verifies the Slack-compatible path).
- Formal accessibility audit/screen readers.
- Multi-process concurrency or shared-database workers.
- Postgres (not implemented).
- Soak testing over days.
- Real n8n enterprise scopes/features.
- Restore via the CLI was executed end-to-end during this session (`npm run backup` → `npm run restore -- <file>`), in addition to the Vitest backup/restore test.

### Test quality notes

- Provider tests use a controlled fixture, not mocks of internal functions.
- Database tests use a real SQLite file and real migrations.
- Authorization tests exercise the HTTP boundary with sessions, CSRF, roles and bearer tokens.
- E2E uses role-based selectors and a fresh database.
- Time-dependent tests use ordering rather than exact wall-clock assertions.

---

## 8. Security assessment

### Threat boundaries

Browser → API; API → provider; API → webhook; operator → audit; database file → encryption key. See [docs/security.md](docs/security.md).

### Protections implemented

- scrypt password hashing; hashed session/API tokens; HttpOnly/SameSite/secure cookies; CSRF token and origin checks; login rate limits and DB lockout.
- Service-layer environment authorization; approval separation; read-only token rejection; admin-only system/audit routes.
- AES-256-GCM credential/webhook encryption with key IDs; secrets never returned; audit metadata deep-redacted.
- SSRF controls: scheme policy, private/reserved address blocking, DNS validation at request time via custom undici lookup, no redirects, response caps, timeouts, optional allowlist.
- Prepared statements and LIKE escaping; React text rendering; CSP/headers; Slack escaping.
- Append-only audit/incident triggers; SHA-256 hash chain; verification command/API.
- Bounded delivery retries, HMAC signatures for generic webhooks, delivery state honesty.
- Structured logs with redaction; execution payload storage opt-in, redacted/truncated.

- **Dependency audit:** `@fastify/static` was upgraded to 11.0.0 to remediate published path-traversal/route-guard advisories. After the initial release, Vitest was upgraded to 5.1.2 and esbuild was pinned to 0.28.2 (outside a Windows dev-server advisory range). `npm audit` reports **0 vulnerabilities** across production and development dependencies. This is a point-in-time result, not a guarantee.

### Security tests performed

- Environment access denial and cross-team 404.
- CSRF rejection, CSRF-protected success.
- Read-only token mutation rejection, invalid token 401.
- Admin-only system/audit verification.
- Account lockout after repeated failures.
- Audit update/delete trigger rejection and tamper/deletion detection.
- SSRF private address/scheme/allowlist unit tests.
- Credential encryption tamper detection and key rotation behavior.
- Provider auth failure, rate limit and ambiguous mutation behavior.
- Webhook signature header presence, 4xx/5xx delivery classification.

### Residual risks

- In-process rate limits/lockouts.
- `ALLOW_PRIVATE_NETWORK=true` widens SSRF surface to trusted internal hosts; manager-only connection creation is the boundary.
- No MFA/SSO/SCIM; no email password reset.
- No automated encryption key re-wrap; old keys must remain configured.
- Audit tail truncation is not detectable without an external anchor.
- Execution payloads may contain residual sensitive text even after pattern redaction; keep storage off by default.
- Single admin can create users and reset passwords; no dual-control administration.
- No independent penetration test or formal threat-model review by a third party.

---

## 9. Reliability assessment

### Implemented

- Idempotent ingestion keyed by provider identity.
- Transactions per page and per incident/approval/audit operation.
- Terminal-state protection, stale observation logging, conflict recording.
- Durable job queue with leases, heartbeat, bounded retries, backoff, dead-letter and boot recovery.
- Per-kind concurrency caps and scheduler dedupe.
- Sync pagination caps and partial status; no silent truncation.
- Action duplicate protection and idempotency keys; ambiguity → `unknown`.
- Retention batching/archival; audit never deleted; backups integrity-checked.
- Connection status drift from auth/network failures; sync failure visible.

### Verified

- Duplicate/out-of-order/conflicting execution ingestion.
- Page-cap backfill: no watermark jump past unfetched history.
- Job lease expiry and dead-lettering.
- Action accepted → completed reconciliation.
- Notification 5xx retry and 4xx permanent failure.
- Audit tamper detection.
- Backup integrity, restore-to-fresh-file, and CLI backup → CLI restore.
- E2E dispatch failure on a disabled connection.
- Production-mode boot and setup-token enforcement.
- Performance under 20k executions.

### Limitations

- SQLite single writer; one process expected.
- No replication/failover; RPO depends on backup frequency.
- No long-running soak evidence.
- Sync debt can accumulate if execution volume exceeds per-run page caps for long periods; the UI shows partial runs.
- Alert evaluation runs in one worker; large estates may need evaluation sharding.
- Notification delivery may duplicate on certain ambiguous failures; bounded and visible, but not exactly-once.

---

## 10. Public release readiness

| Item | Status |
| --- | --- |
| Apache-2.0 license | Included. |
| README with problem/users/features/architecture/limitations/setup | Included. |
| Installation/config reference | Included. |
| Migration/upgrade instructions | Included; checksums and downgrade guard. |
| Integration guide | Included with verified endpoints and limitations. |
| Security/deployment/backup/troubleshooting/metrics/API/testing docs | Included. |
| Contribution guide, security policy, issue/PR templates | Included. |
| CI workflow | Included; **not yet executed on GitHub Actions** in this environment. Local equivalent commands were run. |
| Reproducible build/test | Verified locally. |
| No secrets/real customer data | Repo contains only synthetic test/demo data. |
| Public git history/tag/release | Not created here (repository is local; no remote push). |
| Docker image | Not provided; deployment documented without Docker. |

---

## 11. Known limitations and production blockers

1. **Live n8n verification status** — see acceptance matrix. If not `VERIFIED`, do not claim live compatibility; run the guided live test before production adoption.
2. **n8n API version drift** — public API shapes, activation naming and scopes vary. Runtime detection and read-back mitigate, but a version compatibility matrix is not yet certified.
3. **SQLite single writer** — no horizontal scaling. The in-process lock prevents accidental multi-process writes but is not a cluster solution.
4. **In-process rate limiting/lockout** — not shared across processes.
5. **No SSO/MFA/SCIM/email reset** — enterprise identity integration is absent.
6. **No automated encryption-key re-wrap.**
7. **No provider event webhooks** — polling latency.
8. **No stop-execution action**, no workflow editing, no credential management.
9. **Workflow versions are observed snapshots**, not provider canonical versions.
10. **Backup CLI end-to-end** — verified after this report's first draft: `npm run backup` produced an integrity-checked file and manifest; `npm run restore -- <file>` verified the source, restored to a fresh DB, re-ran integrity and migrations. The integration test additionally covers non-empty workflow/audit data.
11. **No formal accessibility/WCAG audit**; keyboard/focus/contrast were reviewed manually, not certified.
12. **No load test beyond 20k executions**; no soak test.
13. **No Postgres adapter**; migration path documented but not implemented.
14. **Audit tail truncation** requires external anchoring.
15. **Execution payload redaction is pattern-based**, not a guarantee.
16. **E2E runs Chromium only.**

### Acceptance criteria status

| Criterion | Status | Evidence / reason |
| --- | --- | --- |
| User can install and configure | **VERIFIED** | Fresh `npm ci`, migrate, build, production-mode boot, setup flow, env/connection UI; E2E. |
| Real n8n can be connected | **NOT VERIFIED** | Adapter built against official OpenAPI; fixture tests only. Repeated live install attempts failed in this environment (disk/memory). No live compatibility claim is made. |
| Workflows and execution info synchronize | **PARTIALLY VERIFIED** | Fixture-based end-to-end sync, ingestion, backfill and idempotency verified; live n8n unverified. |
| Operational failures can be investigated | **VERIFIED** | Execution detail, error evidence, timeline, related failures, incidents, E2E. |
| Supported actions with authorization and audit | **PARTIALLY VERIFIED** | Retry/replay/activation state machine + approval + audit verified against fixture; live provider mutation unverified. |
| Alerts configured and delivered via real integration | **PARTIALLY VERIFIED** | Slack-compatible/generic webhook delivery, signatures, retry/failure states verified against a local HTTP receiver; a real Slack workspace was not used. |
| Users and permissions work at server boundary | **VERIFIED** | API auth/CSRF/role/team tests and E2E separation of duties. |
| Failure and recovery paths tested | **VERIFIED** | Duplicate/out-of-order/conflict, backfill, job recovery, action ambiguity, notification failures, audit tamper, backup tests. |
| Backup and restore verified | **VERIFIED** | Core backup/restore tests and CLI backup → restore drill; integrity and migrations checked. |
| Documentation enables reproduction | **VERIFIED** | README + docs; commands exercised locally. |
| CI passes | **PARTIALLY VERIFIED** | Local pipeline commands pass; GitHub Actions workflow not executed remotely. |
| Known limitations explicit | **VERIFIED** | This report and docs. |

---

## 12. Next milestones (risk/value order)

1. **Certify live n8n compatibility** across a supported version matrix (current 2.x and a 1.x LTS), including API scopes, publish/unpublish fallback, retry, execution retention and pagination. Add a repeatable live test harness and publish the matrix.
2. **Run a hosted CI pass** and fix any Linux-only issues; publish signed tags and release notes.
3. **Backup/restore drill automation** including CLI restore and key-separation checks in CI.
4. **Postgres adapter** with migrations and a documented cutover; then multi-process workers and shared rate limiting.
5. **Enterprise identity**: OIDC/SAML SSO, MFA, SCIM, email-based password reset.
6. **Provider event ingestion** when a verified n8n webhook/event contract exists; reduce polling latency while keeping reconciliation.
7. **Operational action expansion**: stop execution, richer eligibility explanations, bulk actions with per-item approval/audit.
8. **Alert delivery quality**: per-channel rate limits, richer Slack blocks, explicit delivery receipts where providers support them, dead-letter replay.
9. **Accessibility certification** and a browser matrix; add automated axe checks.
10. **Observability**: metrics endpoint/tracing for sync lag, queue depth, delivery failures, action outcomes; SLO dashboards.
11. **Encryption key re-wrap UI/CLI** and audit-anchor export.
12. **Load/soak testing** at 1M+ executions and high sync concurrency; document capacity.

---

## Appendix: Important evidence files

- Test suite: `tests/` (unit, integration, API, provider, performance, e2e).
- Provider fixture: `tests/helpers/mock-n8n.ts` (explicitly a fixture, not live evidence).
- Migrations: `migrations/001_init.sql`.
- Core services: `src/server/services/`.
- Worker: `src/server/worker.ts`.
- UI: `src/web/`.
- Docs: `docs/`.
- CI: `.github/workflows/ci.yml`.
- License: `LICENSE` (Apache-2.0).
