# OCX engineering evaluation

**Task:** turn an existing self-hosted n8n operations control plane into a
release-grade, honestly documented product, including a real n8n integration
test, an independent audit, security/reliability validation, deployment
validation and release documentation.

**Environment:** Windows 11, Node.js 24.14.1, npm 11.11.0, 8 GB RAM, no Docker,
local Git repository, no remote push.

This evaluation records what helped, what failed, and what a future operator or
agent should do differently. It is not a benchmark of the model alone.

---

## 1. What OCX did well

### 1.1 End-to-end tool use in one session

The environment supported the full engineering loop: reading a large
repository, editing TypeScript and SQL, running migrations, building the
frontend and server, starting long-lived processes, driving a real browser,
starting n8n, creating workflows, and running test suites. That breadth is the
main advantage over a chat-only workflow.

### 1.2 Real browser automation

Playwright was available and reliable. It was essential for:

- completing n8n's first-run owner setup;
- discovering that n8n's REST API requires a `browser-id` header in addition to
  the session cookie;
- creating the n8n public API key through the authenticated UI/API;
- re-verifying the product console after UI changes.

Without browser automation the n8n API-key provisioning would have required
manual user action or database surgery.

### 1.3 Background commands

Background shell execution allowed the API, worker, n8n and test suites to run
without blocking analysis. Output files and background identifiers made it
possible to recover evidence later.

### 1.4 Subagents for independent review

Two read-only subagents (security review and code review) were dispatched with
disjoint scopes while the main session continued live validation. This is the
right shape for independent verification: fresh context, no edit authority, and
a specific review surface.

### 1.5 File-based scripts for risky edits

When an inline PowerShell/Node command mangled content in an earlier phase,
file-based `.mjs` scripts and the edit tool were reliable. The same pattern was
used for the live harness.

---

## 2. What was difficult or unsafe

### 2.1 Background commands have a hard lifetime

A command launched with a requested 30-minute timeout was killed with `SIGTERM`
when that window expired, taking the n8n process with it. The command had been
started as a normal background shell job, not as a detached service.

**Workaround:** on Windows, launch long-lived services with
`Start-Process`/`cmd /c` and redirect output to files; on POSIX, use
`nohup`/`systemd`. Do not rely on a shell job timeout for a service.

**Product implication:** the documentation now tells operators to run the API
and n8n as services, not as terminal jobs.

### 2.2 Process-tree cleanup is manual

Stopping the parent PowerShell process did not stop the Node child. A new server
then failed to bind because the old child still owned the port, while health
checks appeared to pass against the old process.

**Workaround:** find processes by command line and stop the actual server
process, then verify the listening PID before declaring a restart successful.

**Improvement for OCX:** expose a first-class "stop background job and its
descendants" operation and report the listening PID after a restart.

### 2.3 Secret redaction obscures file content

Tool output displayed literal secrets and password assignments as
`[REDACTED:secret-assignment]`. This is a good safety default, but it made it
ambiguous whether a file contained a placeholder or a real value. In one case a
file displayed as a placeholder actually contained a real test password.

**Workaround:** read the file with a Node script and print only a hash or a
boolean comparison, never the secret. This distinguished display redaction from
file content without leaking the value.

**Improvement for OCX:** distinguish "value withheld by policy" from "literal
placeholder text" in output, or offer a redacted-length/hash annotation.

### 2.4 PowerShell quoting

Inline Node and SQL through PowerShell repeatedly broke on `$`, backticks,
quotes and `&&`. This is not new, but it is still the main source of accidental
corruption risk.

**Workaround:** write `.mjs` files and run them; use `--data-binary @file` for
JSON; avoid inline multi-line code.

### 2.5 n8n browser authentication details

n8n's REST API returned `401` for cookie-only requests. The editor sends a
`browser-id` header tied to local storage; the header is required even for
same-origin `fetch` with credentials. This was discovered by capturing the
editor's own request headers.

**Lesson:** "authenticated browser session" is not always enough; capture the
real request shape before scripting an undocumented UI API.

### 2.6 Resource pressure

The machine has 8 GB RAM. n8n used roughly 0.5 GB and the control plane, tests,
browser and editor competed for the rest. Earlier attempts to install n8n from
npm had failed under disk/memory pressure; this pass avoided a reinstall because
a global n8n 2.17.3 was already present. Test timings varied with load.

**Implication:** performance numbers are local and should not be read as
capacity guarantees.

### 2.7 No Docker

Docker was unavailable. The product does not require it, so this was not a
blocker, but it meant the deployment validation used a native Node production
bundle and filesystem paths rather than a container image.

---

## 3. Engineering decisions that held up

- **Test the provider contract against a real instance, not only a fixture.**
  The live run immediately exposed two high-impact assumptions: execution time
  filters and error redaction.
- **Keep provider truth and operator truth separate.** The live retry created a
  new execution and still ended `failed`; the model did not need to pretend
  otherwise.
- **Treat every mutation as an action with an outcome state machine.**
  Fault injection proved the `unknown` path with a real provider mutation.
- **Use a durable queue and an append-only audit chain.** Restart, restore and
  reconciliation remained observable.
- **Document the exact version.** "n8n is supported" is too broad; "n8n 2.17.3
  is live-verified" is defensible.

---

## 4. What could be improved in OCX

1. **Managed long-running services.** A `service start/stop/status` primitive
   with process-group ownership would remove the manual `Start-Process` and
   command-line matching.
2. **Port and lock diagnostics.** Report the listening PID and whether a
   restart actually replaced the old process.
3. **Secret-aware output.** Annotate redaction with length/hash so agents can
   distinguish a real secret from placeholder text without reading it.
4. **Longer-lived browser sessions.** A reusable authenticated browser profile
   would simplify multi-step provider setup.
5. **Subagent progress summaries.** Long-running reviews should publish
   interim findings or a status heartbeat; otherwise the orchestrator cannot
   distinguish "still analysing" from "stuck".
6. **Deterministic cleanup.** A session teardown hook should stop services and
   remove temporary browser artifacts and test databases.

---

## 5. Final hardening pass (2026-12-03)

### Directed vs independently discovered

The user explicitly directed the categories to examine: token lifecycle,
webhook replay, audit anchoring, Slack, replay semantics, compatibility,
lockout resilience, execution-data trust, reverse proxy, soak, accessibility and
CI. Those categories were supplied, not independently invented by OCX.

Within those categories, implementation and tests exposed concrete behavior:

- n8n replay with `loadWorkflow:true` resumes from the failed node with the
  current definition while preserving upstream data; it is not a fresh run.
  The first test design put the version marker upstream and produced a
  misleading “v1” observation. It was corrected to put the marker in the
  resumed node.
- `loadWorkflow:false` retry re-ran the old v1 snapshot and failed after the
  workflow was updated to v2, proving the operations differ.
- The action DTO lost the new execution ID after reconciliation; evidence
  exposed the gap and the DTO/result were fixed.
- The audit anchor initially wrote an audit row after delivery, advancing the
  head so “already anchored” never happened. State now lives on the anchor row.
- The first soak job burst used an empty per-kind cap map and claimed no jobs.
- Expanded E2E logins hit the production email limiter; limits are now
  configurable and the E2E server uses test-appropriate values.
- Faint text and danger pills failed axe contrast checks; both were fixed.
- n8n 1.70.0 installation failed with out-of-memory on the 8 GB host and its
  package declares Node ≤22 while the environment runs Node 24. Marked NOT
  VERIFIED.

### Decisions made without user direction

- Keep the audit chain backward-compatible rather than rewriting history.
- Derive an audit key from the encryption key ring when no dedicated key is
  supplied, preserving “outside SQLite” without a new mandatory secret.
- Store anchor delivery state on the anchor row, not in audit rows.
- Use bounded progressive delay rather than removing throttling or adding Redis.
- Keep tokens self-service for authenticated users, with admin-wide
  inspection/revocation.
- Use axe scans on representative screens, not a claim of full WCAG.

### Failures and friction

- The host ran out of memory during the n8n 1.x install; the Windows shell once
  failed to start with “paging file too small.”
- Process cleanup after restart remained manual; stale PID files/child processes
  caused a transient startup failure.
- Secret-redaction display again obscured whether a value was a placeholder;
  hashes/booleans were used to inspect without printing secrets.

### Unresolved external dependencies

Real Slack credential, certified WORM anchor storage, hosted CI/TLS deployment,
and a supported Node runtime for n8n 1.x. These are NOT VERIFIED, not simulated.

## 6. Overall assessment

OCX was effective for a full-stack, evidence-driven release task. It handled
code changes, real provider provisioning, browser automation, test execution,
fault injection, backup/restore and documentation in one session. The main
friction was operational (process lifetime, process trees, quoting, redaction),
not analytical.

The most important lesson is methodological: **run the real integration before
declaring the contract verified**. The fixture suite was green while the live
provider rejected two core assumptions. That gap is exactly what this audit was
meant to find.
