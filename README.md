# Automation Control Plane

An operations and governance layer for teams that run business-critical automation on **n8n**. It is not a workflow builder. It is the control plane around your automation estate:

![Automation Control Plane overview](docs/overview.png)

- a reliable **workflow registry** across multiple n8n instances;
- **execution observability** with honest handling of delayed, duplicated, out-of-order and unknown provider data;
- **incident investigation** with evidence, ownership and an append-only timeline;
- **safe operational actions** (retry, replay, activate, deactivate, synchronize) with eligibility checks, approvals, idempotency and audit;
- **alerting** with deduplication, cooldowns, bounded delivery retries and real delivery evidence;
- **reports and an immutable audit history** that an operations team can defend.

Status: **v1.0.0**. See [FINAL_REPORT.md](FINAL_REPORT.md) for a candid acceptance-criteria matrix and known limitations.

---

## Why this exists

n8n tells you whether a single execution succeeded. It does not answer the questions an operations team asks across an estate:

- Which workflows are silently broken right now, and since when?
- What changed before failures started?
- Which business process is affected, and who owns it?
- Can we safely retry, or will we duplicate a side effect?
- Who approved that deactivation, and what happened next?
- Can we prove the automation infrastructure was healthy last month?

Automation Control Plane connects to existing n8n instances through the supported public API, synchronizes identity and execution metadata, and preserves operator-owned context separately from provider-owned data.

## Feature map

| Area | What is delivered |
| --- | --- |
| Providers | n8n adapter with runtime capability detection; provider registry designed for additional adapters. Capabilities distinguish *provider-supported* from *implemented here*. |
| Registry | Environments, teams, connections, workflows, business processes, operational tags, owners, importance, observed configuration snapshots. Idempotent by `(connection, provider workflow ID)`. |
| Executions | Incremental synchronization with overlap, duplicate suppression, terminal-state protection, out-of-order detection, error categorization, duration, timelines, search. |
| Health | Workflow/environment health from execution evidence, consecutive failures, success rates, stuck detection and configured run expectations. Explicit `unknown` and `paused` states. |
| Incidents | Deliberate grouping of evidence, severity, status, assignee, append-only events, resolution text, linked workflows/executions, related-failure suggestions (never automatic merging). |
| Actions | Retry, replay-with-current-workflow, activate, deactivate, synchronize. Approval policies per environment, separation of duties, idempotency keys, provider read-back, `accepted` vs `completed` vs `unknown`. |
| Alerting | Consecutive-failure, failure-rate, stuck-execution, sync-failure and no-recent-success rules. Deduplicated events, cooldowns, Slack and signed generic webhook channels, delivery-attempt history. |
| Governance | Global admins, teams, environment roles (viewer/operator/approver/manager), least-privilege server-side checks, approval decisions, immutable audit log with hash chain. |
| Operations | Durable job queue with leases and bounded retries, dead-letter visibility, retention/archival, backup/restore, audit verification, system status. |
| UI | Dense operational console with real loading/empty/error/partial/permission states, responsive layout, keyboard focus, theme support. |

## Architecture at a glance

```
Browser (React SPA)
        │  session cookie + CSRF, or bearer API token
        ▼
Fastify HTTP API ────────────────┐
        │                        │
        ▼                        ▼
Domain services            Static web console
(authz, actions, sync,     (served by the same
 incidents, alerts,         Node process)
 reports, audit)
        │
        ▼
SQLite (WAL, foreign keys, migrations)
        │
        ├── durable job queue ──► Worker (leases, retries, recovery)
        │                             │
        │                             ├── n8n public API (egress policy)
        │                             ├── Slack-compatible webhook
        │                             └── generic signed webhook
        │
        └── append-only audit chain
```

One Node.js process serves the API, the console and the worker by default. `WORKER_ENABLED=false` separates the worker only as a deployment option; the job queue itself is durable and lease-based. SQLite is a deliberate zero-ops choice for a self-hosted control plane; see [Deployment](docs/deployment.md#scaling-and-the-sqlite-decision) for the scale ceiling and migration path.


## Quick start

Requirements: **Node.js 24+** (n8n 2.x requires Node 24 as well), npm 11+, a writable data directory. Docker is **not** required.

```bash
git clone <your-fork-url> automation-control-plane
cd automation-control-plane
npm ci

cp .env.example .env
# Generate a credential-encryption key and put it in .env:
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

npm run migrate
npm run build
npm start
```

Open `http://localhost:4000`.

> **Windows PowerShell 5.1:** `&&` is not a supported statement separator. Run each command on its own line, or use `;` in PowerShell 7+.

First-run setup is restricted to loopback unless `SETUP_TOKEN` is configured; production requires `SETUP_TOKEN`. Create the administrator, team and environment, then:

1. Open **Environments → your environment → Add connection**.
2. Enter the n8n base URL and an API key created in n8n under **Settings → n8n API**.
3. Use **Test**, then **Sync now**. The first run lists workflows and up to `SYNC_EXECUTION_LOOKBACK_DAYS` of executions.
4. Review **Workflows** and **Executions**, then configure an alert channel under **Alerts**.

### Sample data

To explore the product without a provider:

```bash
npm run seed:demo
```

This creates a clearly marked **Sample n8n Estate** with synthetic workflows, executions, incidents and alert events. Its connection is disabled and is labeled as not connected. Sample data is never mixed silently into a real environment. The seed requires an existing administrator (complete setup first).

### Development

```bash
npm run dev          # API on :4000, Vite on :5173 (proxies /api)
npm run typecheck
npm test             # unit + integration + API + provider fixture tests
npm run test:perf    # 20k execution performance checks
npm run test:soak    # 50k execution single-node soak
npx playwright install chromium
npm run test:e2e     # isolated E2E instance + axe accessibility on :4200
```

In development open **http://localhost:5173**, not the API port. The Vite server proxies `/api/` to Fastify and serves the React modules.

## Single-file source bundle for review / LLM context

```bash
npm run bundle
```

Writes `all_project.md` at the repository root: every source file, test, migration, doc, config and CI workflow in one Markdown file, with a table of contents and safely lengthened code fences. It excludes `node_modules`, build output, runtime data, backups, archives, caches, test artifacts, `.env`, logs and binary images. `package-lock.json` is excluded by default; add `--include-lock`:

```bash
node scripts/generate-project-bundle.mjs --include-lock
node scripts/generate-project-bundle.mjs --output review/all_project.md
```

The script is `scripts/generate-project-bundle.mjs`. Generated output is git-ignored.

## Repository layout

```
migrations/                 SQL migrations (immutable, checksummed)
src/server/
  api/                      HTTP routes, auth hooks, error envelope, security headers
  services/                 domain services (sync, actions, alerts, incidents, reports…)
  providers/                adapter interface + n8n adapter + normalization
  domain/                   failure taxonomy
  auth/                     sessions, environment role resolution
  lib/                      crypto, egress, HTTP, redaction, errors, time
  db/                       SQLite connection, migrations, row types
  worker.ts                 durable job worker + scheduler
  cli/                      migrate, backup, restore, verify-audit, seed, e2e
src/web/                    React operations console
src/shared/types.ts         API wire types shared by server and console
tests/                      unit, integration, API, provider, perf, e2e
docs/                       architecture, configuration, deployment, security…
scripts/                    project bundle generator and developer utilities
```

## Security posture (summary)

- Session cookies are `HttpOnly`, `SameSite=Strict`, `Secure` in production; CSRF token required for cookie-authenticated mutations.
- Provider credentials and webhook URLs are encrypted with **AES-256-GCM** and key IDs; they are never returned by the API or written to audit metadata.
- Authorization is enforced in the service layer per environment, not only hidden in the UI.
- Outbound provider/webhook requests validate scheme, DNS-resolved addresses (including IPv4-mapped IPv6), private-network policy, redirects and timeouts (SSRF controls).
- Provider responses and error text are treated as untrusted: validated, policy-redacted, pattern-redacted, truncated, and never rendered as HTML. Execution reveal is opt-in, audited and requires the provider's reveal scope.
- API tokens have mandatory expiry, current-password re-authentication for creation/rotation, one-time secret display and revocation on password change.
- Generic webhooks use a versioned HMAC-SHA256 signature with timestamp, nonce, event ID and key ID; receivers must enforce freshness and nonce deduplication.
- Audit entries are append-only and HMAC-keyed with a key outside SQLite. Anchored-head checks detect tail rollback; external anchor delivery is verified against an independent HTTP receiver, but certified WORM storage is not verified in this environment.
- Logs redact credentials, cookies and authorization headers.

See [docs/security.md](docs/security.md) for the threat model and residual risks.

## Documentation

- [Architecture and domain model](docs/architecture.md)
- [Configuration reference](docs/configuration.md)
- [Deployment guide](docs/deployment.md) (systemd + reverse proxy, no Docker requirement)
- [n8n integration and capability matrix](docs/n8n-integration.md)
- [Security model](docs/security.md)
- [Backup and restore](docs/backup-restore.md)
- [Metric semantics](docs/metrics.md)
- [Troubleshooting](docs/troubleshooting.md)
- [API guide](docs/api.md)
- [Testing strategy and evidence](docs/testing.md)
- [Final hardening audit](docs/FINAL_HARDENING_AUDIT.md)
- [n8n compatibility matrix](docs/testing/N8N_COMPATIBILITY_MATRIX.md)
- [Replay live validation](docs/testing/REPLAY_LIVE_VALIDATION.md)
- [Webhook signature validation](docs/testing/WEBHOOK_SIGNATURE_VALIDATION.md)
- [Contributing](CONTRIBUTING.md)

## Honest limitations

- **n8n is the only provider adapter shipped.** The provider interface is real, but additional adapters require implementation and verification.
- **Synchronization is polling-based.** No verified public n8n webhook contract for execution state is used. Delays are bounded by `SYNC_INTERVAL_SECONDS`.
- **n8n public API version history is not relied on.** The console records *observed* configuration snapshots; this is evidence of change, not a provider-authored audit trail.
- **SQLite is a single-writer store.** The default deployment is one application process. Multi-process workers are possible but not recommended without a shared database migration.
- **Rate limiting is in-process.** It does not coordinate across processes.
- **Retry/replay can duplicate side effects.** Eligibility is checked; downstream idempotency remains the operator's responsibility.
- **Execution payload storage is off by default.** Error metadata is retained; full data is opt-in, redacted and truncated.
- **No automated encryption-key re-wrap UI.** Old key IDs can be configured for decryption; rotation currently requires an operational procedure.
- **n8n compatibility is version-specific.** n8n 2.17.3 was live-verified on Windows against the public API, including pagination, retry, activation/deactivation and ambiguous outcomes. Other n8n versions are not certified. Fixture tests do not prove a live integration. See [FINAL_REPORT.md](FINAL_REPORT.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
