import type {
  ExecutionDto,
  IncidentDetailDto,
  IncidentDto,
  IncidentStatus,
  Severity,
} from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { ExecutionRow, IncidentRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { assertEnvRole, effectiveEnvRole, listAccessibleEnvironments } from '../auth/access.js';
import { errors } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { redactString } from '../lib/redact.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';

export const INCIDENT_STATUSES: IncidentStatus[] = [
  'open',
  'acknowledged',
  'investigating',
  'mitigated',
  'resolved',
  'closed',
];

export const SEVERITIES: Severity[] = ['low', 'medium', 'high', 'critical'];

interface IncidentJoinedRow extends IncidentRow {
  environment_name: string;
  assignee_name: string | null;
  opener_name: string | null;
}

const INCIDENT_SELECT = `
  SELECT i.*, e.name AS environment_name, a.name AS assignee_name, o.name AS opener_name
  FROM incidents i
  JOIN environments e ON e.id = i.environment_id
  LEFT JOIN users a ON a.id = i.assignee_user_id
  LEFT JOIN users o ON o.id = i.opened_by_user_id`;

function loadWorkflows(ctx: AppContext, incidentIds: string[]): Map<string, IncidentDto['workflows']> {
  const map = new Map<string, IncidentDto['workflows']>();
  if (incidentIds.length === 0) return map;
  const rows = ctx.db
    .prepare(
      `SELECT iw.incident_id, w.id, w.name, w.importance
       FROM incident_workflows iw JOIN workflows w ON w.id = iw.workflow_id
       WHERE iw.incident_id IN (${incidentIds.map(() => '?').join(',')})
       ORDER BY w.name`,
    )
    .all(...incidentIds) as Array<{
    incident_id: string;
    id: string;
    name: string;
    importance: IncidentDto['workflows'][number]['importance'];
  }>;
  for (const row of rows) {
    const list = map.get(row.incident_id) ?? [];
    list.push({ id: row.id, name: row.name, importance: row.importance });
    map.set(row.incident_id, list);
  }
  return map;
}

function incidentDto(
  ctx: AppContext,
  row: IncidentJoinedRow,
  workflows: IncidentDto['workflows'],
): IncidentDto {
  const counts = ctx.db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM incident_executions WHERE incident_id = ?) AS executions,
              (SELECT COUNT(*) FROM incident_events WHERE incident_id = ?) AS events`,
    )
    .get(row.id, row.id) as { executions: number; events: number };
  return {
    id: row.id,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    title: row.title,
    summary: row.summary,
    severity: row.severity,
    status: row.status,
    assigneeUserId: row.assignee_user_id,
    assigneeName: row.assignee_name,
    openedByUserId: row.opened_by_user_id,
    openedByName: row.opener_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    resolution: row.resolution,
    workflows,
    executionCount: counts.executions,
    eventCount: counts.events,
  };
}

export interface IncidentListFilters {
  environmentId?: string;
  status?: IncidentStatus;
  severity?: Severity;
  assigneeUserId?: string;
  search?: string;
  limit: number;
  offset: number;
}

export function listIncidents(
  ctx: AppContext,
  user: AuthUser,
  filters: IncidentListFilters,
): { data: IncidentDto[]; total: number } {
  const envs = listAccessibleEnvironments(ctx.db, user);
  let envIds = envs.map((e) => e.id);
  if (filters.environmentId) {
    if (!envIds.includes(filters.environmentId)) throw errors.notFound('Environment');
    envIds = [filters.environmentId];
  }
  if (envIds.length === 0) return { data: [], total: 0 };
  const where: string[] = [`i.environment_id IN (${envIds.map(() => '?').join(',')})`];
  const params: unknown[] = [...envIds];
  if (filters.status) {
    where.push('i.status = ?');
    params.push(filters.status);
  }
  if (filters.severity) {
    where.push('i.severity = ?');
    params.push(filters.severity);
  }
  if (filters.assigneeUserId) {
    where.push('i.assignee_user_id = ?');
    params.push(filters.assigneeUserId);
  }
  if (filters.search?.trim()) {
    where.push("(i.title LIKE ? ESCAPE '\\' OR i.summary LIKE ? ESCAPE '\\')");
    const term = `%${filters.search.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    params.push(term, term);
  }
  const whereSql = where.join(' AND ');
  const total = (
    ctx.db.prepare(`SELECT COUNT(*) AS c FROM incidents i WHERE ${whereSql}`).get(...params) as { c: number }
  ).c;
  const rows = ctx.db
    .prepare(`${INCIDENT_SELECT} WHERE ${whereSql} ORDER BY
      CASE i.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 WHEN 'investigating' THEN 2 WHEN 'mitigated' THEN 3 ELSE 4 END,
      CASE i.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
      i.created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, filters.limit, filters.offset) as IncidentJoinedRow[];
  const workflows = loadWorkflows(ctx, rows.map((r) => r.id));
  return {
    data: rows.map((r) => incidentDto(ctx, r, workflows.get(r.id) ?? [])),
    total,
  };
}

export function getIncidentRow(ctx: AppContext, user: AuthUser, incidentId: string): IncidentJoinedRow {
  const row = ctx.db.prepare(`${INCIDENT_SELECT} WHERE i.id = ?`).get(incidentId) as
    | IncidentJoinedRow
    | undefined;
  if (!row) throw errors.notFound('Incident');
  assertEnvRole(ctx.db, user, row.environment_id, 'viewer');
  return row;
}

export function getIncidentDetail(ctx: AppContext, user: AuthUser, incidentId: string): IncidentDetailDto {
  const row = getIncidentRow(ctx, user, incidentId);
  const workflowsMap = loadWorkflows(ctx, [incidentId]);
  const events = (
    ctx.db
      .prepare(
        'SELECT id, at, actor_label, type, message, data_json FROM incident_events WHERE incident_id = ? ORDER BY at ASC, rowid ASC',
      )
      .all(incidentId) as Array<{
      id: string;
      at: string;
      actor_label: string;
      type: string;
      message: string | null;
      data_json: string | null;
    }>
  ).map((e) => ({
    id: e.id,
    at: e.at,
    actorLabel: e.actor_label,
    type: e.type,
    message: e.message,
    data: parseJson<unknown>(e.data_json, null),
  }));
  const executions = ctx.db
    .prepare(
      `SELECT x.*, w.name AS workflow_name, e.name AS environment_name
       FROM incident_executions ie
       JOIN executions x ON x.id = ie.execution_id
       JOIN workflows w ON w.id = x.workflow_id
       JOIN environments e ON e.id = x.environment_id
       WHERE ie.incident_id = ? ORDER BY x.started_at DESC LIMIT 100`,
    )
    .all(incidentId) as Array<ExecutionRow & { workflow_name: string; environment_name: string }>;
  const stuckMinutes = ctx.config.alerts.stuckMinutes;
  return {
    ...incidentDto(ctx, row, workflowsMap.get(incidentId) ?? []),
    events,
    executions: executions.map((x) => ({
      id: x.id,
      environmentId: x.environment_id,
      workflowId: x.workflow_id,
      workflowName: x.workflow_name,
      providerExecutionId: x.provider_execution_id,
      mode: x.mode,
      status: x.status,
      rawStatus: x.raw_status,
      startedAt: x.started_at,
      stoppedAt: x.stopped_at,
      durationMs: x.duration_ms,
      errorCategory: x.error_category,
      errorNode: x.error_node,
      errorMessage: x.error_message,
      retryOf: x.retry_of,
      stuck:
        (x.status === 'running' || x.status === 'waiting') &&
        Date.now() - new Date(x.started_at ?? x.first_seen_at).getTime() > stuckMinutes * 60_000,
      firstSeenAt: x.first_seen_at,
      providerUpdatedAt: x.provider_updated_at,
      hasData: x.data_json !== null,
    })) as ExecutionDto[],
  };
}

export interface CreateIncidentInput {
  environmentId: string;
  title: string;
  summary?: string;
  severity?: Severity;
  assigneeUserId?: string | null;
  workflowIds?: string[];
  executionIds?: string[];
}

export function createIncident(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  input: CreateIncidentInput,
): IncidentDto {
  assertEnvRole(ctx.db, user, input.environmentId, 'operator');
  const title = input.title.trim();
  if (!title) throw errors.validation('Incident title is required');
  if (title.length > 200) throw errors.validation('Incident title is too long');
  const severity = input.severity ?? 'medium';
  if (!SEVERITIES.includes(severity)) throw errors.validation('Invalid severity');
  const workflowIds = new Set(input.workflowIds ?? []);
  const executionRows: ExecutionRow[] = [];
  for (const executionId of new Set(input.executionIds ?? [])) {
    const row = ctx.db.prepare('SELECT * FROM executions WHERE id = ?').get(executionId) as
      | ExecutionRow
      | undefined;
    if (!row) throw errors.validation(`Execution ${executionId} was not found`);
    if (row.environment_id !== input.environmentId) {
      throw errors.validation('All linked executions must belong to the incident environment');
    }
    executionRows.push(row);
    workflowIds.add(row.workflow_id);
  }
  for (const workflowId of workflowIds) {
    const wf = ctx.db
      .prepare('SELECT id, environment_id FROM workflows WHERE id = ?')
      .get(workflowId) as { id: string; environment_id: string } | undefined;
    if (!wf) throw errors.validation(`Workflow ${workflowId} was not found`);
    if (wf.environment_id !== input.environmentId) {
      throw errors.validation('All linked workflows must belong to the incident environment');
    }
  }
  if (input.assigneeUserId) {
    const assignee = ctx.db
      .prepare('SELECT id, is_active FROM users WHERE id = ?')
      .get(input.assigneeUserId) as { id: string; is_active: number } | undefined;
    if (!assignee || assignee.is_active !== 1) throw errors.validation('Assignee must be an active user');
  }

  const id = newId('inc');
  const now = nowIso();
  const tx = ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO incidents
         (id, environment_id, title, summary, severity, status, assignee_user_id, opened_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.environmentId,
        title,
        input.summary ? redactString(input.summary).slice(0, 5000) : null,
        severity,
        input.assigneeUserId ?? null,
        user.id,
        now,
        now,
      );
    const linkWf = ctx.db.prepare('INSERT INTO incident_workflows (incident_id, workflow_id) VALUES (?, ?)');
    for (const workflowId of workflowIds) linkWf.run(id, workflowId);
    const linkEx = ctx.db.prepare('INSERT INTO incident_executions (incident_id, execution_id) VALUES (?, ?)');
    for (const exec of executionRows) linkEx.run(id, exec.id);
    ctx.db
      .prepare(
        'INSERT INTO incident_events (id, incident_id, at, actor_user_id, actor_label, type, message, data_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        newId('ince'),
        id,
        now,
        user.id,
        user.name,
        'created',
        `Incident opened with severity ${severity}`,
        JSON.stringify({ workflowIds: [...workflowIds], executionIds: executionRows.map((e) => e.id) }),
      );
  });
  tx.immediate();

  recordAudit(ctx.db, actor, 'incident.created', {
    targetType: 'incident',
    targetId: id,
    environmentId: input.environmentId,
    metadata: { title, severity, workflowIds: [...workflowIds], executionIds: executionRows.map((e) => e.id) },
  });
  const row = getIncidentRow(ctx, user, id);
  return incidentDto(ctx, row, loadWorkflows(ctx, [id]).get(id) ?? []);
}

function addIncidentEvent(
  ctx: AppContext,
  incidentId: string,
  user: AuthUser | null,
  type: string,
  message: string,
  data?: Record<string, unknown>,
): void {
  ctx.db
    .prepare(
      `INSERT INTO incident_events (id, incident_id, at, actor_user_id, actor_label, type, message, data_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      newId('ince'),
      incidentId,
      nowIso(),
      user?.id ?? null,
      user?.name ?? 'System',
      type,
      redactString(message).slice(0, 2000),
      data ? JSON.stringify(data) : null,
    );
}

export interface UpdateIncidentInput {
  title?: string;
  summary?: string | null;
  severity?: Severity;
  status?: IncidentStatus;
  assigneeUserId?: string | null;
  resolution?: string | null;
}

export function updateIncident(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  incidentId: string,
  input: UpdateIncidentInput,
): IncidentDetailDto {
  const row = getIncidentRow(ctx, user, incidentId);
  assertEnvRole(ctx.db, user, row.environment_id, 'operator');
  if (input.status && !INCIDENT_STATUSES.includes(input.status)) throw errors.validation('Invalid status');
  if (input.severity && !SEVERITIES.includes(input.severity)) throw errors.validation('Invalid severity');
  if (input.assigneeUserId) {
    const assignee = ctx.db
      .prepare('SELECT id, is_active FROM users WHERE id = ?')
      .get(input.assigneeUserId) as { id: string; is_active: number } | undefined;
    if (!assignee || assignee.is_active !== 1) throw errors.validation('Assignee must be an active user');
  }
  const now = nowIso();
  const terminal = input.status === 'resolved' || input.status === 'closed';
  const resolution = input.resolution ?? row.resolution;
  if (terminal && !resolution?.trim()) {
    throw errors.validation('A resolution summary is required when resolving or closing an incident');
  }
  const changes: string[] = [];
  if (input.status && input.status !== row.status) changes.push(`Status: ${row.status} → ${input.status}`);
  if (input.severity && input.severity !== row.severity) changes.push(`Severity: ${row.severity} → ${input.severity}`);
  if (input.assigneeUserId !== undefined && input.assigneeUserId !== row.assignee_user_id) {
    changes.push('Assignee changed');
  }
  if (input.title && input.title.trim() !== row.title) changes.push('Title changed');

  ctx.db
    .prepare(
      `UPDATE incidents SET title = ?, summary = ?, severity = ?, status = ?, assignee_user_id = ?,
       acknowledged_at = CASE WHEN ? IN ('acknowledged','investigating','mitigated') AND acknowledged_at IS NULL THEN ? ELSE acknowledged_at END,
       resolved_at = CASE WHEN ? IN ('resolved','closed') THEN COALESCE(resolved_at, ?) ELSE NULL END,
       resolution = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      input.title?.trim() || row.title,
      input.summary === undefined ? row.summary : input.summary ? redactString(input.summary).slice(0, 5000) : null,
      input.severity ?? row.severity,
      input.status ?? row.status,
      input.assigneeUserId === undefined ? row.assignee_user_id : input.assigneeUserId,
      input.status ?? row.status,
      now,
      input.status ?? row.status,
      now,
      resolution ? redactString(resolution).slice(0, 5000) : null,
      now,
      incidentId,
    );
  if (changes.length > 0) {
    addIncidentEvent(ctx, incidentId, user, 'updated', changes.join('; '), {
      status: input.status,
      severity: input.severity,
      assigneeUserId: input.assigneeUserId,
    });
  }
  if (terminal && resolution) {
    addIncidentEvent(ctx, incidentId, user, 'resolved', `Incident ${input.status}: ${resolution}`);
  }
  recordAudit(ctx.db, actor, 'incident.updated', {
    targetType: 'incident',
    targetId: incidentId,
    environmentId: row.environment_id,
    metadata: { changes, status: input.status, severity: input.severity },
  });
  return getIncidentDetail(ctx, user, incidentId);
}

export function addIncidentNote(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  incidentId: string,
  message: string,
): IncidentDetailDto {
  const row = getIncidentRow(ctx, user, incidentId);
  assertEnvRole(ctx.db, user, row.environment_id, 'operator');
  const text = message.trim();
  if (!text) throw errors.validation('Note cannot be empty');
  if (text.length > 5000) throw errors.validation('Note is too long');
  addIncidentEvent(ctx, incidentId, user, 'note', text);
  ctx.db.prepare('UPDATE incidents SET updated_at = ? WHERE id = ?').run(nowIso(), incidentId);
  recordAudit(ctx.db, actor, 'incident.note_added', {
    targetType: 'incident',
    targetId: incidentId,
    environmentId: row.environment_id,
    metadata: { length: text.length },
  });
  return getIncidentDetail(ctx, user, incidentId);
}

export function linkIncidentExecution(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  incidentId: string,
  executionId: string,
): IncidentDetailDto {
  const incident = getIncidentRow(ctx, user, incidentId);
  assertEnvRole(ctx.db, user, incident.environment_id, 'operator');
  const execution = ctx.db.prepare('SELECT * FROM executions WHERE id = ?').get(executionId) as
    | ExecutionRow
    | undefined;
  if (!execution) throw errors.notFound('Execution');
  if (execution.environment_id !== incident.environment_id) {
    throw errors.validation('Execution belongs to a different environment');
  }
  ctx.db
    .prepare('INSERT INTO incident_executions (incident_id, execution_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
    .run(incidentId, executionId);
  ctx.db
    .prepare('INSERT INTO incident_workflows (incident_id, workflow_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
    .run(incidentId, execution.workflow_id);
  addIncidentEvent(ctx, incidentId, user, 'execution_linked', 'Linked an execution to the incident', {
    executionId,
  });
  recordAudit(ctx.db, actor, 'incident.execution_linked', {
    targetType: 'incident',
    targetId: incidentId,
    environmentId: incident.environment_id,
    metadata: { executionId },
  });
  return getIncidentDetail(ctx, user, incidentId);
}

/**
 * Evidence-based grouping suggestion. It returns candidates; it never merges
 * incidents or hides individual executions automatically.
 */
export function suggestRelatedFailures(
  ctx: AppContext,
  user: AuthUser,
  executionId: string,
  hours = 6,
): Array<{
  execution: ExecutionDto;
  reason: string;
}> {
  const base = ctx.db
    .prepare(
      `SELECT x.*, w.name AS workflow_name, e.name AS environment_name
       FROM executions x JOIN workflows w ON w.id = x.workflow_id JOIN environments e ON e.id = x.environment_id
       WHERE x.id = ?`,
    )
    .get(executionId) as
    | (ExecutionRow & { workflow_name: string; environment_name: string })
    | undefined;
  if (!base) throw errors.notFound('Execution');
  assertEnvRole(ctx.db, user, base.environment_id, 'viewer');
  const from = new Date(new Date(base.started_at ?? base.first_seen_at).getTime() - hours * 3600_000).toISOString();
  const to = new Date(new Date(base.started_at ?? base.first_seen_at).getTime() + hours * 3600_000).toISOString();
  const rows = ctx.db
    .prepare(
      `SELECT x.*, w.name AS workflow_name, e.name AS environment_name
       FROM executions x JOIN workflows w ON w.id = x.workflow_id JOIN environments e ON e.id = x.environment_id
       WHERE x.environment_id = ? AND x.id <> ? AND x.status IN ('error','crashed')
         AND x.started_at BETWEEN ? AND ?
         AND (x.workflow_id = ? OR x.error_category = ?)
       ORDER BY x.started_at DESC LIMIT 50`,
    )
    .all(base.environment_id, executionId, from, to, base.workflow_id, base.error_category ?? '') as Array<
    ExecutionRow & { workflow_name: string; environment_name: string }
  >;
  return rows.map((x) => {
    const sameWorkflow = x.workflow_id === base.workflow_id;
    const sameCategory = base.error_category && x.error_category === base.error_category;
    return {
      execution: {
        id: x.id,
        environmentId: x.environment_id,
        workflowId: x.workflow_id,
        workflowName: x.workflow_name,
        providerExecutionId: x.provider_execution_id,
        mode: x.mode,
        status: x.status,
        rawStatus: x.raw_status,
        startedAt: x.started_at,
        stoppedAt: x.stopped_at,
        durationMs: x.duration_ms,
        errorCategory: x.error_category,
        errorNode: x.error_node,
        errorMessage: x.error_message,
        retryOf: x.retry_of,
        stuck: false,
        firstSeenAt: x.first_seen_at,
        providerUpdatedAt: x.provider_updated_at,
        hasData: x.data_json !== null,
      },
      reason: sameWorkflow
        ? 'Same workflow, same time window'
        : sameCategory
          ? `Different workflow with the same failure category (${x.error_category})`
          : 'Same environment and time window',
    };
  });
}

export function incidentRoleFor(ctx: AppContext, user: AuthUser, environmentId: string) {
  return effectiveEnvRole(ctx.db, user, environmentId);
}
