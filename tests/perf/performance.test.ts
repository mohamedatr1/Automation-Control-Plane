import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type TestHarness } from '../helpers/harness';
import { listExecutions } from '../../src/server/services/executions';
import { environmentHealth, computeWorkflowHealthBatch } from '../../src/server/services/health';
import { reportOverview } from '../../src/server/services/reports';
import { newId } from '../../src/server/lib/ids';
import { nowIso } from '../../src/server/lib/time';

let h: TestHarness;
const WORKFLOWS = 200;
const EXECUTIONS = 20_000;

beforeAll(() => {
  h = createHarness();
  const now = Date.now();
  const start = now - 30 * 86_400_000;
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
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const lambda = h.ctx.db.transaction(() => {
    for (let i = 0; i < WORKFLOWS; i += 1) {
      insertWorkflow.run(
        `perf-wf-${i}`,
        h.environment.id,
        h.connection.id,
        `provider-wf-${i}`,
        `Performance workflow ${i}`,
        new Date(start).toISOString(),
        nowIso(),
        nowIso(),
      );
    }
    for (let i = 0; i < EXECUTIONS; i += 1) {
      const workflow = `perf-wf-${i % WORKFLOWS}`;
      const started = new Date(start + Math.floor((i / EXECUTIONS) * (now - start)));
      const failed = i % 20 === 0;
      insertExecution.run(
        `perf-ex-${i}`,
        h.environment.id,
        workflow,
        h.connection.id,
        String(1_000_000 + i),
        failed ? 'error' : 'success',
        started.toISOString(),
        new Date(started.getTime() + 1200).toISOString(),
        1200,
        failed ? 'http_status' : null,
        failed ? 'Request failed with status code 500' : null,
        nowIso(),
        nowIso(),
      );
    }
  });
  lambda();
});

afterAll(() => h?.cleanup());

function time<T>(label: string, fn: () => T): { result: T; ms: number } {
  const start = process.hrtime.bigint();
  const result = fn();
  const ms = Number(process.hrtime.bigint() - start) / 1_000_000;
  console.log(`${label}: ${ms.toFixed(1)}ms`);
  return { result, ms };
}

describe('performance under realistic volume', () => {
  it(`lists executions from ${EXECUTIONS} rows within a bounded time`, () => {
    const { result, ms } = time('execution list (50 of 20k)', () =>
      listExecutions(h.ctx, h.adminAuth, { environmentId: h.environment.id, limit: 50, offset: 0 }),
    );
    expect(result.total).toBe(EXECUTIONS);
    expect(ms).toBeLessThan(1500);
  });

  it('answers environment health across 200 workflows', () => {
    const { result, ms } = time('environment health (200 workflows)', () =>
      environmentHealth(h.ctx.db, h.environment.id),
    );
    expect(result.activeWorkflows).toBe(WORKFLOWS);
    expect(ms).toBeLessThan(3000);
  });

  it('computes health for a page of workflows', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `perf-wf-${i}`);
    const { result, ms } = time('workflow health batch (100)', () =>
      computeWorkflowHealthBatch(
        h.ctx.db,
        ids.map((id) => ({ id, is_active: 1, expected_runs_per_day: 1 })),
      ),
    );
    expect(result.size).toBe(100);
    expect(ms).toBeLessThan(2500);
  });

  it('builds a 30-day report without a full table scan penalty', () => {
    const { result, ms } = time('report overview (30d)', () =>
      reportOverview(h.ctx, h.adminAuth, { environmentId: h.environment.id, days: 30 }),
    );
    expect(result.totals.executions).toBeGreaterThan(0);
    expect(ms).toBeLessThan(5000);
  });

  it('keeps filtered execution queries indexed', () => {
    const { result, ms } = time('filtered error query', () =>
      listExecutions(h.ctx, h.adminAuth, {
        environmentId: h.environment.id,
        status: 'error',
        limit: 50,
        offset: 0,
      }),
    );
    expect(result.total).toBe(EXECUTIONS / 20);
    expect(ms).toBeLessThan(2000);
  });
});
