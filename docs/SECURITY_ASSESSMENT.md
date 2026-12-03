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
| S10 | **Low** | Password change/reset revoked sessions but not API tokens; the duplicate `/api/auth/self/password` route did not revoke other sessions. | Both password paths revoke active API tokens; the duplicate route revokes other sessions. Tokens also expire (S13). |
| S11 | **Low** | Provider-controlled malformed `startedAt` could poison the sync watermark. | Provider timestamps are validated as parseable dates before normalization; invalid payloads fail as provider-response errors instead of being persisted. |
| S12 | **Low** | `sync_runs` rows were never pruned despite a retention helper existing. | Daily retention now prunes sync runs older than 180 days. |

### Fixed in the final hardening pass

| ID | Severity | Risk | Decision |
| --- | --- | --- | --- |
| S13 | **Medium** | API tokens had no expiry, rotation or re-authentication. | Mandatory expiry, current-password re-authentication for create/rotate, atomic rotation, one-time secret display, last-used/expiry visibility, admin list/revoke, token revocation on password change. Legacy tokens receive a 90-day transition expiry measured from the upgrade and a `legacy` flag. |
| S14 | **Medium** | Generic webhook signatures had no freshness or nonce. | Versioned canonical signature over timestamp, nonce, method, path, event ID and body hash; freshness window, key ID, constant-time verify and receiver example. |
| S15 | **Medium** | Audit chain was unkeyed. | HMAC-SHA256 with a key ring outside SQLite, key IDs, rotation verification, legacy-row support, anchored-head tail rollback detection, durable external anchor jobs. Real external anchoring is still **NOT VERIFIED**. |
| S16 | **Medium** | Hard lockout allowed unauthenticated account denial of service. | Bounded progressive delay, capped counters, generic failures, admin unlock with audit; no permanent lockout. |
| S17 | **Low** | In-process rate limiter could grow without bound under key spray. | Expiry plus oldest-entry eviction at capacity. |
| S18 | **Low** | No automated accessibility evidence. | axe WCAG A/AA scans added for login, overview and settings/dialog; contrast fixes applied. |
| S19 | **Low** | Connection update did not repeat the explicit DNS/private-address pre-check. | Update path now resolves and validates the destination when private-network access is disabled. |

### Accepted or partially mitigated

| ID | Severity | Risk | Decision |
| --- | --- | --- | --- |
| A1 | **Medium** | A privileged host attacker controlling both SQLite and the audit key can rewrite history. External anchoring mitigates only when a certified independent sink is configured. | Independent HTTP receiver verified; certified WORM storage **NOT VERIFIED**. |
| A2 | **Medium** | Progressive delay still creates a temporary availability trade-off; the limiter is not shared across processes. | Bounded and admin-recoverable. Shared/edge limiting remains future work. |
| A3 | **Low** | API tokens do not auto-notify before expiry and have no automatic rotation schedule. | Expiry is mandatory and visible; rotation is operator-driven. |
| A5 | **Low** | Setup has a check-then-insert race between concurrent requests with a valid setup token. | Production requires `SETUP_TOKEN`; a leaked token could create more than one admin. Atomic setup remains a hardening item. |
| A7 | **Low** | `AUDIT_RETENTION_DAYS` is exposed but audit retention is not applied (audit is intentionally preserved). | Documented inconsistency; implement external anchoring before deleting audit history. |
| A8 | **Medium** | Error messages from provider payloads are sanitized by pattern, not by a formal data-classification guarantee. | Default policy-redacted detail plus targeted secret patterns. Do not enable reveal or payload storage unless the deployment's data policy permits it. |

---

## 3. Controls that were verified

- **Authentication:** scrypt password hashing, timing-safe verification, generic
  login failures, session tokens stored as hashes, HttpOnly/SameSite/Secure
  cookies, per-session CSRF token, origin checks on mutations, login rate limits,
  bounded progressive delay and admin unlock.
- **API tokens:** mandatory expiry, current-password re-authentication for
  create/rotate, SHA-256 hashes at rest, one-time secret display, read-only scope,
  rotation lineage, last-used visibility, admin inspection/revocation, revocation
  on password change.
- **Webhook signatures:** versioned HMAC-SHA256 over timestamp, nonce, method,
  path, event ID and body hash; key ID, freshness window, constant-time compare.
- **Audit:** HMAC-SHA256 with a key ring outside SQLite, key IDs/rotation,
  anchored-head rollback checks, durable external-anchor jobs and delivery state.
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
- `npx vitest run` — **19 files / 158 tests passed**, including:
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

1. No third-party penetration test, formal threat model review, or full WCAG audit; axe A/AA scans cover three representative screens.
2. Audit integrity is keyed and tail-rollback checks use anchored heads. External delivery is verified against an independent HTTP receiver, but certified WORM storage was not available. A privileged host attacker controlling the DB and audit key can still rewrite history.
3. Progressive login delay is bounded and admin-recoverable, but it remains an availability trade-off; rate limits are in-process.
4. API tokens have mandatory expiry and re-authentication, but no automatic expiry notification or scheduled rotation.
5. Generic webhook signatures are replay-resistant only when the receiver persists nonces/event IDs for the freshness window. The example receiver does not persist across restarts.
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
> networks. Audit entries are HMAC-keyed and tail-rollback checks use anchored
> heads; external anchoring is implemented and locally tested but a real
> external sink is unverified. API tokens expire and require re-authentication
> to create or rotate. Generic webhooks have timestamp/nonce replay protection
> with receiver-side verification. n8n 2.17.3 is live-verified; other versions
> are not.
