# Metric semantics

Bad operational metrics are worse than no metrics. These definitions are enforced in queries and repeated in the UI.

## Execution success rate

```
success / (success + error + crashed)
```

- Excludes `canceled`, `running`, `waiting`, `new` and `unknown`.
- A window (24h for health, the selected range for reports) applies to `started_at`.
- It is **not** workflow availability, business success, or user impact.
- A workflow can have a 100% execution success rate and still be useless if it never runs or produces wrong data.

## Workflow health state

Inputs, in order:

1. **Paused** if the workflow is inactive in the provider.
2. **Failing** if a currently running/waiting execution is past the stuck threshold *and* there is any failure, or if there are ≥3 consecutive terminal failures, or if the 24h success rate is below 50% with at least 3 decided executions.
3. **Degraded** if there is a stuck execution, or the success rate is below 80% with enough samples, or the most recent terminal execution failed, or a configured run expectation has no success in 24h.
4. **Unknown** if no finished executions exist in the observation window.
5. **Healthy** otherwise.

`successRate` is null when there are no decided executions. `paused` workflows are not counted as failing. `unknown` is a real state.

Workflow **availability** is not calculated as a percentage of executions. The environment health score is a workflow-level proxy:

```
max(0, round((active - failing - degraded * 0.5) / active * 100))
```

It is shown with the reasons that produced it and is not a contractual SLA.

## Consecutive failures

Counts trailing `error`/`crashed` terminal states in observed order. `canceled` breaks the streak but is not a failure. The first observed terminal state is retained; conflicting later provider terminal states are recorded as conflicts, not used to fabricate a streak.

## Stuck execution

`status IN ('running','waiting')` and `COALESCE(started_at, first_seen_at) < now - threshold`.

A waiting execution can legitimately be long-lived (for example, a human approval wait). The threshold is configurable; the UI labels these **possibly stuck**, not failed.

## Incident MTTR

```
mean(resolved_at - created_at) for incidents resolved within the selected range
```

- Measures incident lifecycle, not workflow recovery.
- Excludes unresolved incidents; a low MTTR can coexist with unresolved incidents.
- Does not include time before the incident was opened, which is often the most important delay.

## Observed recovery

For each failed execution in the range, count it as recovered if the **same workflow** has a success after it and within 24 hours.

```
recovered / failed
```

- Lower bound. A failed execution with no later success is excluded from the numerator; it is not assumed unrecovered forever.
- Execution-level, not business-transaction-level. A retry may duplicate side effects even if it succeeds.
- The note appears with the number in the UI.

## Failure categories

Deterministic classification of provider error signals, in priority order:

`canceled`, `credential_auth`, `rate_limit`, `timeout`, `network`, `database`, `validation`, `not_found`, `expression`, `workflow_config`, `provider_error` (5xx), `http_status`, `unknown`.

Categories are for triage, not root cause. Provider messages are untrusted and may be wrong.

## Alert event vs notification

- **Alert event**: a condition occurrence for a rule and target, deduplicated while open, with `occurrence_count` meaning alert cycles after cooldown, not evaluation ticks.
- **Notification**: one delivery record per event × channel. States:
  - `pending` — queued;
  - `sending` — attempt in progress;
  - `accepted` — receiver returned 2xx; for Slack this is acceptance by Slack, not human delivery;
  - `delivered` — receiver explicitly confirmed delivery;
  - `failed` — permanent failure or retry budget exhausted for a definite non-delivery;
  - `unknown` — ambiguous outcome (timeout/5xx/worker crash); the receiver may have accepted it.

## Sync statistics

- `workflowsCreated/Updated/Unchanged/Missing` — registry effects of the last run.
- `executionsInserted/Updated/Unchanged` — page ingestion effects.
- `executionsOutOfOrder` — stale non-terminal snapshots ignored for terminal executions.
- `terminalConflicts` — provider disagreed with the first observed terminal state.
- `errorDetailsFetched/Failed` — detail-enrichment attempts.
- A `partial` run means some resource failed or a pagination cap was reached. It is not success.

## Notification health

Reported counts are by notification state, not by percentage of human acknowledgements. `accepted` and `delivered` are shown separately.

## Data windows and timestamps

- All times are stored as ISO-8601 UTC strings.
- Health windows use the last 24 hours by execution start time.
- Report ranges are day-based and inclusive of the selected lookback; the first/last day can be partial because the range starts at the current clock time, not midnight.
- Timezone rendering is browser-local in the UI; API values remain UTC.
