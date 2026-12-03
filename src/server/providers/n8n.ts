import type { AppConfig } from '../config.js';
import { AppError, errors } from '../lib/errors.js';
import { JsonHttpClient } from '../lib/http.js';
import { responseExcerpt } from '../lib/redact.js';
import { guardedAgent } from '../lib/egress.js';
import type {
  ActivationResult,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderConnection,
  ProviderExecution,
  ProviderPage,
  ProviderWorkflow,
  RetryResult,
  TestConnectionResult,
} from './types.js';
import { parseExecution, parseWorkflow } from './normalize.js';

export function normalizeN8nBaseUrl(raw: string): string {
  const url = new URL(raw);
  let path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/api/v1')) path = `${path}/api/v1`;
  return `${url.origin}${path}`;
}

function messageFrom(res: { body: unknown; text: string }): string {
  const body = res.body as Record<string, unknown> | null;
  const message = body?.message ?? (body?.error as Record<string, unknown> | undefined)?.message;
  if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  return responseExcerpt(res.text, 300) || 'Provider rejected the request';
}

/**
 * n8n public API adapter.
 *
 * Verified against the official OpenAPI specification in the n8n repository:
 *  - GET  /workflows               (workflow:list)
 *  - GET  /workflows/{id}          (workflow:read)
 *  - GET  /executions              (execution:list)
 *  - GET  /executions/{id}         (execution:read, includeData)
 *  - POST /executions/{id}/retry   (execution:retry)
 *  - POST /workflows/{id}/publish  (current 2.x; /activate on 1.x)
 *  - POST /workflows/{id}/unpublish
 *
 * Mutating calls are never retried automatically because the API has no
 * documented idempotency key for publish/unpublish across versions. Retry
 * responses are treated as "accepted", not "completed", until the new
 * execution is observed.
 */
export class N8nAdapter implements ProviderAdapter {
  readonly id = 'n8n';
  readonly label = 'n8n';
  private readonly http: JsonHttpClient;
  private readonly apiBase: string;
  private timeFilterSupport: boolean | null = null;
  private revealUnavailable = false;

  constructor(
    private readonly connection: ProviderConnection,
    config: AppConfig,
  ) {
    this.apiBase = normalizeN8nBaseUrl(connection.baseUrl);
    this.http = new JsonHttpClient({
      baseUrl: this.apiBase,
      headers: { 'x-n8n-api-key': connection.apiKey },
      timeoutMs: connection.timeoutMs,
      minIntervalMs: connection.minRequestIntervalMs,
      maxAttempts: 3,
      dispatcher: guardedAgent({
        allowPrivateNetwork: config.allowPrivateNetwork,
        allowSelfSignedTls: connection.allowSelfSignedTls,
        connectTimeoutMs: connection.timeoutMs,
      }),
    });
    this.revealExecutionData = config.n8n.revealExecutionData;
  }

  private readonly revealExecutionData: boolean;

  /**
   * n8n changed execution time-filter support across releases. Probe once per
   * adapter instance with a harmless query instead of guessing. A 400 means
   * the parameter is unknown; other statuses mean the query shape is accepted
   * (authorization errors surface on the real call).
   */
  async supportsExecutionTimeFilters(): Promise<boolean> {
    if (this.timeFilterSupport !== null) return this.timeFilterSupport;
    const res = await this.http.request('GET', 'executions', {
      query: { limit: 1, startedAfter: '1970-01-01T00:00:00.000Z' },
    });
    this.timeFilterSupport = res.status !== 400;
    return this.timeFilterSupport;
  }

  getApiBase(): string {
    return this.apiBase;
  }

  capabilities(): ProviderCapabilities {
    return n8nCapabilities();
  }

  async testConnection(): Promise<TestConnectionResult> {
    const started = Date.now();
    let workflowAccess = false;
    let executionAccess = false;
    const details: string[] = [];
    try {
      const res = await this.http.request('GET', 'workflows', { query: { limit: 1 } });
      workflowAccess = res.status === 200;
      if (!workflowAccess) details.push(`Workflow listing returned ${res.status}: ${messageFrom(res)}`);
      else details.push('Workflow listing OK');
    } catch (err) {
      if (err instanceof AppError) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          detail: err.message,
          workflowAccess: false,
          executionAccess: false,
          providerMeta: { apiBase: this.apiBase, errorCode: err.code },
        };
      }
      throw err;
    }
    try {
      const res = await this.http.request('GET', 'executions', { query: { limit: 1 } });
      executionAccess = res.status === 200;
      if (!executionAccess) details.push(`Execution listing returned ${res.status}: ${messageFrom(res)}`);
      else details.push('Execution listing OK');
    } catch (err) {
      if (err instanceof AppError) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          detail: `Workflow API reachable but execution listing failed: ${err.message}`,
          workflowAccess,
          executionAccess: false,
          providerMeta: { apiBase: this.apiBase, errorCode: err.code },
        };
      }
      throw err;
    }
    return {
      ok: workflowAccess && executionAccess,
      latencyMs: Date.now() - started,
      detail: details.join('; '),
      workflowAccess,
      executionAccess,
      providerMeta: { apiBase: this.apiBase, testedAt: new Date().toISOString() },
    };
  }

  async listWorkflows(params: { cursor?: string; limit: number }): Promise<ProviderPage<ProviderWorkflow>> {
    const res = await this.http.request('GET', 'workflows', {
      query: { limit: params.limit, cursor: params.cursor },
    });
    if (res.status === 403) {
      throw new AppError(
        'PROVIDER_ERROR',
        `n8n denied workflow listing (403). The API key needs the workflow:list scope. ${messageFrom(res)}`,
        502,
        { details: { scope: 'workflow:list' } },
      );
    }
    if (res.status !== 200) throw this.responseError(res.status, messageFrom(res), 'workflow listing');
    const body = res.body as Record<string, unknown> | null;
    if (!body || !Array.isArray(body.data)) {
      throw new AppError('PROVIDER_INVALID_RESPONSE', 'n8n workflow listing did not contain a data array', 502);
    }
    const data = body.data.map((item) => parseWorkflow(item));
    const nextCursor = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
    return { data, nextCursor };
  }

  async getWorkflow(id: string): Promise<ProviderWorkflow> {
    const res = await this.http.request('GET', `workflows/${encodeURIComponent(id)}`);
    if (res.status === 404) throw errors.notFound(`n8n workflow ${id}`);
    if (res.status !== 200) throw this.responseError(res.status, messageFrom(res), 'workflow read');
    return parseWorkflow(res.body);
  }

  async listExecutions(params: {
    cursor?: string;
    limit: number;
    workflowId?: string;
    status?: string;
    /** Used only when the instance accepts these parameters. */
    startedAfter?: string;
    startedBefore?: string;
  }): Promise<ProviderPage<ProviderExecution>> {
    if (
      this.timeFilterSupport === null &&
      (params.startedAfter !== undefined || params.startedBefore !== undefined)
    ) {
      await this.supportsExecutionTimeFilters();
    }
    const useTimeFilters = this.timeFilterSupport === true;
    const res = await this.http.request('GET', 'executions', {
      query: {
        limit: params.limit,
        cursor: params.cursor,
        workflowId: params.workflowId,
        status: params.status,
        startedAfter: useTimeFilters ? params.startedAfter : undefined,
        startedBefore: useTimeFilters ? params.startedBefore : undefined,
      },
    });
    if (res.status === 403) {
      throw new AppError(
        'PROVIDER_ERROR',
        `n8n denied execution listing (403). The API key needs the execution:list scope. ${messageFrom(res)}`,
        502,
        { details: { scope: 'execution:list' } },
      );
    }
    if (res.status !== 200) throw this.responseError(res.status, messageFrom(res), 'execution listing');
    const body = res.body as Record<string, unknown> | null;
    if (!body || !Array.isArray(body.data)) {
      throw new AppError('PROVIDER_INVALID_RESPONSE', 'n8n execution listing did not contain a data array', 502);
    }
    const nextCursor = typeof body.nextCursor === 'string' && body.nextCursor ? body.nextCursor : null;
    return { data: body.data.map((item) => parseExecution(item)), nextCursor };
  }

  async getExecution(id: string): Promise<ProviderExecution> {
    const path = `executions/${encodeURIComponent(id)}`;
    const fetchDetail = async (query?: Record<string, string | number | boolean | undefined>) => {
      try {
        return await this.http.request('GET', path, { query });
      } catch (err) {
        // The provider may legitimately return an oversized payload. Fall back
        // to metadata only rather than failing the whole execution read.
        if (
          err instanceof AppError &&
          err.code === 'PROVIDER_INVALID_RESPONSE' &&
          /exceeded/i.test(err.message)
        ) {
          return this.http.request('GET', path);
        }
        throw err;
      }
    };

    // First request follows the instance's redaction policy. Do not request
    // revealed data by default: n8n requires the execution:reveal scope for
    // that, and the payload may contain sensitive values.
    let res = await fetchDetail({ includeData: true });
    if (res.status === 400) res = await fetchDetail();
    if (res.status === 404) throw errors.notFound(`n8n execution ${id}`);
    if (res.status !== 200) throw this.responseError(res.status, messageFrom(res), 'execution read');
    const parsed = parseExecution(res.body);

    const missingErrorEvidence =
      (parsed.status === 'error' || parsed.status === 'crashed') && parsed.error === null;
    if (!missingErrorEvidence || !this.revealExecutionData || this.revealUnavailable) {
      return parsed;
    }

    // Explicit opt-in: a policy-redacted response omitted the error object.
    // Try once with reveal; a 403 means the key lacks execution:reveal and is
    // remembered so every subsequent execution does not repeat the failure.
    const revealRes = await fetchDetail({ includeData: true, redactExecutionData: false });
    if (revealRes.status === 403) {
      this.revealUnavailable = true;
      return parsed;
    }
    if (revealRes.status !== 200) return parsed;
    const revealed = parseExecution(revealRes.body);
    return revealed.error ? { ...revealed, revealed: true } : parsed;
  }

  async retryExecution(id: string, options: { loadWorkflow: boolean }): Promise<RetryResult> {
    const res = await this.http.request('POST', `executions/${encodeURIComponent(id)}/retry`, {
      body: { loadWorkflow: options.loadWorkflow },
      idempotent: false,
    });
    if (res.status === 403) {
      throw new AppError(
        'PROVIDER_ERROR',
        `n8n denied the retry (403). The API key needs the execution:retry scope. ${messageFrom(res)}`,
        502,
        { details: { scope: 'execution:retry' } },
      );
    }
    if (res.status === 404) {
      throw new AppError(
        'PROVIDER_UNSUPPORTED',
        'This n8n version does not expose the execution retry endpoint (404).',
        422,
      );
    }
    if (res.status === 400 || res.status === 409 || res.status === 422) {
      throw new AppError('NOT_ELIGIBLE', `n8n refused the retry: ${messageFrom(res)}`, 409, {
        details: { providerStatus: res.status },
      });
    }
    if (res.status !== 200 && res.status !== 201) {
      throw this.responseError(res.status, messageFrom(res), 'execution retry');
    }
    const body = res.body as Record<string, unknown> | null;
    const newId = body?.id === undefined || body.id === null ? null : String(body.id);
    return {
      newExecutionId: newId,
      providerStatus: typeof body?.status === 'string' ? body.status : null,
      raw: body,
    };
  }

  async setWorkflowActive(id: string, active: boolean): Promise<ActivationResult> {
    const encoded = encodeURIComponent(id);
    const attempts: Array<{ method: 'POST' | 'PUT'; path: string; body?: unknown; mechanism: string }> = active
      ? [
          { method: 'POST', path: `workflows/${encoded}/publish`, body: {}, mechanism: 'publish' },
          { method: 'POST', path: `workflows/${encoded}/activate`, body: {}, mechanism: 'activate' },
        ]
      : [
          { method: 'POST', path: `workflows/${encoded}/unpublish`, body: {}, mechanism: 'unpublish' },
          { method: 'POST', path: `workflows/${encoded}/deactivate`, body: {}, mechanism: 'deactivate' },
        ];

    let lastUnsupported: AppError | null = null;
    for (const attempt of attempts) {
      const res = await this.http.request(attempt.method, attempt.path, {
        body: attempt.body,
        idempotent: false,
      });
      if (res.status === 404 || res.status === 405) {
        lastUnsupported = new AppError(
          'PROVIDER_UNSUPPORTED',
          `${attempt.mechanism} endpoint is not available on this n8n version`,
          422,
        );
        continue;
      }
      if (res.status === 403) {
        throw new AppError(
          'PROVIDER_ERROR',
          `n8n denied ${active ? 'activation' : 'deactivation'} (403). The API key needs the workflow:activate scope. ${messageFrom(res)}`,
          502,
          { details: { scope: 'workflow:activate' } },
        );
      }
      if (res.status === 409) {
        throw new AppError(
          'CONFLICT',
          `n8n refused the change: ${messageFrom(res)}`,
          409,
          { details: { providerStatus: 409, reason: (res.body as Record<string, unknown> | null)?.reason } },
        );
      }
      if (res.status >= 400) {
        throw this.responseError(res.status, messageFrom(res), active ? 'workflow activation' : 'workflow deactivation');
      }
      // Confirm against provider state rather than trusting a 2xx alone.
      let confirmed = false;
      let observedActive = active;
      try {
        const workflow = await this.getWorkflow(id);
        observedActive = workflow.active;
        confirmed = workflow.active === active;
      } catch {
        confirmed = false;
      }
      return { active: observedActive, confirmed, mechanism: attempt.mechanism, raw: res.body };
    }
    throw (
      lastUnsupported ??
      new AppError('PROVIDER_UNSUPPORTED', 'No supported workflow activation mechanism was found', 422)
    );
  }

  private responseError(status: number, message: string, operation: string): AppError {
    if (status === 401) return errors.providerAuth();
    if (status === 429) return errors.providerRateLimited(message);
    if (status >= 500) {
      return new AppError('PROVIDER_UNAVAILABLE', `n8n returned ${status} for ${operation}: ${message}`, 502, {
        retryable: true,
      });
    }
    return new AppError('PROVIDER_ERROR', `n8n returned ${status} for ${operation}: ${message}`, 502, {
      details: { status },
    });
  }
}

export function createN8nAdapter(connection: ProviderConnection, config: AppConfig): N8nAdapter {
  return new N8nAdapter(connection, config);
}

/**
 * Declared capability matrix. `supported` reflects what n8n's public API
 * exposes; `implemented` reflects what this release actually does. They are
 * intentionally separate so the UI never overstates coverage.
 */
export function n8nCapabilities(): ProviderCapabilities {
  return {
    workflowDiscovery: {
      supported: 'yes',
      implemented: true,
      mechanism: 'GET /api/v1/workflows',
    },
    executionDiscovery: {
      supported: 'yes',
      implemented: true,
      mechanism: 'GET /api/v1/executions',
    },
    executionDetail: {
      supported: 'yes',
      implemented: true,
      mechanism: 'GET /api/v1/executions/{id}?includeData=true',
      note: 'Only error metadata is retained; full execution data is not stored by default.',
    },
    executionRetry: {
      supported: 'yes',
      implemented: true,
      mechanism: 'POST /api/v1/executions/{id}/retry',
      note: 'Requires the execution:retry API key scope and a server version that exposes the endpoint. Capability is confirmed at action time.',
    },
    replayWithLatest: {
      supported: 'yes',
      implemented: true,
      mechanism: 'POST /api/v1/executions/{id}/retry {loadWorkflow:true}',
      note: 'Replays with the currently saved workflow, not the snapshot taken at execution time.',
    },
    workflowActivation: {
      supported: 'yes',
      implemented: true,
      mechanism: 'POST /workflows/{id}/publish | /unpublish, legacy /activate fallback',
      note: 'Current n8n calls this publish/unpublish; older versions call it activate/deactivate.',
    },
    workflowVersionHistory: {
      supported: 'unverified',
      implemented: false,
      note: 'Version history endpoints exist on recent n8n releases but are not part of a stable public contract across versions. The control plane records observed configuration snapshots instead.',
    },
    executionStop: {
      supported: 'yes',
      implemented: false,
      note: 'Provider supports stopping running executions; not exposed by this release.',
    },
    inboundEvents: {
      supported: 'no',
      implemented: false,
      note: 'No verified public webhook for execution state. Polling sync is used.',
    },
    credentialManagement: {
      supported: 'no',
      implemented: false,
      note: 'The public API does not expose credential secrets.',
    },
  };
}
