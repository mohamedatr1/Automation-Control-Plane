import type {
  ActionRequestDto,
  ActionStatus,
  ActionType,
  EnvRole,
} from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { ActionPolicyRow, ActionRequestRow, ConnectionRow, ExecutionRow, WorkflowRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import type { AuthUser, EnvAccessRole } from '../auth/access.js';
import { assertEnvRole, effectiveEnvRole, hasEnvRole, listAccessibleEnvironments } from '../auth/access.js';
import { isTerminalStatus } from '../domain/failure.js';
import { newId } from '../lib/ids.js';
import { AppError, errors } from '../lib/errors.js';
import { deepRedact, redactString, sanitizeErrorMessage } from '../lib/redact.js';
import { addMinutes, nowIso } from '../lib/time.js';
import { buildAdapter, providerCapabilities } from '../providers/index.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';
import { enqueueJob } from './jobs.js';
import { runConnectionSync } from './sync.js';

export const ACTION_TYPES: ActionType[] = [
  'retry_execution',
  'replay_execution',
  'activate_workflow',
  'deactivate_workflow',
  'sync_connection',
];

export const ACTION_LABELS: Record<ActionType, string> = {
  retry_execution: 'Retry execution',
  replay_execution: 'Replay with current workflow',
  activate_workflow: 'Activate workflow',
  deactivate_workflow: 'Deactivate workflow',
  sync_connection: 'Synchronize connection',
};

interface DefaultPolicy {
  requiresApproval: boolean;
  approverRole: 'approver' | 'manager';
  allowSelfApproval: boolean;
}

export const DEFAULT_ACTION_POLICIES: Record<ActionType, DefaultPolicy> = {
  retry_execution: { requiresApproval: false, approverRole: 'approver', allowSelfApproval: false },
  replay_execution: { requiresApproval: true, approverRole: 'approver', allowSelfApproval: false },
  activate_workflow: { requiresApproval: true, approverRole: 'approver', allowSelfApproval: false },
  deactivate_workflow: { requiresApproval: true, approverRole: 'approver', allowSelfApproval: false },
  sync_connection: { requiresApproval: false, approverRole: 'approver', allowSelfApproval: false },
};

export function ensureActionPolicies(db: AppContext['db'], environmentId: string, actorUserId?: string): void {
  const at = nowIso();
  const stmt = db.prepare(
    `INSERT INTO action_policies
     (id, environment_id, action_type, requires_approval, approver_role, allow_self_approval, enabled, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(environment_id, action_type) DO NOTHING`,
  );
  for (const type of ACTION_TYPES) {
    const p = DEFAULT_ACTION_POLICIES[type];
    stmt.run(newId('pol'), environmentId, type, p.requiresApproval ? 1 : 0, p.approverRole, p.allowSelfApproval ? 1 : 0, actorUserId ?? null, at);
  }
}

export function getActionPolicy(db: AppContext['db'], environmentId: string, type: ActionType): ActionPolicyRow {
  const row = db
    .prepare('SELECT * FROM action_policies WHERE environment_id = ? AND action_type = ?')
    .get(environmentId, type) as ActionPolicyRow | undefined;
  if (row) return row;
  const p = DEFAULT_ACTION_POLICIES[type];
  return {
    id: `default:${type}`,
    environment_id: environmentId,
    action_type: type,
    requires_approval: p.requiresApproval ? 1 : 0,
    approver_role: p.approverRole,
    allow_self_approval: p.allowSelfApproval ? 1 : 0,
    enabled: 1,
    updated_by: null,
    updated_at: nowIso(),
  };
}

export function listActionPolicies(db: AppContext['db'], environmentId: string): ActionPolicyRow[] {
  ensureActionPolicies(db, environmentId);
  return db
    .prepare('SELECT * FROM action_policies WHERE environment_id = ? ORDER BY action_type')
    .all(environmentId) as ActionPolicyRow[];
}

export function updateActionPolicy(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  type: ActionType,
  input: {
    requiresApproval?: boolean;
    approverRole?: 'approver' | 'manager';
    allowSelfApproval?: boolean;
    enabled?: boolean;
  },
): ActionPolicyRow {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  ensureActionPolicies(ctx.db, environmentId);
  const current = getActionPolicy(ctx.db, environmentId, type);
  ctx.db
    .prepare(
      `UPDATE action_policies SET requires_approval = ?, approver_role = ?, allow_self_approval = ?,
       enabled = ?, updated_by = ?, updated_at = ? WHERE environment_id = ? AND action_type = ?`,
    )
    .run(
      input.requiresApproval === undefined ? current.requires_approval : input.requiresApproval ? 1 : 0,
      input.approverRole ?? current.approver_role,
      input.allowSelfApproval === undefined ? current.allow_self_approval : input.allowSelfApproval ? 1 : 0,
      input.enabled === undefined ? current.enabled : input.enabled ? 1 : 0,
      user.id,
      nowIso(),
      environmentId,
      type,
    );
  recordAudit(ctx.db, actor, 'action_policy.updated', {
    targetType: 'action_policy',
    targetId: `${environmentId}:${type}`,
    environmentId,
    metadata: { type, ...input },
  });
  return getActionPolicy(ctx.db, environmentId, type);
}

export interface ActionWithNames extends ActionRequestRow {
  workflow_name: string | null;
  connection_name: string | null;
  requester_name: string;
  decider_name: string | null;
}

const ACTION_SELECT = `
  SELECT a.*, w.name AS workflow_name, c.name AS connection_name,
         ru.name AS requester_name, du.name AS decider_name
  FROM action_requests a
  LEFT JOIN workflows w ON w.id = a.workflow_id
  LEFT JOIN connections c ON c.id = COALESCE(a.connection_id, w.connection_id)
  LEFT JOIN users ru ON ru.id = a.requested_by
  LEFT JOIN users du ON du.id = a.decided_by`;

export function getActionWithNames(ctx: AppContext, id: string): ActionWithNames {
  const row = ctx.db.prepare(`${ACTION_SELECT} WHERE a.id = ?`).get(id) as ActionWithNames | undefined;
  if (!row) throw errors.notFound('Action request');
  return row;
}

export function actionToDto(
  ctx: AppContext,
  row: ActionWithNames,
  viewerRole: EnvAccessRole | null,
  user: AuthUser,
): ActionRequestDto {
  const policy = getActionPolicy(ctx.db, row.environment_id, row.action_type);
  return {
    id: row.id,
    environmentId: row.environment_id,
    actionType: row.action_type,
    status: row.status,
    workflowId: row.workflow_id,
    workflowName: row.workflow_name,
    connectionId: row.connection_id,
    connectionName: row.connection_name,
    executionId: row.execution_id,
    providerExecutionId: row.provider_execution_id,
    providerNewExecutionId: row.provider_new_execution_id,
    justification: row.justification,
    requestedByUserId: row.requested_by,
    requestedByName: row.requester_name,
    requiresApproval: row.requires_approval === 1,
    decidedByUserId: row.decided_by,
    decidedByName: row.decider_name,
    decidedAt: row.decided_at,
    decisionNote: row.decision_note,
    providerResult: row.provider_result_json ? parseJson(row.provider_result_json, null) : null,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    canApprove:
      row.status === 'awaiting_approval' &&
      hasEnvRole(viewerRole, policy.approver_role) &&
      (row.requested_by !== user.id || policy.allow_self_approval === 1),    canCancel:
      (row.status === 'awaiting_approval' || row.status === 'approved') &&
      (row.requested_by === user.id || hasEnvRole(viewerRole, 'manager')),
  };
}

export function listActions(
  ctx: AppContext,
  user: AuthUser,
  filters: {
    environmentId?: string;
    status?: string;
    type?: string;
    mine?: boolean;
    limit: number;
    offset: number;
  },
): { data: ActionRequestDto[]; total: number } {
  const envs = listAccessibleEnvironments(ctx.db, user);
  const roleByEnv = new Map(envs.map((e) => [e.id, e.role]));
  let envIds = envs.map((e) => e.id);
  if (filters.environmentId) {
    if (!roleByEnv.has(filters.environmentId)) throw errors.notFound('Environment');
    envIds = [filters.environmentId];
  }
  if (envIds.length === 0) return { data: [], total: 0 };
  const where: string[] = [`a.environment_id IN (${envIds.map(() => '?').join(',')})`];
  const params: unknown[] = [...envIds];
  if (filters.status) {
    where.push('a.status = ?');
    params.push(filters.status);
  }
  if (filters.type) {
    where.push('a.action_type = ?');
    params.push(filters.type);
  }
  if (filters.mine) {
    where.push('a.requested_by = ?');
    params.push(user.id);
  }
  const whereSql = where.join(' AND ');
  const total = (ctx.db.prepare(`SELECT COUNT(*) AS c FROM action_requests a WHERE ${whereSql}`).get(...params) as { c: number }).c;
  const rows = ctx.db
    .prepare(`${ACTION_SELECT} WHERE ${whereSql} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, filters.limit, filters.offset) as ActionWithNames[];
  return {
    data: rows.map((r) => actionToDto(ctx, r, roleByEnv.get(r.environment_id) ?? null, user)),
    total,
  };
}

export interface CreateActionInput {
  type: ActionType;
  environmentId: string;
  workflowId?: string;
  executionId?: string;
  connectionId?: string;
  justification?: string;
  idempotencyKey?: string;
}

interface ActionTarget {
  workflow: WorkflowRow | null;
  execution: ExecutionRow | null;
  connection: ConnectionRow;
  providerWorkflowId: string | null;
  providerExecutionId: string | null;
}

function resolveTarget(ctx: AppContext, input: CreateActionInput): ActionTarget {
  if (input.type === 'sync_connection') {
    if (!input.connectionId) throw errors.validation('connectionId is required for a sync action');
    const connection = ctx.db.prepare('SELECT * FROM connections WHERE id = ?').get(input.connectionId) as
      | ConnectionRow
      | undefined;
    if (!connection) throw errors.notFound('Connection');
    if (connection.environment_id !== input.environmentId) throw errors.validation('Connection does not belong to this environment');
    if (connection.is_enabled === 0) throw errors.notEligible('Connection is disabled');
    return {
      workflow: null,
      execution: null,
      connection,
      providerWorkflowId: null,
      providerExecutionId: null,
    };
  }

  if (input.type === 'retry_execution' || input.type === 'replay_execution') {
    if (!input.executionId) throw errors.validation('executionId is required for a retry or replay');
    const execution = ctx.db.prepare('SELECT * FROM executions WHERE id = ?').get(input.executionId) as
      | ExecutionRow
      | undefined;
    if (!execution) throw errors.notFound('Execution');
    if (execution.environment_id !== input.environmentId) throw errors.validation('Execution does not belong to this environment');
    const workflow = ctx.db.prepare('SELECT * FROM workflows WHERE id = ?').get(execution.workflow_id) as
      | WorkflowRow
      | undefined;
    if (!workflow) throw errors.notFound('Workflow');
    const connection = ctx.db.prepare('SELECT * FROM connections WHERE id = ?').get(execution.connection_id) as
      | ConnectionRow
      | undefined;
    if (!connection) throw errors.notFound('Connection');
    if (connection.is_enabled === 0) throw errors.notEligible('Connection is disabled');
    if (!workflow.is_present) throw errors.notEligible('Workflow is no longer present in the provider');
    return {
      workflow,
      execution,
      connection,
      providerWorkflowId: workflow.provider_workflow_id,
      providerExecutionId: execution.provider_execution_id,
    };
  }

  if (!input.workflowId) throw errors.validation('workflowId is required');
  const workflow = ctx.db.prepare('SELECT * FROM workflows WHERE id = ?').get(input.workflowId) as
    | WorkflowRow
    | undefined;
  if (!workflow) throw errors.notFound('Workflow');
  if (workflow.environment_id !== input.environmentId) throw errors.validation('Workflow does not belong to this environment');
  const connection = ctx.db.prepare('SELECT * FROM connections WHERE id = ?').get(workflow.connection_id) as
    | ConnectionRow
    | undefined;
  if (!connection) throw errors.notFound('Connection');
  if (!workflow.is_present) throw errors.notEligible('Workflow is no longer present in the provider');
  if (connection.is_enabled === 0) throw errors.notEligible('Connection is disabled');
  if (workflow.is_archived) throw errors.notEligible('Workflow is archived in the provider');
  if (input.type === 'activate_workflow' && workflow.is_active === 1) {
    throw errors.notEligible('Workflow is already active');
  }
  if (input.type === 'deactivate_workflow' && workflow.is_active === 0) {
    throw errors.notEligible('Workflow is already inactive');
  }
  return {
    workflow,
    execution: null,
    connection,
    providerWorkflowId: workflow.provider_workflow_id,
    providerExecutionId: null,
  };
}

function assertProviderCapability(
  connection: ConnectionRow,
  capability: 'executionRetry' | 'replayWithLatest' | 'workflowActivation',
): void {
  const observed = parseJson<Record<string, unknown>>(connection.provider_meta_json, {});
  const caps = providerCapabilities(connection.provider, observed);
  const cap = caps[capability];
  if (!cap || cap.supported === 'no' || !cap.implemented) {
    throw errors.notEligible(
      `Provider ${connection.provider} does not support ${capability} through this control plane`,
    );
  }
}

function activeDuplicateAction(
  ctx: AppContext,
  executionId: string,
): ActionRequestRow | undefined {
  return ctx.db
    .prepare(
      `SELECT * FROM action_requests WHERE execution_id = ? AND action_type IN ('retry_execution','replay_execution')
       AND status IN ('awaiting_approval','approved','executing','accepted','completed') ORDER BY created_at DESC LIMIT 1`,
    )
    .get(executionId) as ActionRequestRow | undefined;
}

export function createAction(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  input: CreateActionInput,
): { action: ActionRequestDto; created: boolean } {
  assertEnvRole(ctx.db, user, input.environmentId, 'operator');
  const role = effectiveEnvRole(ctx.db, user, input.environmentId) ?? 'viewer';
  const idempotencyKey = input.idempotencyKey?.trim() || newId('idem');
  if (idempotencyKey.length > 200) throw errors.validation('Idempotency key is too long');

  const existing = ctx.db
    .prepare(`${ACTION_SELECT} WHERE a.environment_id = ? AND a.idempotency_key = ?`)
    .get(input.environmentId, idempotencyKey) as ActionWithNames | undefined;
  if (existing) {
    const sameTarget =
      existing.action_type === input.type &&
      (existing.workflow_id ?? null) === (input.workflowId ?? existing.workflow_id ?? null) &&
      (existing.execution_id ?? null) === (input.executionId ?? existing.execution_id ?? null) &&
      (existing.connection_id ?? null) === (input.connectionId ?? existing.connection_id ?? null);
    if (!sameTarget) {
      throw new AppError(
        'IDEMPOTENCY_CONFLICT',
        'This idempotency key was already used for a different action',
        409,
        { details: { actionId: existing.id } },
      );
    }
    return { action: actionToDto(ctx, existing, role, user), created: false };
  }

  const target = resolveTarget(ctx, input);
  const environment = ctx.db
    .prepare('SELECT archived_at FROM environments WHERE id = ?')
    .get(input.environmentId) as { archived_at: string | null } | undefined;
  if (!environment || environment.archived_at) throw errors.notFound('Environment');
  if (input.type === 'retry_execution' || input.type === 'replay_execution') {
    const execution = target.execution!;
    if (execution.status !== 'error' && execution.status !== 'crashed') {
      throw errors.notEligible(`Execution status "${execution.status}" is not retryable; only failed or crashed executions can be retried`);
    }
    assertProviderCapability(
      target.connection,
      input.type === 'replay_execution' ? 'replayWithLatest' : 'executionRetry',
    );
    const duplicate = activeDuplicateAction(ctx, execution.id);
    if (duplicate) {
      throw errors.conflict(
        `Execution already has an active or completed retry request (${duplicate.status}). Open it instead of retrying again.`,
        { actionId: duplicate.id },
      );
    }
  }
  if (input.type === 'activate_workflow' || input.type === 'deactivate_workflow') {
    assertProviderCapability(target.connection, 'workflowActivation');
  }

  const policy = getActionPolicy(ctx.db, input.environmentId, input.type);
  if (policy.enabled !== 1) throw errors.policy(`${ACTION_LABELS[input.type]} is disabled by policy`);
  const requiresApproval = policy.requires_approval === 1;
  if (requiresApproval && !input.justification?.trim()) {
    throw errors.validation('A justification is required for actions that need approval');
  }
  const now = nowIso();
  const id = newId('act');
  const status: ActionStatus = requiresApproval ? 'awaiting_approval' : 'approved';

  try {
    ctx.db
      .prepare(
        `INSERT INTO action_requests
         (id, environment_id, action_type, status, workflow_id, execution_id, connection_id, provider_execution_id,
          params_json, justification, requires_approval, requested_by, idempotency_key, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        input.environmentId,
        input.type,
        status,
        target.workflow?.id ?? null,
        target.execution?.id ?? null,
        target.connection.id,
        target.providerExecutionId,
        JSON.stringify({}),
        input.justification ? redactString(input.justification).slice(0, 2000) : null,
        requiresApproval ? 1 : 0,
        user.id,
        idempotencyKey,
        now,
        now,
      );
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint/.test(err.message)) {
      throw errors.conflict(
        'Another active or completed retry request already exists for this execution',
      );
    }
    throw err;
  }

  recordAudit(ctx.db, actor, 'action.requested', {
    targetType: 'action_request',
    targetId: id,
    environmentId: input.environmentId,
    metadata: {
      type: input.type,
      requiresApproval,
      workflowId: target.workflow?.id ?? null,
      executionId: target.execution?.id ?? null,
      connectionId: target.connection.id,
      justification: input.justification ?? null,
      idempotencyKey,
    },
  });

  if (!requiresApproval) {
    enqueueJob(ctx.db, {
      kind: 'action.execute',
      dedupeKey: `action:${id}`,
      payload: { actionId: id },
      maxAttempts: 1,
    });
  }

  const row = getActionWithNames(ctx, id);
  return { action: actionToDto(ctx, row, role, user), created: true };
}

export function decideAction(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  actionId: string,
  decision: 'approve' | 'reject',
  note?: string,
): ActionRequestDto {
  const action = getActionWithNames(ctx, actionId);
  const role = effectiveEnvRole(ctx.db, user, action.environment_id);
  if (!role) throw errors.notFound('Action request');
  const policy = getActionPolicy(ctx.db, action.environment_id, action.action_type);
  if (policy.enabled !== 1) {
    throw errors.policy(`${ACTION_LABELS[action.action_type]} is disabled by policy`);
  }
  if (!hasEnvRole(role, policy.approver_role)) {
    throw errors.forbidden(`Requires the "${policy.approver_role}" role to decide this action`);
  }
  if (action.requested_by === user.id && policy.allow_self_approval !== 1) {
    throw errors.policy('Separation of duties: the requester cannot approve this action');
  }
  if (action.status !== 'awaiting_approval') {
    throw errors.conflict(`Action is ${action.status} and can no longer be decided`);
  }
  const now = nowIso();
  const tx = ctx.db.transaction(() => {
    const updated = ctx.db
      .prepare(
        `UPDATE action_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?,
         updated_at = ?, completed_at = CASE WHEN ? = 'rejected' THEN ? ELSE completed_at END
         WHERE id = ? AND status = 'awaiting_approval'`,
      )
      .run(
        decision === 'approve' ? 'approved' : 'rejected',
        user.id,
        now,
        note ? redactString(note).slice(0, 2000) : null,
        now,
        decision,
        now,
        actionId,
      );
    if (updated.changes !== 1) {
      throw errors.conflict('Action was already decided by another user');
    }
    ctx.db
      .prepare(
        'INSERT INTO approval_decisions (id, action_request_id, actor_user_id, decision, note, at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(newId('dec'), actionId, user.id, decision, note ? redactString(note).slice(0, 2000) : null, now);
  });
  tx.immediate();

  recordAudit(ctx.db, actor, decision === 'approve' ? 'action.approved' : 'action.rejected', {
    targetType: 'action_request',
    targetId: actionId,
    environmentId: action.environment_id,
    metadata: { type: action.action_type, note: note ?? null },
  });

  if (decision === 'approve') {
    enqueueJob(ctx.db, {
      kind: 'action.execute',
      dedupeKey: `action:${actionId}`,
      payload: { actionId },
      maxAttempts: 1,
    });
  }
  return actionToDto(ctx, getActionWithNames(ctx, actionId), role, user);
}

export function cancelAction(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  actionId: string,
): ActionRequestDto {
  const action = getActionWithNames(ctx, actionId);
  const role = effectiveEnvRole(ctx.db, user, action.environment_id);
  if (!role) throw errors.notFound('Action request');
  const allowed =
    action.requested_by === user.id || hasEnvRole(role, 'manager');
  if (!allowed) throw errors.forbidden('Only the requester or an environment manager can cancel this action');
  if (action.status !== 'awaiting_approval' && action.status !== 'approved') {
    throw errors.conflict(`Action is ${action.status} and cannot be cancelled`);
  }
  const now = nowIso();
  const updated = ctx.db
    .prepare(
      `UPDATE action_requests SET status = 'cancelled', completed_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('awaiting_approval','approved')`,
    )
    .run(now, now, actionId);
  if (updated.changes !== 1) throw errors.conflict('Action changed before it could be cancelled');
  recordAudit(ctx.db, actor, 'action.cancelled', {
    targetType: 'action_request',
    targetId: actionId,
    environmentId: action.environment_id,
    metadata: { type: action.action_type },
  });
  return actionToDto(ctx, getActionWithNames(ctx, actionId), role, user);
}

function safeProviderResult(result: Record<string, unknown>): string {
  return JSON.stringify(deepRedact(result, 3));
}

const DEFINITIVE_FAILURE_CODES = new Set([
  'NOT_ELIGIBLE',
  'PROVIDER_UNSUPPORTED',
  'PROVIDER_AUTH_FAILED',
  'POLICY_DENIED',
  'CONFLICT',
  'VALIDATION_FAILED',
  'BAD_REQUEST',
  'NOT_FOUND',
  'EGRESS_BLOCKED',
]);

/**
 * Execute an approved action exactly once. Mutating provider calls are never
 * retried automatically: a timeout or 5xx may mean the provider applied the
 * change, so the action becomes "unknown", not "failed" or "succeeded".
 */
export async function executeAction(ctx: AppContext, actionId: string): Promise<void> {
  const action = getActionWithNames(ctx, actionId);
  if (action.status !== 'approved') return;
  const claimed = ctx.db
    .prepare(
      `UPDATE action_requests SET status = 'executing', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'approved'`,
    )
    .run(nowIso(), actionId);
  if (claimed.changes !== 1) return;

  const connectionRow = ctx.db
    .prepare('SELECT * FROM connections WHERE id = ?')
    .get(action.connection_id) as ConnectionRow | undefined;
  const actor: AuditActor = { type: 'system', id: null, label: 'Action executor', ipHash: null };
  const now = nowIso();

  const finish = (
    status: 'completed' | 'failed' | 'unknown' | 'accepted',
    options: {
      error?: string | null;
      result?: Record<string, unknown> | null;
      providerNewExecutionId?: string | null;
      definitive?: boolean;
    },
  ) => {
    const completed = status === 'completed' || status === 'failed' || status === 'unknown' ? nowIso() : null;
    const changed = ctx.db
      .prepare(
        `UPDATE action_requests SET status = ?, last_error = ?, provider_result_json = ?,
         provider_new_execution_id = COALESCE(?, provider_new_execution_id), updated_at = ?, completed_at = ?
         WHERE id = ? AND status = 'executing'`,
      )
      .run(
        status,
        options.error ? sanitizeErrorMessage(options.error, 1000) : null,
        options.result ? safeProviderResult(options.result) : null,
        options.providerNewExecutionId ?? null,
        nowIso(),
        completed,
        actionId,
      );
    if (changed.changes !== 1) {
      // Recovery may already have marked this action unknown. A late result
      // must never overwrite that honest state.
      return;
    }
    recordAudit(ctx.db, actor, `action.${status}`, {
      targetType: 'action_request',
      targetId: actionId,
      environmentId: action.environment_id,
      metadata: {
        type: action.action_type,
        status,
        error: options.error ?? null,
        definitive: options.definitive ?? null,
        providerNewExecutionId: options.providerNewExecutionId ?? null,
      },
    });
  };

  if (!connectionRow) {
    finish('failed', { error: 'Connection no longer exists', definitive: true });
    return;
  }
  if (connectionRow.is_enabled === 0) {
    finish('failed', { error: 'Connection is disabled', definitive: true });
    return;
  }
  const policy = getActionPolicy(ctx.db, action.environment_id, action.action_type);
  if (policy.enabled !== 1) {
    finish('failed', { error: `${ACTION_LABELS[action.action_type]} is disabled by policy`, definitive: true });
    return;
  }
  const environment = ctx.db
    .prepare('SELECT archived_at FROM environments WHERE id = ?')
    .get(action.environment_id) as { archived_at: string | null } | undefined;
  if (!environment || environment.archived_at) {
    finish('failed', { error: 'Environment is archived', definitive: true });
    return;
  }

  try {
    const adapter = buildAdapter(ctx, connectionRow);

    if (action.action_type === 'retry_execution' || action.action_type === 'replay_execution') {
      if (!action.provider_execution_id) {
        finish('failed', { error: 'Execution is missing its provider identifier', definitive: true });
        return;
      }
      const execution = action.execution_id
        ? (ctx.db.prepare('SELECT * FROM executions WHERE id = ?').get(action.execution_id) as ExecutionRow | undefined)
        : undefined;
      if (execution && execution.status !== 'error' && execution.status !== 'crashed') {
        finish('failed', {
          error: `Execution is now "${execution.status}" and is no longer retryable`,
          definitive: true,
        });
        return;
      }
      const result = await adapter.retryExecution(action.provider_execution_id, {
        loadWorkflow: action.action_type === 'replay_execution',
      });
      if (!result.newExecutionId) {
        finish('unknown', {
          error: 'Provider accepted the retry but did not return a new execution id; outcome cannot be confirmed',
          result: { providerStatus: result.providerStatus },
        });
        return;
      }
      finish('accepted', {
        result: {
          providerStatus: result.providerStatus,
          newExecutionId: result.newExecutionId,
          loadWorkflow: action.action_type === 'replay_execution',
        },
        providerNewExecutionId: result.newExecutionId,
      });
      enqueueJob(ctx.db, {
        kind: 'action.reconcile',
        dedupeKey: `action-reconcile:${actionId}`,
        payload: { actionId },
        runAfter: addMinutes(nowIso(), 1),
        maxAttempts: 10,
      });
      return;
    }

    if (action.action_type === 'activate_workflow' || action.action_type === 'deactivate_workflow') {
      if (!action.workflow_id) {
        finish('failed', { error: 'Workflow is missing', definitive: true });
        return;
      }
      const workflow = ctx.db.prepare('SELECT * FROM workflows WHERE id = ?').get(action.workflow_id) as
        | WorkflowRow
        | undefined;
      if (!workflow) {
        finish('failed', { error: 'Workflow no longer exists', definitive: true });
        return;
      }
      const desired = action.action_type === 'activate_workflow';
      const result = await adapter.setWorkflowActive(workflow.provider_workflow_id, desired);
      if (result.confirmed && result.active === desired) {
        ctx.db
          .prepare('UPDATE workflows SET is_active = ?, last_synced_at = ? WHERE id = ?')
          .run(desired ? 1 : 0, nowIso(), workflow.id);
        finish('completed', {
          result: { mechanism: result.mechanism, active: result.active, confirmed: true },
        });
        return;
      }
      finish('unknown', {
        error: result.confirmed
          ? `Provider reported state ${result.active} after requesting ${desired}`
          : 'Provider accepted the request but the state could not be confirmed; the next sync will reconcile it',
        result: { mechanism: result.mechanism, active: result.active, confirmed: result.confirmed },
      });
      return;
    }

    if (action.action_type === 'sync_connection') {
      const result = await runConnectionSync(ctx, connectionRow.id, {
        trigger: 'manual',
        actor,
      });
      if (result.status === 'success' || result.status === 'partial') {
        finish('completed', {
          result: { syncRunId: result.syncRunId, syncStatus: result.status },
        });
      } else {
        finish('failed', {
          error: result.errorMessage ?? 'Synchronization failed',
          result: { syncRunId: result.syncRunId, syncStatus: result.status },
          definitive: true,
        });
      }
      return;
    }

    finish('failed', { error: 'Unsupported action type', definitive: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof AppError && DEFINITIVE_FAILURE_CODES.has(err.code)) {
      finish('failed', { error: message, definitive: true });
      return;
    }
    // Ambiguous: a mutating request may have reached the provider. Never
    // report success or failure without evidence.
    finish('unknown', {
      error:
        err instanceof AppError && err.code === 'PROVIDER_TIMEOUT'
          ? 'The provider did not respond before the timeout. The request may have been applied.'
          : `The provider outcome is ambiguous: ${message}`,
    });
  }
}

export function reconcileAction(
  ctx: AppContext,
  actionId: string,
): { reconciled: boolean; status: string } {
  const action = getActionWithNames(ctx, actionId);
  if (action.status !== 'accepted' || !action.provider_new_execution_id) {
    return { reconciled: false, status: action.status };
  }
  const execution = ctx.db
    .prepare('SELECT * FROM executions WHERE connection_id = ? AND provider_execution_id = ?')
    .get(action.connection_id, action.provider_new_execution_id) as ExecutionRow | undefined;
  if (!execution || !isTerminalStatus(execution.status)) {
    return { reconciled: false, status: action.status };
  }
  const now = nowIso();
  let status: ActionStatus;
  let error: string | null = null;
  if (execution.status === 'success') {
    status = 'completed';
  } else if (execution.status === 'error' || execution.status === 'crashed') {
    status = 'failed';
    error = `Retried execution ended in ${execution.status}`;
  } else {
    status = 'failed';
    error = 'Retried execution was canceled';
  }
  ctx.db
    .prepare(
      `UPDATE action_requests SET status = ?, last_error = ?, provider_result_json = ?, updated_at = ?, completed_at = ?
       WHERE id = ? AND status = 'accepted'`,
    )
    .run(
      status,
      error,
      JSON.stringify({
        retriedExecutionStatus: execution.status,
        observedAt: now,
        newExecutionId: action.provider_new_execution_id,
      }),
      now,
      now,
      actionId,
    );
  recordAudit(ctx.db, { type: 'system', id: null, label: 'Action reconciler', ipHash: null }, `action.${status}`, {
    targetType: 'action_request',
    targetId: actionId,
    environmentId: action.environment_id,
    metadata: { type: action.action_type, retriedExecutionStatus: execution.status, reconciled: true },
  });
  return { reconciled: true, status };
}

export function reconcileAcceptedActions(ctx: AppContext, connectionId: string): number {
  const rows = ctx.db
    .prepare(
      `SELECT a.id FROM action_requests a
       LEFT JOIN workflows w ON w.id = a.workflow_id
       WHERE a.status = 'accepted' AND a.provider_new_execution_id IS NOT NULL
         AND COALESCE(a.connection_id, w.connection_id) = ?`,
    )
    .all(connectionId) as Array<{ id: string }>;
  let reconciled = 0;
  for (const row of rows) {
    try {
      if (reconcileAction(ctx, row.id).reconciled) reconciled += 1;
    } catch (err) {
      ctx.log.warn({ err, actionId: row.id }, 'action reconciliation failed');
    }
  }
  return reconciled;
}

/** Actions interrupted mid-dispatch become unknown, never silently successful. */
export function recoverStuckActions(ctx: AppContext): number {
  const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
  const rows = ctx.db
    .prepare("SELECT id, environment_id FROM action_requests WHERE status = 'executing' AND updated_at < ?")
    .all(cutoff) as Array<{ id: string; environment_id: string }>;
  for (const row of rows) {
    ctx.db
      .prepare(
        `UPDATE action_requests SET status = 'unknown', last_error = ?, updated_at = ?, completed_at = ?
         WHERE id = ? AND status = 'executing'`,
      )
      .run(
        'The worker stopped while dispatching this action. The provider may have applied it; verify provider state before retrying.',
        nowIso(),
        nowIso(),
        row.id,
      );
    recordAudit(ctx.db, { type: 'system', id: null, label: 'Worker recovery', ipHash: null }, 'action.unknown', {
      targetType: 'action_request',
      targetId: row.id,
      environmentId: row.environment_id,
      metadata: { reason: 'interrupted_dispatch' },
    });
  }
  return rows.length;
}
