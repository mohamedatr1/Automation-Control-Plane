import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type TestHarness } from '../helpers/harness';
import {
  claimJobs,
  enqueueJob,
  failJob,
  pruneJobs,
  recoverExpiredJobs,
} from '../../src/server/services/jobs';

let h: TestHarness;
beforeEach(() => {
  h = createHarness();
});
afterEach(() => h.cleanup());

describe('durable job queue', () => {
  it('deduplicates pending/running jobs by key', () => {
    const first = enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'same-key' });
    const second = enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'same-key' });
    expect(first.enqueued).toBe(true);
    expect(second.enqueued).toBe(false);
    const count = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM jobs').get() as { c: number };
    expect(count.c).toBe(1);
  });

  it('allows a new job with the same key after the previous job completes', () => {
    enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'periodic' });
    const [job] = claimJobs(h.ctx.db, 'worker', { test: 1 }, 60, 1);
    expect(job).toBeDefined();
    h.ctx.db
      .prepare("UPDATE jobs SET status = 'succeeded', completed_at = ? WHERE id = ?")
      .run(new Date().toISOString(), job!.id);
    const again = enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'periodic' });
    expect(again.enqueued).toBe(true);
  });

  it('claims with a lease and recovers an expired lease', () => {
    enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'lease' });
    const [job] = claimJobs(h.ctx.db, 'worker-a', { test: 1 }, 1, 1);
    expect(job?.status).toBe('running');
    expect(job?.attempts).toBe(1);
    h.ctx.db
      .prepare('UPDATE jobs SET lease_until = ? WHERE id = ?')
      .run('2000-01-01T00:00:00.000Z', job!.id);
    const recovery = recoverExpiredJobs(h.ctx.db);
    expect(recovery.requeued).toBe(1);
    const requeued = h.ctx.db.prepare('SELECT status, last_error FROM jobs WHERE id = ?').get(job!.id) as {
      status: string;
      last_error: string;
    };
    expect(requeued.status).toBe('pending');
    expect(requeued.last_error).toMatch(/lease expired/i);
  });

  it('retries with backoff and dead-letters after the attempt limit', () => {
    enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'retry', maxAttempts: 2 });
    const [first] = claimJobs(h.ctx.db, 'worker', { test: 1 }, 60, 1);
    const outcome = failJob(h.ctx.db, first!, 'temporary failure', { baseDelayMs: 1, maxDelayMs: 2 });
    expect(outcome.status).toBe('pending');
    h.ctx.db.prepare("UPDATE jobs SET run_after = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(first!.id);
    const [second] = claimJobs(h.ctx.db, 'worker', { test: 1 }, 60, 1);
    const dead = failJob(h.ctx.db, second!, 'still failing', {});
    expect(dead.status).toBe('dead');
    const row = h.ctx.db.prepare('SELECT status, attempts, last_error FROM jobs WHERE id = ?').get(first!.id) as {
      status: string;
      attempts: number;
      last_error: string;
    };
    expect(row.status).toBe('dead');
    expect(row.attempts).toBe(2);
    expect(row.last_error).toContain('still failing');
  });

  it('dead-letters a non-retryable failure immediately', () => {
    enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'fatal', maxAttempts: 5 });
    const [job] = claimJobs(h.ctx.db, 'worker', { test: 1 }, 60, 1);
    const outcome = failJob(h.ctx.db, job!, 'auth failed', { retryable: false });
    expect(outcome.status).toBe('dead');
  });

  it('prunes completed jobs after the retention window', () => {
    enqueueJob(h.ctx.db, { kind: 'test', dedupeKey: 'prune' });
    h.ctx.db
      .prepare("UPDATE jobs SET status = 'succeeded', completed_at = '2000-01-01T00:00:00.000Z'")
      .run();
    expect(pruneJobs(h.ctx.db, 7)).toBe(1);
  });

  it('does not exceed per-kind concurrency caps', () => {
    for (let i = 0; i < 5; i += 1) {
      enqueueJob(h.ctx.db, { kind: 'sync', dedupeKey: `sync-${i}` });
    }
    const first = claimJobs(h.ctx.db, 'worker-a', { sync: 2 }, 60, 5);
    const second = claimJobs(h.ctx.db, 'worker-b', { sync: 2 }, 60, 5);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(0);
    // A third claim can proceed only after the first leases expire.
    expect(claimJobs(h.ctx.db, 'worker-c', { sync: 2 }, 60, 5)).toHaveLength(0);
  });
});
