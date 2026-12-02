# Changelog

All notable changes are documented here. This project follows semantic versioning.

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
