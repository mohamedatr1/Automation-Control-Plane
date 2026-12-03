import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, updateConnectionBaseUrl, type TestHarness } from '../helpers/harness';
import { MockN8nServer } from '../helpers/mock-n8n';
import { runConnectionSync } from '../../src/server/services/sync';

let h: TestHarness;
let server: MockN8nServer;

beforeEach(() => {
  h = createHarness({
    SYNC_MAX_EXECUTION_PAGES: '1',
    SYNC_MAX_WORKFLOW_PAGES: '10',
    SYNC_PAGE_LIMIT: '1',
    SYNC_EXECUTION_LOOKBACK_DAYS: '30',
  });
});

afterEach(async () => {
  await server?.stop();
  h?.cleanup();
});

describe('execution pagination backfill', () => {
  it('does not advance past unfetched history when a page cap is reached', async () => {
    const now = Date.now();
    const workflows = [
      {
        id: 'wf-1',
        name: 'Backfill workflow',
        active: true,
        nodes: [{ id: 'n1', name: 'Trigger', type: 'n8n-nodes-base.webhook' }],
        connections: {},
        tags: [],
      },
    ];
    const executions = [0, 1, 2].map((index) => ({
      id: String(100 + index),
      workflowId: 'wf-1',
      status: 'success',
      startedAt: new Date(now - (index + 1) * 60_000).toISOString(),
      stoppedAt: new Date(now - (index + 1) * 60_000 + 1000).toISOString(),
      mode: 'trigger',
    }));
    server = new MockN8nServer({ workflows, executions, pageSize: 1 });
    await server.start();
    updateConnectionBaseUrl(h.ctx, h.connection.id, server.url);

    const actor = { type: 'system' as const, id: null, label: 'test', ipHash: null };
    const first = await runConnectionSync(h.ctx, h.connection.id, { trigger: 'manual', actor });
    expect(first.status).toBe('partial');
    expect(first.stats.executionsInserted).toBe(1);
    const stateAfterFirst = JSON.parse(
      (h.ctx.db.prepare('SELECT sync_state_json FROM connections WHERE id = ?').get(h.connection.id) as {
        sync_state_json: string;
      }).sync_state_json,
    ) as { lastExecutionStartedAt: string; executionResume: { cursor: string } | null };
    expect(stateAfterFirst.executionResume).not.toBeNull();

    const second = await runConnectionSync(h.ctx, h.connection.id, { trigger: 'manual', actor });
    expect(second.stats.backfillMode).toBe(1);
    expect(second.stats.executionsInserted).toBe(1);

    const third = await runConnectionSync(h.ctx, h.connection.id, { trigger: 'manual', actor });
    expect(third.stats.backfillMode).toBe(1);
    const stateAfterThird = JSON.parse(
      (h.ctx.db.prepare('SELECT sync_state_json FROM connections WHERE id = ?').get(h.connection.id) as {
        sync_state_json: string;
      }).sync_state_json,
    ) as { executionResume: { cursor: string } | null };
    expect(stateAfterThird.executionResume).toBeNull();

    const count = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number };
    expect(count.c).toBe(3);
    const duplicates = h.ctx.db
      .prepare('SELECT provider_execution_id, COUNT(*) AS c FROM executions GROUP BY provider_execution_id HAVING c > 1')
      .all();
    expect(duplicates).toHaveLength(0);
  });

  it('clears backfill on an explicit full sync and then schedules it again if capped', async () => {
    const now = Date.now();
    server = new MockN8nServer({
      workflows: [
        {
          id: 'wf-1',
          name: 'Explicit full',
          active: true,
          nodes: [{ id: 'n1', name: 'Trigger', type: 'n8n-nodes-base.webhook' }],
          connections: {},
          tags: [],
        },
      ],
      executions: [0, 1].map((index) => ({
        id: String(200 + index),
        workflowId: 'wf-1',
        status: 'success',
        startedAt: new Date(now - (index + 1) * 60_000).toISOString(),
        stoppedAt: new Date(now - (index + 1) * 60_000 + 1000).toISOString(),
        mode: 'trigger',
      })),
      pageSize: 1,
    });
    await server.start();
    updateConnectionBaseUrl(h.ctx, h.connection.id, server.url);
    const actor = { type: 'system' as const, id: null, label: 'test', ipHash: null };
    await runConnectionSync(h.ctx, h.connection.id, { trigger: 'manual', actor, full: true });
    const state = JSON.parse(
      (h.ctx.db.prepare('SELECT sync_state_json FROM connections WHERE id = ?').get(h.connection.id) as {
        sync_state_json: string;
      }).sync_state_json,
    ) as { executionResume: { cursor: string } | null };
    expect(state.executionResume).not.toBeNull();
    const count = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number };
    expect(count.c).toBe(1);
  });
});
