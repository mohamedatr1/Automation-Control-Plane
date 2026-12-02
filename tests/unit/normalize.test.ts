import { describe, expect, it } from 'vitest';
import {
  buildWorkflowSnapshot,
  diffSnapshots,
  extractExecutionError,
  normalizeExecutionStatus,
  parseExecution,
  parseWorkflow,
} from '../../src/server/providers/normalize';

describe('n8n workflow parsing', () => {
  it('uses activeVersionId when the legacy active field is absent', () => {
    const wf = parseWorkflow({
      id: 12,
      name: 'Order sync',
      activeVersionId: 'v1',
      updatedAt: '2026-01-01T00:00:00.000Z',
      nodes: [{ name: 'Webhook', type: 'n8n-nodes-base.webhook' }],
      tags: [{ name: 'orders' }, 'production'],
    });
    expect(wf.id).toBe('12');
    expect(wf.active).toBe(true);
    expect(wf.tags).toEqual(['orders', 'production']);
  });

  it('treats a null activeVersionId and false active as inactive', () => {
    const wf = parseWorkflow({
      id: 'wf',
      name: 'Inactive',
      active: false,
      activeVersionId: null,
      nodes: [],
    });
    expect(wf.active).toBe(false);
  });

  it('rejects malformed provider payloads instead of guessing', () => {
    expect(() => parseWorkflow({ id: 'x' })).toThrow(/unexpected shape/);
  });

  it('builds a diffable snapshot and detects changes', () => {
    const base = parseWorkflow({
      id: 'wf',
      name: 'Workflow',
      active: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
      nodes: [
        { id: '1', name: 'Webhook', type: 'n8n-nodes-base.webhook' },
        { id: '2', name: 'HTTP', type: 'n8n-nodes-base.httpRequest' },
      ],
      connections: { Webhook: { main: [[{ node: 'HTTP', type: 'main', index: 0 }]] } },
    });
    const snapshot = buildWorkflowSnapshot(base);
    expect(snapshot.triggerTypes).toEqual(['webhook']);
    expect(snapshot.nodeCount).toBe(2);
    expect(diffSnapshots(null, snapshot)).toEqual(['Workflow first observed']);

    const changed = buildWorkflowSnapshot(
      parseWorkflow({
        ...base,
        active: false,
        nodes: [
          { id: '1', name: 'Webhook', type: 'n8n-nodes-base.webhook' },
          { id: '2', name: 'HTTP', type: 'n8n-nodes-base.httpRequest', disabled: true },
          { id: '3', name: 'Slack', type: 'n8n-nodes-base.slack' },
        ],
      }),
    );
    const diff = diffSnapshots(snapshot, changed);
    expect(diff).toContain('Workflow deactivated');
    expect(diff.some((line) => line.includes('Slack'))).toBe(true);
    expect(diff.some((line) => line.includes('Node state changed'))).toBe(true);
  });
});

describe('n8n execution parsing', () => {
  it('normalises documented statuses', () => {
    expect(normalizeExecutionStatus('success')).toBe('success');
    expect(normalizeExecutionStatus('crashed')).toBe('crashed');
    expect(normalizeExecutionStatus('waiting')).toBe('waiting');
    expect(normalizeExecutionStatus('')).toBe('unknown');
  });

  it('does not claim success from a deprecated finished flag alone', () => {
    expect(normalizeExecutionStatus('', true)).toBe('success');
    expect(normalizeExecutionStatus('', false)).toBe('unknown');
  });

  it('extracts nested resultData errors defensively', () => {
    const error = extractExecutionError({
      resultData: {
        error: {
          message: '401 Unauthorized',
          node: { name: 'Create ERP order', type: 'n8n-nodes-base.httpRequest' },
          httpCode: 401,
        },
        lastNodeExecuted: 'Create ERP order',
      },
    });
    expect(error).toEqual({
      message: '401 Unauthorized',
      nodeName: 'Create ERP order',
      nodeType: 'n8n-nodes-base.httpRequest',
      description: null,
      httpCode: 401,
    });
  });

  it('extracts string errors and lastNodeExecuted', () => {
    const error = extractExecutionError({
      resultData: { error: 'boom', lastNodeExecuted: 'Code node' },
    });
    expect(error?.message).toBe('boom');
    expect(error?.nodeName).toBe('Code node');
  });

  it('returns null when no error is present', () => {
    expect(extractExecutionError({ resultData: {} })).toBeNull();
    expect(extractExecutionError(null)).toBeNull();
  });

  it('parses retries and missing timestamps without inventing values', () => {
    const execution = parseExecution({
      id: 55,
      workflowId: 7,
      status: 'new',
      startedAt: null,
      stoppedAt: null,
      retryOf: 54,
    });
    expect(execution.id).toBe('55');
    expect(execution.workflowId).toBe('7');
    expect(execution.startedAt).toBeNull();
    expect(execution.retryOf).toBe('54');
    expect(execution.finished).toBe(false);
  });
});
