# Process-kill during a live synchronization

**Status: VERIFIED** against a real n8n 2.17.3 instance and a real SQLite
database. The drill used 41 workflows and 1,090 observed executions, not the
50,000-execution soak data set.

## What was exercised

1. Started an isolated control-plane process on `127.0.0.1:4301` with a fresh
   database and the real n8n API key.
2. Started a full synchronization and confirmed a `sync_runs` row with
   `status = 'running'` plus a leased `connection.sync` job.
3. Killed the Node process with `Stop-Process -Force` while the sync was in
   flight. The HTTP listener disappeared immediately.
4. Confirmed the database still contained the interrupted `running` run and the
   leased job.
5. Restarted the same database and worker with the same encryption key.
6. Observed startup recovery:
   - `recoveredSyncs: 1`
   - `expiredJobs: 1`
7. Confirmed the interrupted run became `failed` with
   `error_code = 'INTERRUPTED'`.
8. Confirmed the expired lease was requeued (`attempts = 2`) and the retry
   succeeded.
9. Confirmed no duplicate executions were created for the same connection and
   provider execution ID.

## Evidence

Startup recovery log:

```json
{"level":30,"service":"automation-control-plane","recoveredSyncs":1,"expiredJobs":1,"stuckActions":0,"stuckNotifications":0,"msg":"worker starting"}
```

Final database state:

```text
sync_160b1c8d-be59-467a-b1f5-e0f648b1f8d8  failed  INTERRUPTED
sync_02b64ecc-3ac3-4bd4-b44e-66fff00566d7  success
connection.sync job: status=succeeded, attempts=2
last_error: Worker lease expired; job requeued
workflows: 41
executions: 3
duplicate (connection_id, provider_execution_id) groups: 0
```

The retry fetched 41 workflows and 1,090 observed executions, inserted only the
3 executions that were not already stored, and filtered 1,087 older executions
outside the incremental window.

## Defects found and fixed by the drill

The drill exposed two real recovery gaps that the previous integration tests did
not cover:

1. **Startup recovery only closed runs older than 15 minutes.** A process killed
   seconds into a sync left the run `running` until the maintenance cutoff. At
   startup the single-process lock guarantees any `running` row belongs to a
   previous process, so startup now calls
   `recoverInterruptedSyncRuns(ctx, { all: true })` and closes it immediately.
   Periodic maintenance keeps the 15-minute cutoff so it cannot close the sync
   currently in flight.
2. **Adapter setup failure left a `running` sync run.** If credential decryption
   or adapter construction failed before the sync loop, the run was never
   finalized. The sync service now marks the run `failed`, records the error,
   updates the connection status, and rethrows.

Regression coverage:

- `tests/integration/sync-window.test.ts` — startup closes a recent `running`
  run; periodic maintenance does not.
- `tests/integration/sync-window.test.ts` — adapter setup failure closes the
  sync run instead of leaving it `running`.

## Limits

- The drill killed the API/worker process, not the SQLite writer mid-commit.
  SQLite WAL recovery is exercised by the restart but not by a power-loss test.
- The drill used 41 workflows / 1,090 observed executions, not 50,000. The 50k
  soak test covers volume; this drill covers process death and lease recovery.
- A multi-process deployment is not supported or tested.
