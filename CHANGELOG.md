# Changelog

All notable changes are documented here. This project follows semantic versioning.

## [Unreleased] - 2026-12-03

### Added

- API token lifecycle: mandatory expiry, current-password re-authentication, rotation, legacy migration (90-day transition), last-used/expiry visibility, admin inspection/revocation.
- Versioned generic-webhook signature with timestamp, nonce, event ID, key ID, constant-time verification and a reproducible receiver example.
- Keyed HMAC audit integrity with key rotation, anchored-head tail-rollback checks, durable external-anchor jobs and independent-receiver validation (certified WORM not verified).
- Bounded progressive login delay with administrative unlock and configurable IP/account limits.
- axe WCAG A/AA browser scans for login, overview, settings and token dialog.
- Local HTTPS reverse-proxy drill, 50,000-execution soak suite, live n8n replay drill and live process-kill recovery drill.
- Documentation: final hardening audit, compatibility matrix, replay/signature/audit-anchor/Slack/TLS/soak/process-kill validation.



### Fixed

- n8n 2.17.3 rejects `startedAfter`/`startedBefore` on execution listing; the adapter probes support and otherwise filters locally without assuming timestamp ordering.
- Redacted n8n error objects are no longer turned into a fabricated generic error or silently retried forever.
- Replay evidence: resumed nodes use the current workflow definition while upstream data is preserved; retry with `loadWorkflow:false` uses the old snapshot.
- Action DTO/result now retains the provider's new execution ID after reconciliation.
- Explicit full sync no longer resumes a stale cursor; the watermark advances only after a completed traversal.
- Archived environments are no longer actionable by direct ID; sync/actions/alerts honor archive state.
- Worker startup and maintenance recover expired job leases; late action results cannot overwrite `unknown`.
- Startup now closes any `running` sync immediately (single-process lock) instead of waiting for the 15-minute maintenance cutoff; periodic maintenance keeps the cutoff so it cannot close an in-flight sync.
- Adapter/credential setup failures now finalize the sync run as `failed` instead of leaving it `running`.
- `TRUST_PROXY_HOPS` now uses a peer-validated trust function: the immediate peer must be loopback or listed in `TRUST_PROXY_ADDRESSES`. The previous string form failed closed and ignored the hop setting.
- A live process kill during a 41-workflow sync was recovered on restart: run marked `INTERRUPTED`, expired lease requeued, retry succeeded, zero duplicate executions.
- Removed the activation fallback that sent a partial `PUT /workflows/{id}` body.
- IPv4-mapped/NAT64/6to4/Teredo IPv6 literals are blocked by the SSRF policy; tests use URL-normalized forms.
- CSV formula injection is neutralized; `/api/*` responses use `Cache-Control: no-store`.
- Password change/reset revokes API tokens; login failures are generic; rate-limiter memory is bounded.
- Provider timestamps are validated; sync-run retention is scheduled; update-connection repeats DNS/private-address validation.
- Execution reveal use is audited; redacted error placeholders are treated as unavailable.
- Development startup no longer shows a permanent 500 while Fastify migrates: Vite waits for `/api/health`, and the console retries transient boot 5xx/network errors with backoff.
- DNS-named provider hosts (for example `http://localhost:5678`) no longer fail with `ERR_INVALID_IP_ADDRESS` / “fetch failed”. The guarded lookup now honors Node’s `all: true` callback contract; this was why a running n8n on `localhost` appeared unreachable.
- Documented the correct `N8N_USER_FOLDER` parent semantics and a bounded `NODE_OPTIONS="--max-old-space-size=384 --max-semi-space-size=2"` profile for n8n on 8 GB Windows hosts.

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
