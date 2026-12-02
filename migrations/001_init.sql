-- Automation Control Plane - initial schema
-- All timestamps are ISO-8601 UTC strings with millisecond precision.
-- Booleans are integers constrained to 0/1.

PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  failed_login_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email));

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ip_hash TEXT,
  user_agent TEXT
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expiry ON sessions (expires_at);

CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','member')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX team_members_user ON team_members (user_id);

CREATE TABLE environments (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT,
  criticality TEXT NOT NULL DEFAULT 'medium' CHECK (criticality IN ('low','medium','high','critical')),
  is_sample INTEGER NOT NULL DEFAULT 0 CHECK (is_sample IN (0,1)),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX environments_team ON environments (team_id);

CREATE TABLE environment_access (
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('viewer','operator','approver','manager')),
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (environment_id, user_id)
);
CREATE INDEX environment_access_user ON environment_access (user_id);

CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_key_id TEXT NOT NULL,
  allow_insecure_tls INTEGER NOT NULL DEFAULT 0 CHECK (allow_insecure_tls IN (0,1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','healthy','degraded','auth_failed','unreachable','disabled')),
  status_detail TEXT,
  last_checked_at TEXT,
  last_sync_at TEXT,
  last_sync_status TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  provider_meta_json TEXT NOT NULL DEFAULT '{}',
  sync_state_json TEXT NOT NULL DEFAULT '{}',
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (environment_id, name)
);
CREATE INDEX connections_environment ON connections (environment_id);

CREATE TABLE business_processes (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  criticality TEXT NOT NULL DEFAULT 'medium' CHECK (criticality IN ('low','medium','high','critical')),
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  UNIQUE (environment_id, name)
);

CREATE TABLE workflows (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  provider_workflow_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0,1)),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0,1)),
  is_present INTEGER NOT NULL DEFAULT 1 CHECK (is_present IN (0,1)),
  provider_created_at TEXT,
  provider_updated_at TEXT,
  source_checksum TEXT,
  node_count INTEGER,
  trigger_types_json TEXT NOT NULL DEFAULT '[]',
  provider_tags_json TEXT NOT NULL DEFAULT '[]',
  operational_tags_json TEXT NOT NULL DEFAULT '[]',
  importance TEXT NOT NULL DEFAULT 'normal' CHECK (importance IN ('low','normal','high','critical')),
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  business_process_id TEXT REFERENCES business_processes(id) ON DELETE SET NULL,
  expected_runs_per_day REAL CHECK (expected_runs_per_day IS NULL OR expected_runs_per_day >= 0),
  sla_minutes INTEGER CHECK (sla_minutes IS NULL OR sla_minutes > 0),
  metadata_updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  metadata_updated_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_synced_at TEXT NOT NULL,
  UNIQUE (connection_id, provider_workflow_id)
);
CREATE INDEX workflows_environment ON workflows (environment_id, is_present);
CREATE INDEX workflows_active ON workflows (environment_id, is_active);
CREATE INDEX workflows_name ON workflows (name);
CREATE INDEX workflows_process ON workflows (business_process_id);

CREATE TABLE workflow_tags (
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (workflow_id, tag)
);
CREATE INDEX workflow_tags_tag ON workflow_tags (tag);

CREATE TABLE workflow_versions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  checksum TEXT NOT NULL,
  provider_version_id TEXT,
  captured_at TEXT NOT NULL,
  change_kind TEXT NOT NULL DEFAULT 'observed',
  summary_json TEXT NOT NULL DEFAULT '[]',
  snapshot_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX workflow_versions_workflow ON workflow_versions (workflow_id, captured_at DESC);

CREATE TABLE executions (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  provider_execution_id TEXT NOT NULL,
  mode TEXT,
  status TEXT NOT NULL CHECK (status IN ('success','error','crashed','running','waiting','canceled','new','unknown')),
  raw_status TEXT,
  is_finished INTEGER NOT NULL DEFAULT 0 CHECK (is_finished IN (0,1)),
  started_at TEXT,
  stopped_at TEXT,
  duration_ms INTEGER,
  error_category TEXT,
  error_node TEXT,
  error_message TEXT,
  error_detail_fetched_at TEXT,
  retry_of TEXT,
  provider_updated_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  data_json TEXT,
  data_truncated INTEGER NOT NULL DEFAULT 0 CHECK (data_truncated IN (0,1)),
  data_hash TEXT,
  UNIQUE (connection_id, provider_execution_id)
);
CREATE INDEX executions_environment_started ON executions (environment_id, started_at DESC);
CREATE INDEX executions_workflow_started ON executions (workflow_id, started_at DESC);
CREATE INDEX executions_status_started ON executions (status, started_at DESC);
CREATE INDEX executions_started ON executions (started_at DESC);
CREATE INDEX executions_retry_of ON executions (connection_id, retry_of);

CREATE TABLE execution_events (
  id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  detail_json TEXT
);
CREATE INDEX execution_events_execution ON execution_events (execution_id, at);

CREATE TABLE sync_runs (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual','scheduled')),
  status TEXT NOT NULL CHECK (status IN ('running','success','partial','failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  stats_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX sync_runs_connection ON sync_runs (connection_id, started_at DESC);

CREATE TABLE incidents (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary TEXT,
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','investigating','mitigated','resolved','closed')),
  assignee_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  opened_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  dedupe_key TEXT,
  resolution TEXT,
  acknowledged_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX incidents_environment ON incidents (environment_id, created_at DESC);
CREATE INDEX incidents_status ON incidents (status, severity);

CREATE TABLE incident_workflows (
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  PRIMARY KEY (incident_id, workflow_id)
);
CREATE INDEX incident_workflows_workflow ON incident_workflows (workflow_id);

CREATE TABLE incident_executions (
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES executions(id) ON DELETE CASCADE,
  PRIMARY KEY (incident_id, execution_id)
);

CREATE TABLE incident_events (
  id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT NOT NULL,
  type TEXT NOT NULL,
  message TEXT,
  data_json TEXT
);
CREATE INDEX incident_events_incident ON incident_events (incident_id, at);

CREATE TABLE action_policies (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL CHECK (action_type IN ('retry_execution','replay_execution','activate_workflow','deactivate_workflow','sync_connection')),
  requires_approval INTEGER NOT NULL DEFAULT 1 CHECK (requires_approval IN (0,1)),
  approver_role TEXT NOT NULL DEFAULT 'approver' CHECK (approver_role IN ('approver','manager')),
  allow_self_approval INTEGER NOT NULL DEFAULT 0 CHECK (allow_self_approval IN (0,1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (environment_id, action_type)
);

CREATE TABLE action_requests (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL CHECK (action_type IN ('retry_execution','replay_execution','activate_workflow','deactivate_workflow','sync_connection')),
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval','approved','executing','accepted','completed','failed','unknown','rejected','cancelled')),
  workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
  execution_id TEXT REFERENCES executions(id) ON DELETE SET NULL,
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  provider_execution_id TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  justification TEXT,
  requires_approval INTEGER NOT NULL,
  requested_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  decision_note TEXT,
  decided_at TEXT,
  idempotency_key TEXT NOT NULL,
  provider_result_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  provider_new_execution_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (environment_id, idempotency_key)
);
CREATE INDEX action_requests_environment ON action_requests (environment_id, created_at DESC);
CREATE INDEX action_requests_status ON action_requests (status);
CREATE INDEX action_requests_requester ON action_requests (requested_by);
-- At most one active/completed retry or replay per execution. Failed, unknown,
-- rejected or cancelled requests free the slot for a deliberate new attempt.
CREATE UNIQUE INDEX action_requests_active_retry
  ON action_requests (execution_id)
  WHERE action_type IN ('retry_execution','replay_execution')
    AND status IN ('awaiting_approval','approved','executing','accepted','completed');

CREATE TABLE approval_decisions (
  id TEXT PRIMARY KEY,
  action_request_id TEXT NOT NULL REFERENCES action_requests(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  note TEXT,
  at TEXT NOT NULL
);
CREATE INDEX approval_decisions_request ON approval_decisions (action_request_id, at);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','system','api')),
  actor_id TEXT,
  actor_label TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  environment_id TEXT,
  ip_hash TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE
);
CREATE INDEX audit_log_at ON audit_log (at DESC);
CREATE INDEX audit_log_actor ON audit_log (actor_id, at DESC);
CREATE INDEX audit_log_target ON audit_log (target_type, target_id);

CREATE TABLE alert_rules (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('consecutive_failures','failure_rate','stuck_execution','sync_failure','no_recent_success')),
  config_json TEXT NOT NULL DEFAULT '{}',
  severity TEXT NOT NULL DEFAULT 'high' CHECK (severity IN ('low','medium','high','critical')),
  cooldown_minutes INTEGER NOT NULL DEFAULT 30 CHECK (cooldown_minutes >= 1),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
  notify_channel_ids_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX alert_rules_environment ON alert_rules (environment_id);

CREATE TABLE alert_events (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  workflow_id TEXT REFERENCES workflows(id) ON DELETE SET NULL,
  connection_id TEXT REFERENCES connections(id) ON DELETE SET NULL,
  execution_id TEXT REFERENCES executions(id) ON DELETE SET NULL,
  dedupe_key TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low','medium','high','critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  triggered_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  cooldown_until TEXT,
  resolved_at TEXT
);
CREATE INDEX alert_events_environment ON alert_events (environment_id, triggered_at DESC);
CREATE UNIQUE INDEX alert_events_dedupe_open ON alert_events (dedupe_key) WHERE status <> 'resolved';

CREATE TABLE notification_channels (
  id TEXT PRIMARY KEY,
  environment_id TEXT REFERENCES environments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('slack_webhook','generic_webhook')),
  config_ciphertext TEXT NOT NULL,
  config_key_id TEXT NOT NULL,
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (environment_id, name)
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  alert_event_id TEXT NOT NULL REFERENCES alert_events(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sending','accepted','delivered','failed','unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at TEXT,
  last_error TEXT,
  provider_message_id TEXT,
  http_status INTEGER,
  response_excerpt TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  accepted_at TEXT,
  delivered_at TEXT,
  UNIQUE (alert_event_id, channel_id)
);
CREATE INDEX notifications_pending ON notifications (state, next_attempt_at);
CREATE INDEX notifications_event ON notifications (alert_event_id);

CREATE TABLE notification_attempts (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted','failed','unknown')),
  http_status INTEGER,
  error TEXT,
  response_excerpt TEXT
);
CREATE INDEX notification_attempts_notification ON notification_attempts (notification_id, attempt);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed','dead','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  run_after TEXT NOT NULL,
  locked_by TEXT,
  locked_at TEXT,
  lease_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX jobs_ready ON jobs (status, run_after);
CREATE UNIQUE INDEX jobs_active_dedupe ON jobs (dedupe_key) WHERE status IN ('pending','running');

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0,1)),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

-- Append-only protection: incident evidence and audit history cannot be
-- rewritten through normal SQL, even by a bug in application code.
CREATE TRIGGER incident_events_no_update BEFORE UPDATE ON incident_events
BEGIN SELECT RAISE(ABORT, 'incident_events is append-only'); END;
CREATE TRIGGER incident_events_no_delete BEFORE DELETE ON incident_events
BEGIN SELECT RAISE(ABORT, 'incident_events is append-only'); END;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
