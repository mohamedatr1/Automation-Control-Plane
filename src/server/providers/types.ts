export interface ProviderCapability {
  /** Whether the provider's API documents/supports the operation. */
  supported: 'yes' | 'no' | 'unverified';
  /** Whether this control plane implements it. Never conflate the two. */
  implemented: boolean;
  mechanism?: string;
  note?: string;
}

export type ProviderCapabilities = Record<string, ProviderCapability>;

export interface ProviderConnection {
  id: string;
  baseUrl: string;
  apiKey: string;
  allowSelfSignedTls: boolean;
  timeoutMs: number;
  minRequestIntervalMs: number;
  allowPrivateNetwork: boolean;
}

export interface ProviderNode {
  id: string | null;
  name: string;
  type: string;
  disabled: boolean;
}

export interface ProviderWorkflow {
  id: string;
  name: string;
  active: boolean;
  archived: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  versionId: string | null;
  nodes: ProviderNode[];
  connections: unknown;
  tags: string[];
}

export type ProviderExecutionStatus =
  | 'success'
  | 'error'
  | 'crashed'
  | 'running'
  | 'waiting'
  | 'canceled'
  | 'new'
  | 'unknown';

export interface ProviderExecutionError {
  message: string;
  nodeName: string | null;
  nodeType: string | null;
  description: string | null;
  httpCode: number | null;
}

export interface ProviderExecution {
  id: string;
  workflowId: string;
  status: ProviderExecutionStatus;
  rawStatus: string;
  finished: boolean;
  mode: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  waitTill: string | null;
  retryOf: string | null;
  retrySuccessId: string | null;
  error: ProviderExecutionError | null;
  data: unknown;
  /** True when this detail required the explicit reveal opt-in. */
  revealed?: boolean;
}

export interface ProviderPage<T> {
  data: T[];
  nextCursor: string | null;
}

export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
  workflowAccess: boolean;
  executionAccess: boolean;
  providerMeta: Record<string, unknown>;
}

export interface RetryResult {
  newExecutionId: string | null;
  providerStatus: string | null;
  raw: unknown;
}

export interface ActivationResult {
  active: boolean;
  confirmed: boolean;
  mechanism: string;
  raw: unknown;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly label: string;
  capabilities(): ProviderCapabilities;
  testConnection(): Promise<TestConnectionResult>;
  /** Optional: whether the provider accepts time filters on execution listing. */
  supportsExecutionTimeFilters?(): Promise<boolean>;
  listWorkflows(params: { cursor?: string; limit: number }): Promise<ProviderPage<ProviderWorkflow>>;
  getWorkflow(id: string): Promise<ProviderWorkflow>;
  listExecutions(params: {
    cursor?: string;
    limit: number;
    workflowId?: string;
    status?: string;
    startedAfter?: string;
    startedBefore?: string;
  }): Promise<ProviderPage<ProviderExecution>>;
  getExecution(id: string): Promise<ProviderExecution>;
  retryExecution(id: string, options: { loadWorkflow: boolean }): Promise<RetryResult>;
  setWorkflowActive(id: string, active: boolean): Promise<ActivationResult>;
}
