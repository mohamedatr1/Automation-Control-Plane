import type { EnvRole } from '../../shared/types.js';

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  is_admin: number;
  is_active: number;
  failed_login_count: number;
  locked_until: string | null;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TeamRow {
  id: string;
  name: string;
  slug: string;
  created_at: string;
}

export interface EnvironmentRow {
  id: string;
  team_id: string;
  name: string;
  slug: string;
  description: string | null;
  criticality: 'low' | 'medium' | 'high' | 'critical';
  is_sample: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface EnvironmentAccessRow {
  environment_id: string;
  user_id: string;
  role: EnvRole;
  granted_by: string | null;
  created_at: string;
}

export interface ConnectionRow {
  id: string;
  environment_id: string;
  provider: string;
  name: string;
  base_url: string;
  secret_ciphertext: string;
  secret_key_id: string;
  allow_insecure_tls: number;
  status: 'pending' | 'healthy' | 'degraded' | 'auth_failed' | 'unreachable' | 'disabled';
  status_detail: string | null;
  last_checked_at: string | null;
  last_sync_at: string | null;
  last_sync_status: string | null;
  capabilities_json: string;
  provider_meta_json: string;
  sync_state_json: string;
  is_enabled: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkflowRow {
  id: string;
  environment_id: string;
  connection_id: string;
  provider_workflow_id: string;
  name: string;
  description: string | null;
  is_active: number;
  is_archived: number;
  is_present: number;
  provider_created_at: string | null;
  provider_updated_at: string | null;
  source_checksum: string | null;
  node_count: number | null;
  trigger_types_json: string;
  provider_tags_json: string;
  operational_tags_json: string;
  importance: 'low' | 'normal' | 'high' | 'critical';
  owner_user_id: string | null;
  business_process_id: string | null;
  expected_runs_per_day: number | null;
  sla_minutes: number | null;
  metadata_updated_by: string | null;
  metadata_updated_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  last_synced_at: string;
}

export interface ExecutionRow {
  id: string;
  environment_id: string;
  workflow_id: string;
  connection_id: string;
  provider_execution_id: string;
  mode: string | null;
  status: 'success' | 'error' | 'crashed' | 'running' | 'waiting' | 'canceled' | 'new' | 'unknown';
  raw_status: string | null;
  is_finished: number;
  started_at: string | null;
  stopped_at: string | null;
  duration_ms: number | null;
  error_category: string | null;
  error_node: string | null;
  error_message: string | null;
  error_detail_fetched_at: string | null;
  retry_of: string | null;
  provider_updated_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  data_json: string | null;
  data_truncated: number;
  data_hash: string | null;
}

export interface ApiTokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  read_only: number;
  scopes_json: string;
  created_at: string;
  expires_at: string | null;
  legacy: number;
  rotated_from: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface SyncRunRow {
  id: string;
  connection_id: string;
  environment_id: string;
  trigger: 'manual' | 'scheduled';
  status: 'running' | 'success' | 'partial' | 'failed';
  started_at: string;
  finished_at: string | null;
  stats_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_by: string | null;
}

export interface IncidentRow {
  id: string;
  environment_id: string;
  title: string;
  summary: string | null;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: 'open' | 'acknowledged' | 'investigating' | 'mitigated' | 'resolved' | 'closed';
  assignee_user_id: string | null;
  opened_by_user_id: string | null;
  dedupe_key: string | null;
  resolution: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ActionRequestRow {
  id: string;
  environment_id: string;
  action_type:
    | 'retry_execution'
    | 'replay_execution'
    | 'activate_workflow'
    | 'deactivate_workflow'
    | 'sync_connection';
  status:
    | 'awaiting_approval'
    | 'approved'
    | 'executing'
    | 'accepted'
    | 'completed'
    | 'failed'
    | 'unknown'
    | 'rejected'
    | 'cancelled';
  workflow_id: string | null;
  execution_id: string | null;
  connection_id: string | null;
  provider_execution_id: string | null;
  params_json: string;
  justification: string | null;
  requires_approval: number;
  requested_by: string;
  decided_by: string | null;
  decision_note: string | null;
  decided_at: string | null;
  idempotency_key: string;
  provider_result_json: string | null;
  attempts: number;
  last_error: string | null;
  provider_new_execution_id: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface ActionPolicyRow {
  id: string;
  environment_id: string;
  action_type: ActionRequestRow['action_type'];
  requires_approval: number;
  approver_role: 'approver' | 'manager';
  allow_self_approval: number;
  enabled: number;
  updated_by: string | null;
  updated_at: string;
}

export interface AlertRuleRow {
  id: string;
  environment_id: string;
  name: string;
  type: 'consecutive_failures' | 'failure_rate' | 'stuck_execution' | 'sync_failure' | 'no_recent_success';
  config_json: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  cooldown_minutes: number;
  is_enabled: number;
  notify_channel_ids_json: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AlertEventRow {
  id: string;
  rule_id: string;
  environment_id: string;
  workflow_id: string | null;
  connection_id: string | null;
  execution_id: string | null;
  dedupe_key: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: 'open' | 'acknowledged' | 'resolved';
  summary: string;
  payload_json: string;
  triggered_at: string;
  last_seen_at: string;
  occurrence_count: number;
  cooldown_until: string | null;
  resolved_at: string | null;
}

export interface NotificationChannelRow {
  id: string;
  environment_id: string | null;
  name: string;
  kind: 'slack_webhook' | 'generic_webhook';
  config_ciphertext: string;
  config_key_id: string;
  is_enabled: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface NotificationRow {
  id: string;
  alert_event_id: string;
  channel_id: string;
  state: 'pending' | 'sending' | 'accepted' | 'delivered' | 'failed' | 'unknown';
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  provider_message_id: string | null;
  http_status: number | null;
  response_excerpt: string | null;
  created_at: string;
  updated_at: string;
  accepted_at: string | null;
  delivered_at: string | null;
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
