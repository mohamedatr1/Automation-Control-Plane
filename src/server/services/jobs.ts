import type { DB } from '../db/index.js';
import { newId } from '../lib/ids.js';
import { backoffDelayMs, nowIso } from '../lib/time.js';

export interface JobRow {
  id: string;
  kind: string;
  dedupe_key: string;
  payload_json: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'dead' | 'cancelled';
  attempts: number;
  max_attempts: number;
  run_after: string;
  locked_by: string | null;
  locked_at: string | null;
  lease_until: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface EnqueueInput {
  kind: string;
  dedupeKey: string;
  payload?: Record<string, unknown>;
  runAfter?: string;
  maxAttempts?: number;
}

export function enqueueJob(db: DB, input: EnqueueInput): { enqueued: boolean; id: string | null } {
  const id = newId('job');
  const at = nowIso();
  // Partial unique index jobs_active_dedupe makes this a no-op while an
  // identical job is pending or running.
  const result = db
    .prepare(
      `INSERT INTO jobs (id, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_after, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(
      id,
      input.kind,
      input.dedupeKey,
      JSON.stringify(input.payload ?? {}),
      input.maxAttempts ?? 5,
      input.runAfter ?? at,
      at,
      at,
    );
  return { enqueued: result.changes > 0, id: result.changes > 0 ? id : null };
}

export function claimJobs(
  db: DB,
  workerId: string,
  caps: Record<string, number>,
  leaseSeconds: number,
  limit = 10,
): JobRow[] {
  const at = nowIso();
  const leaseUntil = new Date(Date.now() + leaseSeconds * 1000).toISOString();
  const claim = db.transaction(() => {
    const claimed: JobRow[] = [];
    for (const [kind, cap] of Object.entries(caps)) {
      const running = (
        db.prepare("SELECT COUNT(*) AS c FROM jobs WHERE status = 'running' AND kind = ?").get(kind) as {
          c: number;
        }
      ).c;
      let slots = Math.min(cap - running, limit - claimed.length);
      if (slots <= 0) continue;
      const candidates = db
        .prepare(
          `SELECT * FROM jobs WHERE status = 'pending' AND kind = ? AND run_after <= ?
           ORDER BY run_after ASC LIMIT ?`,
        )
        .all(kind, at, slots) as JobRow[];
      for (const job of candidates) {
        if (slots <= 0) break;
        const updated = db
          .prepare(
            `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_by = ?, locked_at = ?,
             lease_until = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
          )
          .run(workerId, at, leaseUntil, at, job.id);
        if (updated.changes === 1) {
          claimed.push({
            ...job,
            status: 'running',
            attempts: job.attempts + 1,
            locked_by: workerId,
            locked_at: at,
            lease_until: leaseUntil,
          });
          slots -= 1;
        }
      }
    }
    return claimed;
  });
  return claim.immediate();
}

export function completeJob(db: DB, jobId: string): void {
  const at = nowIso();
  db.prepare(
    `UPDATE jobs SET status = 'succeeded', completed_at = ?, updated_at = ?, locked_by = NULL,
     lease_until = NULL WHERE id = ? AND status = 'running'`,
  ).run(at, at, jobId);
}

export function failJob(
  db: DB,
  job: JobRow,
  error: string,
  options: { retryable?: boolean; baseDelayMs?: number; maxDelayMs?: number; rng?: () => number } = {},
): { status: 'pending' | 'dead'; runAfter: string | null } {
  const at = nowIso();
  const retryable = options.retryable ?? true;
  if (!retryable || job.attempts >= job.max_attempts) {
    db.prepare(
      `UPDATE jobs SET status = 'dead', last_error = ?, updated_at = ?, completed_at = ?,
       locked_by = NULL, lease_until = NULL WHERE id = ?`,
    ).run(error.slice(0, 4000), at, at, job.id);
    return { status: 'dead', runAfter: null };
  }
  const delay = backoffDelayMs(
    job.attempts,
    options.baseDelayMs ?? 5_000,
    options.maxDelayMs ?? 10 * 60_000,
    options.rng,
  );
  const runAfter = new Date(Date.now() + delay).toISOString();
  db.prepare(
    `UPDATE jobs SET status = 'pending', last_error = ?, updated_at = ?, run_after = ?,
     locked_by = NULL, lease_until = NULL WHERE id = ?`,
  ).run(error.slice(0, 4000), at, runAfter, job.id);
  return { status: 'pending', runAfter };
}

export function heartbeatJob(db: DB, jobId: string, leaseSeconds: number): boolean {
  const at = nowIso();
  const leaseUntil = new Date(Date.now() + leaseSeconds * 1000).toISOString();
  return (
    db
      .prepare("UPDATE jobs SET lease_until = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .run(leaseUntil, at, jobId).changes === 1
  );
}

/** Recover jobs whose worker died. Called at boot and periodically. */
export function recoverExpiredJobs(db: DB): { requeued: number; dead: number } {
  const at = nowIso();
  const expired = db
    .prepare("SELECT * FROM jobs WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?")
    .all(at) as JobRow[];
  let requeued = 0;
  let dead = 0;
  const tx = db.transaction(() => {
    for (const job of expired) {
      if (job.attempts >= job.max_attempts) {
        db.prepare(
          `UPDATE jobs SET status = 'dead', last_error = ?, completed_at = ?, updated_at = ?,
           locked_by = NULL, lease_until = NULL WHERE id = ?`,
        ).run('Worker lease expired; attempts exhausted', at, at, job.id);
        dead += 1;
      } else {
        db.prepare(
          `UPDATE jobs SET status = 'pending', last_error = ?, run_after = ?, updated_at = ?,
           locked_by = NULL, lease_until = NULL WHERE id = ?`,
        ).run('Worker lease expired; job requeued', at, at, job.id);
        requeued += 1;
      }
    }
  });
  tx.immediate();
  return { requeued, dead };
}

export function pruneJobs(db: DB, olderThanDays = 7): number {
  const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
  return db
    .prepare(
      "DELETE FROM jobs WHERE status IN ('succeeded','dead','cancelled') AND completed_at IS NOT NULL AND completed_at < ?",
    )
    .run(cutoff).changes;
}

export function jobStats(db: DB): Record<string, { pending: number; running: number; dead: number }> {
  const rows = db
    .prepare(
      `SELECT kind,
        SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running,
        SUM(CASE WHEN status='dead' THEN 1 ELSE 0 END) AS dead
       FROM jobs GROUP BY kind`,
    )
    .all() as Array<{ kind: string; pending: number; running: number; dead: number }>;
  const out: Record<string, { pending: number; running: number; dead: number }> = {};
  for (const row of rows) out[row.kind] = { pending: row.pending, running: row.running, dead: row.dead };
  return out;
}
