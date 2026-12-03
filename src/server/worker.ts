import type { AppContext } from './context.js';
import type { ConnectionRow } from './db/rows.js';
import { parseJson } from './db/rows.js';
import { AppError, errorMessage } from './lib/errors.js';
import { nowIso } from './lib/time.js';
import { sanitizeErrorMessage } from './lib/redact.js';
import { getSetting, setSetting } from './services/settings.js';
import {
  enqueueJob,
  claimJobs,
  completeJob,
  failJob,
  heartbeatJob,
  jobStats,
  recoverExpiredJobs,
  type JobRow,
} from './services/jobs.js';
import { runConnectionSync, recoverInterruptedSyncRuns } from './services/sync.js';
import { evaluateAlerts } from './services/alerts.js';
import {
  dispatchDueNotifications,
  recoverStuckNotifications,
} from './services/notifications.js';
import {
  executeAction,
  reconcileAction,
  reconcileAcceptedActions,
  recoverStuckActions,
} from './services/actions.js';
import { applyRetention, pruneSyncRuns } from './services/retention.js';
import { buildAdapter, providerCapabilities } from './providers/index.js';
import { recordAudit } from './services/audit.js';
import { anchorAuditHead } from './services/audit-anchor.js';
import { cleanupExpiredSessions } from './auth/sessions.js';
import { pruneJobs } from './services/jobs.js';

const JOB_CAPS: Record<string, number> = {
  'connection.sync': 2,
  'connection.test': 2,
  'alerts.evaluate': 1,
  'notifications.dispatch': 2,
  'action.execute': 2,
  'action.reconcile': 2,
  'actions.reconcile': 1,
  'actions.reconcile.all': 1,
  'audit.anchor': 1,
  'retention.apply': 1,
  'jobs.prune': 1,
  'sessions.cleanup': 1,
};

const WORKER_ID = `worker-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Durable job worker. Jobs are claimed from SQLite with a lease, executed with
 * bounded retries, and requeued if the process dies. The scheduler is
 * idempotent: dedupe keys prevent duplicate pending jobs.
 */
export class Worker {
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastMaintenanceAt = 0;
  private active = 0;

  constructor(private readonly ctx: AppContext) {}

  get activeJobs(): number {
    return this.active;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const recovered = recoverInterruptedSyncRuns(this.ctx, { all: true });
    const expiredJobs = recoverExpiredJobs(this.ctx.db);
    const stuckActions = recoverStuckActions(this.ctx);
    const stuckNotifications = recoverStuckNotifications(this.ctx);
    this.ctx.log.info(
      {
        recoveredSyncs: recovered,
        expiredJobs: expiredJobs.requeued + expiredJobs.dead,
        stuckActions,
        stuckNotifications,
        workerId: WORKER_ID,
      },
      'worker starting',
    );
    setSetting(this.ctx.db, 'worker_heartbeat', nowIso());
    this.heartbeatTimer = setInterval(() => {
      setSetting(this.ctx.db, 'worker_heartbeat', nowIso());
    }, 15_000);
    this.heartbeatTimer.unref?.();
    this.schedule();
    this.schedulerTimer = setInterval(() => this.schedule(), 20_000);
    this.schedulerTimer.unref?.();
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.schedulerTimer = null;
    this.heartbeatTimer = null;
    await this.loopPromise;
    this.loopPromise = null;
  }

  private schedule(): void {
    try {
      const now = Date.now();
      const ctx = this.ctx;
      const periodic = (kind: string, dedupeKey: string, payload: Record<string, unknown>, maxAttempts = 2) => {
        // Bucket keys are unique per interval. Checking for an existing job
        // (in any state) prevents the scheduler from re-running a completed
        // periodic job on the next 20s tick within the same bucket.
        const exists = ctx.db.prepare('SELECT 1 FROM jobs WHERE dedupe_key = ? LIMIT 1').get(dedupeKey);
        if (exists) return false;
        return enqueueJob(ctx.db, { kind, dedupeKey, payload, maxAttempts }).enqueued;
      };

      const intervalMs = ctx.config.worker.alertEvalIntervalSeconds * 1000;
      const alertBucket = Math.floor(now / intervalMs);
      periodic('alerts.evaluate', `alerts:eval:${alertBucket}`, {}, 3);
      const notifBucket = Math.floor(now / 30_000);
      periodic('notifications.dispatch', `notifications:${notifBucket}`, {}, 2);
      const reconcileBucket = Math.floor(now / (ctx.config.worker.reconcileIntervalSeconds * 1000));
      periodic('actions.reconcile.all', `actions-reconcile-all:${reconcileBucket}`, {}, 2);
      const anchorBucket = Math.floor(now / (5 * 60_000));
      periodic('audit.anchor', `audit-anchor:${anchorBucket}`, {}, 3);

      const connections = ctx.db
        .prepare(
          `SELECT c.*, e.archived_at FROM connections c JOIN environments e ON e.id = c.environment_id
           WHERE c.is_enabled = 1 AND e.archived_at IS NULL`,
        )
        .all() as Array<ConnectionRow & { archived_at: string | null }>;
      for (const connection of connections) {
        const due =
          !connection.last_sync_at ||
          now - new Date(connection.last_sync_at).getTime() >= ctx.config.sync.intervalSeconds * 1000;
        if (!due) continue;
        enqueueJob(ctx.db, {
          kind: 'connection.sync',
          dedupeKey: `sync:${connection.id}`,
          payload: { connectionId: connection.id, trigger: 'scheduled' },
          maxAttempts: ctx.config.worker.maxAttempts,
        });
      }

      const day = new Date(now).toISOString().slice(0, 10);
      periodic('retention.apply', `retention:${day}`, {}, 2);
      periodic('jobs.prune', `jobs-prune:${day}`, {}, 2);
      periodic('sessions.cleanup', `sessions-cleanup:${day}`, {}, 2);

      if (now - this.lastMaintenanceAt > 5 * 60_000) {
        this.lastMaintenanceAt = now;
        const recoveredSyncs = recoverInterruptedSyncRuns(ctx);
        const expiredJobs = recoverExpiredJobs(ctx.db);
        const stuckActions = recoverStuckActions(ctx);
        const stuckNotifications = recoverStuckNotifications(ctx);
        if (recoveredSyncs + expiredJobs.requeued + expiredJobs.dead + stuckActions + stuckNotifications > 0) {
          ctx.log.warn(
            {
              recoveredSyncs,
              requeuedJobs: expiredJobs.requeued,
              deadJobs: expiredJobs.dead,
              stuckActions,
              stuckNotifications,
            },
            'recovered interrupted operations',
          );
        }
      }
    } catch (err) {
      this.ctx.log.error({ err }, 'scheduler tick failed');
    }
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let claimed: JobRow[] = [];
      try {
        claimed = claimJobs(
          this.ctx.db,
          WORKER_ID,
          JOB_CAPS,
          this.ctx.config.worker.leaseSeconds,
          this.ctx.config.worker.concurrency,
        );
      } catch (err) {
        this.ctx.log.error({ err }, 'job claim failed');
      }
      if (claimed.length === 0) {
        await sleep(1000);
        continue;
      }
      this.active = claimed.length;
      await Promise.allSettled(
        claimed.map(async (job) => {
          try {
            await this.handle(job);
            completeJob(this.ctx.db, job.id);
          } catch (err) {
            const retryable = err instanceof AppError ? err.retryable : true;
            const message = sanitizeErrorMessage(errorMessage(err), 3000) ?? 'Job failed';
            const outcome = failJob(this.ctx.db, job, message, { retryable });
            this.ctx.log.warn(
              { jobId: job.id, kind: job.kind, attempts: job.attempts, retryable, outcome: outcome.status, err },
              'job failed',
            );
          }
        }),
      );
      this.active = 0;
      await sleep(200);
    }
  }

  private async handle(job: JobRow): Promise<void> {
    const ctx = this.ctx;
    const payload = parseJson<Record<string, unknown>>(job.payload_json, {});
    const heartbeat = setInterval(() => {
      try {
        heartbeatJob(ctx.db, job.id, ctx.config.worker.leaseSeconds);
      } catch {
        /* best effort */
      }
    }, Math.max(5000, (ctx.config.worker.leaseSeconds * 1000) / 2));
    heartbeat.unref?.();
    try {
      switch (job.kind) {
        case 'connection.sync': {
          const connectionId = String(payload.connectionId ?? '');
          if (!connectionId) throw new AppError('BAD_REQUEST', 'Job is missing connectionId', 400);
          await runConnectionSync(ctx, connectionId, {
            trigger: payload.trigger === 'manual' ? 'manual' : 'scheduled',
            full: payload.full === true,
            actor: { type: 'system', id: null, label: 'Sync worker', ipHash: null },
          });
          break;
        }
        case 'connection.test': {
          const connectionId = String(payload.connectionId ?? '');
          const row = ctx.db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId) as
            | ConnectionRow
            | undefined;
          if (!row) return;
          if (row.is_enabled === 0) return;
          const adapter = buildAdapter(ctx, row);
          const result = await adapter.testConnection();
          const observed = parseJson<Record<string, unknown>>(row.provider_meta_json, {});
          ctx.db
            .prepare(
              `UPDATE connections SET status = ?, status_detail = ?, last_checked_at = ?,
               capabilities_json = ?, provider_meta_json = ?, updated_at = ? WHERE id = ?`,
            )
            .run(
              result.ok ? 'healthy' : 'degraded',
              result.detail.slice(0, 1000),
              nowIso(),
              JSON.stringify(providerCapabilities(row.provider, observed)),
              JSON.stringify({ ...observed, ...result.providerMeta }),
              nowIso(),
              connectionId,
            );
          break;
        }
        case 'alerts.evaluate': {
          const result = evaluateAlerts(ctx, {
            environmentId: typeof payload.environmentId === 'string' ? payload.environmentId : undefined,
          });
          if (result.eventsCreated + result.eventsNotified + result.eventsResolved > 0) {
            ctx.log.info({ ...result }, 'alert evaluation changed events');
          } else {
            ctx.log.debug({ ...result }, 'alert evaluation completed');
          }
          break;
        }
        case 'notifications.dispatch': {
          const result = await dispatchDueNotifications(ctx, 20);
          if (result.processed > 0) ctx.log.info({ ...result }, 'notification dispatch completed');
          break;
        }
        case 'action.execute': {
          await executeAction(ctx, String(payload.actionId ?? ''));
          break;
        }
        case 'action.reconcile': {
          const actionId = String(payload.actionId ?? '');
          const result = reconcileAction(ctx, actionId);
          if (!result.reconciled && result.status === 'accepted') {
            throw new AppError(
              'NOT_FOUND',
              'Retried execution has not been observed yet; waiting for a later synchronization',
              404,
              { retryable: true },
            );
          }
          break;
        }
        case 'actions.reconcile': {
          const count = reconcileAcceptedActions(ctx, String(payload.connectionId ?? ''));
          if (count > 0) ctx.log.info({ count }, 'accepted actions reconciled');
          break;
        }
        case 'actions.reconcile.all': {
          const connectionIds = ctx.db
            .prepare("SELECT DISTINCT connection_id FROM action_requests WHERE status = 'accepted' AND connection_id IS NOT NULL")
            .all() as Array<{ connection_id: string }>;
          let count = 0;
          for (const row of connectionIds) count += reconcileAcceptedActions(ctx, row.connection_id);
          if (count > 0) ctx.log.info({ count }, 'accepted actions reconciled across connections');
          break;
        }
        case 'retention.apply': {
          const prunedSyncRuns = pruneSyncRuns(ctx);
          const result = applyRetention(ctx);
          if (
            result.executionsDeleted +
              result.notificationsDeleted +
              result.jobsPruned +
              result.sessionsCleaned +
              prunedSyncRuns >
            0
          ) {
            ctx.log.info({ ...result, prunedSyncRuns }, 'retention applied');
          }
          break;
        }
        case 'audit.anchor': {
          const result = await anchorAuditHead(ctx);
          if (result.status === 'failed') {
            ctx.log.warn({ ...result }, 'audit anchor delivery failed');
          } else if (result.created) {
            ctx.log.info({ ...result }, 'audit anchor recorded');
          }
          break;
        }
        case 'jobs.prune': {
          const pruned = pruneJobs(ctx.db, 7);
          if (pruned > 0) ctx.log.info({ pruned }, 'old jobs pruned');
          break;
        }
        case 'sessions.cleanup': {
          const cleaned = cleanupExpiredSessions(ctx.db);
          if (cleaned > 0) ctx.log.info({ cleaned }, 'expired sessions cleaned');
          break;
        }
        default: {
          throw new AppError('BAD_REQUEST', `Unknown job kind "${job.kind}"`, 400);
        }
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  stats(): { jobs: ReturnType<typeof jobStats>; active: number; workerId: string } {
    return { jobs: jobStats(this.ctx.db), active: this.active, workerId: WORKER_ID };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function workerHeartbeatAge(ctx: AppContext): number | null {
  const heartbeat = getSetting<string | null>(ctx.db, 'worker_heartbeat', null);
  if (!heartbeat) return null;
  return Date.now() - new Date(heartbeat).getTime();
}

export function startWorkerAudit(ctx: AppContext): void {
  recordAudit(ctx.db, { type: 'system', id: null, label: 'Worker', ipHash: null }, 'worker.started', {
    targetType: 'system',
    targetId: WORKER_ID,
    metadata: {},
  });
}
