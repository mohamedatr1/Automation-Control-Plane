import type { AppContext } from '../context.js';
import type { ConnectionRow, SyncRunRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import { AppError, errorMessage } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { sanitizeErrorMessage } from '../lib/redact.js';
import { daysAgo, nowIso } from '../lib/time.js';
import { buildAdapter } from '../providers/index.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';
import { enqueueJob } from './jobs.js';
import {
  applyExecutionErrorDetail,
  ingestExecutionPage,
  ingestWorkflowPage,
  markErrorDetailUnavailable,
  markMissingWorkflows,
  type ExecutionIngestStats,
  type WorkflowIngestStats,
} from './ingest.js';



export interface SyncResult {
  syncRunId: string;
  status: 'success' | 'partial' | 'failed';
  stats: Record<string, number>;
  errorCode: string | null;
  errorMessage: string | null;
}

function connectionStatusForError(err: unknown): ConnectionRow['status'] {
  if (err instanceof AppError) {
    if (err.code === 'PROVIDER_AUTH_FAILED') return 'auth_failed';
    if (
      err.code === 'PROVIDER_UNAVAILABLE' ||
      err.code === 'PROVIDER_TIMEOUT' ||
      err.code === 'EGRESS_BLOCKED'
    ) {
      return 'unreachable';
    }
  }
  return 'degraded';
}

export function updateConnectionStatus(
  ctx: AppContext,
  connectionId: string,
  status: ConnectionRow['status'],
  detail: string | null,
): void {
  ctx.db
    .prepare('UPDATE connections SET status = ?, status_detail = ?, last_checked_at = ?, updated_at = ? WHERE id = ?')
    .run(status, detail ? detail.slice(0, 1000) : null, nowIso(), nowIso(), connectionId);
}

export function enqueueSync(
  ctx: AppContext,
  connectionId: string,
  options: { trigger: 'manual' | 'scheduled'; full?: boolean; runAfter?: string } = { trigger: 'scheduled' },
): { enqueued: boolean; jobId: string | null } {
  const job = enqueueJob(ctx.db, {
    kind: 'connection.sync',
    dedupeKey: `sync:${connectionId}`,
    payload: { connectionId, trigger: options.trigger, full: options.full === true },
    runAfter: options.runAfter,
    maxAttempts: ctx.config.worker.maxAttempts,
  });
  return { enqueued: job.enqueued, jobId: job.id };
}

/**
 * Synchronize one connection. Workflows are fully listed every run (so
 * deletions/activation drift are detected); executions are fetched from a
 * watermark with an overlap window. Ingestion is idempotent and keyed by the
 * provider's IDs, so overlapping windows are safe.
 */
export async function runConnectionSync(
  ctx: AppContext,
  connectionId: string,
  options: { trigger: 'manual' | 'scheduled'; full?: boolean; actor?: AuditActor },
): Promise<SyncResult> {
  const connection = ctx.db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId) as
    | ConnectionRow
    | undefined;
  if (!connection) throw new AppError('NOT_FOUND', 'Connection not found', 404);
  if (connection.is_enabled === 0) {
    throw new AppError('CONFLICT', 'Connection is disabled', 409);
  }

  const syncRunId = newId('sync');
  const startedAt = nowIso();
  ctx.db
    .prepare(
      `INSERT INTO sync_runs (id, connection_id, environment_id, trigger, status, started_at, created_by)
       VALUES (?, ?, ?, ?, 'running', ?, ?)`,
    )
    .run(
      syncRunId,
      connectionId,
      connection.environment_id,
      options.trigger,
      startedAt,
      options.actor?.type === 'user' ? options.actor.id ?? null : null,
    );

  const stats = {
    workflowPages: 0,
    workflowsSeen: 0,
    workflowsCreated: 0,
    workflowsUpdated: 0,
    workflowsVersioned: 0,
    workflowsOutOfOrder: 0,
    workflowsMissing: 0,
    executionPages: 0,
    executionsSeen: 0,
    executionsInserted: 0,
    executionsUpdated: 0,
    executionsUnchanged: 0,
    executionsOutOfOrder: 0,
    terminalConflicts: 0,
    executionsUnknownWorkflow: 0,
    errorDetailsFetched: 0,
    errorDetailsFailed: 0,
    backfillMode: 0,
    durationMs: 0,
  };
  const errorsSeen: string[] = [];
  let workflowsComplete = false;
  let executionsComplete = false;
  let workflowFailure: unknown = null;
  let executionFailure: unknown = null;

  const adapter = buildAdapter(ctx, connection);
  const state = parseJson<{
    lastExecutionStartedAt?: string;
    backfillBefore?: string | null;
    lastFullSyncAt?: string;
    lastSyncAt?: string;
  }>(connection.sync_state_json, {});
  const full = options.full === true || !state.lastExecutionStartedAt;
  const backfillMode = options.full !== true && Boolean(state.backfillBefore);

  // ---- Workflows -----------------------------------------------------------
  try {
    let cursor: string | undefined;
    const seenIds: string[] = [];
    const seenCursors = new Set<string>();
    while (true) {
      const page = await adapter.listWorkflows({ cursor, limit: ctx.config.sync.pageLimit });
      stats.workflowPages += 1;
      const ingested = ingestWorkflowPage(ctx, connection, page.data);
      const s: WorkflowIngestStats = ingested.stats;
      stats.workflowsSeen += s.present;
      stats.workflowsCreated += s.created;
      stats.workflowsUpdated += s.updated;
      stats.workflowsVersioned += s.versioned;
      stats.workflowsOutOfOrder += s.outOfOrderIgnored;
      seenIds.push(...ingested.ids);
      if (!page.nextCursor) {
        workflowsComplete = true;
        break;
      }
      if (seenCursors.has(page.nextCursor) || stats.workflowPages >= ctx.config.sync.maxWorkflowPages) {
        errorsSeen.push(
          stats.workflowPages >= ctx.config.sync.maxWorkflowPages
            ? `Workflow pagination cap (${ctx.config.sync.maxWorkflowPages} pages) reached; registry may be incomplete and no workflows were marked missing`
            : 'Provider repeated a workflow pagination cursor; stopped to avoid a loop',
        );
        break;
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    if (workflowsComplete) {
      stats.workflowsMissing = markMissingWorkflows(ctx.db, connectionId, seenIds);
    }
  } catch (err) {
    workflowFailure = err;
    errorsSeen.push(`Workflow synchronization failed: ${errorMessage(err)}`);
  }

  // ---- Executions ----------------------------------------------------------
  if (!workflowFailure) {
    try {
      const lookbackStart = daysAgo(ctx.config.sync.lookbackDays);
      let startedAfter = lookbackStart;
      if (!backfillMode && !full && state.lastExecutionStartedAt) {
        const watermark = new Date(state.lastExecutionStartedAt).getTime();
        const overlap = new Date(watermark - ctx.config.sync.overlapMinutes * 60_000).toISOString();
        startedAfter = overlap > lookbackStart ? overlap : lookbackStart;
      }
      // A capped normal run schedules a backfill for the older pages it did
      // not reach. Without startedBefore, a capped run would advance the
      // watermark past unfetched history.
      const startedBefore = backfillMode ? state.backfillBefore ?? undefined : undefined;
      stats.backfillMode = backfillMode ? 1 : 0;
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      let maxStartedAt: string | null = null;
      let oldestStartedAt: string | null = null;
      let detailBudget = ctx.config.sync.errorDetailLimit;
      while (true) {
        const page = await adapter.listExecutions({
          cursor,
          limit: ctx.config.sync.pageLimit,
          startedAfter,
          startedBefore,
        });
        stats.executionPages += 1;
        stats.executionsSeen += page.data.length;
        const ingested: ExecutionIngestStats = ingestExecutionPage(ctx, connection, page.data);
        stats.executionsInserted += ingested.inserted;
        stats.executionsUpdated += ingested.updated;
        stats.executionsUnchanged += ingested.unchanged;
        stats.executionsOutOfOrder += ingested.outOfOrderIgnored;
        stats.terminalConflicts += ingested.terminalConflicts;
        stats.executionsUnknownWorkflow += ingested.unknownWorkflow;
        for (const e of page.data) {
          if (e.startedAt && (!maxStartedAt || e.startedAt > maxStartedAt)) maxStartedAt = e.startedAt;
          if (e.startedAt && (!oldestStartedAt || e.startedAt < oldestStartedAt)) oldestStartedAt = e.startedAt;
        }
        for (const candidate of ingested.errorDetailCandidates) {
          if (detailBudget <= 0) break;
          detailBudget -= 1;
          try {
            const detail = await adapter.getExecution(candidate.providerId);
            applyExecutionErrorDetail(ctx, candidate.id, detail);
            stats.errorDetailsFetched += 1;
          } catch (err) {
            stats.errorDetailsFailed += 1;
            if (err instanceof AppError) {
              if (err.code === 'NOT_FOUND' || err.code === 'PROVIDER_UNSUPPORTED' || err.code === 'PROVIDER_INVALID_RESPONSE') {
                markErrorDetailUnavailable(ctx, candidate.id, err.message);
              } else if (err.code === 'PROVIDER_AUTH_FAILED') {
                throw err;
              }
            }
          }
        }
        if (!page.nextCursor) {
          executionsComplete = true;
          break;
        }
        if (seenCursors.has(page.nextCursor) || stats.executionPages >= ctx.config.sync.maxExecutionPages) {
          errorsSeen.push(
            stats.executionPages >= ctx.config.sync.maxExecutionPages
              ? `Execution pagination cap (${ctx.config.sync.maxExecutionPages} pages) reached; a backfill is scheduled from the oldest fetched execution`
              : 'Provider repeated an execution pagination cursor; stopped to avoid a loop',
          );
          break;
        }
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }

      const newState: typeof state = {
        ...state,
        lastSyncAt: nowIso(),
        ...(full ? { lastFullSyncAt: nowIso() } : {}),
      };
      const nextBackfill = oldestStartedAt
        ? new Date(new Date(oldestStartedAt).getTime() - 1).toISOString()
        : null;
      if (backfillMode) {
        newState.backfillBefore = executionsComplete ? null : nextBackfill ?? state.backfillBefore ?? null;
      } else {
        newState.lastExecutionStartedAt =
          maxStartedAt ?? state.lastExecutionStartedAt ?? startedAt;
        newState.backfillBefore = executionsComplete ? null : nextBackfill ?? state.backfillBefore ?? null;
      }
      ctx.db
        .prepare('UPDATE connections SET sync_state_json = ? WHERE id = ?')
        .run(JSON.stringify(newState), connectionId);
      if (executionsComplete) {
        // Delegated so the sync module does not depend on action execution.
        enqueueJob(ctx.db, {
          kind: 'actions.reconcile',
          dedupeKey: `actions-reconcile:${connectionId}`,
          payload: { connectionId },
          maxAttempts: 3,
        });
      }
    } catch (err) {
      executionFailure = err;
      errorsSeen.push(`Execution synchronization failed: ${errorMessage(err)}`);
    }
  }

  // ---- Finalize ------------------------------------------------------------
  const failed = Boolean(workflowFailure) || (Boolean(executionFailure) && stats.executionsSeen === 0);
  const status: SyncResult['status'] = failed ? 'failed' : errorsSeen.length > 0 ? 'partial' : 'success';
  stats.durationMs = Date.now() - new Date(startedAt).getTime();
  const terminalError = workflowFailure ?? executionFailure;
  const errorCode = terminalError instanceof AppError ? terminalError.code : terminalError ? 'SYNC_FAILED' : null;
  const errorText = sanitizeErrorMessage(terminalError ? errorMessage(terminalError) : errorsSeen[0] ?? null);

  ctx.db
    .prepare(
      `UPDATE sync_runs SET status = ?, finished_at = ?, stats_json = ?, error_code = ?, error_message = ?
       WHERE id = ?`,
    )
    .run(status, nowIso(), JSON.stringify(stats), errorCode, errorText, syncRunId);
  ctx.db
    .prepare('UPDATE connections SET last_sync_at = ?, last_sync_status = ?, updated_at = ? WHERE id = ?')
    .run(nowIso(), status, nowIso(), connectionId);

  if (status === 'failed' && terminalError) {
    updateConnectionStatus(ctx, connectionId, connectionStatusForError(terminalError), errorText);
  } else if (status === 'partial') {
    updateConnectionStatus(ctx, connectionId, 'degraded', errorsSeen.join(' | '));
  } else {
    updateConnectionStatus(ctx, connectionId, 'healthy', null);
  }

  const actor: AuditActor =
    options.actor ??
    ({ type: 'system', id: null, label: 'Scheduler', ipHash: null } as AuditActor);
  recordAudit(ctx.db, actor, status === 'failed' ? 'sync.failed' : 'sync.completed', {
    targetType: 'connection',
    targetId: connectionId,
    environmentId: connection.environment_id,
    metadata: { status, trigger: options.trigger, ...stats, errorCode },
  });

  enqueueJob(ctx.db, {
    kind: 'alerts.evaluate',
    dedupeKey: `alerts:eval:${new Date().toISOString().slice(0, 16)}`,
    payload: { environmentId: connection.environment_id },
    maxAttempts: 3,
  });

  if (status === 'failed' && terminalError) {
    if (terminalError instanceof AppError) throw terminalError;
    throw new AppError('PROVIDER_ERROR', errorText ?? 'Synchronization failed', 502, {
      details: { syncRunId, stats },
    });
  }
  return { syncRunId, status, stats, errorCode, errorMessage: errorText };
}

/** A process that died mid-sync leaves a 'running' row; close it honestly. */
export function recoverInterruptedSyncRuns(ctx: AppContext): number {
  const cutoff = new Date(Date.now() - 15 * 60_000).toISOString();
  return ctx.db
    .prepare(
      `UPDATE sync_runs SET status = 'failed', finished_at = ?, error_code = 'INTERRUPTED',
       error_message = 'Synchronization was interrupted before completion (process restart or crash).'
       WHERE status = 'running' AND started_at < ?`,
    )
    .run(nowIso(), cutoff).changes;
}

export function syncRunToDto(row: SyncRunRow): {
  id: string;
  connectionId: string;
  trigger: SyncRunRow['trigger'];
  status: SyncRunRow['status'];
  startedAt: string;
  finishedAt: string | null;
  stats: Record<string, number> | null;
  errorCode: string | null;
  errorMessage: string | null;
} {
  return {
    id: row.id,
    connectionId: row.connection_id,
    trigger: row.trigger,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    stats: parseJson<Record<string, number> | null>(row.stats_json, null),
    errorCode: row.error_code,
    errorMessage: row.error_message,
  };
}
