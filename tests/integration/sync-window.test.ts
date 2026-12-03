import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, updateConnectionBaseUrl, type TestHarness } from '../helpers/harness';
import { MockN8nServer } from '../helpers/mock-n8n';
import { runConnectionSync, recoverInterruptedSyncRuns } from '../../src/server/services/sync';

let h: TestHarness;
let server: MockN8nServer | undefined;

beforeEach(() => {
  h = createHarness({
    SYNC_MAX_EXECUTION_PAGES: '10',
    SYNC_MAX_WORKFLOW_PAGES: '10',
    SYNC_PAGE_LIMIT: '2',
    SYNC_EXECUTION_LOOKBACK_DAYS: '30',
  });
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  h?.cleanup();
});

const workflow = {
  id: 'wf-1',
  name: 'Window workflow',
  active: true,
  nodes: [{ id: 'n1', name: 'Trigger', type: 'n8n-nodes-base.webhook' }],
  connections: {},
  tags: [],
};

const execution = (id: string, daysAgo: number) => ({
  id,
  workflowId: 'wf-1',
  status: 'success',
  startedAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
  stoppedAt: new Date(Date.now() - daysAgo * 86_400_000 + 1000).toISOString(),
  mode: 'trigger',
});

describe('execution window without provider time filters', () => {
  it('does not stop on an older-id page when startedAt is out of order', async () => {
    server = new MockN8nServer({
      workflows: [workflow],
      executions: [execution('3', 40), execution('2', 2), execution('1', 1)],
      strictExecutionListQuery: true,
      executionOrder: 'id',
    });
    await server.start();
    updateConnectionBaseUrl(h.ctx, h.connection.id, server.url);

    const result = await runConnectionSync(h.ctx, h.connection.id, {
      trigger: 'manual',
      actor: { type: 'system', id: null, label: 'test', ipHash: null },
    });

    expect(result.status).toBe('success');
    expect(result.stats.executionsInserted).toBe(2);
    expect(result.stats.executionsFiltered).toBe(1);
    const rows = h.ctx.db
      .prepare('SELECT provider_execution_id FROM executions ORDER BY provider_execution_id')
      .all() as Array<{ provider_execution_id: string }>;
    expect(rows.map((r) => r.provider_execution_id)).toEqual(['1', '2']);
    const state = JSON.parse(
      (h.ctx.db.prepare('SELECT sync_state_json FROM connections WHERE id = ?').get(h.connection.id) as {
        sync_state_json: string;
      }).sync_state_json,
    ) as { lastExecutionStartedAt: string; executionResume: unknown };
    expect(state.executionResume).toBeNull();
    expect(new Date(state.lastExecutionStartedAt).getTime()).toBeGreaterThan(
      Date.now() - 2 * 86_400_000,
    );
  });

  it('an explicit full sync ignores and clears a saved resume cursor', async () => {
    server = new MockN8nServer({
      workflows: [workflow],
      executions: [execution('2', 2), execution('1', 1)],
      executionOrder: 'id',
    });
    await server.start();
    updateConnectionBaseUrl(h.ctx, h.connection.id, server.url);
    h.ctx.db
      .prepare('UPDATE connections SET sync_state_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          executionResume: {
            cursor: '1',
            lowerBound: new Date(Date.now() - 30 * 86_400_000).toISOString(),
            upperBound: null,
          },
          executionResumeAttempts: 2,
        }),
        h.connection.id,
      );

    const result = await runConnectionSync(h.ctx, h.connection.id, {
      trigger: 'manual',
      actor: { type: 'system', id: null, label: 'test', ipHash: null },
      full: true,
    });

    expect(result.status).toBe('success');
    expect(result.stats.executionsInserted).toBe(2);
    const state = JSON.parse(
      (h.ctx.db.prepare('SELECT sync_state_json FROM connections WHERE id = ?').get(h.connection.id) as {
        sync_state_json: string;
      }).sync_state_json,
    ) as { executionResume: unknown; executionResumeAttempts: number };
    expect(state.executionResume).toBeNull();
    expect(state.executionResumeAttempts).toBe(0);
  });

  it('closes a recent running sync immediately only at startup recovery', () => {
    const now = new Date().toISOString();
    h.ctx.db
      .prepare(
        `INSERT INTO sync_runs (id, connection_id, environment_id, trigger, status, started_at)
         VALUES ('sync_kill_test', ?, ?, 'manual', 'running', ?)`,
      )
      .run(h.connection.id, h.environment.id, now);
    expect(recoverInterruptedSyncRuns(h.ctx)).toBe(0);
    expect(recoverInterruptedSyncRuns(h.ctx, { all: true })).toBe(1);
    const row = h.ctx.db.prepare('SELECT status, error_code FROM sync_runs WHERE id = ?').get(
      'sync_kill_test',
    ) as { status: string; error_code: string };
    expect(row).toEqual({ status: 'failed', error_code: 'INTERRUPTED' });
  });

  it('closes the sync run when adapter setup fails before the sync loop', async () => {
    h.ctx.db.prepare('UPDATE connections SET secret_key_id = ? WHERE id = ?').run('missing-key', h.connection.id);
    await expect(
      runConnectionSync(h.ctx, h.connection.id, {
        trigger: 'manual',
        actor: { type: 'system', id: null, label: 'test', ipHash: null },
      }),
    ).rejects.toBeTruthy();
    const row = h.ctx.db
      .prepare('SELECT status, error_code FROM sync_runs ORDER BY started_at DESC LIMIT 1')
      .get() as { status: string; error_code: string };
    expect(row.status).toBe('failed');
    expect(row.error_code).toBeTruthy();
  });

  it('does not persist a cursor loop', async () => {
    server = new MockN8nServer({
      workflows: [workflow],
      executions: [execution('3', 3), execution('2', 2), execution('1', 1)],
      strictExecutionListQuery: true,
      stuckCursor: true,
    });
    await server.start();
    updateConnectionBaseUrl(h.ctx, h.connection.id, server.url);

    const result = await runConnectionSync(h.ctx, h.connection.id, {
      trigger: 'manual',
      actor: { type: 'system', id: null, label: 'test', ipHash: null },
    });

    expect(result.status).toBe('partial');
    const state = JSON.parse(
      (h.ctx.db.prepare('SELECT sync_state_json FROM connections WHERE id = ?').get(h.connection.id) as {
        sync_state_json: string;
      }).sync_state_json,
    ) as { executionResume: unknown };
    expect(state.executionResume).toBeNull();
  });
});
