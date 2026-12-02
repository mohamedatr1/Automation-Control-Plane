import type { ExecutionDetailDto, ExecutionDto, ExecutionStatus } from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { ActionRequestRow, ExecutionRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { assertEnvRole, effectiveEnvRole, listAccessibleEnvironments } from '../auth/access.js';
import { errors } from '../lib/errors.js';
import { isTerminalStatus } from '../domain/failure.js';
import { deepRedact } from '../lib/redact.js';
import { nowIso } from '../lib/time.js';
import { actionToDto, type ActionWithNames } from './actions.js';

interface ExecutionJoinedRow extends ExecutionRow {
  workflow_name: string;
  environment_name: string;
}

const EXECUTION_SELECT = `
  SELECT x.*, w.name AS workflow_name, e.name AS environment_name
  FROM executions x
  JOIN workflows w ON w.id = x.workflow_id
  JOIN environments e ON e.id = x.environment_id`;

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function isStuck(row: ExecutionRow, stuckMinutes: number, now = new Date()): boolean {
  if (row.status !== 'running' && row.status !== 'waiting') return false;
  const started = row.started_at ? new Date(row.started_at).getTime() : new Date(row.first_seen_at).getTime();
  return now.getTime() - started > stuckMinutes * 60_000;
}

function toDto(ctx: AppContext, row: ExecutionJoinedRow): ExecutionDto {
  return {
    id: row.id,
    environmentId: row.environment_id,
    workflowId: row.workflow_id,
    workflowName: row.workflow_name,
    providerExecutionId: row.provider_execution_id,
    mode: row.mode,
    status: row.status,
    rawStatus: row.raw_status,
    startedAt: row.started_at,
    stoppedAt: row.stopped_at,
    durationMs: row.duration_ms,
    errorCategory: row.error_category,
    errorNode: row.error_node,
    errorMessage: row.error_message,
    retryOf: row.retry_of,
    stuck: isStuck(row, ctx.config.alerts.stuckMinutes),
    firstSeenAt: row.first_seen_at,
    providerUpdatedAt: row.provider_updated_at,
    hasData: row.data_json !== null,
  };
}

export interface ExecutionListFilters {
  environmentId?: string;
  workflowId?: string;
  status?: ExecutionStatus;
  from?: string;
  to?: string;
  search?: string;
  errorCategory?: string;
  limit: number;
  offset: number;
}

export function listExecutions(
  ctx: AppContext,
  user: AuthUser,
  filters: ExecutionListFilters,
): { data: ExecutionDto[]; total: number } {
  const envs = listAccessibleEnvironments(ctx.db, user);
  let envIds = envs.map((e) => e.id);
  if (filters.environmentId) {
    if (!envIds.includes(filters.environmentId)) throw errors.notFound('Environment');
    envIds = [filters.environmentId];
  }
  if (envIds.length === 0) return { data: [], total: 0 };

  const where: string[] = [`x.environment_id IN (${envIds.map(() => '?').join(',')})`];
  const params: unknown[] = [...envIds];
  if (filters.workflowId) {
    where.push('x.workflow_id = ?');
    params.push(filters.workflowId);
  }
  if (filters.status) {
    where.push('x.status = ?');
    params.push(filters.status);
  }
  if (filters.from) {
    where.push('x.started_at >= ?');
    params.push(filters.from);
  }
  if (filters.to) {
    where.push('x.started_at <= ?');
    params.push(filters.to);
  }
  if (filters.errorCategory) {
    where.push('x.error_category = ?');
    params.push(filters.errorCategory);
  }
  if (filters.search?.trim()) {
    const term = `%${escapeLike(filters.search.trim())}%`;
    where.push(
      "(x.provider_execution_id LIKE ? ESCAPE '\\' OR x.error_message LIKE ? ESCAPE '\\' OR w.name LIKE ? ESCAPE '\\')",
    );
    params.push(term, term, term);
  }
  const whereSql = where.join(' AND ');
  const total = (
    ctx.db
      .prepare(
        `SELECT COUNT(*) AS c FROM executions x JOIN workflows w ON w.id = x.workflow_id WHERE ${whereSql}`,
      )
      .get(...params) as { c: number }
  ).c;
  const rows = ctx.db
    .prepare(`${EXECUTION_SELECT} WHERE ${whereSql} ORDER BY x.started_at DESC, x.first_seen_at DESC LIMIT ? OFFSET ?`)
    .all(...params, filters.limit, filters.offset) as ExecutionJoinedRow[];
  return { data: rows.map((r) => toDto(ctx, r)), total };
}

export function getExecutionForUser(ctx: AppContext, user: AuthUser, executionId: string): ExecutionJoinedRow {
  const row = ctx.db.prepare(`${EXECUTION_SELECT} WHERE x.id = ?`).get(executionId) as
    | ExecutionJoinedRow
    | undefined;
  if (!row) throw errors.notFound('Execution');
  assertEnvRole(ctx.db, user, row.environment_id, 'viewer');
  return row;
}

export function getExecutionDetail(ctx: AppContext, user: AuthUser, executionId: string): ExecutionDetailDto {
  const row = getExecutionForUser(ctx, user, executionId);
  const base = toDto(ctx, row);
  const events = (
    ctx.db
      .prepare(
        `SELECT id, at, kind, from_status, to_status, detail_json FROM execution_events
         WHERE execution_id = ? ORDER BY at ASC, rowid ASC LIMIT 100`,
      )
      .all(executionId) as Array<{
      id: string;
      at: string;
      kind: string;
      from_status: string | null;
      to_status: string | null;
      detail_json: string | null;
    }>
  ).map((e) => ({
    id: e.id,
    at: e.at,
    kind: e.kind,
    fromStatus: e.from_status,
    toStatus: e.to_status,
    detail: parseJson<unknown>(e.detail_json, null),
  }));

  const relatedRows = ctx.db
    .prepare(
      `SELECT x.*, w.name AS workflow_name, e.name AS environment_name
       FROM executions x JOIN workflows w ON w.id = x.workflow_id JOIN environments e ON e.id = x.environment_id
       WHERE x.workflow_id = ? AND x.id <> ?
         AND (
           x.retry_of = ? OR ? = x.retry_of
           OR (x.started_at IS NOT NULL AND x.started_at >= ? AND x.started_at <= ?)
         )
       ORDER BY x.started_at DESC LIMIT 8`,
    )
    .all(
      row.workflow_id,
      row.id,
      row.provider_execution_id,
      row.provider_execution_id,
      new Date(new Date(row.started_at ?? row.first_seen_at).getTime() - 60 * 60_000).toISOString(),
      new Date(new Date(row.started_at ?? row.first_seen_at).getTime() + 60 * 60_000).toISOString(),
    ) as ExecutionJoinedRow[];

  const actionRows = ctx.db
    .prepare(
      `SELECT a.*, w.name AS workflow_name, c.name AS connection_name,
              ru.name AS requester_name, du.name AS decider_name
       FROM action_requests a
       LEFT JOIN workflows w ON w.id = a.workflow_id
       LEFT JOIN connections c ON c.id = COALESCE(a.connection_id, w.connection_id)
       LEFT JOIN users ru ON ru.id = a.requested_by
       LEFT JOIN users du ON du.id = a.decided_by
       WHERE a.execution_id = ? ORDER BY a.created_at DESC LIMIT 20`,
    )
    .all(executionId) as ActionWithNames[];
  const role = effectiveEnvRole(ctx.db, user, row.environment_id);

  return {
    ...base,
    events,
    related: relatedRows.map((r) => toDto(ctx, r)),
    dataExcerpt: row.data_json ? deepRedact(parseJson<unknown>(row.data_json, null)) : null,
    actions: actionRows.map((a) => actionToDto(ctx, a, role, user)),
  };
}

export interface ExecutionStats {
  total: number;
  success: number;
  failed: number;
  canceled: number;
  running: number;
  successRate: number | null;
  lastExecutionAt: string | null;
}

export function executionStatsForWorkflow(
  ctx: AppContext,
  workflowId: string,
  windowMinutes = 1440,
): ExecutionStats {
  const cutoff = new Date(Date.now() - windowMinutes * 60_000).toISOString();
  const row = ctx.db
    .prepare(
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
         SUM(CASE WHEN status IN ('error','crashed') THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled,
         SUM(CASE WHEN status IN ('running','waiting','new') THEN 1 ELSE 0 END) AS running,
         MAX(started_at) AS last_at
       FROM executions WHERE workflow_id = ? AND started_at >= ?`,
    )
    .get(workflowId, cutoff) as {
    total: number;
    success: number | null;
    failed: number | null;
    canceled: number | null;
    running: number | null;
    last_at: string | null;
  };
  const success = row.success ?? 0;
  const failed = row.failed ?? 0;
  return {
    total: row.total,
    success,
    failed,
    canceled: row.canceled ?? 0,
    running: row.running ?? 0,
    successRate: success + failed > 0 ? Math.round((success / (success + failed)) * 1000) / 10 : null,
    lastExecutionAt: row.last_at,
  };
}
