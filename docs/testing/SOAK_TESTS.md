# Soak and capacity evidence

**Command:** `npm run test:soak`
**Dataset:** 50 workflows, 50,000 executions (70% success, 20% error, 10%
running), 120-day span, mixed durations/error categories.
**Runtime:** Windows 11, Node.js 24.14.1, single process, local SQLite.

## Results (2026-12-03)

```json
{
  "execution_list_ms": 52.8,
  "environment_health_ms": 54.8,
  "report_30d_ms": 389.0
}
```

- RSS after seeding and queries: 125-137 MB across runs
- SQLite file size: **37 MB**
- Job burst: 100 jobs enqueued and completed, zero duplicates.
- Retention: 5,000 executions archived/deleted in one run; duplicate provider
  execution IDs = 0.
- Test duration: ~4-5 seconds after seeding.

Run the soak with `TMP`/`TEMP` on a disk with free space. On a nearly full
system volume the archive step fails with `ENOSPC`; that is an environment
failure, not a data-integrity result.

## Interpretation

This is evidence that the existing single-node SQLite design remains serviceable
at 50k executions for the measured queries. It is **not** a throughput or
concurrency guarantee:

- no parallel writers;
- no multi-process workers;
- no network latency;
- no multi-hour soak;
- no million-row benchmark;
- no Postgres comparison.

## Interruption evidence

Recovery is covered by integration tests and a live process-kill drill:

- expired job leases are requeued/dead-lettered;
- interrupted sync runs are closed as failed;
- stuck actions become `unknown`, not success;
- stuck notifications become `unknown`/retryable;
- a late action result cannot overwrite `unknown`;
- ambiguous provider mutations are never automatically retried.

A live process kill during a 41-workflow / 1,090-observed-execution sync is
verified in [PROCESS_KILL_VALIDATION.md](PROCESS_KILL_VALIDATION.md): the run was
marked `INTERRUPTED`, the lease was requeued, the retry succeeded, and zero
duplicate executions were created. A process kill during the 50k soak itself was
not performed; the soak covers volume, the kill drill covers process death.
