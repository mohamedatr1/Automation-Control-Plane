import type {
  AlertEventDto,
  AlertRuleDto,
  AlertRuleType,
  Severity,
} from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { AlertEventRow, AlertRuleRow, ConnectionRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { assertEnvRole, listAccessibleEnvironments } from '../auth/access.js';
import { errors } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { redactString } from '../lib/redact.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';
import { computeWorkflowHealthBatch } from './health.js';
import { queueNotificationsForEvent } from './notifications.js';

export const ALERT_RULE_TYPES: AlertRuleType[] = [
  'consecutive_failures',
  'failure_rate',
  'stuck_execution',
  'sync_failure',
  'no_recent_success',
];

const RULE_LABELS: Record<AlertRuleType, string> = {
  consecutive_failures: 'Consecutive failures',
  failure_rate: 'Failure rate',
  stuck_execution: 'Possibly stuck execution',
  sync_failure: 'Synchronization problem',
  no_recent_success: 'No recent successful run',
};

export function normalizeRuleConfig(
  ctx: AppContext,
  type: AlertRuleType,
  input: Record<string, unknown> | undefined,
): Record<string, number> {
  const raw = input ?? {};
  const num = (key: string, fallback: number, min: number, max: number): number => {
    const value = raw[key];
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) {
      throw errors.validation(`${key} must be a number between ${min} and ${max}`);
    }
    return Math.round(n);
  };
  switch (type) {
    case 'consecutive_failures':
      return {
        threshold: num('threshold', ctx.config.alerts.consecutiveFailures, 2, 50),
        windowMinutes: num('windowMinutes', 1440, 5, 10080),
      };
    case 'failure_rate':
      return {
        thresholdPercent: num('thresholdPercent', ctx.config.alerts.failureRatePercent, 1, 100),
        minExecutions: num('minExecutions', 5, 1, 1000),
        windowMinutes: num('windowMinutes', 1440, 5, 10080),
      };
    case 'stuck_execution':
      return { afterMinutes: num('afterMinutes', ctx.config.alerts.stuckMinutes, 5, 10080) };
    case 'sync_failure':
      return { staleMinutes: num('staleMinutes', 15, 5, 10080) };
    case 'no_recent_success':
      return { hours: num('hours', 24, 1, 720) };
    default:
      throw errors.validation('Unsupported alert rule type');
  }
}

function ruleToDto(row: AlertRuleRow): AlertRuleDto {
  return {
    id: row.id,
    environmentId: row.environment_id,
    name: row.name,
    type: row.type,
    config: parseJson<Record<string, number>>(row.config_json, {}),
    severity: row.severity,
    cooldownMinutes: row.cooldown_minutes,
    enabled: row.is_enabled === 1,
    notifyChannelIds: parseJson<string[]>(row.notify_channel_ids_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listAlertRules(ctx: AppContext, user: AuthUser, environmentId?: string): AlertRuleDto[] {
  const envs = listAccessibleEnvironments(ctx.db, user);
  let ids = envs.map((e) => e.id);
  if (environmentId) {
    if (!ids.includes(environmentId)) throw errors.notFound('Environment');
    ids = [environmentId];
  }
  if (ids.length === 0) return [];
  const rows = ctx.db
    .prepare(
      `SELECT * FROM alert_rules WHERE environment_id IN (${ids.map(() => '?').join(',')}) ORDER BY name`,
    )
    .all(...ids) as AlertRuleRow[];
  return rows.map(ruleToDto);
}

export function getAlertRule(ctx: AppContext, id: string): AlertRuleRow {
  const row = ctx.db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(id) as AlertRuleRow | undefined;
  if (!row) throw errors.notFound('Alert rule');
  return row;
}

function validateChannels(ctx: AppContext, environmentId: string, channelIds: string[]): string[] {
  if (channelIds.length > 20) throw errors.validation('At most 20 channels can be routed to one rule');
  const unique = [...new Set(channelIds)];
  for (const id of unique) {
    const channel = ctx.db
      .prepare('SELECT environment_id, is_enabled FROM notification_channels WHERE id = ?')
      .get(id) as { environment_id: string | null; is_enabled: number } | undefined;
    if (!channel) throw errors.validation(`Notification channel ${id} was not found`);
    if (channel.environment_id && channel.environment_id !== environmentId) {
      throw errors.validation('Notification channels must belong to the same environment as the rule');
    }
  }
  return unique;
}

export interface AlertRuleInput {
  name: string;
  type: AlertRuleType;
  config?: Record<string, unknown>;
  severity?: Severity;
  cooldownMinutes?: number;
  enabled?: boolean;
  notifyChannelIds?: string[];
}

export function createAlertRule(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  input: AlertRuleInput,
): AlertRuleDto {
  assertEnvRole(ctx.db, user, environmentId, 'operator');
  if (!ALERT_RULE_TYPES.includes(input.type)) throw errors.validation('Unsupported alert rule type');
  const name = input.name.trim();
  if (!name) throw errors.validation('Rule name is required');
  if (name.length > 120) throw errors.validation('Rule name is too long');
  const config = normalizeRuleConfig(ctx, input.type, input.config);
  const channels = validateChannels(ctx, environmentId, input.notifyChannelIds ?? []);
  const cooldown = input.cooldownMinutes ?? ctx.config.alerts.cooldownMinutes;
  if (!Number.isInteger(cooldown) || cooldown < 1 || cooldown > 10080) {
    throw errors.validation('Cooldown must be between 1 and 10080 minutes');
  }
  const severity = input.severity ?? 'high';
  const id = newId('rule');
  const now = nowIso();
  ctx.db
    .prepare(
      `INSERT INTO alert_rules
       (id, environment_id, name, type, config_json, severity, cooldown_minutes, is_enabled,
        notify_channel_ids_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      environmentId,
      name,
      input.type,
      JSON.stringify(config),
      severity,
      cooldown,
      input.enabled === false ? 0 : 1,
      JSON.stringify(channels),
      user.id,
      now,
      now,
    );
  recordAudit(ctx.db, actor, 'alert_rule.created', {
    targetType: 'alert_rule',
    targetId: id,
    environmentId,
    metadata: { name, type: input.type, config, severity, channels },
  });
  return ruleToDto(getAlertRule(ctx, id));
}

export function updateAlertRule(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  ruleId: string,
  input: Partial<AlertRuleInput>,
): AlertRuleDto {
  const row = getAlertRule(ctx, ruleId);
  assertEnvRole(ctx.db, user, row.environment_id, 'operator');
  const type = input.type ?? row.type;
  const config = input.config
    ? normalizeRuleConfig(ctx, type, input.config)
    : parseJson<Record<string, number>>(row.config_json, {});
  const channels = input.notifyChannelIds
    ? validateChannels(ctx, row.environment_id, input.notifyChannelIds)
    : parseJson<string[]>(row.notify_channel_ids_json, []);
  const cooldown = input.cooldownMinutes ?? row.cooldown_minutes;
  if (!Number.isInteger(cooldown) || cooldown < 1 || cooldown > 10080) {
    throw errors.validation('Cooldown must be between 1 and 10080 minutes');
  }
  if (input.name !== undefined && !input.name.trim()) throw errors.validation('Rule name cannot be empty');
  ctx.db
    .prepare(
      `UPDATE alert_rules SET name = ?, type = ?, config_json = ?, severity = ?, cooldown_minutes = ?,
       is_enabled = ?, notify_channel_ids_json = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      input.name?.trim() || row.name,
      type,
      JSON.stringify(config),
      input.severity ?? row.severity,
      cooldown,
      input.enabled === undefined ? row.is_enabled : input.enabled ? 1 : 0,
      JSON.stringify(channels),
      nowIso(),
      ruleId,
    );
  recordAudit(ctx.db, actor, 'alert_rule.updated', {
    targetType: 'alert_rule',
    targetId: ruleId,
    environmentId: row.environment_id,
    metadata: { name: input.name ?? row.name, type, enabled: input.enabled },
  });
  return ruleToDto(getAlertRule(ctx, ruleId));
}

export function deleteAlertRule(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  ruleId: string,
): void {
  const row = getAlertRule(ctx, ruleId);
  assertEnvRole(ctx.db, user, row.environment_id, 'operator');
  ctx.db.prepare('DELETE FROM alert_rules WHERE id = ?').run(ruleId);
  recordAudit(ctx.db, actor, 'alert_rule.deleted', {
    targetType: 'alert_rule',
    targetId: ruleId,
    environmentId: row.environment_id,
    metadata: { name: row.name, type: row.type },
  });
}

export function ensureDefaultAlertRules(
  ctx: AppContext,
  environmentId: string,
  actorUserId: string | null,
): void {
  const count = (
    ctx.db.prepare('SELECT COUNT(*) AS c FROM alert_rules WHERE environment_id = ?').get(environmentId) as {
      c: number;
    }
  ).c;
  if (count > 0) return;
  const now = nowIso();
  const defaults: Array<AlertRuleInput & { enabled?: boolean }> = [
    {
      name: 'Repeated workflow failures',
      type: 'consecutive_failures',
      config: { threshold: ctx.config.alerts.consecutiveFailures, windowMinutes: 1440 },
      severity: 'high',
      cooldownMinutes: 30,
    },
    {
      name: 'Workflow failure rate',
      type: 'failure_rate',
      config: {
        thresholdPercent: ctx.config.alerts.failureRatePercent,
        minExecutions: 5,
        windowMinutes: 1440,
      },
      severity: 'medium',
      cooldownMinutes: 60,
    },
    {
      name: 'Possibly stuck executions',
      type: 'stuck_execution',
      config: { afterMinutes: ctx.config.alerts.stuckMinutes },
      severity: 'medium',
      cooldownMinutes: 60,
    },
    {
      name: 'Synchronization problems',
      type: 'sync_failure',
      config: { staleMinutes: 15 },
      severity: 'high',
      cooldownMinutes: 60,
    },
    {
      name: 'No recent successful run',
      type: 'no_recent_success',
      config: { hours: 24 },
      severity: 'medium',
      cooldownMinutes: 240,
    },
  ];
  const insert = ctx.db.prepare(
    `INSERT INTO alert_rules
     (id, environment_id, name, type, config_json, severity, cooldown_minutes, is_enabled,
      notify_channel_ids_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, '[]', ?, ?, ?)`,
  );
  const tx = ctx.db.transaction(() => {
    for (const d of defaults) {
      if (d.type === 'no_recent_success') continue; // enabled once operators configure run expectations
      insert.run(
        newId('rule'),
        environmentId,
        d.name,
        d.type,
        JSON.stringify(normalizeRuleConfig(ctx, d.type, d.config)),
        d.severity ?? 'high',
        d.cooldownMinutes ?? 30,
        actorUserId,
        now,
        now,
      );
    }
  });
  tx.immediate();
}

export interface Trigger {
  dedupeKey: string;
  summary: string;
  workflowId: string | null;
  connectionId: string | null;
  executionId: string | null;
  payload: Record<string, unknown>;
}

interface WorkflowLite {
  id: string;
  name: string;
  is_active: number;
  expected_runs_per_day: number | null;
}

function loadActiveWorkflows(ctx: AppContext, environmentId: string): WorkflowLite[] {
  return ctx.db
    .prepare(
      `SELECT id, name, is_active, expected_runs_per_day FROM workflows
       WHERE environment_id = ? AND is_present = 1 AND is_archived = 0`,
    )
    .all(environmentId) as WorkflowLite[];
}

function eventToDto(ctx: AppContext, row: AlertEventRow, ruleName: string, workflowName: string | null): AlertEventDto {
  const counts = ctx.db
    .prepare(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM notifications WHERE alert_event_id = ?`,
    )
    .get(row.id) as { total: number; failed: number | null };
  return {
    id: row.id,
    ruleId: row.rule_id,
    ruleName,
    environmentId: row.environment_id,
    workflowId: row.workflow_id,
    workflowName,
    severity: row.severity,
    status: row.status,
    summary: row.summary,
    triggeredAt: row.triggered_at,
    lastSeenAt: row.last_seen_at,
    occurrenceCount: row.occurrence_count,
    resolvedAt: row.resolved_at,
    notificationCount: counts.total,
    failedNotifications: counts.failed ?? 0,
  };
}

export function listAlertEvents(
  ctx: AppContext,
  user: AuthUser,
  filters: {
    environmentId?: string;
    status?: string;
    severity?: string;
    limit: number;
    offset: number;
  },
): { data: AlertEventDto[]; total: number } {
  const envs = listAccessibleEnvironments(ctx.db, user);
  let ids = envs.map((e) => e.id);
  if (filters.environmentId) {
    if (!ids.includes(filters.environmentId)) throw errors.notFound('Environment');
    ids = [filters.environmentId];
  }
  if (ids.length === 0) return { data: [], total: 0 };
  const where = [`ae.environment_id IN (${ids.map(() => '?').join(',')})`];
  const params: unknown[] = [...ids];
  if (filters.status) {
    where.push('ae.status = ?');
    params.push(filters.status);
  }
  if (filters.severity) {
    where.push('ae.severity = ?');
    params.push(filters.severity);
  }
  const whereSql = where.join(' AND ');
  const total = (
    ctx.db
      .prepare(`SELECT COUNT(*) AS c FROM alert_events ae WHERE ${whereSql}`)
      .get(...params) as { c: number }
  ).c;
  const rows = ctx.db
    .prepare(
      `SELECT ae.*, r.name AS rule_name, w.name AS workflow_name FROM alert_events ae
       JOIN alert_rules r ON r.id = ae.rule_id
       LEFT JOIN workflows w ON w.id = ae.workflow_id
       WHERE ${whereSql} ORDER BY ae.last_seen_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, filters.limit, filters.offset) as Array<
    AlertEventRow & { rule_name: string; workflow_name: string | null }
  >;
  return {
    data: rows.map((r) => eventToDto(ctx, r, r.rule_name, r.workflow_name)),
    total,
  };
}

export function acknowledgeAlertEvent(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  eventId: string,
): AlertEventDto {
  const row = ctx.db.prepare('SELECT * FROM alert_events WHERE id = ?').get(eventId) as AlertEventRow | undefined;
  if (!row) throw errors.notFound('Alert event');
  assertEnvRole(ctx.db, user, row.environment_id, 'operator');
  if (row.status === 'resolved') throw errors.conflict('Alert event is already resolved');
  ctx.db
    .prepare("UPDATE alert_events SET status = 'acknowledged', last_seen_at = ? WHERE id = ?")
    .run(nowIso(), eventId);
  recordAudit(ctx.db, actor, 'alert_event.acknowledged', {
    targetType: 'alert_event',
    targetId: eventId,
    environmentId: row.environment_id,
    metadata: { ruleId: row.rule_id },
  });
  const updated = ctx.db.prepare('SELECT * FROM alert_events WHERE id = ?').get(eventId) as AlertEventRow;
  const rule = ctx.db.prepare('SELECT name FROM alert_rules WHERE id = ?').get(row.rule_id) as
    | { name: string }
    | undefined;
  const wf = row.workflow_id
    ? (ctx.db.prepare('SELECT name FROM workflows WHERE id = ?').get(row.workflow_id) as
        | { name: string }
        | undefined)
    : undefined;
  return eventToDto(ctx, updated, rule?.name ?? 'Deleted rule', wf?.name ?? null);
}

function upsertTriggeredEvent(
  ctx: AppContext,
  rule: AlertRuleRow,
  trigger: Trigger,
  now: string,
): { created: boolean; notified: boolean; eventId: string } {
  const existing = ctx.db
    .prepare("SELECT * FROM alert_events WHERE dedupe_key = ? AND status <> 'resolved'")
    .get(trigger.dedupeKey) as AlertEventRow | undefined;
  if (existing) {
    const cooldownActive = Boolean(existing.cooldown_until && existing.cooldown_until > now);
    const acknowledged = existing.status === 'acknowledged';
    ctx.db
      .prepare(
        `UPDATE alert_events SET last_seen_at = ?, summary = ?, payload_json = ?, severity = ?
         WHERE id = ?`,
      )
      .run(now, trigger.summary.slice(0, 1000), JSON.stringify(trigger.payload), rule.severity, existing.id);
    if (cooldownActive || acknowledged) {
      return { created: false, notified: false, eventId: existing.id };
    }
    const cooldownUntil = new Date(Date.now() + rule.cooldown_minutes * 60_000).toISOString();
    // occurrence_count means alert cycles, not evaluation ticks: it increments
    // only when the cooldown has expired and the condition re-fires.
    ctx.db
      .prepare('UPDATE alert_events SET cooldown_until = ?, occurrence_count = occurrence_count + 1 WHERE id = ?')
      .run(cooldownUntil, existing.id);
    const fresh = ctx.db.prepare('SELECT * FROM alert_events WHERE id = ?').get(existing.id) as AlertEventRow;
    const workflowName = trigger.workflowId
      ? ((ctx.db.prepare('SELECT name FROM workflows WHERE id = ?').get(trigger.workflowId) as
          | { name: string }
          | undefined)?.name ?? null)
      : null;
    const environmentName = (
      ctx.db.prepare('SELECT name FROM environments WHERE id = ?').get(rule.environment_id) as { name: string }
    ).name;
    queueNotificationsForEvent(ctx, fresh, rule, { workflowName, environmentName });
    return { created: false, notified: true, eventId: existing.id };
  }

  const id = newId('alert');
  const cooldownUntil = new Date(Date.now() + rule.cooldown_minutes * 60_000).toISOString();
  ctx.db
    .prepare(
      `INSERT INTO alert_events
       (id, rule_id, environment_id, workflow_id, connection_id, execution_id, dedupe_key, severity, status,
        summary, payload_json, triggered_at, last_seen_at, occurrence_count, cooldown_until, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, 1, ?, NULL)`,
    )
    .run(
      id,
      rule.id,
      rule.environment_id,
      trigger.workflowId,
      trigger.connectionId,
      trigger.executionId,
      trigger.dedupeKey,
      rule.severity,
      trigger.summary.slice(0, 1000),
      JSON.stringify(trigger.payload),
      now,
      now,
      cooldownUntil,
    );
  const event = ctx.db.prepare('SELECT * FROM alert_events WHERE id = ?').get(id) as AlertEventRow;
  const workflowName = trigger.workflowId
    ? ((ctx.db.prepare('SELECT name FROM workflows WHERE id = ?').get(trigger.workflowId) as
        | { name: string }
        | undefined)?.name ?? null)
    : null;
  const environmentName = (
    ctx.db.prepare('SELECT name FROM environments WHERE id = ?').get(rule.environment_id) as { name: string }
  ).name;
  const queued = queueNotificationsForEvent(ctx, event, rule, { workflowName, environmentName });
  recordAudit(ctx.db, { type: 'system', id: null, label: 'Alert evaluator', ipHash: null }, 'alert.triggered', {
    targetType: 'alert_event',
    targetId: id,
    environmentId: rule.environment_id,
    metadata: {
      ruleId: rule.id,
      ruleType: rule.type,
      severity: rule.severity,
      summary: trigger.summary.slice(0, 500),
      notificationsQueued: queued,
    },
  });
  return { created: true, notified: queued > 0, eventId: id };
}

function resolveClearedEvents(
  ctx: AppContext,
  rule: AlertRuleRow,
  activeKeys: Set<string>,
  now: string,
): number {
  const open = ctx.db
    .prepare("SELECT id, dedupe_key FROM alert_events WHERE rule_id = ? AND status IN ('open','acknowledged')")
    .all(rule.id) as Array<{ id: string; dedupe_key: string }>;
  let resolved = 0;
  for (const event of open) {
    if (activeKeys.has(event.dedupe_key)) continue;
    ctx.db
      .prepare("UPDATE alert_events SET status = 'resolved', resolved_at = ?, last_seen_at = ? WHERE id = ?")
      .run(now, now, event.id);
    resolved += 1;
  }
  return resolved;
}

export interface AlertEvaluationResult {
  rulesEvaluated: number;
  eventsCreated: number;
  eventsRepeated: number;
  eventsNotified: number;
  eventsResolved: number;
}

export function evaluateAlerts(
  ctx: AppContext,
  options: { environmentId?: string; now?: Date } = {},
): AlertEvaluationResult {
  const now = (options.now ?? new Date()).toISOString();
  const today = (options.now ?? new Date()).toISOString();
  const rules = (
    options.environmentId
      ? (ctx.db
          .prepare(
            `SELECT r.* FROM alert_rules r JOIN environments e ON e.id = r.environment_id
             WHERE r.is_enabled = 1 AND r.environment_id = ? AND e.archived_at IS NULL`,
          )
          .all(options.environmentId) as AlertRuleRow[])
      : (ctx.db
          .prepare(
            `SELECT r.* FROM alert_rules r JOIN environments e ON e.id = r.environment_id
             WHERE r.is_enabled = 1 AND e.archived_at IS NULL`,
          )
          .all() as AlertRuleRow[])
  );
  const result: AlertEvaluationResult = {
    rulesEvaluated: 0,
    eventsCreated: 0,
    eventsRepeated: 0,
    eventsNotified: 0,
    eventsResolved: 0,
  };
  const envs = new Set(rules.map((r) => r.environment_id));

  for (const envId of envs) {
    const envRules = rules.filter((r) => r.environment_id === envId);
    const workflows = loadActiveWorkflows(ctx, envId);
    const activeWorkflows = workflows.filter((w) => w.is_active === 1);
    const healthCache = new Map<number, ReturnType<typeof computeWorkflowHealthBatch>>();
    const healthFor = (windowMinutes: number) => {
      const cached = healthCache.get(windowMinutes);
      if (cached) return cached;
      const computed = computeWorkflowHealthBatch(
        ctx.db,
        activeWorkflows.map((w) => ({
          id: w.id,
          is_active: w.is_active,
          expected_runs_per_day: w.expected_runs_per_day,
        })),
        { now: options.now, stuckMinutes: ctx.config.alerts.stuckMinutes, windowMinutes },
      );
      healthCache.set(windowMinutes, computed);
      return computed;
    };
    const connections = ctx.db
      .prepare('SELECT * FROM connections WHERE environment_id = ? AND is_enabled = 1')
      .all(envId) as ConnectionRow[];

    for (const rule of envRules) {
      result.rulesEvaluated += 1;
      const config = parseJson<Record<string, number>>(rule.config_json, {});
      const triggers: Trigger[] = [];

      if (rule.type === 'consecutive_failures') {
        const threshold = config.threshold ?? ctx.config.alerts.consecutiveFailures;
        const windowMinutes = config.windowMinutes ?? 1440;
        const healthMap = healthFor(windowMinutes);
        for (const wf of activeWorkflows) {
          const health = healthMap.get(wf.id);
          if (!health) continue;
          if (health.consecutiveFailures >= threshold) {
            triggers.push({
              dedupeKey: `${rule.id}:workflow:${wf.id}:consecutive`,
              workflowId: wf.id,
              connectionId: null,
              executionId: null,
              summary: `${wf.name}: ${health.consecutiveFailures} consecutive failed executions`,
              payload: {
                threshold,
                windowMinutes,
                consecutiveFailures: health.consecutiveFailures,
                lastFailureAt: health.lastFailureAt,
              },
            });
          }
        }
      } else if (rule.type === 'failure_rate') {
        const thresholdPercent = config.thresholdPercent ?? ctx.config.alerts.failureRatePercent;
        const minExecutions = config.minExecutions ?? 5;
        const windowMinutes = config.windowMinutes ?? 1440;
        const healthMap = healthFor(windowMinutes);
        for (const wf of activeWorkflows) {
          const health = healthMap.get(wf.id);
          if (!health || health.successRate === null) continue;
          const failureRate = Math.round((100 - health.successRate) * 10) / 10;
          if (health.executions >= minExecutions && failureRate >= thresholdPercent) {
            triggers.push({
              dedupeKey: `${rule.id}:workflow:${wf.id}:rate`,
              workflowId: wf.id,
              connectionId: null,
              executionId: null,
              summary: `${wf.name}: failure rate ${failureRate}% across ${health.executions} executions in ${Math.round(windowMinutes / 60)}h`,
              payload: {
                failureRate,
                thresholdPercent,
                windowMinutes,
                executions: health.executions,
                failures: health.failures,
              },
            });
          }
        }
      } else if (rule.type === 'stuck_execution') {
        const afterMinutes = config.afterMinutes ?? ctx.config.alerts.stuckMinutes;
        const cutoff = new Date(new Date(today).getTime() - afterMinutes * 60_000).toISOString();
        const rows = ctx.db
          .prepare(
            `SELECT x.id, x.workflow_id, x.started_at, x.status, w.name AS workflow_name
             FROM executions x JOIN workflows w ON w.id = x.workflow_id
             WHERE x.environment_id = ? AND x.status IN ('running','waiting')
               AND COALESCE(x.started_at, x.first_seen_at) < ? AND w.is_present = 1
             ORDER BY x.started_at ASC LIMIT 500`,
          )
          .all(envId, cutoff) as Array<{
          id: string;
          workflow_id: string;
          started_at: string | null;
          status: string;
          workflow_name: string;
        }>;
        for (const row of rows) {
          const sinceMinutes = Math.round((Date.now() - new Date(row.started_at ?? today).getTime()) / 60_000);
          triggers.push({
            dedupeKey: `${rule.id}:execution:${row.id}:stuck`,
            workflowId: row.workflow_id,
            connectionId: null,
            executionId: row.id,
            summary: `${row.workflow_name}: execution ${row.status} for ${sinceMinutes} minutes`,
            payload: { afterMinutes, startedAt: row.started_at, status: row.status, sinceMinutes },
          });
        }
      } else if (rule.type === 'sync_failure') {
        const staleMinutes = config.staleMinutes ?? 15;
        for (const connection of connections) {
          const reasons: string[] = [];
          if (connection.status === 'auth_failed') reasons.push('credential rejected by provider');
          if (connection.status === 'unreachable') reasons.push('provider unreachable');
          if (connection.last_sync_status === 'failed') reasons.push('last synchronization failed');
          if (connection.last_sync_status === 'partial') reasons.push('last synchronization was partial');
          if (
            !connection.last_sync_at ||
            Date.now() - new Date(connection.last_sync_at).getTime() > staleMinutes * 60_000
          ) {
            reasons.push(`no successful synchronization in ${staleMinutes} minutes`);
          }
          if (reasons.length > 0) {
            triggers.push({
              dedupeKey: `${rule.id}:connection:${connection.id}:sync`,
              workflowId: null,
              connectionId: connection.id,
              executionId: null,
              summary: `${connection.name}: ${reasons.join('; ')}`,
              payload: { reasons, status: connection.status, lastSyncAt: connection.last_sync_at, staleMinutes },
            });
          }
        }
      } else if (rule.type === 'no_recent_success') {
        const hours = config.hours ?? 24;
        const healthMap = healthFor(1440);
        for (const wf of activeWorkflows) {
          if (!wf.expected_runs_per_day || wf.expected_runs_per_day <= 0) continue;
          const health = healthMap.get(wf.id);
          if (!health) continue;
          const stale =
            !health.lastSuccessAt ||
            Date.now() - new Date(health.lastSuccessAt).getTime() > hours * 3600_000;
          if (stale) {
            triggers.push({
              dedupeKey: `${rule.id}:workflow:${wf.id}:no-success`,
              workflowId: wf.id,
              connectionId: null,
              executionId: null,
              summary: `${wf.name}: no successful execution in the last ${hours}h`,
              payload: { hours, lastSuccessAt: health.lastSuccessAt },
            });
          }
        }
      }

      const keys = new Set<string>();
      for (const trigger of triggers) {
        keys.add(trigger.dedupeKey);
        const upserted = upsertTriggeredEvent(ctx, rule, trigger, now);
        if (upserted.created) result.eventsCreated += 1;
        else result.eventsRepeated += 1;
        if (upserted.notified) result.eventsNotified += 1;
      }
      result.eventsResolved += resolveClearedEvents(ctx, rule, keys, now);
      void RULE_LABELS;
    }
  }
  return result;
}

export function alertRuleLabel(type: AlertRuleType): string {
  return RULE_LABELS[type];
}
