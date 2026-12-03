import { afterEach, describe, expect, it } from 'vitest';
import { MockN8nServer, type MockExecution, type MockWorkflow } from '../helpers/mock-n8n';
import { N8nAdapter, normalizeN8nBaseUrl } from '../../src/server/providers/n8n';
import { testConfig } from '../helpers/harness';
import { AppError } from '../../src/server/lib/errors';

const workflow = (id: string, active = true): MockWorkflow => ({
  id,
  name: `Workflow ${id}`,
  active,
  versionId: `v-${id}`,
  activeVersionId: active ? `v-${id}` : null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  tags: ['test'],
  nodes: [
    { id: `${id}-n1`, name: 'Webhook', type: 'n8n-nodes-base.webhook' },
    { id: `${id}-n2`, name: 'HTTP', type: 'n8n-nodes-base.httpRequest' },
  ],
  connections: {},
});

const execution = (id: string, status: string): MockExecution => ({
  id,
  workflowId: 'wf-1',
  status,
  startedAt: '2026-02-01T10:00:00.000Z',
  stoppedAt: status === 'running' ? null : '2026-02-01T10:00:04.000Z',
  mode: 'trigger',
  data:
    status === 'error'
      ? {
          resultData: {
            error: {
              message: '401 Unauthorized',
              node: { name: 'HTTP', type: 'n8n-nodes-base.httpRequest' },
              httpCode: 401,
            },
            lastNodeExecuted: 'HTTP',
          },
        }
      : {},
});

function adapter(
  server: MockN8nServer,
  overrides: { timeoutMs?: number; minIntervalMs?: number } = {},
  env: Record<string, string> = {},
) {
  return new N8nAdapter(
    {
      id: 'test',
      baseUrl: server.url,
      apiKey: 'test-api-key-12345',
      allowSelfSignedTls: false,
      timeoutMs: overrides.timeoutMs ?? 1500,
      minRequestIntervalMs: overrides.minIntervalMs ?? 0,
      allowPrivateNetwork: true,
    },
    testConfig(env),
  );
}

describe('n8n adapter against the public API contract (controlled fixture server)', () => {
  let server: MockN8nServer | null = null;
  afterEach(async () => {
    await server?.stop();
    server = null;
  });

  it('normalises base URLs with and without /api/v1', () => {
    expect(normalizeN8nBaseUrl('https://n8n.example.com')).toBe('https://n8n.example.com/api/v1');
    expect(normalizeN8nBaseUrl('https://n8n.example.com/')).toBe('https://n8n.example.com/api/v1');
    expect(normalizeN8nBaseUrl('https://n8n.example.com/api/v1')).toBe(
      'https://n8n.example.com/api/v1',
    );
    expect(normalizeN8nBaseUrl('https://example.com/n8n')).toBe('https://example.com/n8n/api/v1');
  });

  it('lists workflows across cursors', async () => {
    server = new MockN8nServer({
      pageSize: 2,
      workflows: [workflow('wf-1'), workflow('wf-2'), workflow('wf-3', false)],
    });
    await server.start();
    const api = adapter(server);
    const first = await api.listWorkflows({ limit: 2 });
    expect(first.data.map((w) => w.id)).toEqual(['wf-1', 'wf-2']);
    expect(first.nextCursor).toBe('2');
    const second = await api.listWorkflows({ limit: 2, cursor: first.nextCursor ?? undefined });
    expect(second.data.map((w) => w.id)).toEqual(['wf-3']);
    expect(second.nextCursor).toBeNull();
    expect(second.data[0]!.active).toBe(false);
  });

  it('does not send time-range filters that n8n 2.x rejects', async () => {
    server = new MockN8nServer({
      pageSize: 10,
      workflows: [workflow('wf-1')],
      executions: [execution('9001', 'error')],
      strictExecutionListQuery: true,
    });
    await server.start();
    const api = adapter(server);
    const supported = await api.supportsExecutionTimeFilters();
    expect(supported).toBe(false);
    const page = await api.listExecutions({
      limit: 10,
      startedAfter: '2026-01-01T00:00:00.000Z',
      startedBefore: '2026-03-01T00:00:00.000Z',
    });
    expect(page.data.map((e) => e.id)).toEqual(['9001']);
    const listRequests = server.requests.filter(
      (r) => r.url.includes('/executions?') && r.url.includes('limit=10'),
    );
    expect(listRequests.length).toBeGreaterThan(0);
    expect(listRequests.every((r) => !r.url.includes('startedAfter'))).toBe(true);
    expect(listRequests.every((r) => !r.url.includes('startedBefore'))).toBe(true);
  });

  it('resolves DNS hostnames such as localhost through the guarded agent', async () => {
    server = new MockN8nServer({ workflows: [workflow('wf-1')], executions: [] });
    await server.start();
    const port = new URL(server.url).port;
    const api = new N8nAdapter(
      {
        id: 'dns-test',
        baseUrl: `http://localhost:${port}/api/v1`,
        apiKey: 'test-api-key-12345',
        allowSelfSignedTls: false,
        timeoutMs: 2000,
        minRequestIntervalMs: 0,
        allowPrivateNetwork: true,
      },
      testConfig({ ALLOW_PRIVATE_NETWORK: 'true', ALLOW_INSECURE_HTTP: 'true' }),
    );
    const page = await api.listWorkflows({ limit: 10 });
    expect(page.data.map((w) => w.id)).toEqual(['wf-1']);
  });

  it('maps 401 to an authentication error', async () => {
    server = new MockN8nServer({ apiKey: 'a-different-key' });
    await server.start();
    const api = adapter(server);
    await expect(api.listWorkflows({ limit: 10 })).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAILED',
    });
  });

  it('retries a 429 response for idempotent requests', async () => {
    server = new MockN8nServer({
      pageSize: 10,
      workflows: [workflow('wf-1')],
      rateLimitFirst: 1,
    });
    await server.start();
    const api = adapter(server);
    const page = await api.listWorkflows({ limit: 10 });
    expect(page.data).toHaveLength(1);
    expect(server.requests.filter((r) => r.url.includes('/workflows')).length).toBe(2);
  });

  it('does not retry a mutating retry request after an ambiguous server error', async () => {
    server = new MockN8nServer({
      workflows: [workflow('wf-1')],
      executions: [execution('9001', 'error')],
      retryBehavior: 'server_error',
    });
    await server.start();
    const api = adapter(server);
    await expect(api.retryExecution('9001', { loadWorkflow: false })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    expect(server.retryCalls).toBe(1);
  });

  it('treats a retry response as a new execution, not a successful execution', async () => {
    server = new MockN8nServer({
      workflows: [workflow('wf-1')],
      executions: [execution('9001', 'error')],
    });
    await server.start();
    const api = adapter(server);
    const result = await api.retryExecution('9001', { loadWorkflow: false });
    expect(result.newExecutionId).toBe('9002');
    expect(result.providerStatus).toBe('running');
    expect(server.retryCalls).toBe(1);
  });

  it('extracts execution error detail through the instance redaction policy', async () => {
    server = new MockN8nServer({
      workflows: [workflow('wf-1')],
      executions: [execution('9001', 'error')],
    });
    await server.start();
    const api = adapter(server);
    const exec = await api.getExecution('9001');
    expect(exec.error?.message).toBe('401 Unauthorized');
    expect(exec.error?.nodeName).toBe('HTTP');
    expect(exec.error?.httpCode).toBe(401);
    const detailRequest = server.requests.find((r) => r.url.includes('/executions/9001'));
    expect(detailRequest?.url).toContain('includeData=true');
    expect(detailRequest?.url).not.toContain('redactExecutionData=false');
  });

  it('reveals execution data only when explicitly enabled', async () => {
    server = new MockN8nServer({
      workflows: [workflow('wf-1')],
      executions: [execution('9001', 'error')],
      redactErrorUnlessRevealed: true,
    });
    await server.start();
    const api = adapter(server, {}, { N8N_REVEAL_EXECUTION_DATA: 'true' });
    const exec = await api.getExecution('9001');
    expect(exec.error?.message).toBe('401 Unauthorized');
    expect(exec.revealed).toBe(true);
    const detailRequests = server.requests.filter((r) => r.url.includes('/executions/9001'));
    expect(detailRequests).toHaveLength(2);
    expect(detailRequests[1]?.url).toContain('redactExecutionData=false');
  });

  it('falls back when reveal is forbidden and does not retry it per execution', async () => {
    server = new MockN8nServer({
      workflows: [workflow('wf-1')],
      executions: [execution('9001', 'error')],
      redactErrorUnlessRevealed: true,
      revealBehavior: 'forbidden',
    });
    await server.start();
    const api = adapter(server, {}, { N8N_REVEAL_EXECUTION_DATA: 'true' });
    const first = await api.getExecution('9001');
    expect(first.error).toBeNull();
    const second = await api.getExecution('9001');
    expect(second.error).toBeNull();
    const revealRequests = server.requests.filter((r) => r.url.includes('redactExecutionData=false'));
    expect(revealRequests).toHaveLength(1);
  });

  it('activates via publish and confirms by reading the workflow back', async () => {
    server = new MockN8nServer({
      workflows: [workflow('wf-1', false)],
      activationMode: 'publish',
    });
    await server.start();
    const api = adapter(server);
    const result = await api.setWorkflowActive('wf-1', true);
    expect(result).toMatchObject({ active: true, confirmed: true, mechanism: 'publish' });
    expect(server.activationCalls).toEqual(['publish']);
  });

  it('falls back to the legacy activate endpoint on 404', async () => {
    server = new MockN8nServer({
      workflows: [workflow('wf-1', false)],
      activationMode: 'legacy',
    });
    await server.start();
    const api = adapter(server);
    const result = await api.setWorkflowActive('wf-1', true);
    expect(result.confirmed).toBe(true);
    expect(result.mechanism).toBe('activate');
    expect(server.activationCalls).toEqual(['publish', 'activate']);
  });

  it('reports unsupported capabilities without pretending', async () => {
    server = new MockN8nServer();
    await server.start();
    const api = adapter(server);
    const caps = api.capabilities();
    expect(caps.workflowVersionHistory?.supported).toBe('unverified');
    expect(caps.workflowVersionHistory?.implemented).toBe(false);
    expect(caps.inboundEvents?.supported).toBe('no');
    expect(caps.executionRetry?.implemented).toBe(true);
  });

  it('times out bounded and reports a timeout error', async () => {
    server = new MockN8nServer({ workflows: [workflow('wf-1')], delayMs: 2000 });
    await server.start();
    const api = adapter(server, { timeoutMs: 200 });
    const started = Date.now();
    await expect(api.listWorkflows({ limit: 10 })).rejects.toSatisfy(
      (err: unknown) => err instanceof AppError && err.code === 'PROVIDER_TIMEOUT',
    );
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('reports a connection test result with access scopes', async () => {
    server = new MockN8nServer({ workflows: [workflow('wf-1')], executions: [] });
    await server.start();
    const api = adapter(server);
    const result = await api.testConnection();
    expect(result.ok).toBe(true);
    expect(result.workflowAccess).toBe(true);
    expect(result.executionAccess).toBe(true);
  });
});
