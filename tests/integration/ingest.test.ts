import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderExecution, ProviderWorkflow } from '../../src/server/providers/types';
import { createHarness, type TestHarness } from '../helpers/harness';
import {
  applyExecutionErrorDetail,
  ingestExecutionPage,
  ingestWorkflowPage,
  markMissingWorkflows,
} from '../../src/server/services/ingest';
import { nowIso } from '../../src/server/lib/time';

let h: TestHarness;

beforeEach(() => {
  h = createHarness();
});
afterEach(() => {
  h.cleanup();
});

function workflow(overrides: Partial<ProviderWorkflow> = {}): ProviderWorkflow {
  return {
    id: 'wf-1',
    name: 'Order Sync',
    active: true,
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    versionId: 'v1',
    nodes: [
      { id: 'n1', name: 'Webhook', type: 'n8n-nodes-base.webhook', disabled: false },
      { id: 'n2', name: 'Create order', type: 'n8n-nodes-base.httpRequest', disabled: false },
    ],
    connections: { Webhook: { main: [[{ node: 'Create order', type: 'main', index: 0 }]] } },
    tags: ['orders'],
    ...overrides,
  };
}

function failedExecution(overrides: Partial<ProviderExecution> = {}): ProviderExecution {
  return {
    id: '9001',
    workflowId: 'wf-1',
    status: 'error',
    rawStatus: 'error',
    finished: true,
    mode: 'trigger',
    startedAt: '2026-02-01T10:00:00.000Z',
    stoppedAt: '2026-02-01T10:00:05.000Z',
    waitTill: null,
    retryOf: null,
    retrySuccessId: null,
    error: {
      message: '401 Unauthorized: credential expired',
      nodeName: 'Create order',
      nodeType: 'n8n-nodes-base.httpRequest',
      description: null,
      httpCode: 401,
    },
    data: null,
    ...overrides,
  };
}

describe('workflow ingestion', () => {
  it('is idempotent and preserves a single registry identity', () => {
    const first = ingestWorkflowPage(h.ctx, h.connection, [workflow()], '2026-02-01T00:00:00.000Z');
    expect(first.stats.created).toBe(1);
    expect(first.stats.versioned).toBe(1);

    const second = ingestWorkflowPage(h.ctx, h.connection, [workflow()], '2026-02-01T00:01:00.000Z');
    expect(second.stats.created).toBe(0);
    expect(second.stats.unchanged).toBe(1);
    expect(second.stats.versioned).toBe(0);

    const count = h.ctx.db
      .prepare('SELECT COUNT(*) AS c FROM workflows WHERE connection_id = ?')
      .get(h.connection.id) as { c: number };
    const versions = h.ctx.db
      .prepare('SELECT COUNT(*) AS c FROM workflow_versions')
      .get() as { c: number };
    expect(count.c).toBe(1);
    expect(versions.c).toBe(1);
  });

  it('records a new observed version when configuration changes', () => {
    ingestWorkflowPage(h.ctx, h.connection, [workflow()], '2026-02-01T00:00:00.000Z');
    const updated = workflow({
      updatedAt: '2026-02-02T00:00:00.000Z',
      nodes: [
        typeNamed('Webhook', 'n8n-nodes-base.webhook'),
        typeNamed('Create order', 'n8n-nodes-base.httpRequest'),
        typeNamed('Notify Slack', 'n8n-nodes-base.slack'),
      ],
    });
    const result = ingestWorkflowPage(h.ctx, h.connection, [updated], '2026-02-02T00:01:00.000Z');
    expect(result.stats.updated).toBe(1);
    expect(result.stats.versioned).toBe(1);

    const versions = h.ctx.db
      .prepare('SELECT change_kind, summary_json FROM workflow_versions ORDER BY captured_at')
      .all() as Array<{ change_kind: string; summary_json: string }>;
    expect(versions).toHaveLength(2);
    expect(versions[1]!.change_kind).toBe('configuration');
    expect(versions[1]!.summary_json).toContain('Notify Slack');
  });

  it('does not regress a workflow when an older provider snapshot arrives', () => {
    ingestWorkflowPage(
      h.ctx,
      h.connection,
      [workflow({ name: 'Current name', updatedAt: '2026-03-01T00:00:00.000Z' })],
      '2026-03-01T00:00:01.000Z',
    );
    const result = ingestWorkflowPage(
      h.ctx,
      h.connection,
      [workflow({ name: 'Stale name', updatedAt: '2026-02-01T00:00:00.000Z' })],
      '2026-03-01T00:01:00.000Z',
    );
    expect(result.stats.outOfOrderIgnored).toBe(1);
    const row = h.ctx.db.prepare('SELECT name FROM workflows').get() as { name: string };
    expect(row.name).toBe('Current name');
  });

  it('marks workflows missing only when a full listing says so', () => {
    const a = ingestWorkflowPage(h.ctx, h.connection, [workflow({ id: 'a' })]).ids;
    ingestWorkflowPage(h.ctx, h.connection, [workflow({ id: 'b' })]);
    const missing = markMissingWorkflows(h.ctx.db, h.connection.id, a);
    expect(missing).toBe(1);
    const rows = h.ctx.db
      .prepare('SELECT provider_workflow_id, is_present FROM workflows ORDER BY provider_workflow_id')
      .all() as Array<{ provider_workflow_id: string; is_present: number }>;
    expect(rows).toEqual([
      { provider_workflow_id: 'a', is_present: 1 },
      { provider_workflow_id: 'b', is_present: 0 },
    ]);
  });
});

describe('execution ingestion', () => {
  beforeEach(() => {
    ingestWorkflowPage(h.ctx, h.connection, [workflow()], '2026-02-01T00:00:00.000Z');
  });

  it('deduplicates identical executions and state events', () => {
    ingestExecutionPage(h.ctx, h.connection, [failedExecution()], '2026-02-01T00:02:00.000Z');
    ingestExecutionPage(h.ctx, h.connection, [failedExecution()], '2026-02-01T00:03:00.000Z');
    const executions = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number };
    const events = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM execution_events').get() as { c: number };
    expect(executions.c).toBe(1);
    expect(events.c).toBe(1);
    const row = h.ctx.db
      .prepare('SELECT status, error_category, duration_ms FROM executions')
      .get() as { status: string; error_category: string; duration_ms: number };
    expect(row.status).toBe('error');
    expect(row.error_category).toBe('credential_auth');
    expect(row.duration_ms).toBe(5000);
  });

  it('does not regress a terminal state to running and records the stale observation', () => {
    ingestExecutionPage(h.ctx, h.connection, [failedExecution()], '2026-02-01T00:02:00.000Z');
    const stats = ingestExecutionPage(
      h.ctx,
      h.connection,
      [failedExecution({ status: 'running', rawStatus: 'running', stoppedAt: null })],
      '2026-02-01T00:04:00.000Z',
    );
    expect(stats.outOfOrderIgnored).toBe(1);
    const row = h.ctx.db.prepare('SELECT status FROM executions').get() as { status: string };
    expect(row.status).toBe('error');
    const event = h.ctx.db
      .prepare("SELECT kind FROM execution_events WHERE kind = 'ignored_stale_state'")
      .get() as { kind: string } | undefined;
    expect(event?.kind).toBe('ignored_stale_state');
  });

  it('retains the first terminal state and records a conflict when the provider disagrees', () => {
    ingestExecutionPage(h.ctx, h.connection, [failedExecution()], '2026-02-01T00:02:00.000Z');
    const stats = ingestExecutionPage(
      h.ctx,
      h.connection,
      [failedExecution({ status: 'success', rawStatus: 'success' })],
      '2026-02-01T00:04:00.000Z',
    );
    expect(stats.terminalConflicts).toBe(1);
    const row = h.ctx.db.prepare('SELECT status FROM executions').get() as { status: string };
    expect(row.status).toBe('error');
    const conflict = h.ctx.db
      .prepare("SELECT COUNT(*) AS c FROM execution_events WHERE kind = 'terminal_state_conflict'")
      .get() as { c: number };
    expect(conflict.c).toBe(1);
  });

  it('records running-to-terminal transitions', () => {
    const running = failedExecution({
      id: '9100',
      status: 'running',
      rawStatus: 'running',
      finished: false,
      stoppedAt: null,
      error: null,
    });
    ingestExecutionPage(h.ctx, h.connection, [running], '2026-02-01T00:02:00.000Z');
    const stats = ingestExecutionPage(
      h.ctx,
      h.connection,
      [failedExecution({ id: '9100', status: 'success', rawStatus: 'success', error: null })],
      '2026-02-01T00:05:00.000Z',
    );
    expect(stats.updated).toBe(1);
    const transitions = h.ctx.db
      .prepare("SELECT from_status, to_status FROM execution_events WHERE kind = 'status_transition'")
      .all();
    expect(transitions).toEqual([{ from_status: 'running', to_status: 'success' }]);
  });

  it('skips executions whose workflow is not in the registry', () => {
    const stats = ingestExecutionPage(
      h.ctx,
      h.connection,
      [failedExecution({ id: '9999', workflowId: 'unknown-workflow' })],
    );
    expect(stats.unknownWorkflow).toBe(1);
    const count = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number };
    expect(count.c).toBe(0);
  });

  it('enriches missing error detail exactly once and records the attempt', () => {
    ingestExecutionPage(
      h.ctx,
      h.connection,
      [failedExecution({ error: null })],
      '2026-02-01T00:02:00.000Z',
    );
    const row = h.ctx.db
      .prepare('SELECT id, error_category, error_detail_fetched_at FROM executions')
      .get() as { id: string; error_category: string | null; error_detail_fetched_at: string | null };
    expect(row.error_category).toBe('unknown');
    expect(row.error_detail_fetched_at).toBeNull();
    applyExecutionErrorDetail(
      h.ctx,
      row.id,
      failedExecution({ data: null }),
      '2026-02-01T00:03:00.000Z',
    );
    const updated = h.ctx.db
      .prepare('SELECT error_category, error_detail_fetched_at FROM executions WHERE id = ?')
      .get(row.id) as { error_category: string; error_detail_fetched_at: string };
    expect(updated.error_category).toBe('credential_auth');
    expect(updated.error_detail_fetched_at).toBe('2026-02-01T00:03:00.000Z');
  });
});

function typeNamed(name: string, type: string) {
  return { id: name, name, type, disabled: false };
}
