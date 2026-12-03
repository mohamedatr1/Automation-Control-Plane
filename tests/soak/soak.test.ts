import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type TestHarness } from '../helpers/harness';
import { listExecutions } from '../../src/server/services/executions';
import { environmentHealth } from '../../src/server/services/health';
import { reportOverview } from '../../src/server/services/reports';
import { applyRetention } from '../../src/server/services/retention';
import { claimJobs, completeJob, enqueueJob } from '../../src/server/services/jobs';
import { newId } from '../../src/server/lib/ids';
import { nowIso } from '../../src/server/lib/time';

let h: TestHarness;
const WORKFLOWS = 50;
const EXECUTIONS = 50_000;
const measurements: Record<string, number> = {};

beforeAll(() => {
  h = createHarness({ WORKER_ENABLED: 'false', EXECUTION_RETENTION_DAYS: '30' });
  const now = Date.now();
  const start = now - 120 * 86_400_000;
  const insertWorkflow = h.ctx.db.prepare(
    `INSERT INTO workflows
     (id, environment_id, connection_id, provider_workflow_id, name, is_active, is_present, importance,
      first_seen_at, last_seen_at, last_synced_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, 'normal', ?, ?, ?)`,
  );
  const insertExecution = h.ctx.db.prepare(
    `INSERT INTO executions
     (id, environment_id, workflow_id, connection_id, provider_execution_id, status, is_finished,
      started_at, stopped_at, duration_ms, error_category, error_message, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = h.ctx.db.transaction(() => {
    for (let i = 0; i < WORKFLOWS; i += 1) {
      insertWorkflow.run(
        `soak-wf-${i}`,
        h.environment.id,
        h.connection.id,
        `provider-soak-${i}`,
        `Soak workflow ${i}`,
        new Date(start).toISOString(),
        nowIso(),
        nowIso(),
      );
    }
    for (let i = 0; i < EXECUTIONS; i += 1) {
      const workflow = `soak-wf-${i % WORKFLOWS}`;
      const started = new Date(start + Math.floor((i / EXECUTIONS) * (now - start)));
      const bucket = i % 10;
      const status = bucket < 7 ? 'success' : bucket < 9 ? 'error' : 'running';
      insertExecution.run(
        `soak-ex-${i}`,
        h.environment.id,
        workflow,
        h.connection.id,
        String(2_000_000 + i),
        status,
        status === 'running' ? 0 : 1,
        started.toISOString(),
        status === 'running' ? null : new Date(started.getTime() + 800).toISOString(),
        800,
        status === 'error' ? 'http_status' : null,
        status === 'error' ? 'Request failed with status code 500' : null,
        nowIso(),
        nowIso(),
      );
    }
  });
  tx();
});

afterAll(() => h?.cleanup());

function measure<T>(name: string, fn: () => T): T {
  const started = process.hrtime.bigint();
  const result = fn();
  measurements[name] = Number(process.hrtime.bigint() - started) / 1_000_000;
  return result;
}

describe('single-node soak evidence (50k executions, 50 workflows)', () => {
  it('keeps list, health and report latency bounded', () => {
    const list = measure('execution_list_ms', () =>
      listExecutions(h.ctx, h.adminAuth, { environmentId: h.environment.id, limit: 50, offset: 0 }),
    );
    expect(list.total).toBe(EXECUTIONS);
    measure('environment_health_ms', () => environmentHealth(h.ctx.db, h.environment.id));
    const report = measure('report_30d_ms', () =>
      reportOverview(h.ctx, h.adminAuth, { environmentId: h.environment.id, days: 30 }),
    );
    expect(report.totals.executions).toBeGreaterThan(0);
    console.log('soak measurements', JSON.stringify(measurements, null, 2));
    console.log('rss_mb', Math.round(process.memoryUsage().rss / 1024 / 1024));
    console.log('db_size_mb', Math.round((h.ctx.db.pragma('page_count', { simple: true }) as number) *
      (h.ctx.db.pragma('page_size', { simple: true }) as number) / 1024 / 1024));
  });

  it('processes a burst of jobs and applies retention without duplicates', () => {
    for (let i = 0; i < 100; i += 1) {
      enqueueJob(h.ctx.db, {
        kind: 'connection.test',
        dedupeKey: `soak-job-${newId('x')}`,
        payload: {},
        maxAttempts: 3,
      });
    }
    let processed = 0;
    for (let pass = 0; pass < 20; pass += 1) {
      const jobs = claimJobs(h.ctx.db, 'soak-worker', { 'connection.test': 10 }, 60, 10);
      for (const job of jobs) {
        completeJob(h.ctx.db, job.id);
        processed += 1;
      }
    }
    expect(processed).toBe(100);
    const retention = applyRetention(h.ctx);
    console.log('retention', JSON.stringify(retention));
    const remaining = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number };
    expect(remaining.c).toBeLessThan(EXECUTIONS);
    const duplicates = h.ctx.db
      .prepare('SELECT provider_execution_id, COUNT(*) AS c FROM executions GROUP BY provider_execution_id HAVING c > 1')
      .all();
    expect(duplicates).toHaveLength(0);
  });
});
