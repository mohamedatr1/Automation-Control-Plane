/**
 * Types shared between the API and the web console.
 * These describe wire formats only; the database schema lives in migrations/.
 */

export const ENV_ROLES = ['viewer', 'operator', 'approver', 'manager'] as const;
export type EnvRole = (typeof ENV_ROLES)[number];

export const ROLE_RANK: Record<EnvRole, number> = {
  viewer: 1,
  operator: 2,
  approver: 3,
  manager: 4,
};

export const EXECUTION_STATUSES = [
  'success',
  'error',
  'crashed',
  'running',
  'waiting',
  'canceled',
  'new',
  'unknown',
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const TERMINAL_EXECUTION_STATUSES: ExecutionStatus[] = [
  'success',
  'error',
  'crashed',
  'canceled',
];

export type HealthState = 'healthy' | 'degraded' | 'failing' | 'unknown' | 'paused';

export type Importance = 'low' | 'normal' | 'high' | 'critical';

export type ConnectionStatus =
  | 'pending'
  | 'healthy'
  | 'degraded'
  | 'auth_failed'
  | 'unreachable'
  | 'disabled';

export type ActionType =
  | 'retry_execution'
  | 'replay_execution'
  | 'activate_workflow'
  | 'deactivate_workflow'
  | 'sync_connection';

export type ActionStatus =
  | 'awaiting_approval'
  | 'approved'
  | 'executing'
  | 'accepted'
  | 'completed'
  | 'failed'
  | 'unknown'
  | 'rejected'
  | 'cancelled';

export type IncidentStatus =
  | 'open'
  | 'acknowledged'
  | 'investigating'
  | 'mitigated'
  | 'resolved'
  | 'closed';

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export type AlertRuleType =
  | 'consecutive_failures'
  | 'failure_rate'
  | 'stuck_execution'
  | 'sync_failure'
  | 'no_recent_success';

export type NotificationState =
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'delivered'
  | 'failed'
  | 'unknown';

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export interface EnvironmentRef {
  id: string;
  name: string;
  slug: string;
  teamId: string;
  teamName: string;
  role: EnvRole | 'admin';
  criticality: Severity;
  isSample: boolean;
}

export interface MeResponse {
  user: SessionUser;
  csrfToken: string;
  environments: EnvironmentRef[];
  setupRequired: boolean;
  demoMode: boolean;
}

export interface Page<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export interface EnvironmentDto {
  id: string;
  teamId: string;
  teamName: string;
  name: string;
  slug: string;
  description: string | null;
  criticality: Severity;
  isSample: boolean;
  role: EnvRole | 'admin';
  createdAt: string;
  connectionCount: number;
  workflowCount: number;
  openIncidents: number;
  health: HealthSummaryDto;
}

export interface HealthSummaryDto {
  state: HealthState;
  score: number | null;
  activeWorkflows: number;
  failingWorkflows: number;
  degradedWorkflows: number;
  stuckExecutions: number;
  executions24h: number;
  failures24h: number;
  successRate24h: number | null;
  openIncidents: number;
  lastSyncAt: string | null;
  reasons: string[];
}

export interface ConnectionDto {
  id: string;
  environmentId: string;
  provider: string;
  providerLabel: string;
  name: string;
  baseUrl: string;
  status: ConnectionStatus;
  statusDetail: string | null;
  enabled: boolean;
  lastCheckedAt: string | null;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  capabilities: Record<string, CapabilityDto>;
  createdAt: string;
  providerMeta: {
    apiBase: string | null;
    latencyMs: number | null;
    activationMechanism: string | null;
  };
}

export interface CapabilityDto {
  supported: 'yes' | 'no' | 'unverified';
  implemented: boolean;
  mechanism?: string;
  note?: string;
}

export interface SyncRunDto {
  id: string;
  connectionId: string;
  trigger: 'manual' | 'scheduled';
  status: 'running' | 'success' | 'partial' | 'failed';
  startedAt: string;
  finishedAt: string | null;
  stats: Record<string, number> | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface WorkflowDto {
  id: string;
  environmentId: string;
  environmentName: string;
  connectionId: string;
  connectionName: string;
  providerWorkflowId: string;
  name: string;
  description: string | null;
  active: boolean;
  archived: boolean;
  present: boolean;
  providerUpdatedAt: string | null;
  lastSyncedAt: string | null;
  nodeCount: number | null;
  triggerTypes: string[];
  providerTags: string[];
  tags: string[];
  importance: Importance;
  ownerUserId: string | null;
  ownerName: string | null;
  businessProcessId: string | null;
  businessProcessName: string | null;
  expectedRunsPerDay: number | null;
  slaMinutes: number | null;
  health: WorkflowHealthDto;
}

export interface WorkflowHealthDto {
  state: HealthState;
  successRate: number | null;
  executions: number;
  failures: number;
  consecutiveFailures: number;
  lastExecutionAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  p95DurationMs: number | null;
  stuckCount: number;
  reasons: string[];
}

export interface WorkflowVersionDto {
  id: string;
  capturedAt: string;
  changeKind: string;
  summary: string[];
  checksum: string;
  snapshot: unknown;
}

export interface WorkflowDetailResponse {
  workflow: WorkflowDto;
  versions: WorkflowVersionDto[];
  stats: {
    executions24h: number;
    failures24h: number;
    lastExecutionAt: string | null;
    openIncidents: number;
  };
}

export interface ExecutionDto {
  id: string;
  environmentId: string;
  workflowId: string;
  workflowName: string;
  providerExecutionId: string;
  mode: string | null;
  status: ExecutionStatus;
  rawStatus: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  durationMs: number | null;
  errorCategory: string | null;
  errorNode: string | null;
  errorMessage: string | null;
  retryOf: string | null;
  stuck: boolean;
  firstSeenAt: string;
  providerUpdatedAt: string | null;
  hasData: boolean;
}

export interface ExecutionDetailDto extends ExecutionDto {
  events: Array<{
    id: string;
    at: string;
    kind: string;
    fromStatus: string | null;
    toStatus: string | null;
    detail: unknown;
  }>;
  related: ExecutionDto[];
  dataExcerpt: unknown;
  actions: ActionRequestDto[];
}

export interface IncidentDto {
  id: string;
  environmentId: string;
  environmentName: string;
  title: string;
  summary: string | null;
  severity: Severity;
  status: IncidentStatus;
  assigneeUserId: string | null;
  assigneeName: string | null;
  openedByUserId: string | null;
  openedByName: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  workflows: Array<{ id: string; name: string; importance: Importance }>;
  executionCount: number;
  eventCount: number;
}

export interface IncidentDetailDto extends IncidentDto {
  events: Array<{
    id: string;
    at: string;
    actorLabel: string;
    type: string;
    message: string | null;
    data: unknown;
  }>;
  executions: ExecutionDto[];
}

export interface ActionRequestDto {
  id: string;
  environmentId: string;
  actionType: ActionType;
  status: ActionStatus;
  workflowId: string | null;
  workflowName: string | null;
  connectionId: string | null;
  connectionName: string | null;
  executionId: string | null;
  providerExecutionId: string | null;
  providerNewExecutionId: string | null;
  justification: string | null;
  requestedByUserId: string;
  requestedByName: string;
  requiresApproval: boolean;
  decidedByUserId: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  providerResult: unknown;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  canApprove: boolean;
  canCancel: boolean;
}

export interface AlertRuleDto {
  id: string;
  environmentId: string;
  name: string;
  type: AlertRuleType;
  config: Record<string, number>;
  severity: Severity;
  cooldownMinutes: number;
  enabled: boolean;
  notifyChannelIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AlertEventDto {
  id: string;
  ruleId: string;
  ruleName: string;
  environmentId: string;
  workflowId: string | null;
  workflowName: string | null;
  severity: Severity;
  status: 'open' | 'acknowledged' | 'resolved';
  summary: string;
  triggeredAt: string;
  lastSeenAt: string;
  occurrenceCount: number;
  resolvedAt: string | null;
  notificationCount: number;
  failedNotifications: number;
}

export interface NotificationChannelDto {
  id: string;
  environmentId: string | null;
  name: string;
  kind: 'slack_webhook' | 'generic_webhook';
  enabled: boolean;
  createdAt: string;
  lastDelivery: {
    state: NotificationState;
    at: string;
    error: string | null;
  } | null;
}

export interface NotificationDto {
  id: string;
  alertEventId: string;
  alertSummary: string;
  channelId: string;
  channelName: string;
  state: NotificationState;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  httpStatus: number | null;
  createdAt: string;
  updatedAt: string;
  acceptedAt: string | null;
}

export interface AuditEntryDto {
  id: number;
  at: string;
  actorType: string;
  actorLabel: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  environmentId: string | null;
  metadata: unknown;
  hash: string;
}

export interface UserDto {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  isActive: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  teams: Array<{ id: string; name: string; role: string }>;
  environmentRoles: Array<{ environmentId: string; environmentName: string; role: EnvRole }>;
}

export interface TeamDto {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  environmentCount: number;
  role: 'owner' | 'member' | 'admin';
}

export interface ReportOverviewDto {
  range: { from: string; to: string; days: number };
  totals: {
    executions: number;
    success: number;
    failed: number;
    canceled: number;
    running: number;
    successRate: number | null;
    workflowsActive: number;
    workflowsTotal: number;
    incidentsOpened: number;
    incidentsResolved: number;
    alertEvents: number;
  };
  daily: Array<{
    day: string;
    executions: number;
    success: number;
    failed: number;
    successRate: number | null;
  }>;
  failureCategories: Array<{ category: string; count: number }>;
  topFailingWorkflows: Array<{
    id: string;
    name: string;
    environmentName: string;
    failures: number;
    executions: number;
    successRate: number | null;
  }>;
  incidents: {
    bySeverity: Record<string, number>;
    mttrMinutes: number | null;
    resolvedWithResolution: number;
  };
  recovery: {
    failedExecutions: number;
    recoveredWithin24h: number;
    recoveryRate: number | null;
    note: string;
  };
  notificationHealth: {
    accepted: number;
    failed: number;
    unknown: number;
    pending: number;
  };
  durations: { p50Ms: number | null; p95Ms: number | null };
}
