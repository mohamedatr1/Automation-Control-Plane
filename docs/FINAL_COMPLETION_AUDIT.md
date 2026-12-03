# Final completion audit

**Project:** Automation Control Plane
**Audit date:** 2026-12-03
**Repository:** `D:\automation-control-plane`
**Audited state:** final hardening pass; working tree contains uncommitted hardening changes (no commit or push performed)
**Runtime:** Windows 11, Node.js 24.14.1, npm 11.11.0, SQLite via better-sqlite3 12.x

This audit distinguishes executed evidence from design intent. A passing unit or
fixture test is evidence for the behavior it covers, not proof of a live
provider, production capacity, or a security certification.

> **Final hardening pass (2026-12-03):** API token expiry/rotation/re-auth,
> versioned webhook replay protection, keyed audit HMAC with external anchor
> jobs, bounded progressive login delay, axe accessibility scans, local TLS
> reverse-proxy validation and a 50k soak test were added. See
> [FINAL_HARDENING_AUDIT.md](FINAL_HARDENING_AUDIT.md). Real Slack delivery is
> **NOT VERIFIED** because no authorized credential was available. External
> anchor delivery is verified against an independent HTTP receiver; certified
> WORM storage is **NOT VERIFIED**.

---

## 1. Scope and method

The audit covered:

- repository structure, manifests, migrations, CI workflow and documentation;
- the Fastify API, worker, provider adapter, services, authentication and
  authorization boundaries;
- the React console and browser journeys;
- SQLite schema, constraints, triggers and backup/restore;
- a real n8n **2.17.3** instance, provisioned and exercised through its public
  API;
- failure injection for an ambiguous provider mutation;
- independent reads of the generated build and production boot.

Evidence was produced by:

1. Reading the code and documentation rather than trusting prior claims.
2. Running the full local pipeline (`npm run ci`), the browser suite, the
   performance suite and `npm audit`.
3. Starting a real n8n instance with an isolated data folder and API key.
4. Creating controlled workflows and executions through n8n's public API.
5. Running `scripts/live-n8n/verify.mjs` against the real instance.
6. Running a fault-injection proxy to drop a mutation response after n8n applied
   it, and checking that the action remained `unknown`.
7. Performing a CLI backup → restore drill and re-testing the restored
   encrypted connection.
8. Booting the production bundle with a setup token and checking static assets,
   health and setup-token enforcement.

A controlled n8n fixture server remains in the automated suite. Fixture results
are labeled as such and are not used as live integration evidence.

---

## 2. What changed in this audit pass

The live run found defects that the fixture server did not model. They were
fixed before the final evidence run:

1. **Execution time filters are not supported by n8n 2.17.3.**
   `GET /api/v1/executions` returned `400 Unknown query parameter
   'startedAfter'`. The adapter no longer sends `startedAfter`/`startedBefore`.
   The sync service applies the lookback/watermark window locally, stops paging
   when a page is entirely older than the window, and persists a resume cursor
   when the page cap is reached.
2. **Execution redaction erased error evidence.**
   Requesting `redactExecutionData=true` made n8n 2.17.3 return
   `redactedError: {}` instead of the error message and node. Execution detail
   now first follows the instance's policy (`includeData=true`): if the error
   object survives, it is retained; if policy redacts it, the detail is marked
   unavailable. `N8N_REVEAL_EXECUTION_DATA=true` is an explicit, documented
   opt-in that retries with `redactExecutionData=false` and requires the
   `execution:reveal` scope. A 403 disables further reveal attempts. Payload
   storage remains a separate opt-in (`STORE_EXECUTION_DATA`), pattern-redacted
   and truncated.
3. **Contract tests did not guard those behaviors.**
   The fixture server can now reject time filters the way n8n 2.17.3 does, and a
   provider test asserts that the adapter omits them and requests error detail
   without redaction.

The compatibility behavior is documented in
[docs/testing/REAL_N8N_SETUP.md](testing/REAL_N8N_SETUP.md) and
[docs/n8n-integration.md](n8n-integration.md).

---

## 3. Independent verification results

### 3.1 Build and automated tests

| Check | Command | Result |
| --- | --- | --- |
| TypeScript (server/web/e2e) | `npm run typecheck` | **passed** |
| Unit/integration/API/provider | `npx vitest run` | **158 tests passed** across 19 files |
| Browser E2E | `npx playwright test` | **12 tests passed** (9 journeys + 3 axe scans), Chromium, isolated `:4200` |
| Performance suite | `npx vitest run --config vitest.perf.config.ts` | **5 tests passed** |
| Production build | `npm run build` | **passed** |
| Dependency audit | `npm audit` | **0 vulnerabilities** |
| Production boot | `node dist/server/index.js` with `NODE_ENV=production` | **passed**; health 200, static console 200, setup without valid token 403, with token 201 |

Performance observations on 200 workflows / 20,000 executions (single process,
local SQLite):

```
execution list (50 of 20k):       15 ms
environment health (200 wfs):     12 ms
workflow health batch (100):      10 ms
30-day report (20k executions):  284 ms
filtered error query:             2 ms
```

These numbers are local measurements, not a capacity guarantee.

### 3.2 Live n8n integration

Target: n8n **2.17.3**, Windows, SQLite, public API on
`http://127.0.0.1:5678`, isolated `N8N_USER_FOLDER`.

Recorded live checks:

- API key authentication and independent workflow/execution listing: **passed**.
- Workflow cursor pagination with `limit=1`: **two distinct pages returned**.
- Connection test: **healthy**, workflow and execution access both true,
  latency ~146 ms.
- Full synchronization: **success**, 2 workflows and 11 executions seen.
- Error evidence: deliberate Code-node failure produced
  `errorNode: "Fail deliberately"` and
  `errorMessage: "deliberate error [line 1]"`.
- Retry: action accepted, n8n created a new execution (`12`); the retry action
  later reconciled to `failed` with `Retried execution ended in error` because
  the test workflow deliberately fails. The execution was created; business
  success was not fabricated.
- Deactivation: required approval; completed with provider read-back
  (`active: false`); mechanism recorded as `deactivate`.
- Activation: required approval; completed with provider read-back
  (`active: true`); mechanism recorded as `activate`.
- Success webhook still returned `200` after the activation cycle.
- Forced pagination run (`SYNC_PAGE_LIMIT=1`): 2 workflow pages, 8 execution
  pages, 8 executions inserted, 6 error details fetched, no duplicates.

### 3.3 Ambiguous mutation (fault injection)

A local proxy forwarded n8n traffic and, for `POST /executions/{id}/retry`,
forwarded the mutation and then destroyed the response. n8n created execution
`11`; the control plane recorded the action as **`unknown`** with an ambiguous
outcome message. It did not record success or a definitive failure.

This is the intended safety property: a lost response cannot be converted into
a success claim.

### 3.4 Backup and restore

- `npm run backup` produced an integrity-checked backup with manifest:
  2 users, 2 workflows, 13 executions, 23 audit entries.
- `npm run restore -- <backup>` verified the source, backed up the current
  database, replaced it, and reported the same row counts.
- After restore, the encrypted n8n connection still tested **healthy**
  (the same encryption key was configured).
- Audit chain after restore: **24 entries, 0 gaps, no broken link**.

### 3.5 Security and authorization tests

The automated suites cover session/CSRF, role and team boundaries, cross-team
404s, read-only token rejection, account lockout, audit tamper/deletion
detection, SSRF address policies (including IPv4-mapped IPv6), credential
tamper detection, provider
auth/rate-limit behavior, and notification signature/retry classification.
Details and residual risk are in [docs/SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md).

An independent security review was run against the working tree. Its findings
are summarized in section 4. No third-party penetration test was performed.

---

## 4. Findings and disposition

### Fixed in this pass

| Severity | Finding | Fix / evidence |
| --- | --- | --- |
| High (integration) | n8n 2.17.3 rejects execution time filters; sync failed completely | Adapter sends supported parameters only; sync windows locally and resumes capped runs. Live re-run passes. |
| High (evidence integrity) | n8n redaction removed the error object, leaving failures unexplained | Detail follows the instance policy first; explicit reveal is opt-in and 403-aware. Default storage still excludes payloads. Live error evidence passes. |
| High (correctness) | Early paging stop assumed `startedAt` ordering; n8n orders by id, which could silently skip executions | Time-filter support is probed; when unsupported, pages are traversed without an ordering assumption. Added an out-of-order test. |
| Medium (state machine) | Explicit full sync could resume an old cursor; watermark advanced while a resume cursor protected the gap | Full sync ignores/clears resume; watermark advances only on a completed traversal. |
| Medium (loop safety) | A repeated cursor could persist forever and block reconciliation | Cursor set is seeded with the resume cursor; repeated cursors drop resume state and report partial. |

### Independent review findings

The independent security review found one high-impact issue that invalidated the
previous SSRF claim and several reliability gaps. They were fixed and covered by
tests:

- IPv4-mapped IPv6 literals bypassed private-address detection. IPv6 checks now
  use `net.BlockList`, including mapped/NAT64/6to4/Teredo/ULA/link-local ranges.
- Archived environments remained actionable by direct ID. Archive is now an
  authorization boundary; sync, actions and alerts honor it.
- Expired job leases were not recovered by the worker. Startup and maintenance
  now call `recoverExpiredJobs()`.
- A late action result could overwrite `unknown`; final writes now require
  `status = 'executing'`, and disabled policies are rechecked at execution time.
- The activation fallback could send a partial `PUT` body. It was removed.
- CSV formula injection, missing `no-store`, login enumeration, token revocation
  on password change, malformed timestamps and unbounded sync-run history were
  addressed.

Accepted risks are documented in [SECURITY_ASSESSMENT.md](SECURITY_ASSESSMENT.md):
certified WORM anchoring, shared rate limiting, token-expiry notifications and
pattern-based error redaction. No third-party penetration test was performed.

### Accepted limitations

- No formal WCAG/accessibility certification or screen-reader audit.
- No real Slack workspace delivery test; Slack-compatible delivery is verified
  against a local receiver.
- Real external audit anchoring is not verified; the adapter is tested against a
  local sink.
- No hosted GitHub Actions run; local `npm run ci` is the evidence.
- No n8n 1.x or alternate-edition live test; only 2.17.3 is certified.
- No soak/load test beyond 50,000 executions.
- SQLite is single-writer; multi-process operation is not a supported topology.
- No MFA/SSO/SCIM or email password reset.
- Execution payload redaction is pattern-based, not a guarantee.

---

## 5. Acceptance matrix

Status vocabulary: **VERIFIED**, **PARTIALLY VERIFIED**, **NOT VERIFIED**,
**NOT IMPLEMENTED**.

| Criterion | Status | Evidence |
| --- | --- | --- |
| Repository and architecture independently audited | **VERIFIED** | Code, schema, tests, docs, build and live run reviewed in this pass. |
| Install, configure and first-run setup | **VERIFIED** | Fresh database migration, setup 201, production setup token 403/201, browser E2E. |
| Real n8n can be connected | **VERIFIED** | n8n 2.17.3 public API key; connection test healthy with workflow and execution access. |
| Workflows synchronize, including pagination | **VERIFIED** | Live sync; forced `limit=1` run traversed 2 workflow pages. |
| Executions synchronize, including pagination and error detail | **VERIFIED** | Live sync; 8 execution pages in forced run; 6 error details enriched; deliberate error message retained. |
| Retry creates a real provider execution | **VERIFIED** | Live retry created n8n execution `12`; action reconciled honestly. |
| Replay with latest workflow | **PARTIALLY VERIFIED** | Same endpoint with `loadWorkflow:true`; unit/integration coverage exists, but no separate live replay was performed. |
| Activation and deactivation with approval and read-back | **VERIFIED** | Live approval + provider read-back for both directions. |
| Ambiguous provider outcomes are never reported as success | **VERIFIED** | Fault-injected live mutation applied by n8n, response lost, action `unknown`; integration test also covers timeout. |
| Action authorization, separation of duties, idempotency and audit | **VERIFIED** | API/integration tests and live two-user approval flow. |
| Alert evaluation, dedupe/cooldown and notification delivery | **PARTIALLY VERIFIED** | Automated local webhook receiver tests; real Slack workspace not used. |
| Backup and restore, including encrypted credentials | **VERIFIED** | CLI backup → restore drill and post-restore healthy connection. |
| Audit chain integrity | **VERIFIED** | CLI and API verification; tamper tests; 24 entries after restore with no gaps. |
| API token lifecycle (expiry, rotation, re-auth, legacy) | **VERIFIED** | 19 files / 158 tests; migration backfill test; rotation/expiry/re-auth/admin revoke API tests. |
| Generic webhook replay protection | **VERIFIED** | Versioned timestamp+nonce+body signature tests; signed retry keeps event ID and changes nonce. |
| Keyed audit integrity and anchoring | **PARTIALLY VERIFIED** | HMAC/key rotation/tail-rollback tests and local anchor sink; real external sink NOT VERIFIED. |
| Security controls and boundary tests | **PARTIALLY VERIFIED** | Automated security tests and independent code review; no third-party penetration test. |
| Production deployment | **PARTIALLY VERIFIED** | Production bundle, static console, setup token, Secure cookie/HSTS/CSP/no-store via local HTTPS proxy; hosted deployment not executed. |
| Performance at 20k executions | **VERIFIED** | 5/5 performance tests; local measurements above. |
| Soak at 50k executions | **VERIFIED (single-node)** | `npm run test:soak`; 137 MB RSS, 37 MB DB, retention and job burst. |
| Accessibility (WCAG 2.2 AA) | **PARTIALLY VERIFIED** | axe WCAG A/AA scans pass on login, overview, settings/dialog; no formal comprehensive audit. |
| n8n version compatibility matrix | **NOT VERIFIED** | Only 2.17.3 live-certified; 1.x and other 2.x releases untested. |
| Hosted GitHub Actions CI | **NOT VERIFIED** | Workflow exists; local equivalent passes; no remote run. |
| Docker image | **NOT IMPLEMENTED** | Node + static assets deployment is documented; Docker is not required. |
| Multi-process / horizontal scaling | **NOT IMPLEMENTED** | Single-writer SQLite and in-process rate limits. |
| MFA/SSO/SCIM/email reset | **NOT IMPLEMENTED** | Not part of v1. |

---

## 6. Production readiness verdict

The product is **ready for a controlled self-hosted release** with the
limitations above disclosed. It is **not certified** as a high-availability,
multi-tenant, enterprise-identity or formally audited security product.

Release blockers that remain outside code:

1. Run the CI workflow on the hosting provider (GitHub Actions or equivalent).
2. Perform a hosted deployment smoke test with TLS, a reverse proxy and a real
   secret manager.
3. Decide whether a real Slack workspace test is required for the release
   claim; until then, describe notification delivery as local-receiver-verified.
4. Publish the n8n compatibility statement for 2.17.3 explicitly, not "all n8n
   versions".

Do not publish an "all n8n versions supported", "enterprise-ready" or
"penetration-tested" claim based on this evidence.

---

## 7. Evidence index

| Evidence | Location |
| --- | --- |
| Live setup procedure | `docs/testing/REAL_N8N_SETUP.md` |
| Live verification script | `scripts/live-n8n/verify.mjs` |
| Controlled workflow provisioning | `scripts/live-n8n/provision.mjs` |
| Ambiguity proxy and check | `scripts/live-n8n/ambiguous-proxy.mjs`, `scripts/live-n8n/ambiguous.mjs` |
| Provider contract tests | `tests/provider/n8n.test.ts` |
| Sync/backfill tests | `tests/integration/sync-backfill.test.ts` |
| Action ambiguity test | `tests/integration/actions.test.ts` |
| Security assessment | `docs/SECURITY_ASSESSMENT.md` |
| OCX evaluation | `docs/OCX_ENGINEERING_EVALUATION.md` |
| Release report | `FINAL_REPORT.md` |
