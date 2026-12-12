# Final engineering report

**Project:** Automation Control Plane
**Version:** 1.0 (final hardening build)
**Date:** 2026-12-12
**Runtime verified:** Windows 11, Node.js 24.14.1, npm 11.11.0, SQLite via better-sqlite3 12.x
**Live provider:** n8n 2.17.3 (isolated data folder, localhost public API)
**Baseline commit:** `49961a5`
**Hardening commit:** `4cfd26c` (docs `a219a4b` plus release-note updates)

This report distinguishes executed evidence from design intent. It does not
treat a fixture test as live provider evidence, and it does not claim external
integrations that were unavailable in this environment.

---

## 1. Existing v1 capabilities

The product is an operations and governance layer for n8n estates, not a
workflow builder and not a credential store for workflow nodes.

- Environment/team registry with viewer/operator/approver/manager roles.
- Encrypted provider connections with SSRF controls.
- Workflow and execution synchronization, observed configuration snapshots,
  terminal-state protection and page-resume behavior.
- Execution explorer, error evidence, timelines, related failures and health.
- Incidents with append-only evidence.
- Policy-gated retry/replay/activation actions with approval separation,
  idempotency and honest `accepted`/`completed`/`failed`/`unknown` states.
- Alert rules, dedupe/cooldowns, Slack-compatible and signed generic webhooks.
- Durable SQLite job queue with leases, recovery, dead-letter visibility and
  retention/archival.
- Audit history, reports/CSV, backup/restore CLI.
- React console, browser E2E, CI workflow and self-hosted deployment docs.

## 2. Changes completed in this hardening pass

### API token lifecycle

- Mandatory expiry with configurable default/maximum (`API_TOKEN_DEFAULT_DAYS`,
  `API_TOKEN_MAX_DAYS`).
- Current-password re-authentication for token creation and rotation.
- Atomic rotation: old token revoked, new secret displayed once, lineage stored.
- Server-side expiry enforcement; last-used and expiry visibility.
- Admin list/revoke across users; owner self-service revoke.
- Password change/reset revokes active tokens.
- Existing non-expiring tokens migrated to a 90-day transition expiry measured
  from the upgrade and flagged `legacy`; no token remains non-expiring indefinitely.

### Webhook replay protection

- Versioned canonical signature over timestamp, nonce, method, path, event ID
  and SHA-256 of the exact body.
- HMAC-SHA256, key ID, constant-time comparison, freshness window.
- Retries keep the event ID and generate a new nonce.
- Reproducible receiver example with signature/timestamp/nonce/event checks.

### Keyed audit integrity and external anchoring

- New audit rows use HMAC-SHA256 with a key ring outside SQLite; each row records
  `hash_version` and `key_id`.
- Legacy SHA-256 rows remain verifiable; key rotation keeps old keys for
  verification.
- Tail-rollback checks compare the database head with the latest anchored head.
- Durable anchor jobs deliver signed chain heads to an external sink with
  pending/anchored/failed state, retry, acknowledgement and failure history.
- Independent receiver drill verified delivery, bad-signature rejection and
  retry; certified WORM storage remains **NOT VERIFIED**.

### Process-kill recovery

- A real process kill during a live 41-workflow sync left a `running` run and a
  leased job. Restart marked the run `INTERRUPTED`, requeued the expired lease,
  and the retry succeeded with no duplicate executions.
- Startup recovery now closes any `running` sync immediately (single-process
  lock); periodic maintenance keeps the 15-minute cutoff.
- Adapter setup failures now finalize the sync run instead of leaving it
  `running`.

### Authentication resilience

- Hard 15-minute lockout replaced by bounded progressive delay; capped counters,
  generic failure messages, normalized identifiers and admin unlock with audit.
- Rate limiter expires stale buckets and evicts oldest entries at capacity.
- Explicit `TRUST_PROXY_HOPS` support behind a proxy that overwrites forwarding
  headers.

### Sensitive data and connection trust

- Execution reveal remains opt-in and 403-aware; reveal use is audited.
- Default detail follows the n8n instance redaction policy; redacted placeholders
  are not turned into fake errors.
- Connection destinations are audited; update path now repeats DNS/private
  address validation.
- Proxy trust validates the immediate peer: `TRUST_PROXY_HOPS` only trusts
  forwarded headers from loopback or an explicit `TRUST_PROXY_ADDRESSES` entry.

### Deployment, accessibility and soak evidence

- Local HTTPS reverse proxy with Secure cookies, HSTS, CSP and `no-store`
  verified against the production bundle.
- axe WCAG A/AA scans for login, overview and settings/token dialog; contrast
  fixes applied.
- 50,000-execution soak with mixed states, job burst and retention.

## 3. Real n8n evidence (2.17.3)

### Connection and synchronization

- API key authentication; connection test healthy for workflow and execution
  access.
- Workflow cursor pagination and execution pagination verified with
  `SYNC_PAGE_LIMIT=1` (2 workflow pages, 8 execution pages).
- Deliberate error retained the node name and message.
- n8n 2.17.3 rejects `startedAfter`/`startedBefore`; the adapter probes support
  and applies the window locally without assuming timestamp ordering.

### Retry vs replay

Live controlled workflow:

- v1: `Finish` throws.
- v2: `Finish` returns `{version:"v2", definition:"current"}`.
- An old v1 failed execution was replayed through the control plane with
  `loadWorkflow:true`; n8n created a new **successful** execution whose resumed
  node ran v2. Upstream data remained from v1.
- A direct retry with `loadWorkflow:false` created another execution that ran the
  old v1 code and failed.

This is documented in
[docs/testing/REPLAY_LIVE_VALIDATION.md](docs/testing/REPLAY_LIVE_VALIDATION.md).

### Activation and ambiguity

- Approval-gated deactivation/activation completed with provider read-back using
  the `deactivate`/`activate` endpoints on 2.17.3.
- Fault injection dropped a mutation response after n8n applied it; the action
  remained `unknown`, never success.

## 4. Security assessment

Full findings: [docs/SECURITY_ASSESSMENT.md](docs/SECURITY_ASSESSMENT.md).

Resolved in this pass:

- IPv4-mapped/NAT64/6to4/Teredo IPv6 SSRF bypass.
- Non-expiring API tokens and missing re-authentication/rotation.
- Replayable generic webhook signatures.
- Unkeyed audit chain.
- Unauthenticated hard-lockout denial of service.
- Unbounded rate-limiter memory.
- Archived-environment direct-ID access.
- Expired job-lease recovery and late action-result overwrite.
- Partial workflow `PUT` activation fallback.
- CSV formula injection and missing `no-store`.
- Login enumeration and inconsistent email normalization.

Remaining limitations:

- External audit anchor delivery is **VERIFIED** against a separate HTTP
  receiver process, including signature rejection and retry. Storage-level WORM
  immutability is **NOT VERIFIED**; no object-lock/immutable-blob credential was
  available. A privileged host attacker controlling the DB and audit key can
  still rewrite history without a certified independent sink.
- Real Slack workspace delivery is **NOT VERIFIED**; no authorized credential was
  available. Local receiver behavior is tested.
- No third-party penetration test.
- No full WCAG 2.2 AA certification; representative axe scans pass.
- Setup-token race and audit-retention/UI inconsistencies remain low-risk items.

## 5. Testing evidence

### Exact commands and results

```
npm run typecheck
  → passed (server, web, e2e)

npx vitest run
  → 19 files / 158 tests passed (~48s)

npx playwright test
  → 12 tests passed (9 journeys + 3 axe accessibility scans)

npm run test:perf
  → 5 tests passed

npm run test:soak
  → 2 tests passed (50,000 executions)

npm audit
  → 0 vulnerabilities

npm run build
  → passed (web + server bundle)

live process kill (41 workflows / 1,090 observed executions)
  → run failed INTERRUPTED; lease requeued; retry success; 0 duplicates

clean clone of the committed tree (fresh npm ci, no .env/data)
  → npm ci: 0 vulnerabilities
  → npm run ci: 158 tests passed; build passed
  → npx playwright test: 12 passed
  → npm run test:perf: 5 passed
  → npm run test:soak: 2 passed
```

Performance (200 workflows / 20,000 executions, single process, local SQLite):

```
execution list:       15 ms
environment health:   12 ms
workflow health:      10 ms
30-day report:       284 ms
filtered errors:       2 ms
```

Soak (50 workflows / 50,000 executions):

```
execution list:       53 ms
environment health:   55 ms
30-day report:       389 ms
RSS:               132–137 MB
SQLite size:          37 MB
retention:         5,000 rows archived/deleted
duplicate provider execution IDs: 0
```

These are local single-node measurements, not capacity guarantees.

### Coverage highlights

- 32 egress tests including URL-normalized IPv4-mapped/NAT64/6to4/Teredo.
- Token expiry, rotation, re-auth, max expiry, legacy migration, admin revocation,
  password-change revocation and secret-leakage checks.
- Webhook signature tampering, wrong/unknown key, stale/future timestamp, nonce
  replay, malformed headers and key rotation.
- Audit HMAC, key rotation, missing key, tamper/deletion, anchored tail rollback
  and local external-sink delivery/retry.
- Action ambiguity, approval separation, idempotency, policy disablement and
  archived-environment denial.
- Live process kill during a real sync: `INTERRUPTED` recovery, lease requeue,
  successful retry and zero duplicate executions.
- Independent external-anchor receiver: signature acceptance, bad-signature
  rejection and retry.
- Browser journeys and axe WCAG A/AA scans.

## 6. Deployment and recovery

### Local TLS reverse proxy

Verified with the production bundle behind a local HTTPS proxy:

- `/api/health` 200; static console 200.
- setup with token 201, without token 403.
- session cookie `HttpOnly; Secure; SameSite=Strict`.
- HSTS and CSP present; `/api/*` `Cache-Control: no-store`.
- authenticated session works over the proxy.

This is **not** a public hosted deployment.

### Recovery

- Backup/restore CLI drill completed; encrypted n8n connection tested healthy
  after restore; audit verification passed.
- Expired job leases requeue/dead-letter via worker startup and maintenance.
- Interrupted sync/action/notification recovery and ambiguous-action handling are
  covered by integration tests.
- Invalid/missing production secrets fail startup; setup token is enforced.

A real process kill during a live 41-workflow sync was performed: the run was
marked `INTERRUPTED` on restart, the expired lease was requeued, the retry
succeeded, and no duplicate executions were created. The drill also exposed and
fixed two recovery gaps (startup only closed runs older than 15 minutes; adapter
setup failure left a run `running`). Evidence:
[docs/testing/PROCESS_KILL_VALIDATION.md](docs/testing/PROCESS_KILL_VALIDATION.md).
A process kill during the 50k soak was not performed.

## 7. n8n compatibility

| Version | Installation | Status |
| --- | --- | --- |
| 2.17.3 | Windows npm, isolated data folder | **Live tested** |
| 1.70.0 | attempted isolated npm install | **NOT VERIFIED** — install failed under memory pressure; package declares Node ≤22 while the environment runs Node 24 |
| Later 2.x | unavailable | **NOT VERIFIED** |
| n8n Cloud | no authorized environment | **NOT VERIFIED** |
| Queue mode | unavailable | **NOT VERIFIED** |

The full feature matrix is
[docs/testing/N8N_COMPATIBILITY_MATRIX.md](docs/testing/N8N_COMPATIBILITY_MATRIX.md).
The release statement is “live-certified against n8n 2.17.3,” not “all n8n
versions.”

## 8. OCX engineering evaluation

Summary: OCX handled code, migrations, tests, browser automation, real n8n,
fault injection, TLS validation, accessibility scans, soak testing and docs in
one session. The main friction was memory pressure on an 8 GB host, process-tree
cleanup, PowerShell quoting and secret-redaction display. The live provider
again exposed behavior that fixtures did not model (replay resume semantics).
Full evaluation: [docs/OCX_ENGINEERING_EVALUATION.md](docs/OCX_ENGINEERING_EVALUATION.md).

## 9. Public release readiness

| Item | Status |
| --- | --- |
| Apache-2.0 license | Included |
| README / installation / configuration / API docs | Updated |
| Security / deployment / backup / testing docs | Updated |
| Token lifecycle and webhook replay protections | Implemented and tested |
| Keyed audit + anchor adapter | Implemented; independent HTTP receiver verified; certified WORM NOT VERIFIED |
| Real Slack delivery | NOT VERIFIED |
| n8n 2.17.3 live integration | VERIFIED |
| Hosted CI / hosted TLS deployment | NOT VERIFIED (local equivalent passed) |
| Docker image | Not provided; not required |
| Formal security/accessibility certification | Not performed |

## 10. Acceptance criteria

Status vocabulary: **VERIFIED**, **PARTIALLY VERIFIED**, **NOT VERIFIED**,
**NOT IMPLEMENTED**.

| Criterion | Status | Evidence |
| --- | --- | --- |
| API tokens have mandatory expiry and secure rotation | **VERIFIED** | 158-test suite; migration; expiry/rotation/re-auth tests |
| Legacy non-expiring tokens have a migration path | **VERIFIED** | migration test; 90-day transition expiry + legacy flag |
| Sensitive token operations require re-authentication | **VERIFIED** | current password required for create/rotate |
| Generic webhooks include freshness/replay protection | **VERIFIED** | versioned signature + nonce/timestamp tests |
| Webhook receiver example is reproducible | **VERIFIED** | `examples/webhook-receiver.mjs` |
| Audit integrity uses a key outside the database | **VERIFIED** | HMAC key ring configured outside SQLite |
| External anchoring validated | **PARTIALLY VERIFIED** | Independent HTTP receiver delivered/rejected/retried and chain verified; certified WORM storage NOT VERIFIED |
| Real Slack delivery | **NOT VERIFIED** | no authorized workspace/credential |
| n8n 2.17.3 live behavior remains verified | **VERIFIED** | connection, sync, pagination, retry, activation, ambiguity |
| Replay tested against live provider | **VERIFIED** | v1→v2 replay drill; retry comparison |
| Compatibility claims match tested versions | **VERIFIED** | matrix limits support to 2.17.3 |
| Lockout/rate-limit behavior tested | **PARTIALLY VERIFIED** | progressive delay, admin unlock, normalization, memory tests; no multi-process |
| Sensitive execution-data policy enforced/documented | **PARTIALLY VERIFIED** | policy-redacted default, opt-in reveal audited, retention docs; pattern redaction not a guarantee |
| Reverse proxy/TLS validated | **PARTIALLY VERIFIED** | local HTTPS proxy; no public host |
| Worker/operation recovery verified | **PARTIALLY VERIFIED** | live process kill during a 41-workflow sync: INTERRUPTED recovery, lease requeue, successful retry, 0 duplicates; 50k kill not performed |
| Accessibility findings recorded honestly | **PARTIALLY VERIFIED** | axe scans pass on three screens; no full WCAG audit |
| CI reproducible locally; remote status accurate | **PARTIALLY VERIFIED** | local pipeline passes; GitHub Actions not run remotely |
| No secrets/customer data exposed | **VERIFIED** | working tree reviewed; live harness reads env/outside repo |

## 11. Residual risks and next milestones

1. Configure and verify a certified WORM external anchor sink (object lock or
   immutable blob); then test overwrite/delete/retention-shortening and rollback
   against it, not just the independent HTTP receiver.
2. Run real Slack delivery in a dedicated workspace; verify revocation and 429
   behavior.
3. Run hosted CI and a hosted TLS deployment.
4. Expand the n8n matrix on a supported Node runtime for 1.x and a second 2.x
   version.
5. Consider token-expiry notifications and scheduled rotation.
6. Consider a shared/edge rate limiter only if multi-process deployment is
   actually required.
7. Do not add MFA/SSO/SCIM/Postgres/multi-node without a measured customer
   requirement.

## Appendix: evidence index

- [Final hardening audit](docs/FINAL_HARDENING_AUDIT.md)
- [n8n compatibility matrix](docs/testing/N8N_COMPATIBILITY_MATRIX.md)
- [Replay live validation](docs/testing/REPLAY_LIVE_VALIDATION.md)
- [Audit/anchor validation](docs/testing/AUDIT_ANCHOR_VALIDATION.md)
- [Webhook signature validation](docs/testing/WEBHOOK_SIGNATURE_VALIDATION.md)
- [Reverse proxy deployment](docs/testing/REVERSE_PROXY_DEPLOYMENT.md)
- [Soak tests](docs/testing/SOAK_TESTS.md)
- [Real n8n setup](docs/testing/REAL_N8N_SETUP.md)
- [Real Slack status](docs/testing/REAL_SLACK_VALIDATION.md)
- [Security assessment](docs/SECURITY_ASSESSMENT.md)
- [OCX evaluation](docs/OCX_ENGINEERING_EVALUATION.md)
