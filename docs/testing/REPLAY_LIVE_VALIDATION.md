# Replay live validation (n8n 2.17.3)

## Purpose

Distinguish two different provider operations:

- **Retry** (`loadWorkflow:false`): re-run the execution using its stored
  workflow snapshot.
- **Replay with current workflow** (`loadWorkflow:true`): re-run using the
  currently saved workflow definition.

These are not equivalent. The control plane exposes them as separate action
types with different approval defaults.

## Controlled workflow

A webhook workflow was created with two versions:

- **v1**: `Webhook -> Version (v1) -> Finish (throws "replay v1 deliberate failure")`
- **v2**: `Webhook -> Version (v2) -> Finish (returns { version: "v2", definition: "current" })`

The workflow was activated, executed as v1, and the failed execution was
observed. The saved workflow was then updated to v2 and the new version was
active (`activeVersionId` matched the new `versionId`).

## Replay through Automation Control Plane

1. A full sync ingested the failed v1 execution.
2. `replay_execution` was requested with a justification.
3. The action entered `awaiting_approval` and a different user approved it.
4. The action dispatched `POST /executions/{id}/retry {loadWorkflow:true}`.
5. n8n created execution `25` from original execution `24`.
6. The action reconciled to `completed` when the new execution was observed.
7. The required audit event (`action.completed`) was present.

Observed new execution:

```json
{
  "originalExecutionId": "24",
  "newExecutionId": "25",
  "newExecutionStatus": "success",
  "finishOutput": { "version": "v2", "definition": "current" },
  "preservedUpstreamVersion": "v1"
}
```

Interpretation:

- The **resumed node** (`Finish`) ran the current v2 definition. If it had used
  the old snapshot it would have thrown.
- Upstream data from the original run (`Version = v1`) was preserved. n8n did
  not re-execute every upstream node.
- Therefore “replay” means “resume from the failed position using the current
  definition and preserved upstream data”, not “start a fresh v2 webhook run”.

## Retry comparison

A direct provider retry of execution `24` with `{loadWorkflow:false}` created
execution `26`. It ran the old v1 `Finish` code, failed with
`replay v1 deliberate failure`, and reported `status: "error"`.

This proves the two operations are different in the tested version.

## Denied/failed paths

- Replay approval follows the existing separation-of-duties model; the requester
  cannot self-approve under the default policy.
- An ambiguous replay response is covered by the same mutation endpoint and the
  existing fault-injection test: n8n applies the retry, the response is lost,
  and the action remains `unknown`.
- If n8n does not expose the retry endpoint, the adapter reports
  `PROVIDER_UNSUPPORTED` instead of pretending the action ran.

## Version caveat

This evidence is for n8n **2.17.3**. Node-level replay/resume semantics are not
documented as a stable contract across all n8n versions. The compatibility
matrix records this limitation.
