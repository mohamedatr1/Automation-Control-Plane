# Testing strategy and evidence

## Commands

```bash
npm run typecheck        # server, web and e2e TypeScript
npm test                 # 134 unit/integration/API/provider-fixture tests
npm run test:perf        # 20k execution performance suite
npx playwright install chromium
npm run test:e2e         # isolated browser journeys on :4200
npm run build            # Vite console + bundled Node server
npm run ci               # typecheck + tests + build
```

The E2E runner boots `src/server/cli/e2e-server.ts`, which creates a fresh `data/e2e.db`, seeds a clearly marked sample environment, starts the API/worker on :4200 and tears down with Playwright.

## What the suite covers

| Suite | Coverage |
| --- | --- |
| `tests/unit/failure.test.ts` | Deterministic failure taxonomy, priority, canceled and unknown states. |
| `tests/unit/normalize.test.ts` | n8n workflow/execution parsing, activeVersionId semantics, nested error extraction, snapshot diffs, unknown status behavior. |
| `tests/unit/crypto.test.ts` | scrypt hash/verify, password policy, AES-GCM round-trip, tamper detection, key rotation indicators, canonical JSON, audit hashing. |
| `tests/unit/egress.test.ts` | Private/reserved IPv4/IPv6 blocking, URL scheme policy, embedded credentials, allowlist and lookalike domains. |
| `tests/integration/ingest.test.ts` | Idempotent workflow/execution ingestion, version creation, stale workflow snapshots, missing marking, duplicate events, terminal-state protection, terminal conflicts, running→terminal transitions, unknown workflow attribution, error-detail enrichment. |
| `tests/integration/actions.test.ts` | Eligibility, retry accepted→completed reconciliation, duplicate retry blocking, idempotency keys, approval separation, approver decision, viewer denial, ambiguous timeout → unknown, activation read-back, already-inactive deactivation rejection. |
| `tests/integration/alerts.test.ts` | Dedupe, cooldown cycles, auto-resolution, stuck detection, inactive workflow suppression, signed webhook acceptance, 5xx backoff, permanent 4xx failure, event-only routing. |
| `tests/integration/jobs.test.ts` | Dedupe, post-completion reuse, lease claim/recovery, bounded retries/dead-lettering, non-retryable failure, pruning, per-kind concurrency caps. |
| `tests/integration/sync-backfill.test.ts` | Page-cap resume: a capped run must not advance past unfetched history; explicit full sync behavior; no duplicates. |
| `tests/integration/sync-window.test.ts` | Client-side time window when the provider rejects filters; out-of-order `startedAt` with id-ordered pages; full sync clears a resume cursor; cursor loops are not persisted. |
| `tests/integration/retention.test.ts` | Archive-then-delete, audit preservation, dry-run behavior. |
| `tests/integration/audit.test.ts` | Hash-chain verification, SQL update/delete triggers, tamper detection, deletion detection, metadata redaction. |
| `tests/integration/backup.test.ts` | Online backup integrity, committed rows/migrations in copy, restore-to-fresh-file, credential envelope preservation. |
| `tests/api/auth.test.ts` | Session + CSRF, authorization at API boundary, cross-team leakage, read-only token enforcement, account lockout, admin-only system/audit endpoints, audit verification. |
| `tests/provider/n8n.test.ts` | Controlled fixture server: pagination, 401, 429, no retry of mutations, retry response semantics, execution detail, unsupported time filters, reveal opt-in/403 fallback, publish activation, legacy fallback, capability honesty, bounded timeout, connection test. |
| `tests/e2e/control-plane.spec.ts` | Login, overview/sample banner/status band, workflow filters/detail/history, execution evidence/timeline, approval separation as two users, incident note/status, alert rules/events, policy/system settings, environment creation with focus-stability assertion, dark/light theme persistence, tablet layout. |
| `tests/perf/performance.test.ts` | 200 workflows / 20,000 executions: list, environment health, batch health, 30-day report, filtered query. |

## Latest local results

Environment: Windows 11, Node **v24.14.1**, npm 11.11.0, SQLite via better-sqlite3 12.x.

| Check | Command | Result |
| --- | --- | --- |
| TypeScript (server/web/e2e) | `npm run typecheck` | **passed** |
| Vitest | `npx vitest run` | **15 files / 134 tests passed**, ~30s |
| E2E | `npx playwright test` | **9 tests passed**, Chromium, isolated :4200 instance |
| Development mode | `npm run dev` + browser/Playwright | **verified** after proxy fix; `/api.ts` served as JavaScript, `/api/*` proxied; console renders |
| Dependency audit | `npm audit` | **0 vulnerabilities** (production and development) after Vitest 5.1.2 and esbuild override |
| Backup/restore CLI | `npm run backup` then `npm run restore -- <file>` | **passed**; integrity checked, schema migrations verified, row counts printed; encrypted connection tested healthy after restore |
| Production boot | `node dist/server/index.js` with `NODE_ENV=production` | **passed**; health 200, static console 200, setup without valid token 403, with token 201 |
| Live n8n | `scripts/live-n8n/*` | **verified against n8n 2.17.3**; see [REAL_N8N_SETUP.md](testing/REAL_N8N_SETUP.md) |
| Build | `npm run build` | **passed** |
| Performance | `npx vitest run --config vitest.perf.config.ts` | **5/5 passed** |

Performance observations (after fixing a correlated recovery query that took ~12.4s):

```
execution list (50 of 20k):      15 ms
environment health (200 wfs):    12 ms
workflow health batch (100):     10 ms
30-day report (20k executions): 284 ms
filtered error query:             2 ms
```

These are single-process local SQLite measurements, not a production capacity guarantee.

## Real provider vs fixture

- The n8n adapter is implemented from the **official OpenAPI specification** and was then exercised against a real **n8n 2.17.3** instance (public API on localhost, isolated data folder).
- The live run verified workflow/execution pagination, connection testing, error-detail retention, retry creating a new execution, approval-gated deactivate/activate with provider read-back, and a fault-injected ambiguous mutation (`unknown`, never success). The repeatable procedure is in [testing/REAL_N8N_SETUP.md](testing/REAL_N8N_SETUP.md).
- Automated provider tests use a **controlled fixture HTTP server** (`tests/helpers/mock-n8n.ts`). This proves adapter behavior, including rejection of unsupported time filters and reveal/403 handling, not a live n8n deployment.
- n8n 2.17.3 is the certified version for this release. Other versions, n8n Cloud, queue mode and enterprise editions are **not verified**.

## What is not tested automatically

- Multi-process concurrency against a shared database.
- A real Slack workspace (delivery uses a local webhook receiver in tests).
- Browser matrix beyond Chromium.
- Screen reader audits and formal WCAG conformance (manual review only).
- Long-running soak behavior over days.
- Postgres migration (not implemented).
- Encryption-key re-wrap (not implemented).
- Real n8n enterprise scopes and edition-specific features.

## Determinism and isolation

- Each integration test creates its own temporary SQLite database and encryption key.
- Time is real; tests avoid assumptions about exact wall-clock values except ordering.
- Provider fixture ports are ephemeral.
- E2E uses a dedicated database deleted at boot; it never touches development data.
- No test calls a real external provider.

## Adding tests

- Domain logic → `tests/unit`.
- Database/transaction behavior → `tests/integration` with `createHarness()`.
- Provider adapters → `tests/provider` with a fixture server; add a live test only when it can be reproduced in CI.
- API authorization → `tests/api` with `app.inject`.
- User journeys → `tests/e2e` with role-based selectors.
- Performance-sensitive query changes → update `tests/perf` and report before/after numbers.
