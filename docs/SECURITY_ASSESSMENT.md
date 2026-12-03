# Security assessment

**Assessment date:** 2026-12-03
**Target:** Automation Control Plane, working tree after the live-compatibility
and security hardening pass
**Method:** code review, automated security tests, independent review agent,
live n8n fault injection, production-boot checks
**Runtime:** Windows 11, Node.js 24.14.1, single process, local SQLite

This is an engineering assessment, not a third-party penetration test or a
certification. It states what was tested and what remains exposed.

---

## 1. Scope

Reviewed surfaces:

- browser → Fastify API (sessions, CSRF, origin checks, rate limits, headers);
- API → n8n public API and generic webhooks (SSRF, secrets, ambiguity);
- authorization at service boundaries (teams, environments, roles, archive);
- credential/session/token storage and lifecycle;
- durable job queue, action approval/execution, notification delivery;
- audit and incident append-only history;
- database constraints and migration behavior;
- production configuration and error exposure.

The review used the current code, including the live n8n changes. Two
independent review agents examined the adapter/sync changes and the wider
security surface; their findings are dispositioned below.

---

## 2. Findings and disposition

### Fixed

| ID | Severity | Finding | Fix and verification |
| --- | --- | --- | --- |
| S1 | **High** | IPv4-mapped IPv6 literals bypassed the private-address filter. WHATWG URL normalizes `::ffff:127.0.0.1` to `::ffff:7f00:1`, which the old string-prefix check did not detect. This affected both connection validation and the request-time DNS lookup. | IPv6 checks now use `net.BlockList` and block `::/128`, `::1`, `::ffff:0:0/96`, `64:ff9b::/96`, `2001::/32`, `2002::/16`, `fc00::/7`, `fe80::/10` and `ff00::/8`. Tests cover the URL-normalized hex form. |
| S2 | **High** | Execution-detail requests asked n8n for revealed data by default, which could persist unredacted payloads when `STORE_EXECUTION_DATA=true`, and a `403` from a key without `execution:reveal` was not handled. | The default request follows the instance's redaction policy. `N8N_REVEAL_EXECUTION_DATA=true` is an explicit opt-in; a `403` disables further reveal attempts and the detail is marked unavailable instead of being retried for every execution. Empty/redacted error placeholders no longer become a fabricated generic error. |
| S3 | **Medium** | Archived environments remained actionable by direct ID: sync, actions, approvals, metadata and alert evaluation did not consistently honor `archived_at`. | `effectiveEnvRole()` now returns `null` for archived environments, so direct-ID access is 404. Sync and action execution reject archived environments; alert evaluation filters archived environments. An API test covers direct environment and connection access after archive. |
| S4 | **Medium** | Expired job leases were never recovered by the worker. A crash could leave a `running` job blocking sync or alert evaluation indefinitely. | `recoverExpiredJobs()` now runs at worker startup and in the maintenance tick. The existing lease-recovery test covers the function; the worker wiring is exercised by startup logs in the live run. |
| S5 | **Medium** | A late action result could overwrite an `unknown` state written by recovery; policy disablement was not rechecked at execution time. | Final action updates require `status = 'executing'`. Disabled policies are rejected at decision and execution time. Archived environments are rejected before dispatch. |
| S6 | **Medium** | Activation fallback could send a partial `PUT /workflows/{id}` body, potentially replacing a workflow on servers that expect a full definition. | The partial PUT fallback was removed. The adapter uses publish/unpublish, then activate/deactivate, and reports unsupported otherwise. Live n8n 2.17.3 used the activate/deactivate path successfully. |
| S7 | **Low** | CSV exports allowed spreadsheet formula injection through user/provider-controlled strings. | `csvEscape()` prefixes cells starting with `=`, `+`, `-`, `@`, tab or carriage return with an apostrophe. |
| S8 | **Low** | API responses lacked `Cache-Control: no-store`. | `/api/*` responses now set `no-store`. |
| S9 | **Low** | Failed logins for unknown, disabled and locked accounts returned distinguishable messages, and the email limiter used a different normalization than lookup. | Login failures return a generic `Invalid email or password`; the limiter normalizes with `trim().toLowerCase()`. Audit reasons remain detailed server-side. |
| S10 | **Low** | Password change/reset revoked sessions but not API tokens; the duplicate `/api/auth/self/password` route did not revoke other sessions. | Both password paths revoke active API tokens; the duplicate route revokes other sessions. API tokens still have no expiry (see residual). |
| S11 | **Low** | Provider-controlled malformed `startedAt` could poison the sync watermark. | Provider timestamps are validated as parseable dates before normalization; invalid payloads fail as provider-response errors instead of being persisted. |
| S12 | **Low** | `sync_runs` rows were never pruned despite a retention helper existing. | Daily retention now prunes sync runs older than 180 days. |

### Accepted or partially mitigated

| ID | Severity | Risk | Decision |
| --- | --- | --- | --- |
| A1 | **Medium** | The audit hash chain is unkeyed SHA-256. An attacker with database write access can recompute the whole chain; it detects naive edits/deletions, not a capable DB writer. | Accepted for v1, and the documentation no longer claims otherwise. Recommended next step: HMAC with a key outside the DB plus an externally anchored head hash. |
| A2 | **Medium** | Account lockout can be abused to lock a known administrator; the in-process limiter is not shared across processes. | Generic responses and normalized keys reduce enumeration. A bounded, evicting `Map` prevents unbounded growth. Shared/edge rate limiting and admin-unlockable lockouts remain future work. |
| A3 | **Medium** | API tokens have no expiry or rotation policy, and can be minted from a session without re-entering the password. | Tokens are hashed, revocable, optionally read-only, and now revoked on password change/reset. Expiry/rotation is not implemented. |
| A4 | **Low** | Generic webhook HMAC covers only the body; there is no timestamp/nonce, so a captured signed request can be replayed. | Accepted for v1; receivers should restrict network exposure. Recommended: sign `timestamp.body` and reject stale timestamps. |
| A5 | **Low** | Setup has a check-then-insert race between concurrent requests with a valid setup token. | Production requires `SETUP_TOKEN`; a leaked token could create more than one admin. Atomic setup remains a hardening item. |
| A6 | **Low** | `updateConnection` validates URL syntax but does not repeat the explicit DNS pre-check that creation performs. | The request-time guarded lookup still blocks private/reserved addresses, including the fixed IPv6 ranges. Defense-in-depth gap only. |
| A7 | **Low** | `AUDIT_RETENTION_DAYS` is exposed but audit retention is not applied (audit is intentionally preserved). | Documented as a configuration/UI inconsistency; implement external anchoring before deleting audit history. |
| A8 | **Medium** | Error messages from provider payloads are sanitized by pattern, not by a formal data-classification guarantee. | Default policy-redacted detail plus targeted secret patterns. Do not enable reveal or payload storage unless the deployment's data policy permits it. |

---

## 3. Controls that were verified

- **Authentication:** scrypt password hashing, timing-safe verification, generic
  login failures, session tokens stored as hashes, HttpOnly/SameSite cookies,
  per-session CSRF token, origin checks on mutations, login rate limits and
  lockout state.
- **Authorization:** service-layer role checks (viewer/operator/approver/
  manager), team ownership, explicit grants, admin-only system/audit routes,
  read-only token rejection, archived-environment denial.
- **Secrets:** AES-256-GCM envelope encryption with key IDs; credentials never
  returned; audit metadata deep-redacted; credential tamper detection.
- **SSRF:** scheme policy, embedded-credential rejection, private/reserved
  address blocking including IPv4-mapped/NAT64/6to4/Teredo ranges, request-time
  DNS validation through a custom undici lookup, no redirects, timeouts,
  response caps, optional allowlist.
- **Injection/XSS:** prepared SQL statements, escaped LIKE patterns, React text
  rendering, no `dangerouslySetInnerHTML`, Slack escaping, CSP and security
  headers.
- **Action safety:** approval separation, idempotency keys, duplicate-retry
  prevention, no automatic retry of mutations, `accepted`/`unknown`/`failed`
  states, provider read-back before activation completion.
- **Durability:** lease recovery, bounded attempts, dead-letter visibility,
  append-only audit/incident triggers, checksummed migrations, backup/restore
  integrity.

## 4. Test evidence

- `npm run typecheck` — passed.
- `npx vitest run` — **15 files / 134 tests passed**, including:
  - 32 egress/private-address tests, including normalized IPv4-mapped forms;
  - session/CSRF/role/cross-team/archive authorization tests;
  - audit tamper/deletion tests;
  - action ambiguity, approval separation, idempotency and policy tests;
  - credential encryption/rotation and backup/restore tests;
  - notification signature, retry and permanent-failure tests.
- `npm audit` — **0 vulnerabilities** at the time of the run.
- Live n8n fault injection — a retry reached n8n, n8n created the execution,
  and the response was dropped; the action remained `unknown`.
- Live backup/restore — encrypted n8n connection tested healthy after restore;
  audit chain verified with no gaps.

## 5. Residual risk summary

1. No third-party penetration test, formal threat model review, or WCAG audit.
2. Audit integrity is not anchored outside the database; a DB writer can
   rewrite the chain.
3. Account lockout remains a denial-of-service vector; rate limits are
   in-process.
4. API tokens do not expire; token minting does not require password
   re-authentication.
5. Notification HMAC is replayable without a timestamp/nonce.
6. Execution error text is pattern-sanitized, not guaranteed free of sensitive
   data. Keep reveal and payload storage off unless policy permits.
7. `ALLOW_PRIVATE_NETWORK=true` intentionally widens outbound reach to trusted
   internal hosts; connection creation is manager-only and should be treated as
   privileged.
8. SQLite is single-writer; no HA/failover or multi-process rate limiting.
9. No MFA/SSO/SCIM or email password reset.
10. Setup-token race and audit-retention/UI inconsistencies remain.

## 6. Release statement

This build has meaningful security controls and test coverage, but it is **not**
a certified or penetration-tested product. Public material must not claim
"SSRF-proof", "tamper-proof audit", "enterprise identity", or "all n8n versions
supported". The accurate statement is:

> SSRF controls block private/reserved destinations by default, including
> IPv4-mapped IPv6 forms, with a documented opt-in for trusted internal
> networks. The audit chain detects naive edits/deletions but is not keyed or
> externally anchored. n8n 2.17.3 is live-verified; other versions are not.
