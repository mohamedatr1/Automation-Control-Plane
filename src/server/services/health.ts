import type { DB } from '../db/index.js';
import type { HealthState, HealthSummaryDto, WorkflowHealthDto } from '../../shared/types.js';
import { nowIso } from '../lib/time.js';

export const HEALTH_WINDOW_MINUTES = 24 * 60;
const MIN_RATE_SAMPLE = 3;
const DEGRADED_SUCCESS_RATE = 80;
const FAILING_SUCCESS_RATE = 50;
const FAILING_CONSECUTIVE = 3;

export interface WorkflowHealthInput {
  id: string;
  is_active: number;
  expected_runs_per_day: number | null;
}

interface AggregateRow {
  workflow_id: string;
  successes: number;
  failures: number;
  canceled: number;
  total: number;
  last_started_at: string | null;
  last_success_at: string | null;
  last_failure_at: string | null;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

export function computeWorkflowHealthBatch(
  db: DB,
  workflows: WorkflowHealthInput[],
  options: { now?: Date; windowMinutes?: number; stuckMinutes?: number } = {},
): Map<string, WorkflowHealthDto> {
  const result = new Map<string, WorkflowHealthDto>();
  if (workflows.length === 0) return result;
  const now = options.now ?? new Date();
  const windowMinutes = options.windowMinutes ?? HEALTH_WINDOW_MINUTES;
  const stuckMinutes = options.stuckMinutes ?? 30;
  const cutoff = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
  const stuckCutoff = new Date(now.getTime() - stuckMinutes * 60_000).toISOString();
  const ids = workflows.map((w) => w.id);
  const idSet = new Set(ids);
  const returnMap = new Map<string, WorkflowHealthDto>();

  for (let offset = 0; offset < ids.length; offset += 500) {
    const chunk = ids.slice(offset, offset + 500);
    const ph = placeholders(chunk.length);
    const aggregates = db
      .prepare(
        `SELECT workflow_id,
           SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successes,
           SUM(CASE WHEN status IN ('error','crashed') THEN 1 ELSE 0 END) AS failures,
           SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled,
           COUNT(*) AS total,
           MAX(started_at) AS last_started_at,
           MAX(CASE WHEN status = 'success' THEN started_at END) AS last_success_at,
           MAX(CASE WHEN status IN ('error','crashed') THEN started_at END) AS last_failure_at
         FROM executions
         WHERE workflow_id IN (${ph}) AND started_at >= ?
         GROUP BY workflow_id`,
      )
      .all(...chunk, cutoff) as AggregateRow[];

    const overall = db
      .prepare(
        `SELECT workflow_id,
           MAX(started_at) AS last_started_at,
           MAX(CASE WHEN status = 'success' THEN started_at END) AS last_success_at,
           MAX(CASE WHEN status IN ('error','crashed') THEN started_at END) AS last_failure_at
         FROM executions WHERE workflow_id IN (${ph}) GROUP BY workflow_id`,
      )
      .all(...chunk) as Array<{
      workflow_id: string;
      last_started_at: string | null;
      last_success_at: string | null;
      last_failure_at: string | null;
    }>;

    const recentStatuses = db
      .prepare(
        `SELECT workflow_id, status FROM (
           SELECT workflow_id, status, ROW_NUMBER() OVER (
             PARTITION BY workflow_id ORDER BY started_at DESC, rowid DESC
           ) AS rn
           FROM executions
           WHERE workflow_id IN (${ph}) AND status IN ('success','error','crashed')
             AND started_at >= ?
         ) WHERE rn <= 50`,
      )
      .all(...chunk, cutoff) as Array<{ workflow_id: string; status: string }>;

    const stuck = db
      .prepare(
        `SELECT workflow_id, COUNT(*) AS c FROM executions
         WHERE workflow_id IN (${ph}) AND status IN ('running','waiting')
           AND COALESCE(started_at, first_seen_at) < ?
         GROUP BY workflow_id`,
      )
      .all(...chunk, stuckCutoff) as Array<{ workflow_id: string; c: number }>;

    const aggByWf = new Map(aggregates.map((a) => [a.workflow_id, a]));
    const overallByWf = new Map(overall.map((a) => [a.workflow_id, a]));
    const statusByWf = new Map<string, string[]>();
    for (const row of recentStatuses) {
      const list = statusByWf.get(row.workflow_id) ?? [];
      list.push(row.status);
      statusByWf.set(row.workflow_id, list);
    }
    const stuckByWf = new Map(stuck.map((s) => [s.workflow_id, s.c]));

    for (const wf of workflows) {
      if (!idSet.has(wf.id)) continue;
      const agg = aggByWf.get(wf.id);
      const all = overallByWf.get(wf.id);
      const statuses = statusByWf.get(wf.id) ?? [];
      let consecutive = 0;
      for (const s of statuses) {
        if (s === 'error' || s === 'crashed') consecutive += 1;
        else break;
      }
      const successes = agg?.successes ?? 0;
      const failures = agg?.failures ?? 0;
      const decided = successes + failures;
      const successRate = decided > 0 ? Math.round((successes / decided) * 1000) / 10 : null;
      const stuckCount = stuckByWf.get(wf.id) ?? 0;
      const reasons: string[] = [];
      let state: HealthState;

      if (wf.is_active !== 1) {
        state = 'paused';
        reasons.push('Workflow is inactive in the provider');
      } else if (stuckCount > 0) {
        state = failures > 0 || consecutive >= FAILING_CONSECUTIVE ? 'failing' : 'degraded';
        reasons.push(`${stuckCount} execution(s) running longer than ${stuckMinutes} minutes`);
      } else if (consecutive >= FAILING_CONSECUTIVE) {
        state = 'failing';
        reasons.push(`${consecutive} consecutive failed executions`);
      } else if (decided >= MIN_RATE_SAMPLE && successRate !== null && successRate < FAILING_SUCCESS_RATE) {
        state = 'failing';
        reasons.push(`Execution success rate is ${successRate}% in the last ${Math.round(windowMinutes / 60)}h`);
      } else if (decided >= MIN_RATE_SAMPLE && successRate !== null && successRate < DEGRADED_SUCCESS_RATE) {
        state = 'degraded';
        reasons.push(`Execution success rate is ${successRate}% in the last ${Math.round(windowMinutes / 60)}h`);
      } else if (statuses[0] === 'error' || statuses[0] === 'crashed') {
        state = 'degraded';
        reasons.push('Most recent finished execution failed');
      } else if (decided === 0) {
        state = 'unknown';
        reasons.push('No finished executions in the observation window');
      } else {
        state = 'healthy';
      }

      if (wf.is_active === 1 && wf.expected_runs_per_day && wf.expected_runs_per_day > 0) {
        const lastSuccess = all?.last_success_at ?? null;
        const stale =
          !lastSuccess || now.getTime() - new Date(lastSuccess).getTime() > 24 * 3600_000;
        if (stale && state !== 'failing') {
          state = state === 'paused' ? state : 'degraded';
          reasons.push('No successful execution in the last 24h despite a configured run expectation');
        }
      }

      returnMap.set(wf.id, {
        state,
        successRate,
        executions: agg?.total ?? 0,
        failures,
        consecutiveFailures: consecutive,
        lastExecutionAt: all?.last_started_at ?? null,
        lastSuccessAt: all?.last_success_at ?? null,
        lastFailureAt: all?.last_failure_at ?? null,
        p95DurationMs: null,
        stuckCount,
        reasons: reasons.slice(0, 3),
      });
    }
  }
  for (const [id, health] of returnMap) result.set(id, health);
  return result;
}

export function computeWorkflowP95(db: DB, workflowId: string, windowMinutes = HEALTH_WINDOW_MINUTES): number | null {
  const cutoff = new Date(Date.now() - windowMinutes * 60_000).toISOString();
  const rows = db
    .prepare(
      `SELECT duration_ms FROM executions
       WHERE workflow_id = ? AND started_at >= ? AND duration_ms IS NOT NULL AND status IN ('success','error','crashed')
       ORDER BY duration_ms ASC`,
    )
    .all(workflowId, cutoff) as Array<{ duration_ms: number }>;
  if (rows.length === 0) return null;
  const idx = Math.min(rows.length - 1, Math.ceil(rows.length * 0.95) - 1);
  return rows[idx]?.duration_ms ?? null;
}

export function environmentHealth(
  db: DB,
  environmentId: string,
  options: { now?: Date; stuckMinutes?: number } = {},
): HealthSummaryDto {
  const now = options.now ?? new Date();
  const stuckMinutes = options.stuckMinutes ?? 30;
  const windowCutoff = new Date(now.getTime() - HEALTH_WINDOW_MINUTES * 60_000).toISOString();
  const stuckCutoff = new Date(now.getTime() - stuckMinutes * 60_000).toISOString();

  const wfCounts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active,
         SUM(CASE WHEN is_active = 0 THEN 1 ELSE 0 END) AS inactive,
         COUNT(*) AS total
       FROM workflows WHERE environment_id = ? AND is_present = 1`,
    )
    .get(environmentId) as { active: number | null; inactive: number | null; total: number };
  const activeWorkflows = wfCounts.active ?? 0;

  const exec = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successes,
         SUM(CASE WHEN status IN ('error','crashed') THEN 1 ELSE 0 END) AS failures,
         COUNT(*) AS total
       FROM executions WHERE environment_id = ? AND started_at >= ?`,
    )
    .get(environmentId, windowCutoff) as { successes: number | null; failures: number | null; total: number };
  const successes = exec.successes ?? 0;
  const failures = exec.failures ?? 0;
  const decided = successes + failures;

  const stuck = db
    .prepare(
      `SELECT COUNT(*) AS c FROM executions WHERE environment_id = ? AND status IN ('running','waiting')
       AND COALESCE(started_at, first_seen_at) < ?`,
    )
    .get(environmentId, stuckCutoff) as { c: number };

  const perWorkflow = db
    .prepare(
      `WITH per_wf AS (
         SELECT w.id, w.is_active,
           SUM(CASE WHEN e.status = 'success' THEN 1 ELSE 0 END) AS successes,
           SUM(CASE WHEN e.status IN ('error','crashed') THEN 1 ELSE 0 END) AS failures,
           COUNT(e.id) AS total
         FROM workflows w
         LEFT JOIN executions e ON e.workflow_id = w.id AND e.started_at >= ?
         WHERE w.environment_id = ? AND w.is_present = 1
         GROUP BY w.id
       )
       SELECT
         SUM(CASE WHEN is_active = 1 AND total >= 3
              AND failures * 1.0 / NULLIF(successes + failures, 0) < 0.8 THEN 1 ELSE 0 END) AS degraded
       FROM per_wf`,
    )
    .get(windowCutoff, environmentId) as { degraded: number | null };

  const consecutivelyFailing = db
    .prepare(
      `WITH ranked AS (
         SELECT e.workflow_id, e.status,
           ROW_NUMBER() OVER (PARTITION BY e.workflow_id ORDER BY e.started_at DESC, e.rowid DESC) AS rn
         FROM executions e JOIN workflows w ON w.id = e.workflow_id
         WHERE w.environment_id = ? AND w.is_present = 1 AND w.is_active = 1
           AND e.status IN ('success','error','crashed')
           AND e.started_at >= ?
       )
       SELECT COUNT(*) AS c FROM (
         SELECT workflow_id FROM ranked WHERE rn <= 3
         GROUP BY workflow_id
         HAVING COUNT(*) = 3 AND SUM(CASE WHEN status IN ('error','crashed') THEN 1 ELSE 0 END) = 3
       )`,
    )
    .get(environmentId, windowCutoff) as { c: number };

  const incidents = db
    .prepare(
      `SELECT COUNT(*) AS c,
        SUM(CASE WHEN status IN ('open','acknowledged','investigating') THEN 1 ELSE 0 END) AS open
       FROM incidents WHERE environment_id = ?`,
    )
    .get(environmentId) as { c: number; open: number | null };

  const connections = db
    .prepare('SELECT status, last_sync_at, last_sync_status FROM connections WHERE environment_id = ? AND is_enabled = 1')
    .all(environmentId) as Array<{ status: string; last_sync_at: string | null; last_sync_status: string | null }>;

  const reasons: string[] = [];
  const failingWorkflows = consecutivelyFailing.c;
  const degradedWorkflows = Math.max(0, (perWorkflow.degraded ?? 0) - failingWorkflows);
  const openIncidents = incidents.open ?? 0;
  const badConnections = connections.filter((c) => c.status === 'auth_failed' || c.status === 'unreachable');
  const staleSync = connections.filter(
    (c) => !c.last_sync_at || now.getTime() - new Date(c.last_sync_at).getTime() > 15 * 60_000,
  );

  if (failingWorkflows > 0) reasons.push(`${failingWorkflows} workflow(s) failing repeatedly`);
  if (degradedWorkflows > 0) reasons.push(`${degradedWorkflows} workflow(s) below the 80% success-rate threshold`);
  if (stuck.c > 0) reasons.push(`${stuck.c} execution(s) possibly stuck`);
  if (badConnections.length > 0) reasons.push(`${badConnections.length} connection(s) unreachable or unauthorized`);
  if (staleSync.length > 0) reasons.push('Synchronization is stale for at least one connection');
  if (openIncidents > 0) reasons.push(`${openIncidents} open incident(s)`);

  let state: HealthState;
  if (activeWorkflows === 0) {
    state = badConnections.length > 0 ? 'degraded' : 'unknown';
    if (activeWorkflows === 0 && reasons.length === 0) reasons.push('No active workflows observed yet');
  } else if (failingWorkflows > 0 || badConnections.length > 0) {
    state = 'failing';
  } else if (degradedWorkflows > 0 || stuck.c > 0 || staleSync.length > 0) {
    state = 'degraded';
  } else {
    state = 'healthy';
  }

  const score =
    activeWorkflows > 0
      ? Math.max(
          0,
          Math.round(
            ((activeWorkflows - failingWorkflows - degradedWorkflows * 0.5) / activeWorkflows) * 100,
          ),
        )
      : null;

  return {
    state,
    score,
    activeWorkflows,
    failingWorkflows,
    degradedWorkflows,
    stuckExecutions: stuck.c,
    executions24h: exec.total,
    failures24h: failures,
    successRate24h: decided > 0 ? Math.round((successes / decided) * 1000) / 10 : null,
    openIncidents,
    lastSyncAt: connections
      .map((c) => c.last_sync_at)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) ?? null,
    reasons: reasons.slice(0, 4),
  };
}
