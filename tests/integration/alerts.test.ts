import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createHarness, type TestHarness } from '../helpers/harness';
import { ingestExecutionPage, ingestWorkflowPage } from '../../src/server/services/ingest';
import type { ProviderExecution, ProviderWorkflow } from '../../src/server/providers/types';
import { createAlertRule, evaluateAlerts } from '../../src/server/services/alerts';
import {
  createChannel,
  dispatchDueNotifications,
} from '../../src/server/services/notifications';
import { nowIso } from '../../src/server/lib/time';

let h: TestHarness;
let webhook: http.Server | null = null;
let webhookStatus = 200;
let webhookPayloads: Array<Record<string, unknown>> = [];
let webhookHeaders: Array<Record<string, unknown>> = [];

function workflow(id: string, name = `Workflow ${id}`): ProviderWorkflow {
  return {
    id,
    name,
    active: true,
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    versionId: `v-${id}`,
    nodes: [{ id: 'n1', name: 'Trigger', type: 'n8n-nodes-base.webhook', disabled: false }],
    connections: {},
    tags: [],
  };
}

function execution(
  id: string,
  workflowId: string,
  status: ProviderExecution['status'],
  minutesAgo: number,
): ProviderExecution {
  const started = new Date(Date.now() - minutesAgo * 60_000);
  const stopped = status === 'running' ? null : new Date(started.getTime() + 2000);
  return {
    id,
    workflowId,
    status,
    rawStatus: status,
    finished: stopped !== null,
    mode: 'trigger',
    startedAt: started.toISOString(),
    stoppedAt: stopped?.toISOString() ?? null,
    waitTill: null,
    retryOf: null,
    retrySuccessId: null,
    error:
      status === 'error'
        ? {
            message: 'Timeout calling provider',
            nodeName: 'HTTP',
            nodeType: 'n8n-nodes-base.httpRequest',
            description: null,
            httpCode: null,
          }
        : null,
    data: null,
  };
}

async function startWebhook(): Promise<string> {
  webhook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        webhookPayloads.push(JSON.parse(body) as Record<string, unknown>);
      } catch {
        webhookPayloads.push({ raw: body });
      }
      webhookHeaders.push(req.headers as Record<string, unknown>);
      res.writeHead(webhookStatus, { 'content-type': 'application/json' });
      res.end(webhookStatus === 200 ? JSON.stringify({ ok: true }) : '{"error":"injected"}');
    });
  });
  await new Promise<void>((resolve) => webhook!.listen(0, '127.0.0.1', resolve));
  const address = webhook.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/hook`;
}

beforeEach(() => {
  h = createHarness();
  webhookStatus = 200;
  webhookPayloads = [];
  webhookHeaders = [];
});
afterEach(async () => {
  if (webhook) {
    webhook.closeAllConnections?.();
    await new Promise<void>((resolve) => webhook!.close(() => resolve()));
    webhook = null;
  }
  h.cleanup();
});

function clearRules(): void {
  h.ctx.db.prepare('DELETE FROM alert_events').run();
  h.ctx.db.prepare('DELETE FROM alert_rules').run();
  h.ctx.db.prepare('DELETE FROM notifications').run();
}

function seedWorkflowAndFailures(id = 'wf-1'): string {
  const ingress = ingestWorkflowPage(h.ctx, h.connection, [workflow(id)]);
  const workflowId = ingress.ids[0]!;
  ingestExecutionPage(
    h.ctx,
    h.connection,
    [execution(`${id}-e1`, id, 'error', 10), execution(`${id}-e2`, id, 'error', 5)],
  );
  return workflowId;
}

describe('alert evaluation, deduplication and cooldown', () => {
  it('creates one event, suppresses repeats during cooldown, then increments a new cycle', () => {
    clearRules();
    seedWorkflowAndFailures();
    const rule = createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Consecutive failures',
      type: 'consecutive_failures',
      config: { threshold: 2, windowMinutes: 1440 },
      severity: 'high',
      cooldownMinutes: 30,
    });

    const first = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(first.eventsCreated).toBe(1);
    const event = h.ctx.db.prepare('SELECT * FROM alert_events WHERE rule_id = ?').get(rule.id) as {
      id: string;
      occurrence_count: number;
      status: string;
      cooldown_until: string;
    };
    expect(event.occurrence_count).toBe(1);
    expect(event.status).toBe('open');

    const second = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(second.eventsCreated).toBe(0);
    expect(second.eventsRepeated).toBe(1);
    const stillOne = h.ctx.db.prepare('SELECT occurrence_count FROM alert_events WHERE id = ?').get(event.id) as {
      occurrence_count: number;
    };
    expect(stillOne.occurrence_count).toBe(1);

    h.ctx.db
      .prepare("UPDATE alert_events SET cooldown_until = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(event.id);
    evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    const cycled = h.ctx.db.prepare('SELECT occurrence_count FROM alert_events WHERE id = ?').get(event.id) as {
      occurrence_count: number;
    };
    expect(cycled.occurrence_count).toBe(2);
  });

  it('resolves an event when the failure condition clears', () => {
    clearRules();
    seedWorkflowAndFailures();
    createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Consecutive failures',
      type: 'consecutive_failures',
      config: { threshold: 2 },
    });
    evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    ingestExecutionPage(h.ctx, h.connection, [execution('wf-1-success', 'wf-1', 'success', 1)]);
    const result = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(result.eventsResolved).toBe(1);
    const event = h.ctx.db.prepare('SELECT status, resolved_at FROM alert_events').get() as {
      status: string;
      resolved_at: string | null;
    };
    expect(event.status).toBe('resolved');
    expect(event.resolved_at).not.toBeNull();
  });

  it('detects a stuck running execution and resolves it when it terminates', () => {
    clearRules();
    ingestWorkflowPage(h.ctx, h.connection, [workflow('wf-stuck')]);
    ingestExecutionPage(h.ctx, h.connection, [execution('stuck-1', 'wf-stuck', 'running', 90)]);
    const rule = createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Stuck executions',
      type: 'stuck_execution',
      config: { afterMinutes: 30 },
    });
    const result = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(result.eventsCreated).toBe(1);
    const event = h.ctx.db.prepare('SELECT status, execution_id FROM alert_events WHERE rule_id = ?').get(rule.id) as {
      status: string;
      execution_id: string;
    };
    expect(event.status).toBe('open');
    ingestExecutionPage(h.ctx, h.connection, [execution('stuck-1', 'wf-stuck', 'success', 90)]);
    const resolved = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(resolved.eventsResolved).toBe(1);
    const after = h.ctx.db.prepare('SELECT status FROM alert_events WHERE rule_id = ?').get(rule.id) as {
      status: string;
    };
    expect(after.status).toBe('resolved');
  });

  it('honours the configured observation window for consecutive failures', () => {
    clearRules();
    ingestWorkflowPage(h.ctx, h.connection, [workflow('wf-window')]);
    ingestExecutionPage(h.ctx, h.connection, [
      execution('old-e1', 'wf-window', 'error', 3 * 1440),
      execution('old-e2', 'wf-window', 'error', 2 * 1440),
    ]);
    createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Windowed failures',
      type: 'consecutive_failures',
      config: { threshold: 2, windowMinutes: 60 },
    });
    const outside = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(outside.eventsCreated).toBe(0);

    ingestExecutionPage(h.ctx, h.connection, [
      execution('recent-e1', 'wf-window', 'error', 10),
      execution('recent-e2', 'wf-window', 'error', 5),
    ]);
    const inside = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(inside.eventsCreated).toBe(1);
  });

  it('does not alert on inactive workflows', () => {
    clearRules();
    ingestWorkflowPage(h.ctx, h.connection, [{ ...workflow('wf-inactive'), active: false }]);
    ingestExecutionPage(h.ctx, h.connection, [
      execution('inactive-e1', 'wf-inactive', 'error', 10),
      execution('inactive-e2', 'wf-inactive', 'error', 5),
    ]);
    createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Consecutive failures',
      type: 'consecutive_failures',
      config: { threshold: 2 },
    });
    expect(evaluateAlerts(h.ctx, { environmentId: h.environment.id }).eventsCreated).toBe(0);
  });
});

describe('notification delivery', () => {
  it('delivers a signed generic webhook and records acceptance', async () => {
    clearRules();
    const url = await startWebhook();
    const channel = await createChannel(
      h.ctx,
      { type: 'user', id: h.admin.id, label: h.admin.name, ipHash: null },
      h.adminAuth,
      h.environment.id,
      {
        name: 'Test webhook',
        kind: 'generic_webhook',
        url,
        signingSecret: 'a-signing-secret-with-length',
      },
    );
    seedWorkflowAndFailures();
    createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Notify failures',
      type: 'consecutive_failures',
      config: { threshold: 2 },
      notifyChannelIds: [channel.id],
    });
    const evaluation = evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    expect(evaluation.eventsCreated).toBe(1);
    const queued = h.ctx.db.prepare('SELECT state, attempts FROM notifications').get() as {
      state: string;
      attempts: number;
    };
    expect(queued.state).toBe('pending');
    const result = await dispatchDueNotifications(h.ctx);
    expect(result.accepted).toBe(1);
    const delivered = h.ctx.db.prepare('SELECT * FROM notifications').get() as {
      state: string;
      attempts: number;
      http_status: number;
      accepted_at: string | null;
    };
    expect(delivered.state).toBe('accepted');
    expect(delivered.attempts).toBe(1);
    expect(delivered.http_status).toBe(200);
    expect(delivered.accepted_at).not.toBeNull();
    expect(webhookPayloads[0]?.event).toBe('alert');
    expect(String(webhookHeaders[0]?.['x-acp-signature'])).toMatch(/^v1=sha256=/);
    expect(String(webhookHeaders[0]?.['x-acp-timestamp'])).toMatch(/^\d+$/);
    expect(String(webhookHeaders[0]?.['x-acp-nonce'])).toMatch(/^[a-f0-9]{32}$/);
    expect(String(webhookHeaders[0]?.['x-acp-key-id'])).toBe('v1');
  });

  it('fails a 4xx delivery without retrying and retries a 5xx with backoff', async () => {
    clearRules();
    const url = await startWebhook();
    const channel = await createChannel(
      h.ctx,
      { type: 'user', id: h.admin.id, label: h.admin.name, ipHash: null },
      h.adminAuth,
      h.environment.id,
      { name: 'Retry webhook', kind: 'generic_webhook', url, signingSecret: '[REDACTED:secret-assignment]' },
    );
    seedWorkflowAndFailures();
    createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Notify',
      type: 'consecutive_failures',
      config: { threshold: 2 },
      notifyChannelIds: [channel.id],
    });
    evaluateAlerts(h.ctx, { environmentId: h.environment.id });

    webhookStatus = 500;
    const first = await dispatchDueNotifications(h.ctx);
    expect(first.retried).toBe(1);
    const retryState = h.ctx.db.prepare('SELECT state, attempts, next_attempt_at FROM notifications').get() as {
      state: string;
      attempts: number;
      next_attempt_at: string;
    };
    expect(retryState.state).toBe('pending');
    expect(retryState.attempts).toBe(1);
    expect(retryState.next_attempt_at).not.toBeNull();

    h.ctx.db.prepare("UPDATE notifications SET next_attempt_at = '2000-01-01T00:00:00.000Z'").run();
    webhookStatus = 200;
    const second = await dispatchDueNotifications(h.ctx);
    expect(second.accepted).toBe(1);
    expect(webhookHeaders).toHaveLength(2);
    expect(String(webhookHeaders[0]?.['x-acp-event-id'])).toBe(
      String(webhookHeaders[1]?.['x-acp-event-id']),
    );
    expect(String(webhookHeaders[0]?.['x-acp-nonce'])).not.toBe(
      String(webhookHeaders[1]?.['x-acp-nonce']),
    );
    const accepted = h.ctx.db.prepare('SELECT state, attempts FROM notifications').get() as {
      state: string;
      attempts: number;
    };
    expect(accepted.state).toBe('accepted');
    expect(accepted.attempts).toBe(2);
  });

  it('marks a permanent 4xx as failed', async () => {
    clearRules();
    const url = await startWebhook();
    const channel = await createChannel(
      h.ctx,
      { type: 'user', id: h.admin.id, label: h.admin.name, ipHash: null },
      h.adminAuth,
      h.environment.id,
      { name: 'Bad webhook', kind: 'generic_webhook', url },
    );
    seedWorkflowAndFailures();
    createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Notify',
      type: 'consecutive_failures',
      config: { threshold: 2 },
      notifyChannelIds: [channel.id],
    });
    evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    webhookStatus = 400;
    const result = await dispatchDueNotifications(h.ctx);
    expect(result.failed).toBe(1);
    const row = h.ctx.db.prepare('SELECT state, last_error FROM notifications').get() as {
      state: string;
      last_error: string;
    };
    expect(row.state).toBe('failed');
    expect(row.last_error).toContain('400');
  });

  it('records an event with no channel as event-only', () => {
    clearRules();
    seedWorkflowAndFailures();
    createAlertRule(h.ctx, { type: 'system', id: null, label: 'test', ipHash: null }, h.adminAuth, h.environment.id, {
      name: 'Event only',
      type: 'consecutive_failures',
      config: { threshold: 2 },
    });
    evaluateAlerts(h.ctx, { environmentId: h.environment.id });
    const notifications = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM notifications').get() as { c: number };
    const events = h.ctx.db.prepare('SELECT COUNT(*) AS c FROM alert_events').get() as { c: number };
    expect(events.c).toBe(1);
    expect(notifications.c).toBe(0);
    void nowIso;
  });
});
