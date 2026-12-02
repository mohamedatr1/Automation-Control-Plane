import type { AppContext } from '../context.js';
import type { ConnectionRow, ExecutionRow, WorkflowRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import { classifyFailure, isTerminalStatus } from '../domain/failure.js';
import { canonicalJson, sha256Hex } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import { deepRedact, sanitizeErrorMessage, truncateUtf8 } from '../lib/redact.js';
import { msBetween, nowIso } from '../lib/time.js';
import type { ProviderExecution, ProviderWorkflow } from '../providers/types.js';
import { buildWorkflowSnapshot, diffSnapshots, snapshotForStorage } from '../providers/normalize.js';

export interface WorkflowIngestStats {
  created: number;
  updated: number;
  unchanged: number;
  versioned: number;
  activationChanged: number;
  outOfOrderIgnored: number;
  present: number;
}

export function ingestWorkflowPage(
  ctx: AppContext,
  connection: ConnectionRow,
  workflows: ProviderWorkflow[],
  seenAt = nowIso(),
): { stats: WorkflowIngestStats; ids: string[] } {
  const stats: WorkflowIngestStats = {
    created: 0,
    updated: 0,
    unchanged: 0,
    versioned: 0,
    activationChanged: 0,
    outOfOrderIgnored: 0,
    present: 0,
  };
  const ids: string[] = [];
  const tx = ctx.db.transaction(() => {
    const findByProvider = ctx.db.prepare(
      'SELECT * FROM workflows WHERE connection_id = ? AND provider_workflow_id = ?',
    );
    const insertWorkflow = ctx.db.prepare(
      `INSERT INTO workflows
       (id, environment_id, connection_id, provider_workflow_id, name, description, is_active, is_archived,
        is_present, provider_created_at, provider_updated_at, source_checksum, node_count, trigger_types_json,
        provider_tags_json, operational_tags_json, importance, first_seen_at, last_seen_at, last_synced_at)
       VALUES (@id, @environmentId, @connectionId, @providerWorkflowId, @name, NULL, @isActive, @isArchived,
       1, @providerCreatedAt, @providerUpdatedAt, @checksum, @nodeCount, @triggerTypes, @providerTags, '[]',
        'normal', @seenAt, @seenAt, @seenAt)`,
    );
    const insertVersion = ctx.db.prepare(
      `INSERT INTO workflow_versions
       (id, workflow_id, checksum, provider_version_id, captured_at, change_kind, summary_json, snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateProviderFields = ctx.db.prepare(
      `UPDATE workflows SET name = ?, is_active = ?, is_archived = ?, is_present = 1,
       provider_created_at = COALESCE(?, provider_created_at),
       provider_updated_at = ?, source_checksum = ?, node_count = ?, trigger_types_json = ?,
       provider_tags_json = ?, last_seen_at = ?, last_synced_at = ?
       WHERE id = ?`,
    );
    const touch = ctx.db.prepare(
      'UPDATE workflows SET is_present = 1, last_seen_at = ?, last_synced_at = ?, provider_tags_json = ? WHERE id = ?',
    );
    const latestVersion = ctx.db.prepare(
      'SELECT snapshot_json FROM workflow_versions WHERE workflow_id = ? ORDER BY captured_at DESC LIMIT 1',
    );

    for (const wf of workflows) {
      const snapshot = buildWorkflowSnapshot(wf);
      const existing = findByProvider.get(connection.id, wf.id) as WorkflowRow | undefined;
      const providerTags = JSON.stringify(snapshot.providerTags);

      if (!existing) {
        const id = newId('wf');
        insertWorkflow.run({
          id,
          environmentId: connection.environment_id,
          connectionId: connection.id,
          providerWorkflowId: wf.id,
          name: wf.name,
          isActive: wf.active ? 1 : 0,
          isArchived: wf.archived ? 1 : 0,
          providerCreatedAt: wf.createdAt,
          providerUpdatedAt: wf.updatedAt,
          checksum: snapshot.checksum,
          nodeCount: snapshot.nodeCount,
          triggerTypes: JSON.stringify(snapshot.triggerTypes),
          providerTags,
          seenAt,
        });
        insertVersion.run(
          newId('wfv'),
          id,
          snapshot.checksum,
          wf.versionId,
          seenAt,
          'first_seen',
          JSON.stringify(['Workflow first observed']),
          snapshotForStorage(wf, snapshot),
        );
        stats.created += 1;
        stats.versioned += 1;
        ids.push(id);
        continue;
      }

      ids.push(existing.id);
      const checksumChanged = existing.source_checksum !== snapshot.checksum;
      const providerTime = wf.updatedAt ? new Date(wf.updatedAt).getTime() : null;
      const storedTime = existing.provider_updated_at
        ? new Date(existing.provider_updated_at).getTime()
        : null;
      const incomingOlder =
        checksumChanged && providerTime !== null && storedTime !== null && providerTime < storedTime;

      if (incomingOlder) {
        stats.outOfOrderIgnored += 1;
        touch.run(seenAt, seenAt, providerTags, existing.id);
        stats.unchanged += 1;
        continue;
      }

      if (checksumChanged) {
        const prevRow = latestVersion.get(existing.id) as { snapshot_json: string } | undefined;
        const previous = prevRow
          ? (parseJson<{
              name: string;
              active: boolean;
              nodes: Array<{ name: string; type: string; disabled: boolean }>;
            } | null>(prevRow.snapshot_json, null) as {
              name: string;
              active: boolean;
              nodes: Array<{ name: string; type: string; disabled: boolean }>;
            } | null)
          : null;
        const summary = diffSnapshots(previous, snapshot);
        const changeKind =
          previous && previous.active !== snapshot.active && summary.every((s) => s.includes('activat') || s.includes('deactivat'))
            ? 'activation'
            : 'configuration';
        updateProviderFields.run(
          wf.name,
          wf.active ? 1 : 0,
          wf.archived ? 1 : 0,
          wf.createdAt,
          wf.updatedAt,
          snapshot.checksum,
          snapshot.nodeCount,
          JSON.stringify(snapshot.triggerTypes),
          providerTags,
          seenAt,
          seenAt,
          existing.id,
        );
        insertVersion.run(
          newId('wfv'),
          existing.id,
          snapshot.checksum,
          wf.versionId,
          seenAt,
          changeKind,
          JSON.stringify(summary),
          snapshotForStorage(wf, snapshot),
        );
        stats.updated += 1;
        stats.versioned += 1;
        if (existing.is_active !== (wf.active ? 1 : 0)) stats.activationChanged += 1;
      } else {
        touch.run(seenAt, seenAt, providerTags, existing.id);
        stats.unchanged += 1;
      }
    }
  });
  tx.immediate();
  stats.present = ids.length;
  return { stats, ids };
}

/** Mark workflows absent from a successful full listing. Never call on a partial listing. */
export function markMissingWorkflows(db: AppContext['db'], connectionId: string, seenIds: string[], seenAt = nowIso()): number {
  const tx = db.transaction(() => {
    db.prepare('UPDATE workflows SET is_present = 0 WHERE connection_id = ? AND is_present = 1').run(connectionId);
    const update = db.prepare('UPDATE workflows SET is_present = 1 WHERE id = ?');
    for (const id of seenIds) update.run(id);
    return db
      .prepare('SELECT COUNT(*) AS c FROM workflows WHERE connection_id = ? AND is_present = 0')
      .get(connectionId) as { c: number };
  });
  const result = tx.immediate();
  void seenAt;
  return result.c;
}

export interface ExecutionIngestStats {
  inserted: number;
  updated: number;
  unchanged: number;
  outOfOrderIgnored: number;
  terminalConflicts: number;
  unknownWorkflow: number;
  errorDetailCandidates: Array<{ id: string; providerId: string }>;
}

function lastEvent(
  db: AppContext['db'],
  executionId: string,
): { kind: string; from_status: string | null; to_status: string | null } | undefined {
  return db
    .prepare(
      'SELECT kind, from_status, to_status FROM execution_events WHERE execution_id = ? ORDER BY at DESC, rowid DESC LIMIT 1',
    )
    .get(executionId) as
    | { kind: string; from_status: string | null; to_status: string | null }
    | undefined;
}

function addEvent(
  db: AppContext['db'],
  executionId: string,
  kind: string,
  fromStatus: string | null,
  toStatus: string | null,
  at: string,
  detail?: Record<string, unknown>,
): void {
  const previous = lastEvent(db, executionId);
  if (
    previous &&
    previous.kind === kind &&
    previous.from_status === fromStatus &&
    previous.to_status === toStatus &&
    kind !== 'status_transition'
  ) {
    return;
  }
  db.prepare(
    `INSERT INTO execution_events (id, execution_id, at, kind, from_status, to_status, detail_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId('exe'),
    executionId,
    at,
    kind,
    fromStatus,
    toStatus,
    detail ? JSON.stringify(deepRedact(detail)) : null,
  );
}

function classifyForExecution(exec: ProviderExecution): string | null {
  if (exec.status === 'canceled') return 'canceled';
  if (exec.status !== 'error' && exec.status !== 'crashed') return null;
  return classifyFailure({
    message: exec.error?.message ?? null,
    nodeType: exec.error?.nodeType ?? null,
    httpCode: exec.error?.httpCode ?? null,
    status: exec.status,
  });
}

function executionData(
  ctx: AppContext,
  exec: ProviderExecution,
): { json: string | null; truncated: number; hash: string | null } {
  if (!ctx.config.data.storeExecutionData || exec.data === null || exec.data === undefined) {
    return { json: null, truncated: 0, hash: null };
  }
  const safe = deepRedact(exec.data, 5);
  const serialized = JSON.stringify(safe);
  const { text, truncated } = truncateUtf8(serialized, ctx.config.data.maxExecutionDataBytes);
  return {
    json: text,
    truncated: truncated ? 1 : 0,
    hash: sha256Hex(serialized),
  };
}

export function ingestExecutionPage(
  ctx: AppContext,
  connection: ConnectionRow,
  executions: ProviderExecution[],
  seenAt = nowIso(),
): ExecutionIngestStats {
  const stats: ExecutionIngestStats = {
    inserted: 0,
    updated: 0,
    unchanged: 0,
    outOfOrderIgnored: 0,
    terminalConflicts: 0,
    unknownWorkflow: 0,
    errorDetailCandidates: [],
  };
  if (executions.length === 0) return stats;

  const workflowMap = new Map<string, { id: string; name: string }>();
  for (const wf of ctx.db
    .prepare('SELECT id, provider_workflow_id, name FROM workflows WHERE connection_id = ?')
    .all(connection.id) as Array<{ id: string; provider_workflow_id: string; name: string }>) {
    workflowMap.set(wf.provider_workflow_id, { id: wf.id, name: wf.name });
  }

  const tx = ctx.db.transaction(() => {
    const findByProvider = ctx.db.prepare(
      'SELECT * FROM executions WHERE connection_id = ? AND provider_execution_id = ?',
    );
    const insert = ctx.db.prepare(
      `INSERT INTO executions
       (id, environment_id, workflow_id, connection_id, provider_execution_id, mode, status, raw_status,
        is_finished, started_at, stopped_at, duration_ms, error_category, error_node, error_message,
        error_detail_fetched_at, retry_of, provider_updated_at, first_seen_at, last_seen_at, data_json,
        data_truncated, data_hash)
       VALUES (@id, @environmentId, @workflowId, @connectionId, @providerExecutionId, @mode, @status, @rawStatus,
        @isFinished, @startedAt, @stoppedAt, @durationMs, @errorCategory, @errorNode, @errorMessage,
        @errorDetailFetchedAt, @retryOf, @providerUpdatedAt, @seenAt, @seenAt, @dataJson, @dataTruncated, @dataHash)`,
    );
    const updateState = ctx.db.prepare(
      `UPDATE executions SET status = ?, is_finished = ?, raw_status = ?, stopped_at = COALESCE(?, stopped_at),
       duration_ms = COALESCE(?, duration_ms), provider_updated_at = COALESCE(?, provider_updated_at),
       last_seen_at = ?, error_category = COALESCE(?, error_category), error_node = COALESCE(?, error_node),
       error_message = COALESCE(?, error_message), error_detail_fetched_at = COALESCE(?, error_detail_fetched_at),
       retry_of = COALESCE(?, retry_of), data_json = COALESCE(?, data_json),
       data_truncated = CASE WHEN ? IS NULL THEN data_truncated ELSE ? END,
       data_hash = COALESCE(?, data_hash)
       WHERE id = ?`,
    );
    const touch = ctx.db.prepare('UPDATE executions SET last_seen_at = ? WHERE id = ?');

    for (const exec of executions) {
      const workflow = workflowMap.get(exec.workflowId);
      if (!workflow) {
        stats.unknownWorkflow += 1;
        continue;
      }
      if (!exec.id) {
        stats.unknownWorkflow += 1;
        continue;
      }
      const terminal = isTerminalStatus(exec.status);
      const duration = terminal ? msBetween(exec.startedAt, exec.stoppedAt) : null;
      const errorCategory = classifyForExecution(exec);
      const errorNode = exec.error?.nodeName ? sanitizeErrorMessage(exec.error.nodeName, 300) : null;
      const errorMessage = exec.error?.message ? sanitizeErrorMessage(exec.error.message) : null;
      const data = executionData(ctx, exec);
      const providerTime = exec.stoppedAt ?? exec.startedAt ?? null;
      const existing = findByProvider.get(connection.id, exec.id) as ExecutionRow | undefined;

      if (!existing) {
        const id = newId('ex');
        insert.run({
          id,
          environmentId: connection.environment_id,
          workflowId: workflow.id,
          connectionId: connection.id,
          providerExecutionId: exec.id,
          mode: exec.mode,
          status: exec.status,
          rawStatus: exec.rawStatus,
          isFinished: terminal ? 1 : 0,
          startedAt: exec.startedAt,
          stoppedAt: exec.stoppedAt,
          durationMs: duration,
          errorCategory,
          errorNode,
          errorMessage,
          errorDetailFetchedAt: errorMessage ? seenAt : null,
          retryOf: exec.retryOf,
          providerUpdatedAt: providerTime,
          seenAt,
          dataJson: data.json,
          dataTruncated: data.truncated,
          dataHash: data.hash,
        });
        addEvent(ctx.db, id, 'observed', null, exec.status, seenAt);
        stats.inserted += 1;
        if ((exec.status === 'error' || exec.status === 'crashed') && !errorMessage) {
          stats.errorDetailCandidates.push({ id, providerId: exec.id });
        }
        continue;
      }

      const existingTerminal = isTerminalStatus(existing.status);
      const hasError = Boolean(errorMessage);
      const dataJson = data.json;

      if (existingTerminal && !terminal && existing.status !== exec.status) {
        stats.outOfOrderIgnored += 1;
        touch.run(seenAt, existing.id);
        addEvent(ctx.db, existing.id, 'ignored_stale_state', existing.status, exec.status, seenAt);
        continue;
      }
      if (existingTerminal && terminal && existing.status !== exec.status) {
        stats.terminalConflicts += 1;
        touch.run(seenAt, existing.id);
        addEvent(ctx.db, existing.id, 'terminal_state_conflict', existing.status, exec.status, seenAt, {
          note: 'Provider reports a different terminal state for the same execution; the first observed terminal state is retained.',
        });
        continue;
      }

      const statusChanged = existing.status !== exec.status;
      updateState.run(
        exec.status,
        terminal ? 1 : 0,
        exec.rawStatus,
        exec.stoppedAt,
        duration,
        providerTime,
        seenAt,
        hasError ? errorCategory : null,
        hasError ? errorNode : null,
        hasError ? errorMessage : null,
        hasError ? seenAt : null,
        exec.retryOf,
        dataJson,
        dataJson,
        data.truncated ? 1 : 0,
        data.hash,
        existing.id,
      );
      if (statusChanged) {
        addEvent(ctx.db, existing.id, 'status_transition', existing.status, exec.status, seenAt);
        stats.updated += 1;
      } else {
        stats.unchanged += 1;
      }
      if ((exec.status === 'error' || exec.status === 'crashed') && !hasError && !existing.error_message && !existing.error_detail_fetched_at) {
        stats.errorDetailCandidates.push({ id: existing.id, providerId: exec.id });
      }
    }
  });
  tx.immediate();
  return stats;
}

export function markErrorDetailUnavailable(
  ctx: AppContext,
  executionId: string,
  reason: string,
  at = nowIso(),
): void {
  ctx.db
    .prepare('UPDATE executions SET error_detail_fetched_at = ? WHERE id = ? AND error_detail_fetched_at IS NULL')
    .run(at, executionId);
  addEvent(ctx.db, executionId, 'error_detail_unavailable', null, null, at, { reason: reason.slice(0, 300) });
}

export function applyExecutionErrorDetail(
  ctx: AppContext,
  executionId: string,
  exec: ProviderExecution,
  fetchedAt = nowIso(),
): { category: string | null; storedData: boolean } {
  const errorMessage = exec.error?.message ? sanitizeErrorMessage(exec.error.message) : null;
  const errorNode = exec.error?.nodeName ? sanitizeErrorMessage(exec.error.nodeName, 300) : null;
  const category =
    errorMessage || exec.status === 'error' || exec.status === 'crashed'
      ? classifyFailure({
          message: errorMessage,
          nodeType: exec.error?.nodeType ?? null,
          httpCode: exec.error?.httpCode ?? null,
          status: exec.status,
        })
      : null;
  const data = executionData(ctx, exec);
  ctx.db
    .prepare(
      `UPDATE executions SET error_category = ?, error_node = ?, error_message = ?,
       error_detail_fetched_at = ?, data_json = COALESCE(?, data_json),
       data_truncated = CASE WHEN ? IS NULL THEN data_truncated ELSE ? END,
       data_hash = COALESCE(?, data_hash) WHERE id = ?`,
    )
    .run(
      category,
      errorNode,
      errorMessage,
      fetchedAt,
      data.json,
      data.json,
      data.truncated,
      data.hash,
      executionId,
    );
  addEvent(ctx.db, executionId, 'error_detail_observed', null, null, fetchedAt, {
    category,
    node: errorNode,
    httpCode: exec.error?.httpCode ?? null,
  });
  return { category, storedData: data.json !== null };
}
