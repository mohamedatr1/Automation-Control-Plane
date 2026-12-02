import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MockN8nServer, type MockExecution, type MockWorkflow } from '../helpers/mock-n8n';
import { createHarness, addUser, updateConnectionBaseUrl, type TestHarness } from '../helpers/harness';
import { runConnectionSync } from '../../src/server/services/sync';
import {
  createAction,
  decideAction,
  executeAction,
  reconcileAcceptedActions,
} from '../../src/server/services/actions';

let h: TestHarness;
let server: MockN8nServer;

const workflow: MockWorkflow = {
  id: 'wf-1',
  name: 'Order Sync',
  active: true,
  versionId: 'v1',
  activeVersionId: 'v1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  tags: [],
  nodes: [{ id: 'n1', name: 'Webhook', type: 'n8n-nodes-base.webhook' }],
  connections: {},
};

const failedExecution: MockExecution = {
  id: '9001',
  workflowId: 'wf-1',
  status: 'error',
  startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  stoppedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  mode: 'trigger',
  data: { resultData: { error: { message: '500 from ERP', httpCode: 500 } } },
};

async function seedSynced(): Promise<{ executionId: string; workflowId: string }> {
  server = new MockN8nServer({
    workflows: [workflow],
    executions: [failedExecution],
    pageSize: 10,
  });
  await server.start();
  updateConnectionBaseUrl(h.ctx, h.connection.id, server.url);
  await runConnectionSync(h.ctx, h.connection.id, {
    trigger: 'manual',
    actor: { type: 'system', id: null, label: 'test', ipHash: null },
  });
  const execution = h.ctx.db.prepare('SELECT id, workflow_id FROM executions').get() as {
    id: string;
    workflow_id: string;
  };
  return { executionId: execution.id, workflowId: execution.workflow_id };
}

beforeEach(() => {
  h = createHarness({ PROVIDER_TIMEOUT_MS: '1000' });
});

afterEach(async () => {
  await server?.stop();
  h?.cleanup();
  server = undefined as unknown as MockN8nServer;
});

describe('safe operational actions', () => {
  it('retries an eligible execution without approval, records accepted honestly, then completes on observation', async () => {
    const { executionId } = await seedSynced();
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    const request = createAction(h.ctx, actor, h.adminAuth, {
      type: 'retry_execution',
      environmentId: h.environment.id,
      executionId,
      justification: 'Retry after provider recovery',
    });
    expect(request.created).toBe(true);
    expect(request.action.status).toBe('approved');
    expect(request.action.requiresApproval).toBe(false);

    await executeAction(h.ctx, request.action.id);
    const accepted = h.ctx.db
      .prepare('SELECT status, provider_new_execution_id, attempts FROM action_requests WHERE id = ?')
      .get(request.action.id) as {
      status: string;
      provider_new_execution_id: string;
      attempts: number;
    };
    expect(accepted.status).toBe('accepted');
    expect(accepted.provider_new_execution_id).toBe('9002');
    expect(accepted.attempts).toBe(1);

    // The provider returns a new running execution. Ingest it as a success
    // later, then reconcile the action's outcome from real evidence.
    server.executions.push({
      id: '9002',
      workflowId: 'wf-1',
      status: 'success',
      startedAt: new Date(Date.now() - 30_000).toISOString(),
      stoppedAt: new Date(Date.now() - 28_000).toISOString(),
      mode: 'retry',
      retryOf: '9001',
    });
    await runConnectionSync(h.ctx, h.connection.id, {
      trigger: 'manual',
      actor: { type: 'system', id: null, label: 'test', ipHash: null },
    });
    reconcileAcceptedActions(h.ctx, h.connection.id);
    const completed = h.ctx.db
      .prepare('SELECT status, completed_at FROM action_requests WHERE id = ?')
      .get(request.action.id) as { status: string; completed_at: string | null };
    expect(completed.status).toBe('completed');
    expect(completed.completed_at).not.toBeNull();
  });

  it('blocks duplicate retry requests for the same execution', async () => {
    const { executionId } = await seedSynced();
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    createAction(h.ctx, actor, h.adminAuth, {
      type: 'retry_execution',
      environmentId: h.environment.id,
      executionId,
      justification: 'first',
    });
    expect(() =>
      createAction(h.ctx, actor, h.adminAuth, {
        type: 'retry_execution',
        environmentId: h.environment.id,
        executionId,
        justification: 'second',
      }),
    ).toThrow(/already has an active or completed retry/i);
  });

  it('returns the existing action for a repeated idempotency key', async () => {
    const { executionId } = await seedSynced();
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    const first = createAction(h.ctx, actor, h.adminAuth, {
      type: 'retry_execution',
      environmentId: h.environment.id,
      executionId,
      idempotencyKey: 'idem-key-12345678',
      justification: 'first',
    });
    const second = createAction(h.ctx, actor, h.adminAuth, {
      type: 'retry_execution',
      environmentId: h.environment.id,
      executionId,
      idempotencyKey: 'idem-key-12345678',
      justification: 'first',
    });
    expect(second.created).toBe(false);
    expect(second.action.id).toBe(first.action.id);
  });

  it('enforces separation of duties on replay and allows a different approver', async () => {
    const { executionId } = await seedSynced();
    const approver = addUser(h.ctx, 'approver');
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    const request = createAction(h.ctx, actor, h.adminAuth, {
      type: 'replay_execution',
      environmentId: h.environment.id,
      executionId,
      justification: 'Replay with latest workflow',
    });
    expect(request.action.status).toBe('awaiting_approval');
    expect(() =>
      decideAction(h.ctx, actor, h.adminAuth, request.action.id, 'approve', 'self approve'),
    ).toThrow(/separation of duties/i);

    const approverActor = {
      type: 'user' as const,
      id: approver.user.id,
      label: approver.user.name,
      ipHash: null,
    };
    const decided = decideAction(
      h.ctx,
      approverActor,
      approver.auth,
      request.action.id,
      'approve',
      'Change approved',
    );
    expect(decided.status).toBe('approved');
    await executeAction(h.ctx, request.action.id);
    const row = h.ctx.db
      .prepare('SELECT status, decided_by FROM action_requests WHERE id = ?')
      .get(request.action.id) as { status: string; decided_by: string };
    expect(row.status).toBe('accepted');
    expect(row.decided_by).toBe(approver.user.id);
    const retryRequest = server.requests.find((r) => r.url.includes('/retry'));
    expect(retryRequest).toBeDefined();
  });

  it('rejects a viewer at the service boundary', async () => {
    const { executionId } = await seedSynced();
    const viewer = addUser(h.ctx, 'viewer');
    const actor = { type: 'user' as const, id: viewer.user.id, label: viewer.user.name, ipHash: null };
    expect(() =>
      createAction(h.ctx, actor, viewer.auth, {
        type: 'retry_execution',
        environmentId: h.environment.id,
        executionId,
      }),
    ).toThrow(/operator/);
  });

  it('marks an ambiguous provider timeout as unknown, never success', async () => {
    const { executionId } = await seedSynced();
    server.options = { ...server.options, retryBehavior: 'timeout' };
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    const request = createAction(h.ctx, actor, h.adminAuth, {
      type: 'retry_execution',
      environmentId: h.environment.id,
      executionId,
      justification: 'timeout test',
    });
    await executeAction(h.ctx, request.action.id);
    const row = h.ctx.db
      .prepare('SELECT status, last_error FROM action_requests WHERE id = ?')
      .get(request.action.id) as { status: string; last_error: string };
    expect(row.status).toBe('unknown');
    expect(row.last_error).toMatch(/ambiguous|timeout/i);
  });

  it('confirms activation with a provider read-back before completion', async () => {
    const { workflowId } = await seedSynced();
    h.ctx.db.prepare('UPDATE workflows SET is_active = 0 WHERE id = ?').run(workflowId);
    const approver = addUser(h.ctx, 'approver');
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    const request = createAction(h.ctx, actor, h.adminAuth, {
      type: 'activate_workflow',
      environmentId: h.environment.id,
      workflowId,
      justification: 'Business request',
    });
    const approverActor = {
      type: 'user' as const,
      id: approver.user.id,
      label: approver.user.name,
      ipHash: null,
    };
    decideAction(h.ctx, approverActor, approver.auth, request.action.id, 'approve', 'ok');
    await executeAction(h.ctx, request.action.id);
    const row = h.ctx.db
      .prepare('SELECT status FROM action_requests WHERE id = ?')
      .get(request.action.id) as { status: string };
    expect(row.status).toBe('completed');
    const wf = h.ctx.db.prepare('SELECT is_active FROM workflows WHERE id = ?').get(workflowId) as {
      is_active: number;
    };
    expect(wf.is_active).toBe(1);
    expect(server.activationCalls).toContain('publish');
  });

  it('does not allow a deactivation request when the workflow is already inactive', async () => {
    const { workflowId } = await seedSynced();
    h.ctx.db.prepare('UPDATE workflows SET is_active = 0 WHERE id = ?').run(workflowId);
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    expect(() =>
      createAction(h.ctx, actor, h.adminAuth, {
        type: 'deactivate_workflow',
        environmentId: h.environment.id,
        workflowId,
        justification: 'already inactive',
      }),
    ).toThrow(/already inactive/i);
  });
});
