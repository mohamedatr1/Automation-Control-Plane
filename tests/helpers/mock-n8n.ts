import http from 'node:http';
import { AddressInfo } from 'node:net';

export interface MockWorkflow {
  id: string;
  name: string;
  active: boolean;
  activeVersionId?: string | null;
  isArchived?: boolean;
  createdAt?: string;
  updatedAt?: string;
  versionId?: string;
  tags?: unknown[];
  nodes: Array<{ id?: string; name: string; type: string; disabled?: boolean }>;
  connections?: unknown;
}

export interface MockExecution {
  id: string;
  workflowId: string;
  status: string;
  startedAt: string | null;
  stoppedAt: string | null;
  mode?: string;
  finished?: boolean;
  retryOf?: string | null;
  data?: unknown;
}

export interface MockServerOptions {
  apiKey?: string;
  workflows?: MockWorkflow[];
  executions?: MockExecution[];
  pageSize?: number;
  activationMode?: 'publish' | 'activate' | 'legacy' | 'fail';
  delayMs?: number;
  rateLimitFirst?: number;
  failure?: { method: string; pathIncludes: string; status: number; body?: unknown; times: number };
  retryBehavior?: 'ok' | 'timeout' | 'not_found' | 'server_error' | 'no_id';
  withData?: boolean;
  /** Mimic n8n 2.x, which rejects startedAfter/startedBefore on GET /executions. */
  strictExecutionListQuery?: boolean;
  /** Mimic a policy-redacted detail response: error object is removed unless reveal is requested. */
  redactErrorUnlessRevealed?: boolean;
  /** Return 403 when the detail request asks to reveal execution data. */
  revealBehavior?: 'ok' | 'forbidden';
  /** Order execution pages by id descending (n8n's real order) or startedAt. */
  executionOrder?: 'id' | 'startedAt';
  /** Always return a non-null, non-advancing cursor. */
  stuckCursor?: boolean;
}

export class MockN8nServer {
  private server: http.Server;
  options: MockServerOptions;
  private rateLimited = 0;
  private failureRemaining = 0;
  readonly requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders }> = [];
  workflows: MockWorkflow[];
  executions: MockExecution[];
  public url = '';
  public retryCalls = 0;
  public activationCalls: string[] = [];

  constructor(options: MockServerOptions = {}) {
    this.options = { apiKey: 'test-api-key-12345', pageSize: 2, activationMode: 'publish', ...options };
    this.workflows = options.workflows ?? [];
    this.executions = options.executions ?? [];
    this.failureRemaining = options.failure?.times ?? 0;
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${address.port}/api/v1`;
    return this.url;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) =>
      this.server.close((err) => (err ? reject(err) : resolve())),
    );
  }

  private json(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    this.requests.push({ method: req.method ?? '', url: url.pathname + url.search, headers: req.headers });
    if (this.options.delayMs) await new Promise((r) => setTimeout(r, this.options.delayMs));
    if (this.options.rateLimitFirst && this.rateLimited < this.options.rateLimitFirst) {
      this.rateLimited += 1;
      this.json(res, 429, { message: 'rate limited' }, { 'retry-after': '0' });
      return;
    }
    const failure = this.options.failure;
    if (failure && this.failureRemaining > 0 && failure.method === req.method && url.pathname.includes(failure.pathIncludes)) {
      this.failureRemaining -= 1;
      this.json(res, failure.status, failure.body ?? { message: 'injected failure' });
      return;
    }
    if (url.pathname === '/healthz') {
      this.json(res, 200, { ok: true });
      return;
    }
    if (url.pathname.startsWith('/api/v1/') || url.pathname === '/api/v1') {
      if ((req.headers['x-n8n-api-key'] ?? '') !== this.options.apiKey) {
        this.json(res, 401, { message: 'unauthorized' });
        return;
      }
    } else {
      this.json(res, 404, { message: 'not found' });
      return;
    }

    const apiPath = url.pathname.replace(/^\/api\/v1/, '');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 100) || 100, 250);
    const cursor = Number(url.searchParams.get('cursor') ?? 0) || 0;

    if (req.method === 'GET' && apiPath === '/workflows') {
      const active = url.searchParams.get('active');
      let items = this.workflows;
      if (active === 'true') items = items.filter((w) => w.active);
      if (active === 'false') items = items.filter((w) => !w.active);
      const page = items.slice(cursor, cursor + limit);
      this.json(res, 200, {
        data: page,
        nextCursor: cursor + limit < items.length ? String(cursor + limit) : null,
      });
      return;
    }

    const workflowMatch = apiPath.match(/^\/workflows\/([^/]+)$/);
    if (workflowMatch && req.method === 'GET') {
      const wf = this.workflows.find((w) => w.id === workflowMatch[1]);
      if (!wf) return this.json(res, 404, { message: 'not found' });
      return this.json(res, 200, wf);
    }

    const activateMatch = apiPath.match(/^\/workflows\/([^/]+)\/(publish|unpublish|activate|deactivate)$/);
    if (activateMatch && req.method === 'POST') {
      const id = activateMatch[1]!;
      const action = activateMatch[2]!;
      this.activationCalls.push(action);
      const isPublish = action === 'publish' || action === 'activate';
      if (this.options.activationMode === 'fail') {
        return this.json(res, 500, { message: 'activation failed' });
      }
      if (this.options.activationMode === 'legacy' && (action === 'publish' || action === 'unpublish')) {
        return this.json(res, 404, { message: 'not found' });
      }
      if (this.options.activationMode === 'activate' && (action === 'publish' || action === 'unpublish')) {
        return this.json(res, 404, { message: 'not found' });
      }
      const wf = this.workflows.find((w) => w.id === id);
      if (!wf) return this.json(res, 404, { message: 'not found' });
      wf.active = isPublish;
      wf.activeVersionId = isPublish ? wf.versionId ?? `version-${id}` : null;
      return this.json(res, 200, wf);
    }

    if (workflowMatch && req.method === 'PUT') {
      const wf = this.workflows.find((w) => w.id === workflowMatch[1]);
      if (!wf) return this.json(res, 404, { message: 'not found' });
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = body ? (JSON.parse(body) as { active?: boolean }) : {};
      if (typeof parsed.active === 'boolean') {
        wf.active = parsed.active;
        wf.activeVersionId = parsed.active ? wf.versionId ?? `version-${wf.id}` : null;
      }
      this.activationCalls.push('workflow_update');
      return this.json(res, 200, wf);
    }

    if (req.method === 'GET' && apiPath === '/executions') {
      const workflowId = url.searchParams.get('workflowId');
      const status = url.searchParams.get('status');
      const startedAfter = url.searchParams.get('startedAfter');
      const startedBefore = url.searchParams.get('startedBefore');
      if (this.options.strictExecutionListQuery && (startedAfter || startedBefore)) {
        return this.json(res, 400, { message: "Unknown query parameter 'startedAfter'" });
      }
      let items = this.executions;
      if (workflowId) items = items.filter((e) => e.workflowId === workflowId);
      if (status) items = items.filter((e) => e.status === status);
      if (startedAfter) items = items.filter((e) => e.startedAt !== null && e.startedAt >= startedAfter);
      if (startedBefore) items = items.filter((e) => e.startedAt !== null && e.startedAt <= startedBefore);
      items = [...items].sort((a, b) =>
        this.options.executionOrder === 'id'
          ? Number(b.id) - Number(a.id)
          : (b.startedAt ?? '').localeCompare(a.startedAt ?? ''),
      );
      const page = items.slice(cursor, cursor + limit);
      this.json(res, 200, {
        data: page.map(({ data, ...rest }) => (this.options.withData ? { ...rest, data } : rest)),
        nextCursor: this.options.stuckCursor
          ? 'stuck-cursor'
          : cursor + limit < items.length
            ? String(cursor + limit)
            : null,
      });
      return;
    }

    const executionMatch = apiPath.match(/^\/executions\/([^/]+)$/);
    if (executionMatch && req.method === 'GET') {
      const execution = this.executions.find((e) => e.id === executionMatch[1]);
      if (!execution) return this.json(res, 404, { message: 'not found' });
      const includeData = url.searchParams.get('includeData') === 'true';
      const reveal = url.searchParams.get('redactExecutionData') === 'false';
      if (reveal && this.options.revealBehavior === 'forbidden') {
        return this.json(res, 403, { message: 'Missing execution:reveal scope' });
      }
      const { data, ...rest } = execution;
      if (!includeData) return this.json(res, 200, rest);
      let payload = data;
      if (this.options.redactErrorUnlessRevealed && !reveal) {
        const original = (data ?? {}) as { resultData?: Record<string, unknown> };
        payload = {
          ...original,
          resultData: { ...(original.resultData ?? {}), error: {} },
        };
      }
      return this.json(res, 200, { ...rest, data: payload });
    }

    const retryMatch = apiPath.match(/^\/executions\/([^/]+)\/retry$/);
    if (retryMatch && req.method === 'POST') {
      this.retryCalls += 1;
      if (this.options.retryBehavior === 'timeout') {
        // Never respond; the client timeout should fire.
        return;
      }
      if (this.options.retryBehavior === 'not_found') return this.json(res, 404, { message: 'not found' });
      if (this.options.retryBehavior === 'server_error') return this.json(res, 500, { message: 'boom' });
      if (this.options.retryBehavior === 'no_id') return this.json(res, 200, { status: 'running' });
      const source = this.executions.find((e) => e.id === retryMatch[1]);
      const newId = String(Number(this.executions.at(-1)?.id ?? 1000) + 1);
      const execution: MockExecution = {
        id: newId,
        workflowId: source?.workflowId ?? 'wf-1',
        status: 'running',
        startedAt: new Date().toISOString(),
        stoppedAt: null,
        mode: 'retry',
        retryOf: retryMatch[1],
      };
      this.executions.push(execution);
      return this.json(res, 200, {
        id: newId,
        status: 'running',
        workflowId: execution.workflowId,
        retryOf: retryMatch[1],
      });
    }

    this.json(res, 404, { message: `no mock route for ${req.method} ${url.pathname}` });
  }
}
