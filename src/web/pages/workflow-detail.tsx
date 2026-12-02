import React, { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  ActionRequestDto,
  ExecutionDto,
  WorkflowDetailResponse,
  WorkflowVersionDto,
} from '../../shared/types';
import { api, errorText } from '../api';
import { useAuth } from '../app';
import {
  Card,
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  HealthPill,
  Loading,
  Modal,
  PageHead,
  Pill,
  StatusPill,
  Tabs,
  actionTone,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatPercent,
  relativeTime,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

export function WorkflowDetailPage() {
  const { id = '' } = useParams();
  useDocumentTitle('Workflow');
  const toast = useToast();
  const navigate = useNavigate();
  const { me } = useAuth();
  const detail = useApi<WorkflowDetailResponse>(`/v1/workflows/${id}`, { intervalMs: 30_000 });
  const [tab, setTab] = useState('overview');
  const executions = useApi<{ data: ExecutionDto[]; total: number; limit: number; offset: number }>(
    `/v1/workflows/${id}/executions?limit=20&offset=0`,
    { intervalMs: 30_000 },
  );
  const [actionOpen, setActionOpen] = useState<'activate_workflow' | 'deactivate_workflow' | null>(null);
  const [justification, setJustification] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [editError, setEditError] = useState<unknown>(null);
  const [editBusy, setEditBusy] = useState(false);

  const workflow = detail.data?.workflow;
  const viewerRole = workflow
    ? me?.user.isAdmin
      ? 'admin'
      : me?.environments.find((env) => env.id === workflow.environmentId)?.role
    : undefined;
  const canOperate =
    viewerRole === 'admin' ||
    viewerRole === 'operator' ||
    viewerRole === 'approver' ||
    viewerRole === 'manager';
  const users = useApi<{ data: Array<{ id: string; name: string; email: string }> }>(
    workflow ? `/v1/environments/${workflow.environmentId}/assignable-users` : null,
  );
  const processes = useApi<{ data: Array<{ id: string; name: string }> }>(
    workflow ? `/v1/business-processes?environmentId=${workflow.environmentId}` : null,
  );
  const [editForm, setEditForm] = useState({
    importance: 'normal',
    description: '',
    tags: '',
    ownerUserId: '',
    businessProcessId: '',
    expectedRunsPerDay: '',
    slaMinutes: '',
  });
  const [incidentForm, setIncidentForm] = useState({ title: '', summary: '', severity: 'high' });

  const openEdit = () => {
    if (!workflow) return;
    setEditForm({
      importance: workflow.importance,
      description: workflow.description ?? '',
      tags: workflow.tags.join(', '),
      ownerUserId: workflow.ownerUserId ?? '',
      businessProcessId: workflow.businessProcessId ?? '',
      expectedRunsPerDay: workflow.expectedRunsPerDay?.toString() ?? '',
      slaMinutes: workflow.slaMinutes?.toString() ?? '',
    });
    setEditError(null);
    setEditOpen(true);
  };

  const saveMetadata = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!workflow) return;
    setEditBusy(true);
    setEditError(null);
    try {
      await api(`/v1/workflows/${workflow.id}`, {
        method: 'PATCH',
        body: {
          importance: editForm.importance,
          description: editForm.description || null,
          tags: editForm.tags
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
          ownerUserId: editForm.ownerUserId || null,
          businessProcessId: editForm.businessProcessId || null,
          expectedRunsPerDay: editForm.expectedRunsPerDay ? Number(editForm.expectedRunsPerDay) : null,
          slaMinutes: editForm.slaMinutes ? Number(editForm.slaMinutes) : null,
        },
      });
      toast.push('Workflow metadata updated');
      setEditOpen(false);
      detail.refresh();
    } catch (err) {
      setEditError(err);
    } finally {
      setEditBusy(false);
    }
  };

  const requestAction = async () => {
    if (!workflow || !actionOpen) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const action = await api<ActionRequestDto>('/v1/actions', {
        method: 'POST',
        body: {
          type: actionOpen,
          environmentId: workflow.environmentId,
          workflowId: workflow.id,
          justification,
          idempotencyKey: crypto.randomUUID(),
        },
      });
      setActionOpen(null);
      setJustification('');
      if (action.status === 'awaiting_approval') {
        toast.push('Action submitted for approval');
        navigate(`/approvals/${action.id}`);
      } else {
        toast.push(`Action ${action.status.replace('_', ' ')}`);
        detail.refresh();
      }
    } catch (err) {
      setActionError(err);
    } finally {
      setActionBusy(false);
    }
  };

  const createIncident = async () => {
    if (!workflow) return;
    try {
      const incident = await api<{ id: string }>('/v1/incidents', {
        method: 'POST',
        body: {
          environmentId: workflow.environmentId,
          title: incidentForm.title,
          summary: incidentForm.summary || undefined,
          severity: incidentForm.severity,
          workflowIds: [workflow.id],
        },
      });
      toast.push('Incident created');
      navigate(`/incidents/${incident.id}`);
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  if (detail.error) {
    return (
      <div className="stack">
        <PageHead title="Workflow" />
        <ErrorState error={detail.error} onRetry={detail.refresh} />
      </div>
    );
  }
  if (!detail.data || !workflow) return <Loading label="Loading workflow…" />;

  const health = workflow.health;
  const versions = detail.data.versions;
  const canActivate = Boolean(workflow?.present && !workflow?.archived && canOperate);

  return (
    <div className="stack">
      <div>
        <div className="breadcrumb">
          <Link to="/environments">Environments</Link>
          <span>/</span>
          <Link to={`/environments/${workflow.environmentId}`}>{workflow.environmentName}</Link>
          <span>/</span>
          <span>{workflow.name}</span>
        </div>
        <PageHead
          title={
            <>
              {workflow.name} <HealthPill state={health.state} />
              <Pill tone={workflow.active ? 'ok' : 'muted'} dot>
                {workflow.active ? 'Active' : 'Inactive'}
              </Pill>
              {!workflow.present && <Pill tone="danger">Missing at provider</Pill>}
            </>
          }
          subtitle={
            <>
              <span>{workflow.description ?? 'No operator description yet.'}</span>
              <span
                className="tiny faint"
                style={{ display: 'block', marginTop: 5, fontFamily: 'var(--font-mono)' }}
              >
                {workflow.environmentName} / {workflow.connectionName} / {workflow.providerWorkflowId}
              </span>
            </>
          }
          actions={
            <>
              <button className="btn" onClick={() => setIncidentOpen(true)}>
                Open incident
              </button>
              <button className="btn" onClick={openEdit}>
                Edit metadata
              </button>
              {workflow.active ? (
                <button
                  className="btn btn-danger"
                  disabled={!canActivate}
                  onClick={() => setActionOpen('deactivate_workflow')}
                >
                  Deactivate
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  disabled={!canActivate}
                  onClick={() => setActionOpen('activate_workflow')}
                >
                  Activate
                </button>
              )}
            </>
          }
        />
      </div>

      <div className="grid grid-4">
        <Card tight>
          <div className="kpi-label">Success rate · 24h</div>
          <div className="kpi-value" style={{ fontSize: 24 }}>{formatPercent(health.successRate)}</div>
          <div className="kpi-meta">{health.executions} executions · {health.failures} failed</div>
        </Card>
        <Card tight>
          <div className="kpi-label">Consecutive failures</div>
          <div className="kpi-value" style={{ fontSize: 24, color: health.consecutiveFailures >= 3 ? 'var(--danger)' : undefined }}>
            {health.consecutiveFailures}
          </div>
          <div className="kpi-meta">Latest terminal state protects against regressions</div>
        </Card>
        <Card tight>
          <div className="kpi-label">p95 duration · 24h</div>
          <div className="kpi-value" style={{ fontSize: 24 }}>{formatDuration(health.p95DurationMs)}</div>
          <div className="kpi-meta">Finished executions only</div>
        </Card>
        <Card tight>
          <div className="kpi-label">Possibly stuck</div>
          <div className="kpi-value" style={{ fontSize: 24 }}>{health.stuckCount}</div>
          <div className="kpi-meta">Running or waiting past the threshold</div>
        </Card>
      </div>

      {health.reasons.length > 0 && (
        <div className="banner banner-warn">
          <strong>Health evidence</strong>
          <span>{health.reasons.join(' · ')}</span>
        </div>
      )}

      <div className="grid grid-2-1">
        <div className="stack">
          <Card flush>
            <Tabs
              active={tab}
              onChange={setTab}
              tabs={[
                { id: 'overview', label: 'Operational detail' },
                { id: 'executions', label: 'Executions', count: executions.data?.total },
                { id: 'history', label: 'Observed history', count: versions.length },
              ]}
            />
            <div style={{ padding: 16 }}>
              {tab === 'overview' && (
                <div className="stack-sm">
                  <div className="stat-list">
                    <div className="stat">
                      <div className="stat-label">Last execution</div>
                      <div className="stat-value" style={{ fontSize: 13 }}>{formatDateTime(health.lastExecutionAt)}</div>
                    </div>
                    <div className="stat">
                      <div className="stat-label">Last success</div>
                      <div className="stat-value" style={{ fontSize: 13 }}>{formatDateTime(health.lastSuccessAt)}</div>
                    </div>
                    <div className="stat">
                      <div className="stat-label">Last failure</div>
                      <div className="stat-value" style={{ fontSize: 13 }}>{formatDateTime(health.lastFailureAt)}</div>
                    </div>
                    <div className="stat">
                      <div className="stat-label">Executions · 24h</div>
                      <div className="stat-value">{formatNumber(detail.data.stats.executions24h)}</div>
                    </div>
                  </div>
                  <div className="divider" />
                  <dl className="dl">
                    <dt>Environment</dt>
                    <dd>
                      <Link to={`/environments/${workflow.environmentId}`}>{workflow.environmentName}</Link>
                    </dd>
                    <dt>Connection</dt>
                    <dd>{workflow.connectionName}</dd>
                    <dt>Provider ID</dt>
                    <dd className="mono">{workflow.providerWorkflowId}</dd>
                    <dt>Importance</dt>
                    <dd>{titleCase(workflow.importance)}</dd>
                    <dt>Owner</dt>
                    <dd>{workflow.ownerName ?? <span className="muted">Unassigned</span>}</dd>
                    <dt>Business process</dt>
                    <dd>{workflow.businessProcessName ?? <span className="muted">Not mapped</span>}</dd>
                    <dt>Operational tags</dt>
                    <dd>
                      {workflow.tags.length === 0 ? (
                        <span className="muted">None</span>
                      ) : (
                        <span className="kv-inline">
                          {workflow.tags.map((tag) => (
                            <span key={tag} className="pill pill-muted pill-sm">{tag}</span>
                          ))}
                        </span>
                      )}
                    </dd>
                    <dt>Provider tags</dt>
                    <dd className="small">{workflow.providerTags.join(', ') || <span className="muted">None</span>}</dd>
                    <dt>Triggers</dt>
                    <dd>{workflow.triggerTypes.join(', ') || <span className="muted">None detected</span>}</dd>
                    <dt>Nodes</dt>
                    <dd>{workflow.nodeCount ?? '—'}</dd>
                    <dt>Expected runs / day</dt>
                    <dd>{workflow.expectedRunsPerDay ?? <span className="muted">Not set</span>}</dd>
                    <dt>SLA</dt>
                    <dd>{workflow.slaMinutes ? `${workflow.slaMinutes} minutes` : <span className="muted">Not set</span>}</dd>
                    <dt>Provider updated</dt>
                    <dd>{formatDateTime(workflow.providerUpdatedAt)}</dd>
                    <dt>Last synchronized</dt>
                    <dd>{formatDateTime(workflow.lastSyncedAt)}</dd>
                  </dl>
                  <div className="tiny muted" style={{ marginTop: 10 }}>
                    Activation semantics come from the provider: recent n8n versions call this publish /
                    unpublish. The action is recorded with the mechanism the provider actually accepted.
                  </div>
                </div>
              )}

              {tab === 'executions' && (
                <div className="stack-sm">
                  <div className="between">
                    <span className="small muted">
                      {executions.data?.total ?? 0} executions in this workflow
                    </span>
                    <Link className="btn btn-sm" to={`/executions?workflowId=${workflow.id}`}>
                      Open in explorer
                    </Link>
                  </div>
                  {Boolean(executions.error) && <ErrorState error={executions.error} onRetry={executions.refresh} />}
                  {executions.loading && !executions.data && <Loading />}
                  {executions.data && executions.data.data.length === 0 && (
                    <EmptyState title="No executions observed">
                      Executions are synchronized from the provider. If this workflow is active but has no
                      executions, check the provider's execution retention settings.
                    </EmptyState>
                  )}
                  {executions.data && executions.data.data.length > 0 && (
                    <div className="table-wrap" style={{ border: 0 }}>
                      <table className="data" style={{ minWidth: 560 }}>
                        <thead>
                          <tr>
                            <th>Execution</th>
                            <th>Status</th>
                            <th>Started</th>
                            <th>Duration</th>
                            <th>Error</th>
                          </tr>
                        </thead>
                        <tbody>
                          {executions.data.data.map((execution) => (
                            <tr key={execution.id}>
                              <td>
                                <Link className="table-link mono" to={`/executions/${execution.id}`}>
                                  #{execution.providerExecutionId}
                                </Link>
                              </td>
                              <td><StatusPill status={execution.status} /></td>
                              <td className="small nowrap">{relativeTime(execution.startedAt)}</td>
                              <td className="small">{formatDuration(execution.durationMs)}</td>
                              <td className="small" style={{ maxWidth: 260 }}>
                                <span className="truncate" style={{ display: 'block' }} title={execution.errorMessage ?? ''}>
                                  {execution.errorMessage ?? '—'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {tab === 'history' && (
                <div className="stack-sm">
                  <div className="small muted">
                    Observed configuration history. The provider's public API does not offer a stable
                    cross-version version-history contract, so the control plane records what it observed and
                    summarizes the diff. This is evidence of change, not a provider-authored audit log.
                  </div>
                  {versions.length === 0 ? (
                    <EmptyState title="No observed versions" />
                  ) : (
                    versions.map((version: WorkflowVersionDto) => (
                      <details key={version.id} className="note">
                        <summary style={{ cursor: 'pointer' }}>
                          <span className="row-tight" style={{ display: 'inline-flex' }}>
                            <Pill tone={version.changeKind === 'first_seen' ? 'info' : 'violet'}>
                              {titleCase(version.changeKind)}
                            </Pill>
                            <span className="small">{version.summary.join(' · ') || 'No detected summary'}</span>
                            <span className="tiny muted">{formatDateTime(version.capturedAt)}</span>
                          </span>
                        </summary>
                        <div className="code-block" style={{ marginTop: 8 }}>
                          {JSON.stringify(version.snapshot, null, 2)}
                        </div>
                        <div className="tiny faint mono" style={{ marginTop: 6 }}>
                          checksum {version.checksum.slice(0, 16)}…
                        </div>
                      </details>
                    ))
                  )}
                </div>
              )}
            </div>
          </Card>
        </div>

        <div className="stack">
          <Card title="Operational context">
            <div className="stack-sm">
              <div className="between">
                <span className="small muted">Owner</span>
                <span className="small">{workflow.ownerName ?? 'Unassigned'}</span>
              </div>
              <div className="between">
                <span className="small muted">Business process</span>
                <span className="small">{workflow.businessProcessName ?? 'Not mapped'}</span>
              </div>
              <div className="between">
                <span className="small muted">Importance</span>
                <Pill
                  tone={
                    workflow.importance === 'critical'
                      ? 'danger'
                      : workflow.importance === 'high'
                        ? 'warn'
                        : 'info'
                  }
                >
                  {titleCase(workflow.importance)}
                </Pill>
              </div>
              <div className="between">
                <span className="small muted">Open incidents</span>
                <span className="small">{detail.data.stats.openIncidents}</span>
              </div>
            </div>
            <div className="divider" />
            <button className="btn btn-sm" onClick={() => setIncidentOpen(true)}>
              Open an incident from this workflow
            </button>
            <div className="tiny muted" style={{ marginTop: 8 }}>
              Incidents link workflow identity to a timeframe, owner and resolution. Link individual failing
              executions from the execution detail page.
            </div>
          </Card>

          <Card title="Actions and governance">
            <div className="stack-sm">
              <div className="small muted">
                Activation is a provider mutation. It is submitted as an action request, validated again at
                execution time, and recorded with an immutable actor/timestamp trail.
              </div>
              {workflow.active ? (
                <button className="btn btn-danger btn-sm" disabled={!canActivate} onClick={() => setActionOpen('deactivate_workflow')}>
                  Request deactivation
                </button>
              ) : (
                <button className="btn btn-primary btn-sm" disabled={!canActivate} onClick={() => setActionOpen('activate_workflow')}>
                  Request activation
                </button>
              )}
              <Link className="btn btn-sm" to="/settings">
                Review approval policy
              </Link>
            </div>
          </Card>
        </div>
      </div>

      <Modal
        open={actionOpen !== null}
        onClose={() => setActionOpen(null)}
        title={actionOpen === 'activate_workflow' ? 'Request workflow activation' : 'Request workflow deactivation'}
        footer={
          <>
            <button className="btn" onClick={() => setActionOpen(null)}>Cancel</button>
            <button className="btn btn-primary" onClick={requestAction} disabled={actionBusy}>
              {actionBusy ? 'Submitting…' : 'Submit action request'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <div className="banner banner-info">
            <span>
              The request is re-validated before dispatch. The action reports <b>unknown</b> rather than
              success when the provider's response is ambiguous.
            </span>
          </div>
          <Field
            label="Justification"
            hint="Required by default when approval is needed. This text is part of the audit record."
          >
            <textarea
              className="textarea"
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
              placeholder="Change ticket, reason and expected impact."
            />
          </Field>
          {Boolean(actionError) && <ErrorText error={actionError} />}
        </div>
      </Modal>

      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="Edit operational metadata"
        large
        footer={
          <>
            <button className="btn" onClick={() => setEditOpen(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={saveMetadata} disabled={editBusy}>
              {editBusy ? 'Saving…' : 'Save metadata'}
            </button>
          </>
        }
      >
        <form className="form-grid" onSubmit={saveMetadata}>
          <Field label="Importance">
            <select
              className="select"
              value={editForm.importance}
              onChange={(e) => setEditForm({ ...editForm, importance: e.target.value })}
            >
              <option value="low">Low</option>
              <option value="normal">Normal</option>
              <option value="high">High</option>
              <option value="critical">Critical</option>
            </select>
          </Field>
          <Field label="Owner">
            <select
              className="select"
              value={editForm.ownerUserId}
              onChange={(e) => setEditForm({ ...editForm, ownerUserId: e.target.value })}
            >
              <option value="">Unassigned</option>
              {(users.data?.data ?? []).map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Business process">
            <select
              className="select"
              value={editForm.businessProcessId}
              onChange={(e) => setEditForm({ ...editForm, businessProcessId: e.target.value })}
            >
              <option value="">Not mapped</option>
              {(processes.data?.data ?? []).map((process) => (
                <option key={process.id} value={process.id}>
                  {process.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Tags" hint="Comma-separated, at most 12. Used for operational filtering.">
            <input
              className="input"
              value={editForm.tags}
              onChange={(e) => setEditForm({ ...editForm, tags: e.target.value })}
              placeholder="production, revenue-path"
            />
          </Field>
          <Field label="Description" full>
            <textarea
              className="textarea"
              value={editForm.description}
              onChange={(e) => setEditForm({ ...editForm, description: e.target.value })}
              placeholder="What breaks in the business if this workflow stops?"
            />
          </Field>
          <Field label="Expected runs / day" hint="Used by no-recent-success alert rules.">
            <input
              className="input"
              type="number"
              min={0}
              step="0.1"
              value={editForm.expectedRunsPerDay}
              onChange={(e) => setEditForm({ ...editForm, expectedRunsPerDay: e.target.value })}
            />
          </Field>
          <Field label="SLA (minutes)" hint="Operational target for a single run.">
            <input
              className="input"
              type="number"
              min={1}
              value={editForm.slaMinutes}
              onChange={(e) => setEditForm({ ...editForm, slaMinutes: e.target.value })}
            />
          </Field>
          {Boolean(editError) && <div className="full"><ErrorText error={editError} /></div>}
        </form>
      </Modal>

      <Modal
        open={incidentOpen}
        onClose={() => setIncidentOpen(false)}
        title="Open incident from workflow"
        footer={
          <>
            <button className="btn" onClick={() => setIncidentOpen(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={createIncident} disabled={!incidentForm.title}>
              Create incident
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <Field label="Title">
            <input
              className="input"
              value={incidentForm.title}
              onChange={(e) => setIncidentForm({ ...incidentForm, title: e.target.value })}
              placeholder="Order sync failing after credential rotation"
              autoFocus
            />
          </Field>
          <Field label="Summary" hint="Facts and impact. Execution evidence can be linked separately.">
            <textarea
              className="textarea"
              value={incidentForm.summary}
              onChange={(e) => setIncidentForm({ ...incidentForm, summary: e.target.value })}
            />
          </Field>
          <Field label="Severity">
            <select
              className="select"
              value={incidentForm.severity}
              onChange={(e) => setIncidentForm({ ...incidentForm, severity: e.target.value })}
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="critical">Critical</option>
            </select>
          </Field>
        </div>
      </Modal>
    </div>
  );
}
