# n8n compatibility matrix

**Policy:** a version is “live tested” only when a real n8n process was started,
a real API key was used, and the listed operations were exercised. Fixture tests
and documentation are labeled separately. Do not infer support for unlisted
versions.

## Versions

| Version | Installation type | Status | Evidence |
| --- | --- | --- | --- |
| 2.17.3 | Windows global npm, isolated `N8N_USER_FOLDER`, SQLite | **Live tested** | `docs/testing/REAL_N8N_SETUP.md`, replay drill, 2026-12-03 |
| 1.70.0 | Attempted isolated npm install | **NOT VERIFIED** | install failed under memory pressure; npm also warned the package requires Node ≤22 while this environment runs Node 24 |
| Later 2.x | Not available | **NOT VERIFIED** | no isolated instance |
| n8n Cloud | Not authorized | **NOT VERIFIED** | no credential |
| Queue mode | Not available | **NOT VERIFIED** | no worker/Redis environment |

## Feature matrix — n8n 2.17.3

| Feature | Result | Evidence | Known limitation |
| --- | --- | --- | --- |
| API key authentication | Live tested | connection test healthy | owner key with explicit scopes |
| Workflow listing / cursor pagination | Live tested | forced `SYNC_PAGE_LIMIT=1`, 2 pages | ordering is cursor-based |
| Execution listing / cursor pagination | Live tested | forced run, 8 pages, 8 inserted | `startedAfter`/`startedBefore` rejected by this version; local windowing used |
| Execution detail | Live tested | deliberate error message/node retained | instance redaction policy applies |
| Redaction behavior | Live tested | `redactExecutionData=true` removed error object; opt-in reveal documented | requires `execution:reveal` when enabled |
| Retry (`loadWorkflow:false`) | Live tested | old v1 snapshot re-ran and failed | retry uses stored snapshot |
| Replay (`loadWorkflow:true`) | Live tested | current v2 node ran; upstream v1 data preserved | not a fresh run; upstream nodes may not re-execute |
| Activation | Live tested | approval + read-back, `activate` mechanism | `publish` returned 404 on this version |
| Deactivation | Live tested | approval + read-back, `deactivate` mechanism | same |
| Connection health | Live tested | healthy, workflow + execution access | latency local |
| Error responses | Fixture + live | 401/403/404/400 paths observed | rate-limit behavior not induced live |
| Rate limits | Fixture tested | 429 retry/backoff | no live 429 induced |
| Ambiguous mutation | Live tested | response dropped after retry; action remained `unknown` | fault-injection proxy |
| Execution stop | Documented, not implemented | provider supports it | not exposed in this release |
| Workflow version history | Unverified | provider has version endpoints | not a stable cross-version contract |

## Feature matrix — n8n 1.70.0

| Feature | Result | Reason |
| --- | --- | --- |
| Connection, listing, execution, retry, replay, activation | **NOT VERIFIED** | no runnable install in this environment |
| Node engine | Incompatible with current Node 24 (package declares ≤22) | would require a separate supported Node runtime |

## Fixture coverage

The controlled fixture (`tests/helpers/mock-n8n.ts`) covers cursor pagination,
401, 429, mutation no-retry, retry semantics, time-filter rejection, reveal/403
fallback and activation fallback. Fixture results are not live evidence.

## Compatibility statement

> Automation Control Plane 1.0 is live-certified against n8n 2.17.3. Other n8n
> versions are unverified. Do not claim “all n8n versions” support.

### Limited support declaration

- **Certified:** n8n 2.17.3, public API v1, single-node SQLite, owner API key with
  the scopes documented in [REAL_N8N_SETUP.md](REAL_N8N_SETUP.md).
- **Implemented from the public contract but not certified:** workflow and
  execution listing, execution detail, retry, replay, publish/unpublish with
  legacy activate/deactivate fallback, and connection health.
- **Not supported or not verified:** n8n 1.x, later 2.x, n8n Cloud, queue mode,
  enterprise-only scopes, workflow version-history APIs, execution stop, and
  credential management. Do not rely on those paths in production without a new
  live drill.
- **Activation fallback:** the adapter prefers `publish`/`unpublish` and falls
  back to `activate`/`deactivate` when the provider returns 404. The fallback is
  fixture-tested; only the `activate` path was observed live on 2.17.3.

To expand the matrix, run the same procedure against a pinned 1.x release on a
supported Node runtime and a second current 2.x release. Record every feature
above, including failures.
