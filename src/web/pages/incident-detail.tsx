import React, { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { IncidentDetailDto, IncidentStatus } from '../../shared/types';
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
  formatDateTime,
  incidentTone,
  relativeTime,
  severityTone,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

const NEXT_STATUS: Record<string, Array<{ value: IncidentStatus; label: string }>> = {
  open: [
    { value: 'acknowledged', label: 'Acknowledge' },
    { value: 'investigating', label: 'Start investigating' },
    { value: 'resolved', label: 'Resolve' },
  ],
  acknowledged: [
    { value: 'investigating', label: 'Start investigating' },
    { value: 'resolved', label: 'Resolve' },
  ],
  investigating: [
    { value: 'mitigated', label: 'Mark mitigated' },
    { value: 'resolved', label: 'Resolve' },
  ],
  mitigated: [{ value: 'resolved', label: 'Resolve' }],
  resolved: [{ value: 'closed', label: 'Close' }],
  closed: [],
};

export function IncidentDetailPage() {
  const { id = '' } = useParams();
  const toast = useToast();
  useDocumentTitle('Incident');
  const detail = useApi<IncidentDetailDto>(`/v1/incidents/${id}`, { intervalMs: 30_000 });
  const incident = detail.data;
  const users = useApi<{ data: Array<{ id: string; name: string; email: string }> }>(
    incident ? `/v1/environments/${incident.environmentId}/assignable-users` : null,
  );
  const [note, setNote] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [resolveOpen, setResolveOpen] = useState(false);
  const [resolution, setResolution] = useState('');
  const [editForm, setEditForm] = useState({
    title: '',
    summary: '',
    severity: 'medium',
    assigneeUserId: '',
  });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [attachId, setAttachId] = useState('');

  const openEdit = () => {
    if (!incident) return;
    setEditForm({
      title: incident.title,
      summary: incident.summary ?? '',
      severity: incident.severity,
      assigneeUserId: incident.assigneeUserId ?? '',
    });
    setError(null);
    setEditOpen(true);
  };

  const patch = async (body: Record<string, unknown>, success: string) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/incidents/${id}`, { method: 'PATCH', body });
      toast.push(success);
      detail.refresh();
      return true;
    } catch (err) {
      setError(err);
      toast.push(errorText(err), 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const addNote = async () => {
    if (!note.trim()) return;
    setNoteBusy(true);
    try {
      await api(`/v1/incidents/${id}/notes`, { method: 'POST', body: { message: note } });
      setNote('');
      toast.push('Note appended to the immutable incident timeline');
      detail.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    } finally {
      setNoteBusy(false);
    }
  };

  if (detail.error) {
    return (
      <div className="stack">
        <PageHead title="Incident" />
        <ErrorState error={detail.error} onRetry={detail.refresh} />
      </div>
    );
  }
  if (!incident) return <Loading label="Loading incident…" />;

  return (
    <div className="stack">
      <div>
        <div className="breadcrumb">
          <Link to="/incidents">Incidents</Link>
          <span>/</span>
          <span>{incident.title}</span>
        </div>
        <PageHead
          title={
            <>
              {incident.title} <Pill tone={severityTone(incident.severity)}>{titleCase(incident.severity)}</Pill>
              <Pill tone={incidentTone(incident.status)} dot>{titleCase(incident.status)}</Pill>
            </>
          }
          subtitle={
            <>
              {incident.environmentName} · opened {relativeTime(incident.createdAt)} by{' '}
              {incident.openedByName ?? 'unknown'} · {incident.executionCount} linked execution(s)
            </>
          }
          actions={
            <>
              <button className="btn" onClick={detail.refresh}>Refresh</button>
              <button className="btn" onClick={openEdit}>Edit incident</button>
              {(NEXT_STATUS[incident.status] ?? []).map((next) => (
                <button
                  key={next.value}
                  className={`btn ${next.value === 'resolved' || next.value === 'closed' ? 'btn-primary' : ''}`.trim()}
                  disabled={busy}
                  onClick={() => {
                    if (next.value === 'resolved' || next.value === 'closed') {
                      setResolution(incident.resolution ?? '');
                      setResolveOpen(true);
                    } else {
                      void patch({ status: next.value }, `Incident ${next.value}`);
                    }
                  }}
                >
                  {next.label}
                </button>
              ))}
            </>
          }
        />
      </div>

      {Boolean(error) && <ErrorText error={error} />}

      {incident.resolution && (
        <div className="banner banner-info">
          <strong>Resolution</strong>
          <span>{incident.resolution}</span>
        </div>
      )}

      <div className="grid grid-2-1">
        <div className="stack">
          <Card title="Investigation timeline" flush>
            <div style={{ padding: 16 }}>
              <div className="stack-sm" style={{ marginBottom: 18 }}>
                <Field label="Add a note" hint="Notes are append-only. Corrections should be new notes.">
                  <textarea
                    className="textarea"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="What changed, what you checked, what you decided."
                  />
                </Field>
                <div>
                  <button className="btn btn-primary btn-sm" onClick={addNote} disabled={noteBusy || !note.trim()}>
                    {noteBusy ? 'Adding…' : 'Add note'}
                  </button>
                </div>
              </div>
              {incident.events.length === 0 ? (
                <EmptyState title="No timeline entries" />
              ) : (
                <div className="timeline">
                  {incident.events.map((event) => (
                    <div
                      key={event.id}
                      className={`timeline-item ${
                        event.type === 'resolved' ? 'is-ok' : event.type === 'note' ? 'is-info' : ''
                      }`.trim()}
                    >
                      <span className="timeline-dot" aria-hidden="true" />
                      <div className="timeline-body">
                        <div className="timeline-title">
                          {titleCase(event.type)}{' '}
                          <span className="muted" style={{ fontWeight: 400 }}>· {event.actorLabel}</span>
                        </div>
                        <div className="timeline-meta">{formatDateTime(event.at)}</div>
                        {event.message && <div className="note" style={{ marginTop: 6 }}>{event.message}</div>}
                        {event.data !== null && event.data !== undefined && (
                          <details style={{ marginTop: 4 }}>
                            <summary className="tiny muted" style={{ cursor: 'pointer' }}>Event data</summary>
                            <div className="code-block" style={{ marginTop: 5 }}>
                              {JSON.stringify(event.data, null, 2)}
                            </div>
                          </details>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Card>

          <Card title="Linked executions" flush>
            {incident.executions.length === 0 ? (
              <EmptyState title="No executions linked yet">
                Open a failed execution and use “Group evidence into an incident”, or attach an execution by
                internal ID on the right.
              </EmptyState>
            ) : (
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>Execution</th>
                      <th>Status</th>
                      <th>Started</th>
                      <th>Failure</th>
                    </tr>
                  </thead>
                  <tbody>
                    {incident.executions.map((execution) => (
                      <tr key={execution.id}>
                        <td>
                          <Link className="table-link mono" to={`/executions/${execution.id}`}>
                            #{execution.providerExecutionId}
                          </Link>
                          <div className="cell-sub">{execution.workflowName}</div>
                        </td>
                        <td><StatusPill status={execution.status} /></td>
                        <td className="small nowrap">{relativeTime(execution.startedAt)}</td>
                        <td className="small" style={{ maxWidth: 300 }}>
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
          </Card>
        </div>

        <div className="stack">
          <Card title="Ownership and status">
            <dl className="dl">
              <dt>Severity</dt>
              <dd><Pill tone={severityTone(incident.severity)}>{titleCase(incident.severity)}</Pill></dd>
              <dt>Status</dt>
              <dd><Pill tone={incidentTone(incident.status)}>{titleCase(incident.status)}</Pill></dd>
              <dt>Assignee</dt>
              <dd>{incident.assigneeName ?? <span className="muted">Unassigned</span>}</dd>
              <dt>Opened</dt>
              <dd>{formatDateTime(incident.createdAt)}</dd>
              <dt>Updated</dt>
              <dd>{formatDateTime(incident.updatedAt)}</dd>
              <dt>Resolved</dt>
              <dd>{formatDateTime(incident.resolvedAt)}</dd>
              <dt>Environment</dt>
              <dd><Link to={`/environments/${incident.environmentId}`}>{incident.environmentName}</Link></dd>
            </dl>
            <div className="divider" />
            <div className="label">Affected workflows</div>
            <div className="stack-sm" style={{ marginTop: 6 }}>
              {incident.workflows.length === 0 ? (
                <span className="small muted">No workflows linked</span>
              ) : (
                incident.workflows.map((workflow) => (
                  <Link key={workflow.id} className="small" to={`/workflows/${workflow.id}`}>
                    {workflow.name} <span className="muted">({titleCase(workflow.importance)})</span>
                  </Link>
                ))
              )}
            </div>
          </Card>

          <Card title="Summary">
            <div className="small" style={{ whiteSpace: 'pre-wrap' }}>
              {incident.summary ?? <span className="muted">No summary recorded.</span>}
            </div>
          </Card>

          <Card title="Attach evidence">
            <Field label="Execution internal ID" hint="Copy it from an execution detail page.">
              <input
                className="input"
                value={attachId}
                onChange={(e) => setAttachId(e.target.value)}
                placeholder="ex_…"
              />
            </Field>
            <button
              className="btn btn-sm"
              style={{ marginTop: 8 }}
              disabled={!attachId}
              onClick={async () => {
                try {
                  await api(`/v1/incidents/${id}/link-execution`, {
                    method: 'POST',
                    body: { executionId: attachId },
                  });
                  setAttachId('');
                  toast.push('Execution linked');
                  detail.refresh();
                } catch (err) {
                  toast.push(errorText(err), 'error');
                }
              }}
            >
              Link execution
            </button>
            <div className="tiny muted" style={{ marginTop: 8 }}>
              Linking validates that the execution belongs to the same environment. The original execution
              record is never altered.
            </div>
          </Card>

          <Card title="Governance">
            <div className="tiny muted">
              Incident events are append-only at the database level. Status, severity and assignment changes are
              recorded as new timeline entries and in the immutable audit log.
            </div>
          </Card>
        </div>
      </div>

      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="Edit incident"
        footer={
          <>
            <button className="btn" onClick={() => setEditOpen(false)}>Cancel</button>
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={async () => {
                const ok = await patch(
                  {
                    title: editForm.title,
                    summary: editForm.summary || null,
                    severity: editForm.severity,
                    assigneeUserId: editForm.assigneeUserId || null,
                  },
                  'Incident updated',
                );
                if (ok) setEditOpen(false);
              }}
            >
              {busy ? 'Saving…' : 'Save changes'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="Title" full>
            <input
              className="input"
              value={editForm.title}
              onChange={(e) => setEditForm({ ...editForm, title: e.target.value })}
            />
          </Field>
          <Field label="Severity">
            <select
              className="select"
              value={editForm.severity}
              onChange={(e) => setEditForm({ ...editForm, severity: e.target.value })}
            >
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </Field>
          <Field label="Assignee">
            <select
              className="select"
              value={editForm.assigneeUserId}
              onChange={(e) => setEditForm({ ...editForm, assigneeUserId: e.target.value })}
            >
              <option value="">Unassigned</option>
              {(users.data?.data ?? []).map((user) => (
                <option key={user.id} value={user.id}>{user.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Summary" full>
            <textarea
              className="textarea"
              value={editForm.summary}
              onChange={(e) => setEditForm({ ...editForm, summary: e.target.value })}
            />
          </Field>
        </div>
      </Modal>

      <Modal
        open={resolveOpen}
        onClose={() => setResolveOpen(false)}
        title="Resolve incident"
        footer={
          <>
            <button className="btn" onClick={() => setResolveOpen(false)}>Cancel</button>
            <button
              className="btn btn-primary"
              disabled={busy || !resolution.trim()}
              onClick={async () => {
                const ok = await patch(
                  { status: 'resolved', resolution },
                  'Incident resolved with a recorded resolution',
                );
                if (ok) setResolveOpen(false);
              }}
            >
              {busy ? 'Resolving…' : 'Resolve incident'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <p className="small muted">
            A resolution summary is required. It should state what was actually done, whether recovery was
            confirmed, and any residual risk.
          </p>
          <Field label="Resolution">
            <textarea
              className="textarea"
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
              placeholder="Root cause, remediation, verification and follow-up."
              autoFocus
            />
          </Field>
          {Boolean(error) && <ErrorText error={error} />}
        </div>
      </Modal>
    </div>
  );
}
