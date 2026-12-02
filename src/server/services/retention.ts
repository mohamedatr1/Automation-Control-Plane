import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { newId } from '../lib/ids.js';
import { sha256Hex } from '../lib/crypto.js';
import { nowIso } from '../lib/time.js';
import { recordAudit } from './audit.js';

export interface RetentionResult {
  executionsArchived: number;
  executionsDeleted: number;
  notificationsDeleted: number;
  jobsPruned: number;
  sessionsCleaned: number;
}

function archiveLines(dir: string, prefix: string, rows: unknown[]): string | null {
  if (rows.length === 0) return null;
  fs.mkdirSync(dir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const file = path.join(dir, `${prefix}-${day}.jsonl`);
  const payload = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(file, payload, 'utf8');
  return file;
}

/**
 * Bounded, batched retention. Executions are archived to JSONL before
 * deletion when configured; audit history is never deleted (append-only).
 */
export function applyRetention(ctx: AppContext, options: { batchSize?: number; dryRun?: boolean } = {}): RetentionResult {
  const result: RetentionResult = {
    executionsArchived: 0,
    executionsDeleted: 0,
    notificationsDeleted: 0,
    jobsPruned: 0,
    sessionsCleaned: 0,
  };
  const batch = options.batchSize ?? 5000;
  const execCutoff = new Date(
    Date.now() - ctx.config.data.executionRetentionDays * 86_400_000,
  ).toISOString();
  const notifCutoff = new Date(
    Date.now() - ctx.config.data.notificationRetentionDays * 86_400_000,
  ).toISOString();

  const tx = ctx.db.transaction(() => {
    const rows = ctx.db
      .prepare(
        `SELECT * FROM executions WHERE started_at IS NOT NULL AND started_at < ?
         ORDER BY started_at ASC LIMIT ?`,
      )
      .all(execCutoff, batch) as Array<Record<string, unknown>>;
    if (rows.length > 0) {
      if (ctx.config.data.archiveBeforeDelete && !options.dryRun) {
        const file = archiveLines(
          ctx.config.archiveDir,
          'executions',
          rows.map((r) => ({ ...r, archived_at: nowIso(), archive_sha256: sha256Hex(JSON.stringify(r)) })),
        );
        if (file) result.executionsArchived = rows.length;
      }
      if (!options.dryRun) {
        const del = ctx.db.prepare('DELETE FROM executions WHERE id = ?');
        for (const row of rows) del.run(String(row.id));
        result.executionsDeleted = rows.length;
      }
    }
    if (!options.dryRun) {
      result.notificationsDeleted = ctx.db
        .prepare(
          `DELETE FROM notifications WHERE id IN (
             SELECT id FROM notifications WHERE created_at < ?
             AND state IN ('accepted','delivered','failed','unknown') LIMIT 10000
           )`,
        )
        .run(notifCutoff).changes;
    }
  });
  tx.immediate();

  if (!options.dryRun) {
    const jobsCutoff = new Date(Date.now() - 7 * 86_400_000).toISOString();
    result.jobsPruned = ctx.db
      .prepare(
        "DELETE FROM jobs WHERE status IN ('succeeded','dead','cancelled') AND completed_at IS NOT NULL AND completed_at < ?",
      )
      .run(jobsCutoff).changes;
    result.sessionsCleaned = ctx.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso()).changes;
  }

  if (result.executionsDeleted > 0 || result.notificationsDeleted > 0) {
    recordAudit(ctx.db, { type: 'system', id: null, label: 'Retention worker', ipHash: null }, 'retention.applied', {
      targetType: 'system',
      targetId: null,
      metadata: { ...result, executionRetentionDays: ctx.config.data.executionRetentionDays },
    });
  }
  return result;
}

export function pruneSyncRuns(ctx: AppContext, olderThanDays = 180): number {
  const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
  return ctx.db.prepare('DELETE FROM sync_runs WHERE started_at < ?').run(cutoff).changes;
}

export function newJobId(): string {
  return newId('job');
}
