import React, { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  ActionRequestDto,
  ExecutionDetailDto,
  ExecutionDto,
} from '../../shared/types';
import { api, errorText } from '../api';
import {
  Card,
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Modal,
  PageHead,
  Pill,
  StatusPill,
  actionTone,
  formatDateTime,
  formatDuration,
  relativeTime,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

function eventTone(kind: string): string {
  if (kind === 'terminal_state_conflict' || kind === 'error_detail_unavailable') return 'is-danger';
  if (kind === 'ignored_stale_state') return 'is-warn';
  if (kind === 'status_transition') return 'is-info';
  return '';
}

function RelatedTable({ rows }: { rows: ExecutionDto[] }) {
  if (rows.length === 0) return <div className="small muted">No related executions in the window.</div>;
  return (
    <div className="table-wrap" style={{ border: 0 }}>
      <table className="data" style={{ minWidth: 520 }}>
        <thead>
          <tr>
            <th>Execution</th>
            <th>Status</th>
            <th>Started</th>
            <th>Category</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>
                <Link className="table-link mono" to={`/executions/${row.id}`}>
                  #{row.providerExecutionId}
                </Link>
              </td>
              <td><StatusPill status={row.status} /></td>
              <td className="small nowrap">{relativeTime(row.startedAt)}</td>
              <td className="small">{row.errorCategory ? titleCase(row.errorCategory) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ExecutionDetailPage() {
  const { id = '' } = useParams();
  useDocumentTitle('Execution');
  const toast = useToast();
  const navigate = useNavigate();
  const detail = useApi<ExecutionDetailDto>(`/v1/executions/${id}`, { intervalMs: 20_000 });
  const [actionType, setActionType] = useState<'retry_execution' | 'replay_execution' | null>(null);
  const [justification, setJustification] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<unknown>(null);
  const [incidentOpen, setIncidentOpen] = useState(false);
  const [incidentForm, setIncidentForm] = useState({
    title: '',
    summary: '',
    severity: 'high',
    group: [] as string[],
  });
  const suggestions = useApi<{ data: Array<{ execution: ExecutionDto; reason: string }> }>(
    incidentOpen ? `/v1/executions/${id}/suggestions?hours=6` : null,
  );

  const requestAction = async () => {
    if (!detail.data || !actionType) return;
    setBusy(true);
    setActionError(null);
    try {
      const action = await api<ActionRequestDto>('/v1/actions', {
        method: 'POST',
        body: {
          type: actionType,
          environmentId: detail.data.environmentId,
          executionId: detail.data.id,
          justification,
          idempotencyKey: crypto.randomUUID(),
        },
      });
      setActionType(null);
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
      setBusy(false);
    }
  };

  const createIncident = async () => {
    if (!detail.data) return;
    try {
      const incident = await api<{ id: string }>('/v1/incidents', {
        method: 'POST',
        body: {
          environmentId: detail.data.environmentId,
          title: incidentForm.title,
          summary: incidentForm.summary || undefined,
          severity: incidentForm.severity,
          executionIds: [detail.data.id, ...incidentForm.group],
          workflowIds: [detail.data.workflowId],
        },
      });
      toast.push('Incident created with selected evidence');
      navigate(`/incidents/${incident.id}`);
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  if (detail.error) {
    return (
      <div className="stack">
        <PageHead title="Execution" />
        <ErrorState error={detail.error} onRetry={detail.refresh} />
      </div>
    );
  }
  if (!detail.data) return <Loading label="Loading execution evidence…" />;
  const execution = detail.data;
  const canRetry = execution.status === 'error' || execution.status === 'crashed';
  const activeActions = execution.actions.filter((action) =>
    ['awaiting_approval', 'approved', 'executing', 'accepted', 'completed'].includes(action.status),
  );

  return (
    <div className="stack">
      <div>
        <div className="breadcrumb">
          <Link to="/executions">Executions</Link>
          <span>/</span>
          <span className="mono">#{execution.providerExecutionId}</span>
        </div>
        <PageHead
          title={
            <>
              Execution <span className="mono">#{execution.providerExecutionId}</span>{' '}
              <StatusPill status={execution.status} />
              {execution.stuck && <Pill tone="warn">Possibly stuck</Pill>}
            </>
          }
          subtitle={
            <>
              <Link to={`/workflows/${execution.workflowId}`}>{execution.workflowName}</Link> ·{' '}
              {execution.mode ?? 'unknown mode'} · observed {relativeTime(execution.firstSeenAt)}
            </>
          }
          actions={
            <>
              <button className="btn" onClick={detail.refresh}>
                Refresh
              </button>
              <button className="btn" onClick={() => setIncidentOpen(true)}>
                Open incident
              </button>
              <button className="btn" disabled={!canRetry} onClick={() => setActionType('replay_execution')}>
                Replay with current workflow
              </button>
              <button
                className="btn btn-primary"
                disabled={!canRetry}
                onClick={() => setActionType('retry_execution')}
              >
                Retry execution
              </button>
            </>
          }
        />
      </div>

      {!canRetry && (
        <div className="banner banner-info">
          <span>
            Retry and replay are only eligible for <code>error</code> or <code>crashed</code> executions.
            Canceled executions are excluded, and an execution with an active retry request cannot be retried
            again.
          </span>
        </div>
      )}

      {execution.errorMessage && (
        <div className="card" style={{ borderColor: 'color-mix(in srgb, var(--danger) 32%, transparent)' }}>
          <div className="between" style={{ alignItems: 'flex-start' }}>
            <div>
              <div className="kpi-label">Failure evidence</div>
              <h2 style={{ marginTop: 4, color: 'var(--danger)' }}>
                {execution.errorCategory ? titleCase(execution.errorCategory) : 'Unclassified failure'}
              </h2>
              <p className="small" style={{ marginTop: 6, marginBottom: 0 }}>
                {execution.errorMessage}
              </p>
            </div>
            {execution.errorNode && (
              <div className="note small">
                Node: <b>{execution.errorNode}</b>
              </div>
            )}
          </div>
          <div className="tiny muted" style={{ marginTop: 10 }}>
            Error text is provider-supplied untrusted input. It is sanitized, redacted for credential patterns
            and truncated before storage.
          </div>
        </div>
      )}

      <div className="grid grid-2-1">
        <div className="stack">
          <Card title="Execution facts">
            <div className="stat-list">
              <div className="stat">
                <div className="stat-label">Started</div>
                <div className="stat-value" style={{ fontSize: 13 }}>{formatDateTime(execution.startedAt)}</div>
              </div>
              <div className="stat">
                <div className="stat-label">Stopped</div>
                <div className="stat-value" style={{ fontSize: 13 }}>{formatDateTime(execution.stoppedAt)}</div>
              </div>
              <div className="stat">
                <div className="stat-label">Duration</div>
                <div className="stat-value">{formatDuration(execution.durationMs)}</div>
              </div>
              <div className="stat">
                <div className="stat-label">Provider status</div>
                <div className="stat-value" style={{ fontSize: 13 }}>{execution.rawStatus ?? 'unknown'}</div>
              </div>
            </div>
            <div className="divider" />
            <dl className="dl">
              <dt>Internal ID</dt>
              <dd className="mono small">{execution.id}</dd>
              <dt>Provider execution</dt>
              <dd className="mono small">{execution.providerExecutionId}</dd>
              <dt>Workflow</dt>
              <dd><Link to={`/workflows/${execution.workflowId}`}>{execution.workflowName}</Link></dd>
              <dt>Environment</dt>
              <dd><Link to={`/environments/${execution.environmentId}`}>{execution.environmentId}</Link></dd>
              <dt>First observed</dt>
              <dd>{formatDateTime(execution.firstSeenAt)}</dd>
              <dt>Provider updated</dt>
              <dd>{formatDateTime(execution.providerUpdatedAt)}</dd>
              <dt>Retry of</dt>
              <dd className="mono">{execution.retryOf ? `#${execution.retryOf}` : '—'}</dd>
            </dl>
          </Card>

          <Card title="Observed timeline">
            {execution.events.length === 0 ? (
              <EmptyState title="No timeline events" />
            ) : (
              <div className="timeline">
                {execution.events.map((event) => (
                  <div key={event.id} className={`timeline-item ${eventTone(event.kind)}`}>
                    <span className="timeline-dot" aria-hidden="true" />
                    <div className="timeline-body">
                      <div className="timeline-title">
                        {titleCase(event.kind)}
                        {event.fromStatus || event.toStatus ? (
                          <span className="muted" style={{ fontWeight: 400 }}>
                            {' '}
                            {event.fromStatus ?? '∅'} → {event.toStatus ?? '∅'}
                          </span>
                        ) : null}
                      </div>
                      <div className="timeline-meta">{formatDateTime(event.at)}</div>
                      {event.detail !== null && event.detail !== undefined && (
                        <details style={{ marginTop: 4 }}>
                          <summary className="tiny muted" style={{ cursor: 'pointer' }}>
                            Event detail
                          </summary>
                          <div className="code-block" style={{ marginTop: 5 }}>
                            {JSON.stringify(event.detail, null, 2)}
                          </div>
                        </details>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="tiny muted" style={{ marginTop: 10 }}>
              The first terminal provider state is retained. If a provider later reports a different terminal
              state, the conflict is recorded instead of rewriting history.
            </div>
          </Card>

          <Card title="Related executions" actions={<span className="tiny muted">same workflow ± 1h or retry chain</span>}>
            <RelatedTable rows={execution.related} />
          </Card>

          {execution.dataExcerpt !== null && (
            <Card title="Execution data excerpt">
              <div className="banner banner-warn" style={{ marginBottom: 10 }}>
                <span>
                  Execution payloads can contain personal or business data. Storage is opt-in
                  (<code>STORE_EXECUTION_DATA</code>), redacted and truncated.
                </span>
              </div>
              <div className="code-block" style={{ maxHeight: 320, overflow: 'auto' }}>
                {JSON.stringify(execution.dataExcerpt, null, 2)}
              </div>
            </Card>
          )}
        </div>

        <div className="stack">
          <Card title="Operational actions">
            {activeActions.length > 0 && (
              <div className="stack-sm" style={{ marginBottom: 12 }}>
                {activeActions.map((action) => (
                  <Link key={action.id} to={`/approvals/${action.id}`} style={{ color: 'inherit' }}>
                    <div className="note between">
                      <div>
                        <div className="small">{titleCase(action.actionType)}</div>
                        <div className="tiny muted">by {action.requestedByName}</div>
                      </div>
                      <Pill tone={actionTone(action.status)}>{titleCase(action.status)}</Pill>
                    </div>
                  </Link>
                ))}
              </div>
            )}
            <div className="stack-sm">
              <button className="btn btn-primary btn-sm" disabled={!canRetry} onClick={() => setActionType('retry_execution')}>
                Retry original execution
              </button>
              <button className="btn btn-sm" disabled={!canRetry} onClick={() => setActionType('replay_execution')}>
                Replay with current workflow
              </button>
              <div className="tiny muted">
                Retry replays the snapshot the provider holds for this execution. Replay asks the provider to
                use the currently saved workflow, which may be a different version.
              </div>
            </div>
          </Card>

          <Card title="Investigate">
            <div className="stack-sm">
              <button className="btn btn-sm" onClick={() => setIncidentOpen(true)}>
                Group evidence into an incident
              </button>
              <Link className="btn btn-sm" to={`/executions?search=${encodeURIComponent(execution.errorMessage ?? execution.providerExecutionId)}`}>
                Search similar error text
              </Link>
              <Link className="btn btn-sm" to={`/workflows/${execution.workflowId}`}>
                Workflow health and history
              </Link>
            </div>
            <div className="divider" />
            <div className="tiny muted">
              The control plane suggests related failures by workflow, category and time window. It does not
              auto-merge incidents or hide individual execution evidence.
            </div>
          </Card>

          <Card title="Action history">
            {execution.actions.length === 0 ? (
              <div className="small muted">No action requests reference this execution.</div>
            ) : (
              <div className="stack-sm">
                {execution.actions.map((action) => (
                  <Link key={action.id} to={`/approvals/${action.id}`} style={{ color: 'inherit' }}>
                    <div className="between">
                      <span className="small">{titleCase(action.actionType)}</span>
                      <Pill tone={actionTone(action.status)}>{titleCase(action.status)}</Pill>
                    </div>
                    <div className="tiny muted">
                      {action.requestedByName} · {relativeTime(action.createdAt)}
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </Card>
        </div>
      </div>

      <Modal
        open={actionType !== null}
        onClose={() => setActionType(null)}
        title={actionType === 'retry_execution' ? 'Retry execution' : 'Replay with current workflow'}
        footer={
          <>
            <button className="btn" onClick={() => setActionType(null)}>Cancel</button>
            <button className="btn btn-primary" onClick={requestAction} disabled={busy}>
              {busy ? 'Submitting…' : 'Submit action'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <div className="note small">
            {actionType === 'retry_execution'
              ? 'Retry uses the execution snapshot stored by the provider. Side effects may repeat; confirm downstream idempotency.'
              : 'Replay runs the currently saved workflow, not the version that produced this execution. This is a materially different operation from retry.'}
          </div>
          <Field
            label="Justification"
            hint="Included in the audit log and approval decision. Required when policy requires approval."
          >
            <textarea
              className="textarea"
              value={justification}
              onChange={(e) => setJustification(e.target.value)}
              placeholder="Incident reference, expected outcome and blast radius."
            />
          </Field>
          {Boolean(actionError) && <ErrorText error={actionError} />}
          <div className="tiny muted">
            The provider result is recorded honestly: accepted means the provider returned a new execution ID,
            not that the execution succeeded.
          </div>
        </div>
      </Modal>

      <Modal
        open={incidentOpen}
        onClose={() => setIncidentOpen(false)}
        title="Create incident with evidence"
        large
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
          <div className="form-grid">
            <Field label="Title" full>
              <input
                className="input"
                value={incidentForm.title}
                onChange={(e) => setIncidentForm({ ...incidentForm, title: e.target.value })}
                placeholder={`Failure in ${execution.workflowName}`}
                autoFocus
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
            <Field label="Summary" full>
              <textarea
                className="textarea"
                value={incidentForm.summary}
                onChange={(e) => setIncidentForm({ ...incidentForm, summary: e.target.value })}
                placeholder="What is the business impact and what is the current hypothesis?"
              />
            </Field>
          </div>
          <div className="divider" />
          <div className="small" style={{ fontWeight: 600 }}>
            Suggested related failures
          </div>
          <div className="tiny muted">
            Suggestions are based on same workflow, category or time window. Select only evidence you have
            reviewed; the incident records each execution individually.
          </div>
          {suggestions.loading && <Loading label="Finding related failures…" />}
          {Boolean(suggestions.error) && <ErrorState error={suggestions.error} onRetry={suggestions.refresh} />}
          {suggestions.data && suggestions.data.data.length === 0 && (
            <div className="small muted">No related failures were found in the last 6 hours.</div>
          )}
          {suggestions.data && suggestions.data.data.length > 0 && (
            <div className="stack-sm" style={{ maxHeight: 300, overflow: 'auto' }}>
              {suggestions.data.data.map((suggestion) => (
                <label key={suggestion.execution.id} className="checkbox" style={{ alignItems: 'flex-start' }}>
                  <input
                    type="checkbox"
                    checked={incidentForm.group.includes(suggestion.execution.id)}
                    onChange={(e) =>
                      setIncidentForm({
                        ...incidentForm,
                        group: e.target.checked
                          ? [...incidentForm.group, suggestion.execution.id]
                          : incidentForm.group.filter((value) => value !== suggestion.execution.id),
                      })
                    }
                  />
                  <span>
                    <span className="mono">#{suggestion.execution.providerExecutionId}</span> —{' '}
                    {suggestion.execution.errorMessage ?? suggestion.execution.status}
                    <span className="tiny muted" style={{ display: 'block' }}>{suggestion.reason}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
}
