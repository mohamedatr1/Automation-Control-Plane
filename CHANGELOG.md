# Changelog

All notable changes are documented here. This project follows semantic versioning.

## [Unreleased] - 2026-12-03

### Added

- Real n8n 2.17.3 live verification harness (`scripts/live-n8n/`) covering connection, pagination, error evidence, retry, approval-gated activation/deactivation and ambiguous mutations.
- `N8N_REVEAL_EXECUTION_DATA` opt-in for instances that policy-redact execution detail; reveal is 403-aware and never enabled by default.
- Tests for unsupported execution time filters, out-of-order timestamps, resume clearing, cursor loops, IPv4-mapped IPv6 SSRF and archived-environment denial.

### Fixed

- n8n 2.17.3 rejects `startedAfter`/`startedBefore` on execution listing; the adapter probes support and otherwise filters locally without assuming timestamp ordering.
- Redacted n8n error objects are no longer turned into a fabricated generic error or silently retried forever.
- Explicit full sync no longer resumes a stale cursor; the watermark advances only after a completed traversal.
- Archived environments are no longer actionable by direct ID; sync/actions/alerts honor archive state.
- Worker startup and maintenance recover expired job leases; late action results cannot overwrite `unknown`.
- Removed the activation fallback that sent a partial `PUT /workflows/{id}` body.
- IPv4-mapped/NAT64/6to4/Teredo IPv6 literals are blocked by the SSRF policy; tests use URL-normalized forms.
- CSV formula injection is neutralized; `/api/*` responses use `Cache-Control: no-store`.
- Password change/reset revokes API tokens; login failures are generic; rate-limiter memory is bounded.
- Provider timestamps are validated; sync-run retention is scheduled.

## [1.0.0] - 2026-12-02

### Added

- n8n public API adapter with runtime capability detection:
  - workflow registry synchronization (cursor pagination, idempotent upsert, observed configuration snapshots);
  - incremental execution synchronization with overlap, terminal-state protection, terminal-conflict recording and page-cap backfill;
  - retry and replay-with-current-workflow actions;
  - publish/unpublish activation with legacy activate and workflow-update fallbacks, confirmed by read-back.
- Multi-environment connection management with per-connection AES-256-GCM credentials.
- Execution explorer, error taxonomy, timelines, related failures and workflow/environment health.
- Incidents with append-only events, ownership, status, linking and resolution.
- Policy-gated action requests with approval separation, idempotency keys, duplicate-retry protection, provider result states and reconciliation.
- Alert rules (consecutive failures, failure rate, stuck execution, sync failure, no recent success), deduped events, cooldowns, Slack-compatible and signed generic webhook delivery with attempt history and bounded retries.
- Teams, environment roles, server-side authorization, API tokens (including read-only), audit hash chain and verification.
- Durable SQLite job queue with leases, heartbeats, bounded backoff, dead-lettering and recovery.
- Retention with optional JSONL archival; backup and restore CLI with integrity checks and manifests.
- React operations console with responsive layout, themes and real loading/empty/error/permission states.
- Unit, integration, API, provider-fixture, performance and Playwright E2E tests.
- Documentation, Apache-2.0 license, CI workflow, issue/PR templates and security policy.

### Security

- CSRF/origin checks, login rate limits and account lockout.
- SSRF egress controls with request-time DNS validation and no redirects.
- Redaction of credentials and sensitive metadata in logs/audit; append-only audit and incident events.
- Upgraded `@fastify/static` to 11.0.0, Vitest to 5.1.2 and esbuild to 0.28.2 to remediate published advisories; `npm audit` reports 0 vulnerabilities at release time.
- Fixed the development proxy path collision that served HTML instead of the frontend module (`/api` → `/api/`).

### UX

- Replaced the initial card-heavy dark theme with a monochrome, typography-led control surface using Geist Sans/Geist Mono, hairline borders and color reserved for operational state.
- Rebuilt the overview around an estate-status band, a compact attention queue, environment health and a full-width failure table.
- Added dark and light themes and the screenshot `docs/overview.png`.
- Fixed modal focus being stolen on every keystroke; initial focus now targets the first form control.
- Added Environments to primary navigation and verified the complete create-environment journey.
- Allowed locally bundled data-URI fonts under CSP without permitting remote font origins.

### Known limitations

- Live n8n verification not completed in the build environment; see `FINAL_REPORT.md`.
- SQLite is single-writer; in-process rate limiting; no SSO/MFA; no automated key re-wrap; polling sync only.
