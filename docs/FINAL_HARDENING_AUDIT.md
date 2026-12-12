# Final hardening audit

**Date:** 2026-12-12
**Baseline commit:** `49961a5` (branch `main`; working tree clean at audit start)
**Final state:** hardening changes committed (`4cfd26c`, docs `a219a4b` plus release-note updates) and pushed to `https://github.com/mohamedatr1/Automation-Control-Plane`.
**Runtime:** Windows 11, Node.js 24.14.1, npm 11.11.0, SQLite 12.x
**Live provider:** n8n 2.17.3 (separate data folder, localhost)
**External services:** no Slack workspace credential; independent HTTP anchor receiver verified; certified WORM sink not available.

This document is the Phase One audit for the final hardening pass. It records
the baseline, the gaps found, their prioritization, and the disposition after
implementation. It does not treat a fixture test as live evidence.

---

## 1. Baseline reproduction

| Check | Command | Baseline result |
| --- | --- | --- |
| TypeScript | `npm run typecheck` | passed |
| Vitest | `npx vitest run` | 15 files / 134 tests passed |
| Build | `npm run build` | passed |
| Browser E2E | `npx playwright test` | 9 tests passed (before accessibility suite) |
| Performance | `npx vitest run --config vitest.perf.config.ts` | 5 tests passed |
| Production boot | `node dist/server/index.js` | passed previously; repeated after hardening |
| Live n8n | `scripts/live-n8n/verify.mjs` | passed against 2.17.3 |
| npm audit | `npm audit` | 0 vulnerabilities |

The repository at baseline already contained the live n8n harness, live
evidence, backup/restore drill and the previous security fixes.

## 2. Remaining issues at baseline

Priority = security severity first, then operational risk, data integrity, and
release impact. Cost is an estimate, not a promise.

| # | Issue | Security | Operations | Data integrity | Release | Cost | Disposition |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | API tokens never expire; no rotation; no re-auth | High | Medium | Low | Blocks release | Medium | Fixed |
| 2 | Legacy non-expiring tokens need a transition | Medium | Medium | Low | Blocks release | Low | Fixed |
| 3 | Generic webhook signature has no timestamp/nonce | High | Medium | Medium | Blocks release | Medium | Fixed |
| 4 | Audit chain is unkeyed SHA-256; DB writer can recompute | High | Medium | High | Blocks release | High | Fixed (keyed) + anchor adapter |
| 5 | No external audit anchor | Medium | Medium | High | Conditional | High | Adapter + independent receiver verified; certified WORM NOT VERIFIED |
| 6 | No real Slack workspace delivery | Low | Medium | Low | Conditional | External dependency | NOT VERIFIED |
| 7 | Replay semantics never live-tested | Medium | Medium | High | Blocks claim | Medium | Fixed live |
| 8 | Only n8n 2.17.3 live-certified | Medium | Medium | Low | Conditional | High | Matrix documented; 1.x install failed |
| 9 | Hard account lockout is an unauthenticated DoS | Medium | High | Low | Blocks release | Medium | Fixed with bounded progressive delay + admin unlock |
| 10 | In-process rate limiter can grow under key spray | Low | Medium | Low | Should fix | Low | Fixed (bounded eviction) |
| 11 | Execution reveal opt-in needs audit/retention clarity | Medium | Medium | Medium | Should fix | Low | Documented + policy retained |
| 12 | Private-network trust needs explicit operating guidance | Medium | Medium | Medium | Should fix | Low | Documented; destination audit retained |
| 13 | Reverse proxy/TLS untested | Medium | High | Medium | Conditional | Medium | Local TLS drill verified; hosted NOT VERIFIED |
| 14 | No formal accessibility evidence | Low | Medium | Low | Conditional | Medium | axe WCAG A/AA scans added and passing |
| 15 | No soak evidence beyond 20k | Low | Medium | Medium | Should fix | Medium | 50k soak passed |
| 16 | Hosted CI not executed | Low | Medium | Low | Conditional | External | Local pipeline only |
| 17 | Workflow update/replay semantics unclear | Medium | Medium | High | Blocks claim | Medium | Live drill documented |

## 3. Changes implemented

### Token lifecycle

- Migration `002_token_lifecycle.sql` adds mandatory expiry, legacy flag,
  rotation lineage and scope metadata.
- New tokens require a current-password re-authentication and an expiry between
  1 day and the configured maximum.
- Rotation revokes the old token atomically and returns the new secret once.
- Expiry is enforced on every bearer request; last-used is visible; admins can
  list/revoke all tokens.
- Existing non-expiring tokens are backfilled with a 90-day transition expiry
  measured from the upgrade and marked `legacy` for operator review.
- Password change/reset revokes active API tokens.

### Webhook replay protection

- Versioned canonical signature over timestamp, nonce, method, path, event ID
  and SHA-256 of the exact body.
- HMAC-SHA256, key identifier, constant-time comparison, freshness window.
- A reproducible receiver example verifies signature, timestamp, nonce, event
  duplication and key rotation.
- Notification retries keep the event ID and generate a new nonce per attempt.

### Audit integrity

- New audit rows use HMAC-SHA256 with a key ring outside SQLite. A dedicated
  key is preferred; otherwise a domain-separated key is derived from the
  configured encryption key ring.
- Existing SHA-256 entries remain verifiable; new entries record
  `hash_version` and `key_id`.
- Rotation is supported by retaining old keys for verification.
- Anchored head verification detects tail truncation/rollback.
- Durable `audit.anchor` jobs deliver a signed head to an external sink and
  persist pending/anchored/failed state with retry and external reference.
- A local receiver test proves the adapter. **No real external sink was
  available; external anchoring is NOT VERIFIED.**

### Lockout and rate limiting

- Hard 15-minute lockout replaced with bounded progressive delay (maximum 60s
  by default), capped failure counters, generic authentication failures and
  identifier normalization.
- Admin unlock endpoint with audit event.
- Rate limiter evicts oldest live entries at capacity; transient buckets expire.
- `TRUST_PROXY_HOPS` supports explicit proxy-hop trust.

### Replay and compatibility

- Live replay drill updated a workflow from v1 to v2, replayed the failed v1
  execution, and verified the resumed node ran the current v2 definition while
  upstream data stayed from v1.
- A direct retry with `loadWorkflow:false` re-ran the old v1 definition and
  failed. Retry and replay are now documented as different semantics.
- n8n 2.17.3 remains live-certified. n8n 1.70.0 installation was attempted but
  failed under memory pressure on Node 24 (engine requires Node ≤22); it is
  **NOT VERIFIED**. Support is explicitly limited to n8n 2.17.3; 1.x, later 2.x,
  n8n Cloud and queue mode are not certified.

### Accessibility

- Added `@axe-core/playwright` scans for login, overview and settings/dialog.
- Fixed faint-text and danger-pill contrast to meet WCAG AA thresholds.
- Keyboard/focus journeys remain covered by the existing E2E suite. No formal
  full WCAG audit is claimed.

### Deployment, recovery and soak

- Local HTTPS reverse proxy with a generated self-signed certificate verified
  Secure cookies, HSTS, CSP, `no-store`, setup token and authenticated session.
- 50,000-execution soak test with mixed statuses, job burst, retention and
  duplicate checks passed.
- Live process kill during a 41-workflow sync: startup marked the run
  `INTERRUPTED`, requeued the expired lease, the retry succeeded, and no
  duplicate executions were created. The drill exposed and fixed two recovery
  gaps (15-minute startup cutoff; adapter setup failure leaving a run `running`).
- Hosted deployment remains NOT VERIFIED.

## 4. Residual risks

1. Real Slack workspace delivery is not verified (no authorized credential).
2. External anchor delivery is verified against an independent HTTP receiver;
   certified WORM storage is not verified (no object-lock/immutable-blob
   credential).
3. A privileged host attacker who controls both the database and the audit key
   can still rewrite history; certified external WORM anchoring is the
   mitigation and must be configured.
4. API tokens must be rotated by operators; there is no automatic notification
   of upcoming expiry.
5. Progressive delay is still an availability trade-off; it is bounded and
   admin-recoverable, not eliminated.
6. Execution error text remains pattern-sanitized, not classified/guaranteed.
7. n8n 1.x/Cloud/queue mode are unverified.
8. No third-party penetration test or formal WCAG 2.2 AA certification.
9. SQLite remains single-writer and the deployment remains single-node.

## 5. Verdict

The release blockers that can be resolved in this environment were resolved.
External integrations that require credentials or a second host are explicitly
marked NOT VERIFIED. The product is ready for a **controlled self-hosted
release evaluation**, not for an “enterprise-certified” or “all n8n versions”
claim.

## 6. Final verification results

| Check | Result |
| --- | --- |
| TypeScript | passed |
| Vitest | 19 files / **158 tests** passed |
| Playwright | **12 tests** passed (9 journeys + 3 axe scans) |
| Clean clone (committed tree) | fresh npm ci 0 vulnerabilities; 158 tests, build, 12 E2E, 5 perf, 2 soak passed |
| Soak | **2 tests** passed; 50k executions, ~125-137 MB RSS, 37 MB DB |
| Process kill | **passed**; 41 workflows / 1,090 observed; INTERRUPTED recovery, lease requeue, retry success, 0 duplicates |
| Performance | 5 tests passed |
| `npm audit` | 0 vulnerabilities |
| Production build | passed |
| Local HTTPS proxy | health/static 200, setup 201, Secure cookie/HSTS/CSP/no-store |
| Live n8n 2.17.3 | connection/sync/pagination/retry/activation/ambiguity/replay verified |
| Keyed audit verification | 114 live entries, keyed=true, 0 gaps; no external anchor configured |
| Real Slack | NOT VERIFIED |
| Real external anchor sink | Independent HTTP receiver VERIFIED; certified WORM NOT VERIFIED |
| Hosted CI/TLS deployment | NOT VERIFIED (local equivalent passed) |
| n8n 1.70.0 | NOT VERIFIED (install failed under memory pressure; Node engine mismatch) |
