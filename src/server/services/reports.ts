import type { AuditEntryDto, ReportOverviewDto } from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { AuthUser } from '../auth/access.js';
import { listAccessibleEnvironments } from '../auth/access.js';
import { parseJson } from '../db/rows.js';
import { daysAgo, nowIso } from '../lib/time.js';
import { errors } from '../lib/errors.js';

function envFilter(
  ctx: AppContext,
  user: AuthUser,
  environmentId?: string,
): { ids: string[]; sql: (alias?: string) => string; params: unknown[] } {
  const envs = listAccessibleEnvironments(ctx.db, user).map((e) => e.id);
  const ids = environmentId ? (envs.includes(environmentId) ? [environmentId] : []) : envs;
  return {
    ids,
    sql: (alias?: string) =>
      ids.length > 0
        ? `${alias ? `${alias}.` : ''}environment_id IN (${ids.map(() => '?').join(',')})`
        : '1 = 0',
    params: ids,
  };
}

export function reportOverview(
  ctx: AppContext,
  user: AuthUser,
  options: { environmentId?: string; days: number },
): ReportOverviewDto {
  const days = Math.max(1, Math.min(365, Math.round(options.days)));
  const from = daysAgo(days - 1);
  const to = nowIso();
  const filter = envFilter(ctx, user, options.environmentId);
  const envSql = filter.sql();

  const totals = ctx.db
    .prepare(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
        SUM(CASE WHEN status IN ('error','crashed') THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled,
        SUM(CASE WHEN status IN ('running','waiting','new') THEN 1 ELSE 0 END) AS running
       FROM executions WHERE ${envSql} AND started_at >= ?`,
    )
    .get(...filter.params, from) as {
    total: number;
    success: number | null;
    failed: number | null;
    canceled: number | null;
    running: number | null;
  };
  const success = totals.success ?? 0;
  const failed = totals.failed ?? 0;

  const workflowCounts = ctx.db
    .prepare(
      `SELECT SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active, COUNT(*) AS total
       FROM workflows WHERE ${envSql} AND is_present = 1`,
    )
    .get(...filter.params) as { active: number | null; total: number };

  const incidentCounts = ctx.db
    .prepare(
      `SELECT
        SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS opened,
        SUM(CASE WHEN resolved_at IS NOT NULL AND resolved_at >= ? THEN 1 ELSE 0 END) AS resolved
       FROM incidents WHERE ${envSql}`,
    )
    .get(from, from, ...filter.params) as { opened: number | null; resolved: number | null };

  const alertCounts = ctx.db
    .prepare(`SELECT COUNT(*) AS c FROM alert_events WHERE ${envSql} AND triggered_at >= ?`)
    .get(...filter.params, from) as { c: number };

  const dailyRows = ctx.db
    .prepare(
      `SELECT substr(started_at, 1, 10) AS day,
        COUNT(*) AS executions,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
        SUM(CASE WHEN status IN ('error','crashed') THEN 1 ELSE 0 END) AS failed
       FROM executions WHERE ${envSql} AND started_at >= ?
       GROUP BY day ORDER BY day`,
    )
    .all(...filter.params, from) as Array<{
    day: string;
    executions: number;
    success: number | null;
    failed: number | null;
  }>;
  const dailyMap = new Map(dailyRows.map((r) => [r.day, r]));
  const daily: ReportOverviewDto['daily'] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    const row = dailyMap.get(day);
    const s = row?.success ?? 0;
    const f = row?.failed ?? 0;
    daily.push({
      day,
      executions: row?.executions ?? 0,
      success: s,
      failed: f,
      successRate: s + f > 0 ? Math.round((s / (s + f)) * 1000) / 10 : null,
    });
  }

  const failureCategories = ctx.db
    .prepare(
      `SELECT COALESCE(error_category, 'unknown') AS category, COUNT(*) AS count
       FROM executions WHERE ${envSql} AND status IN ('error','crashed') AND started_at >= ?
       GROUP BY category ORDER BY count DESC LIMIT 12`,
    )
    .all(...filter.params, from) as Array<{ category: string; count: number }>;

  const topFailing = ctx.db
    .prepare(
      `SELECT w.id, w.name, e.name AS environment_name,
         SUM(CASE WHEN x.status IN ('error','crashed') THEN 1 ELSE 0 END) AS failures,
         COUNT(*) AS executions
       FROM executions x JOIN workflows w ON w.id = x.workflow_id JOIN environments e ON e.id = w.environment_id
       WHERE ${filter.sql('x')} AND x.started_at >= ? AND x.status IN ('success','error','crashed')
       GROUP BY w.id HAVING failures > 0 ORDER BY failures DESC LIMIT 8`,
    )
    .all(...filter.params, from) as Array<{
    id: string;
    name: string;
    environment_name: string;
    failures: number;
    executions: number;
  }>;

  const severityRows = ctx.db
    .prepare(
      `SELECT severity, COUNT(*) AS c FROM incidents WHERE ${envSql} AND created_at >= ? GROUP BY severity`,
    )
    .all(...filter.params, from) as Array<{ severity: string; c: number }>;
  const bySeverity: Record<string, number> = { low: 0, medium: 0, high: 0, critical: 0 };
  for (const row of severityRows) bySeverity[row.severity] = row.c;

  const mttrRow = ctx.db
    .prepare(
      `SELECT AVG((julianday(resolved_at) - julianday(created_at)) * 24 * 60) AS mttr,
              COUNT(*) AS resolved
       FROM incidents WHERE ${envSql} AND resolved_at IS NOT NULL AND resolved_at >= ?`,
    )
    .get(...filter.params, from) as { mttr: number | null; resolved: number };

  const recovered = ctx.db
    .prepare(
      `SELECT COUNT(*) AS failed,
        SUM(CASE WHEN EXISTS (
          SELECT 1 FROM executions s WHERE s.workflow_id = x.workflow_id AND s.status = 'success'
            AND s.started_at > x.started_at
            AND s.started_at <= strftime('%Y-%m-%dT%H:%M:%fZ', x.started_at, '+1 day')
        ) THEN 1 ELSE 0 END) AS recovered
       FROM executions x WHERE ${filter.sql('x')} AND x.status IN ('error','crashed') AND x.started_at >= ?`,
    )
    .get(...filter.params, from) as { failed: number; recovered: number | null };

  const notifRows = ctx.db
    .prepare(
      `SELECT n.state, COUNT(*) AS c FROM notifications n
       JOIN alert_events ae ON ae.id = n.alert_event_id
       WHERE ${filter.sql('ae')} AND n.created_at >= ? GROUP BY n.state`,
    )
    .all(...filter.params, from) as Array<{ state: string; c: number }>;
  const notificationHealth = { accepted: 0, failed: 0, unknown: 0, pending: 0 };
  for (const row of notifRows) {
    if (row.state === 'accepted' || row.state === 'delivered') notificationHealth.accepted += row.c;
    else if (row.state === 'failed') notificationHealth.failed += row.c;
    else if (row.state === 'unknown') notificationHealth.unknown += row.c;
    else notificationHealth.pending += row.c;
  }

  const durationCount = (
    ctx.db
      .prepare(
        `SELECT COUNT(*) AS c FROM executions WHERE ${envSql} AND started_at >= ? AND duration_ms IS NOT NULL`,
      )
      .get(...filter.params, from) as { c: number }
  ).c;
  const percentile = (p: number): number | null => {
    if (durationCount === 0) return null;
    const offset = Math.min(durationCount - 1, Math.floor(durationCount * p));
    const row = ctx.db
      .prepare(
        `SELECT duration_ms FROM executions WHERE ${envSql} AND started_at >= ? AND duration_ms IS NOT NULL
         ORDER BY duration_ms ASC LIMIT 1 OFFSET ?`,
      )
      .get(...filter.params, from, offset) as { duration_ms: number } | undefined;
    return row?.duration_ms ?? null;
  };

  return {
    range: { from, to, days },
    totals: {
      executions: totals.total,
      success,
      failed,
      canceled: totals.canceled ?? 0,
      running: totals.running ?? 0,
      successRate: success + failed > 0 ? Math.round((success / (success + failed)) * 1000) / 10 : null,
      workflowsActive: workflowCounts.active ?? 0,
      workflowsTotal: workflowCounts.total,
      incidentsOpened: incidentCounts.opened ?? 0,
      incidentsResolved: incidentCounts.resolved ?? 0,
      alertEvents: alertCounts.c,
    },
    daily,
    failureCategories,
    topFailingWorkflows: topFailing.map((r) => ({
      id: r.id,
      name: r.name,
      environmentName: r.environment_name,
      failures: r.failures,
      executions: r.executions,
      successRate:
        r.executions > 0 ? Math.round(((r.executions - r.failures) / r.executions) * 1000) / 10 : null,
    })),
    incidents: {
      bySeverity,
      mttrMinutes: mttrRow.mttr !== null ? Math.round(mttrRow.mttr) : null,
      resolvedWithResolution: mttrRow.resolved,
    },
    recovery: {
      failedExecutions: recovered.failed,
      recoveredWithin24h: recovered.recovered ?? 0,
      recoveryRate:
        recovered.failed > 0
          ? Math.round(((recovered.recovered ?? 0) / recovered.failed) * 1000) / 10
          : null,
      note: 'A failed execution counts as recovered only if the same workflow later succeeded within 24 hours. Executions with no subsequent success are excluded from the numerator, so this is an observed lower bound, not proof of user impact.',
    },
    notificationHealth,
    durations: { p50Ms: percentile(0.5), p95Ms: percentile(0.95) },
  };
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  // Neutralise spreadsheet formula injection before CSV quoting.
  const str = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

export function exportExecutionsCsv(
  ctx: AppContext,
  user: AuthUser,
  options: { environmentId?: string; days: number; limit?: number },
): { filename: string; content: string } {
  const filter = envFilter(ctx, user, options.environmentId);
  const from = daysAgo(Math.max(1, Math.min(365, options.days)));
  const limit = Math.min(50_000, options.limit ?? 20_000);
  const rows = ctx.db
    .prepare(
      `SELECT x.provider_execution_id, e.name AS environment, w.name AS workflow, x.status, x.mode,
        x.started_at, x.stopped_at, x.duration_ms, x.error_category, x.error_node, x.error_message, x.retry_of
       FROM executions x JOIN workflows w ON w.id = x.workflow_id JOIN environments e ON e.id = x.environment_id
       WHERE ${filter.sql('x')} AND x.started_at >= ?
       ORDER BY x.started_at DESC LIMIT ?`,
    )
    .all(...filter.params, from, limit) as Array<Record<string, unknown>>;
  const header = [
    'provider_execution_id',
    'environment',
    'workflow',
    'status',
    'mode',
    'started_at',
    'stopped_at',
    'duration_ms',
    'error_category',
    'error_node',
    'error_message',
    'retry_of',
  ];
  const lines = [header.join(',')];
  for (const row of rows) lines.push(header.map((h) => csvEscape(row[h])).join(','));
  return {
    filename: `executions-${new Date().toISOString().slice(0, 10)}.csv`,
    content: lines.join('\r\n'),
  };
}

export function listAuditEntries(
  ctx: AppContext,
  user: AuthUser,
  filters: { environmentId?: string; action?: string; actorId?: string; from?: string; to?: string; limit: number; offset: number },
): { data: AuditEntryDto[]; total: number } {
  const envs = listAccessibleEnvironments(ctx.db, user).map((e) => e.id);
  if (filters.environmentId && !envs.includes(filters.environmentId)) {
    throw errors.notFound('Environment');
  }
  const where: string[] = [];
  const params: unknown[] = [];
  if (user.isAdmin) {
    if (filters.environmentId) {
      where.push('environment_id = ?');
      params.push(filters.environmentId);
    }
  } else {
    if (envs.length === 0) return { data: [], total: 0 };
    where.push(`environment_id IN (${envs.map(() => '?').join(',')})`);
    params.push(...envs);
    if (filters.environmentId) {
      where.push('environment_id = ?');
      params.push(filters.environmentId);
    }
  }
  if (filters.action) {
    where.push('action LIKE ?');
    params.push(`${filters.action}%`);
  }
  if (filters.actorId) {
    where.push('actor_id = ?');
    params.push(filters.actorId);
  }
  if (filters.from) {
    where.push('at >= ?');
    params.push(filters.from);
  }
  if (filters.to) {
    where.push('at <= ?');
    params.push(filters.to);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = (
    ctx.db.prepare(`SELECT COUNT(*) AS c FROM audit_log ${whereSql}`).get(...params) as { c: number }
  ).c;
  const rows = ctx.db
    .prepare(`SELECT * FROM audit_log ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, filters.limit, filters.offset) as Array<{
    id: number;
    at: string;
    actor_type: string;
    actor_id: string | null;
    actor_label: string;
    action: string;
    target_type: string | null;
    target_id: string | null;
    environment_id: string | null;
    metadata_json: string;
    hash: string;
  }>;
  return {
    data: rows.map((r) => ({
      id: r.id,
      at: r.at,
      actorType: r.actor_type,
      actorLabel: r.actor_label,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      environmentId: r.environment_id,
      metadata: parseJson<unknown>(r.metadata_json, {}),
      hash: r.hash,
    })),
    total,
  };
}

export function exportAuditCsv(
  ctx: AppContext,
  user: AuthUser,
  options: { environmentId?: string; days: number },
): { filename: string; content: string } {
  const { data } = listAuditEntries(ctx, user, {
    environmentId: options.environmentId,
    from: daysAgo(Math.max(1, Math.min(365, options.days))),
    limit: 20_000,
    offset: 0,
  });
  const header = ['id', 'at', 'actor_type', 'actor_label', 'action', 'target_type', 'target_id', 'environment_id', 'hash'];
  const lines = [header.join(',')];
  for (const row of data) {
    lines.push(
      [
        row.id,
        row.at,
        row.actorType,
        row.actorLabel,
        row.action,
        row.targetType,
        row.targetId,
        row.environmentId,
        row.hash,
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return {
    filename: `audit-${new Date().toISOString().slice(0, 10)}.csv`,
    content: lines.join('\r\n'),
  };
}
