import type {
  HealthState,
  Importance,
  WorkflowDetailResponse,
  WorkflowDto,
  WorkflowVersionDto,
} from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { WorkflowRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import { assertEnvRole, effectiveEnvRole, listAccessibleEnvironments } from '../auth/access.js';
import type { AuthUser } from '../auth/access.js';
import { errors } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';
import { computeWorkflowHealthBatch, computeWorkflowP95 } from './health.js';

interface WorkflowJoinedRow extends WorkflowRow {
  environment_name: string;
  connection_name: string;
  owner_name: string | null;
  process_name: string | null;
}

const WORKFLOW_SELECT = `
  SELECT w.*, e.name AS environment_name, c.name AS connection_name,
         u.name AS owner_name, bp.name AS process_name
  FROM workflows w
  JOIN environments e ON e.id = w.environment_id
  JOIN connections c ON c.id = w.connection_id
  LEFT JOIN users u ON u.id = w.owner_user_id
  LEFT JOIN business_processes bp ON bp.id = w.business_process_id`;

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function workflowDto(ctx: AppContext, row: WorkflowJoinedRow, healthState?: WorkflowDto['health']): WorkflowDto {
  const health =
    healthState ??
    computeWorkflowHealthBatch(ctx.db, [row], {
      stuckMinutes: ctx.config.alerts.stuckMinutes,
    }).get(row.id)!;
  return {
    id: row.id,
    environmentId: row.environment_id,
    environmentName: row.environment_name,
    connectionId: row.connection_id,
    connectionName: row.connection_name,
    providerWorkflowId: row.provider_workflow_id,
    name: row.name,
    description: row.description,
    active: row.is_active === 1,
    archived: row.is_archived === 1,
    present: row.is_present === 1,
    providerUpdatedAt: row.provider_updated_at,
    lastSyncedAt: row.last_synced_at,
    nodeCount: row.node_count,
    triggerTypes: parseJson<string[]>(row.trigger_types_json, []),
    providerTags: parseJson<string[]>(row.provider_tags_json, []),
    tags: parseJson<string[]>(row.operational_tags_json, []),
    importance: row.importance,
    ownerUserId: row.owner_user_id,
    ownerName: row.owner_name,
    businessProcessId: row.business_process_id,
    businessProcessName: row.process_name,
    expectedRunsPerDay: row.expected_runs_per_day,
    slaMinutes: row.sla_minutes,
    health,
  };
}

export interface WorkflowListFilters {
  environmentId?: string;
  search?: string;
  active?: boolean;
  importance?: Importance;
  tag?: string;
  businessProcessId?: string;
  ownerUserId?: string;
  health?: HealthState;
  includeArchived?: boolean;
  includeMissing?: boolean;
  limit: number;
  offset: number;
}

export function listWorkflows(
  ctx: AppContext,
  user: AuthUser,
  filters: WorkflowListFilters,
): { data: WorkflowDto[]; total: number } {
  const envs = listAccessibleEnvironments(ctx.db, user);
  let envIds = envs.map((e) => e.id);
  if (filters.environmentId) {
    if (!envIds.includes(filters.environmentId)) throw errors.notFound('Environment');
    envIds = [filters.environmentId];
  }
  if (envIds.length === 0) return { data: [], total: 0 };

  const where: string[] = [`w.environment_id IN (${envIds.map(() => '?').join(',')})`];
  const params: unknown[] = [...envIds];
  if (!filters.includeMissing) where.push('w.is_present = 1');
  if (!filters.includeArchived) where.push('w.is_archived = 0');
  if (filters.active !== undefined) {
    where.push('w.is_active = ?');
    params.push(filters.active ? 1 : 0);
  }
  if (filters.importance) {
    where.push('w.importance = ?');
    params.push(filters.importance);
  }
  if (filters.businessProcessId) {
    where.push('w.business_process_id = ?');
    params.push(filters.businessProcessId);
  }
  if (filters.ownerUserId) {
    where.push('w.owner_user_id = ?');
    params.push(filters.ownerUserId);
  }
  if (filters.tag) {
    where.push('EXISTS (SELECT 1 FROM workflow_tags t WHERE t.workflow_id = w.id AND t.tag = ?)');
    params.push(filters.tag);
  }
  if (filters.search?.trim()) {
    const term = `%${escapeLike(filters.search.trim())}%`;
    where.push("(w.name LIKE ? ESCAPE '\\' OR w.provider_workflow_id LIKE ? ESCAPE '\\' OR w.description LIKE ? ESCAPE '\\')");
    params.push(term, term, term);
  }
  const whereSql = where.join(' AND ');

  if (filters.health) {
    const candidates = ctx.db
      .prepare(
        `${WORKFLOW_SELECT} WHERE ${whereSql} ORDER BY w.importance DESC, w.name ASC LIMIT 5000`,
      )
      .all(...params) as WorkflowJoinedRow[];
    const healthMap = computeWorkflowHealthBatch(
      ctx.db,
      candidates.map((c) => ({ id: c.id, is_active: c.is_active, expected_runs_per_day: c.expected_runs_per_day })),
      { stuckMinutes: ctx.config.alerts.stuckMinutes },
    );
    const filtered = candidates.filter((c) => healthMap.get(c.id)?.state === filters.health);
    const page = filtered.slice(filters.offset, filters.offset + filters.limit);
    return {
      data: page.map((row) => workflowDto(ctx, row, healthMap.get(row.id))),
      total: filtered.length,
    };
  }

  const total = (
    ctx.db.prepare(`SELECT COUNT(*) AS c FROM workflows w WHERE ${whereSql}`).get(...params) as { c: number }
  ).c;
  const rows = ctx.db
    .prepare(
      `${WORKFLOW_SELECT} WHERE ${whereSql}
       ORDER BY CASE w.importance WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                w.name ASC LIMIT ? OFFSET ?`,
    )
    .all(...params, filters.limit, filters.offset) as WorkflowJoinedRow[];
  const healthMap = computeWorkflowHealthBatch(
    ctx.db,
    rows.map((r) => ({ id: r.id, is_active: r.is_active, expected_runs_per_day: r.expected_runs_per_day })),
    { stuckMinutes: ctx.config.alerts.stuckMinutes },
  );
  return {
    data: rows.map((row) => workflowDto(ctx, row, healthMap.get(row.id))),
    total,
  };
}

export function getWorkflowRow(ctx: AppContext, user: AuthUser, workflowId: string): WorkflowJoinedRow {
  const row = ctx.db.prepare(`${WORKFLOW_SELECT} WHERE w.id = ?`).get(workflowId) as
    | WorkflowJoinedRow
    | undefined;
  if (!row) throw errors.notFound('Workflow');
  assertEnvRole(ctx.db, user, row.environment_id, 'viewer');
  return row;
}

export interface WorkflowDetail extends WorkflowDetailResponse {}

export function getWorkflowDetail(ctx: AppContext, user: AuthUser, workflowId: string): WorkflowDetail {
  const row = getWorkflowRow(ctx, user, workflowId);
  const healthMap = computeWorkflowHealthBatch(ctx.db, [row], {
    stuckMinutes: ctx.config.alerts.stuckMinutes,
  });
  const health = healthMap.get(row.id)!;
  health.p95DurationMs = computeWorkflowP95(ctx.db, row.id);
  const counts = ctx.db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status IN ('error','crashed') THEN 1 ELSE 0 END) AS failures,
         MAX(started_at) AS last_at
       FROM executions WHERE workflow_id = ? AND started_at >= ?`,
    )
    .get(row.id, new Date(Date.now() - 24 * 3600_000).toISOString()) as {
    total: number;
    failures: number | null;
    last_at: string | null;
  };
  const openIncidents = (
    ctx.db
      .prepare(
        `SELECT COUNT(*) AS c FROM incident_workflows iw JOIN incidents i ON i.id = iw.incident_id
         WHERE iw.workflow_id = ? AND i.status IN ('open','acknowledged','investigating','mitigated')`,
      )
      .get(row.id) as { c: number }
  ).c;
  return {
    workflow: workflowDto(ctx, row, health),
    versions: listWorkflowVersions(ctx, workflowId, 20),
    stats: {
      executions24h: counts.total,
      failures24h: counts.failures ?? 0,
      lastExecutionAt: counts.last_at,
      openIncidents,
    },
  };
}

export function listWorkflowVersions(ctx: AppContext, workflowId: string, limit = 20): WorkflowVersionDto[] {
  const rows = ctx.db
    .prepare(
      `SELECT id, captured_at, change_kind, summary_json, checksum, snapshot_json
       FROM workflow_versions WHERE workflow_id = ? ORDER BY captured_at DESC, rowid DESC LIMIT ?`,
    )
    .all(workflowId, limit) as Array<{
    id: string;
    captured_at: string;
    change_kind: string;
    summary_json: string;
    checksum: string;
    snapshot_json: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    capturedAt: r.captured_at,
    changeKind: r.change_kind,
    summary: parseJson<string[]>(r.summary_json, []),
    checksum: r.checksum,
    snapshot: parseJson<unknown>(r.snapshot_json, null),
  }));
}

export interface WorkflowMetadataInput {
  importance?: Importance;
  ownerUserId?: string | null;
  businessProcessId?: string | null;
  description?: string | null;
  tags?: string[];
  expectedRunsPerDay?: number | null;
  slaMinutes?: number | null;
}

function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().slice(0, 40);
    if (!tag) continue;
    if (!/^[A-Za-z0-9 ._:/-]+$/.test(tag)) {
      throw errors.validation(`Tag "${tag}" contains unsupported characters`);
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (out.length > 12) throw errors.validation('At most 12 tags are allowed');
  return out;
}

export function updateWorkflowMetadata(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  workflowId: string,
  input: WorkflowMetadataInput,
): WorkflowDto {
  const row = getWorkflowRow(ctx, user, workflowId);
  assertEnvRole(ctx.db, user, row.environment_id, 'operator');

  if (input.ownerUserId) {
    const owner = ctx.db
      .prepare('SELECT id, is_active FROM users WHERE id = ?')
      .get(input.ownerUserId) as { id: string; is_active: number } | undefined;
    if (!owner || owner.is_active !== 1) throw errors.validation('Owner must be an active user');
    const ownerRole = effectiveEnvRole(
      ctx.db,
      { id: owner.id, email: '', name: '', isAdmin: false },
      row.environment_id,
    );
    if (!ownerRole && !user.isAdmin) throw errors.validation('Owner does not have access to this environment');
  }
  if (input.businessProcessId) {
    const bp = ctx.db
      .prepare('SELECT id FROM business_processes WHERE id = ? AND environment_id = ?')
      .get(input.businessProcessId, row.environment_id);
    if (!bp) throw errors.validation('Business process does not belong to this environment');
  }
  if (input.description && input.description.length > 2000) {
    throw errors.validation('Description is too long (max 2000 characters)');
  }
  if (input.expectedRunsPerDay !== undefined && input.expectedRunsPerDay !== null) {
    if (!Number.isFinite(input.expectedRunsPerDay) || input.expectedRunsPerDay < 0) {
      throw errors.validation('Expected runs per day must be a non-negative number');
    }
  }
  if (input.slaMinutes !== undefined && input.slaMinutes !== null) {
    if (!Number.isInteger(input.slaMinutes) || input.slaMinutes <= 0 || input.slaMinutes > 100_000) {
      throw errors.validation('SLA minutes must be a positive integer');
    }
  }
  const tags = input.tags ? normalizeTags(input.tags) : undefined;
  const now = nowIso();
  const before = {
    importance: row.importance,
    ownerUserId: row.owner_user_id,
    businessProcessId: row.business_process_id,
    description: row.description,
    tags: parseJson<string[]>(row.operational_tags_json, []),
    expectedRunsPerDay: row.expected_runs_per_day,
    slaMinutes: row.sla_minutes,
  };

  const tx = ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `UPDATE workflows SET
           importance = ?, owner_user_id = ?, business_process_id = ?, description = ?,
           operational_tags_json = ?, expected_runs_per_day = ?, sla_minutes = ?,
           metadata_updated_by = ?, metadata_updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.importance ?? row.importance,
        input.ownerUserId === undefined ? row.owner_user_id : input.ownerUserId,
        input.businessProcessId === undefined ? row.business_process_id : input.businessProcessId,
        input.description === undefined ? row.description : input.description,
        JSON.stringify(tags ?? before.tags),
        input.expectedRunsPerDay === undefined ? row.expected_runs_per_day : input.expectedRunsPerDay,
        input.slaMinutes === undefined ? row.sla_minutes : input.slaMinutes,
        user.id,
        now,
        workflowId,
      );
    if (tags) {
      ctx.db.prepare('DELETE FROM workflow_tags WHERE workflow_id = ?').run(workflowId);
      const insert = ctx.db.prepare('INSERT INTO workflow_tags (workflow_id, tag) VALUES (?, ?)');
      for (const tag of tags) insert.run(workflowId, tag);
    }
  });
  tx.immediate();

  recordAudit(ctx.db, actor, 'workflow.metadata_updated', {
    targetType: 'workflow',
    targetId: workflowId,
    environmentId: row.environment_id,
    metadata: { before, after: { ...before, ...input, tags: tags ?? before.tags } },
  });

  return workflowDto(ctx, getWorkflowRow(ctx, user, workflowId));
}

export interface BusinessProcessDto {
  id: string;
  name: string;
  description: string | null;
  criticality: 'low' | 'medium' | 'high' | 'critical';
  ownerUserId: string | null;
  workflowCount: number;
}

export function listBusinessProcesses(ctx: AppContext, user: AuthUser, environmentId: string): BusinessProcessDto[] {
  assertEnvRole(ctx.db, user, environmentId, 'viewer');
  return ctx.db
    .prepare(
      `SELECT bp.id, bp.name, bp.description, bp.criticality, bp.owner_user_id,
         (SELECT COUNT(*) FROM workflows w WHERE w.business_process_id = bp.id) AS workflow_count
       FROM business_processes bp WHERE bp.environment_id = ? ORDER BY bp.name`,
    )
    .all(environmentId)
    .map((r) => {
      const row = r as {
        id: string;
        name: string;
        description: string | null;
        criticality: BusinessProcessDto['criticality'];
        owner_user_id: string | null;
        workflow_count: number;
      };
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        criticality: row.criticality,
        ownerUserId: row.owner_user_id,
        workflowCount: row.workflow_count,
      };
    });
}

export function createBusinessProcess(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  input: { name: string; description?: string; criticality?: BusinessProcessDto['criticality']; ownerUserId?: string },
): BusinessProcessDto {
  assertEnvRole(ctx.db, user, environmentId, 'operator');
  const name = input.name.trim();
  if (!name) throw errors.validation('Business process name is required');
  const id = newId('bp');
  try {
    ctx.db
      .prepare(
        'INSERT INTO business_processes (id, environment_id, name, description, criticality, owner_user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, environmentId, name, input.description ?? null, input.criticality ?? 'medium', input.ownerUserId ?? null, nowIso());
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint/.test(err.message)) {
      throw errors.conflict('A business process with this name already exists');
    }
    throw err;
  }
  recordAudit(ctx.db, actor, 'business_process.created', {
    targetType: 'business_process',
    targetId: id,
    environmentId,
    metadata: { name },
  });
  return {
    id,
    name,
    description: input.description ?? null,
    criticality: input.criticality ?? 'medium',
    ownerUserId: input.ownerUserId ?? null,
    workflowCount: 0,
  };
}
