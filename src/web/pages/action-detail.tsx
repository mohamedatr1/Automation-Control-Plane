import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { ActionRequestDto } from '../../shared/types';
import { api, errorText } from '../api';
import {
  Card,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Modal,
  PageHead,
  Pill,
  actionTone,
  formatDateTime,
  relativeTime,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

export function ActionDetailPage() {
  const { id = '' } = useParams();
  const toast = useToast();
  useDocumentTitle('Action request');
  const action = useApi<ActionRequestDto>(`/v1/actions/${id}`, {
    intervalMs: 5000,
  });
  const [decision, setDecision] = useState<'approve' | 'reject' | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const decide = async () => {
    if (!decision) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/actions/${id}/${decision}`, { method: 'POST', body: { note: note || undefined } });
      toast.push(decision === 'approve' ? 'Action approved and queued for dispatch' : 'Action rejected');
      setDecision(null);
      setNote('');
      action.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    try {
      await api(`/v1/actions/${id}/cancel`, { method: 'POST' });
      toast.push('Action cancelled');
      action.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  if (action.error) {
    return (
      <div className="stack">
        <PageHead title="Action request" />
        <ErrorState error={action.error} onRetry={action.refresh} />
      </div>
    );
  }
  if (!action.data) return <Loading label="Loading action request…" />;
  const request = action.data;

  return (
    <div className="stack">
      <div>
        <div className="breadcrumb">
          <Link to="/approvals">Approvals</Link>
          <span>/</span>
          <span>{titleCase(request.actionType)}</span>
        </div>
        <PageHead
          title={
            <>
              {titleCase(request.actionType)}{' '}
              <Pill tone={actionTone(request.status)} dot>{titleCase(request.status)}</Pill>
              {request.requiresApproval && <Pill tone="warn">Approval required</Pill>}
            </>
          }
          subtitle={
            <>
              Requested by {request.requestedByName} {relativeTime(request.createdAt)}
              {request.workflowName ? <> · {request.workflowName}</> : null}
            </>
          }
          actions={
            <>
              <button className="btn" onClick={action.refresh}>Refresh</button>
              {request.status === 'awaiting_approval' && request.canApprove && (
                <>
                  <button className="btn" onClick={() => setDecision('reject')}>Reject</button>
                  <button className="btn btn-primary" onClick={() => setDecision('approve')}>Approve</button>
                </>
              )}
              {request.canCancel && (
                <button className="btn btn-danger" onClick={cancel} disabled={busy}>Cancel request</button>
              )}
            </>
          }
        />
      </div>

      {request.status === 'awaiting_approval' && !request.canApprove && (
        <div className="banner banner-info">
          <span>
            You cannot approve this request. Either you requested it and separation of duties is enforced, or
            your role is below the policy's approver requirement.
          </span>
        </div>
      )}

      {request.status === 'unknown' && (
        <div className="banner banner-warn">
          <strong>Ambiguous provider outcome</strong>
          <span>
            The control plane cannot prove whether the provider applied this request. Verify provider state
            before requesting it again.
          </span>
        </div>
      )}

      <div className="grid grid-2-1">
        <div className="stack">
          <Card title="Request context">
            <dl className="dl">
              <dt>Action</dt>
              <dd>{titleCase(request.actionType)}</dd>
              <dt>Status</dt>
              <dd><Pill tone={actionTone(request.status)}>{titleCase(request.status)}</Pill></dd>
              <dt>Environment</dt>
              <dd><Link to={`/environments/${request.environmentId}`}>{request.environmentId}</Link></dd>
              <dt>Workflow</dt>
              <dd>
                {request.workflowId ? (
                  <Link to={`/workflows/${request.workflowId}`}>{request.workflowName}</Link>
                ) : (
                  <span className="muted">Not workflow-scoped</span>
                )}
              </dd>
              <dt>Connection</dt>
              <dd>{request.connectionName ?? '—'}</dd>
              <dt>Execution</dt>
              <dd>
                {request.executionId ? (
                  <Link to={`/executions/${request.executionId}`}>
                    #{request.providerExecutionId ?? request.executionId}
                  </Link>
                ) : (
                  '—'
                )}
              </dd>
              <dt>Justification</dt>
              <dd style={{ whiteSpace: 'pre-wrap' }}>{request.justification ?? <span className="muted">None</span>}</dd>
              <dt>Requested</dt>
              <dd>{formatDateTime(request.createdAt)}</dd>
              <dt>Requester</dt>
              <dd>{request.requestedByName}</dd>
              <dt>Decision</dt>
              <dd>
                {request.decidedByName
                  ? `${request.decidedByName} · ${formatDateTime(request.decidedAt)}`
                  : request.requiresApproval
                    ? 'Pending approval'
                    : 'Policy did not require approval'}
              </dd>
              <dt>Decision note</dt>
              <dd>{request.decisionNote ?? <span className="muted">None</span>}</dd>
              <dt>Dispatch attempts</dt>
              <dd>{request.attempts}</dd>
              <dt>Completed</dt>
              <dd>{formatDateTime(request.completedAt)}</dd>
            </dl>
          </Card>

          <Card title="Provider result">
            {request.providerResult === null ? (
              <div className="small muted">No provider response recorded yet.</div>
            ) : (
              <div className="code-block">{JSON.stringify(request.providerResult, null, 2)}</div>
            )}
            {Boolean(request.lastError) && (
              <div className="error-state" style={{ marginTop: 10 }}>
                <div>
                  <strong>Last error</strong>
                  <div className="small">{request.lastError}</div>
                </div>
              </div>
            )}
            <div className="divider" />
            <div className="tiny muted">
              A retry action becomes <b>accepted</b> only when the provider returns a new execution ID. It
              becomes <b>completed</b> or <b>failed</b> only after that execution is observed with a terminal
              state. Activation is confirmed with a provider read-back before completion.
            </div>
          </Card>
        </div>

        <div className="stack">
          <Card title="Decision">
            {request.canApprove ? (
              <div className="stack-sm">
                <button className="btn btn-primary" onClick={() => setDecision('approve')}>Approve request</button>
                <button className="btn" onClick={() => setDecision('reject')}>Reject request</button>
                <div className="tiny muted">
                  Approval records your actor identity, note and timestamp. The requester cannot approve their
                  own action unless the environment policy explicitly allows self-approval.
                </div>
              </div>
            ) : (
              <div className="small muted">
                No decision is available to you for this request in its current state. Policy and role checks
                are re-evaluated on the server for every attempt.
              </div>
            )}
          </Card>

          <Card title="Explore">
            <div className="stack-sm">
              {request.workflowId && (
                <Link className="btn btn-sm" to={`/workflows/${request.workflowId}`}>Workflow health</Link>
              )}
              {request.executionId && (
                <Link className="btn btn-sm" to={`/executions/${request.executionId}`}>Original execution</Link>
              )}
              <Link className="btn btn-sm" to="/audit">Audit history</Link>
            </div>
          </Card>
        </div>
      </div>

      <Modal
        open={decision !== null}
        onClose={() => setDecision(null)}
        title={decision === 'approve' ? 'Approve action' : 'Reject action'}
        footer={
          <>
            <button className="btn" onClick={() => setDecision(null)}>Cancel</button>
            <button className={`btn ${decision === 'approve' ? 'btn-primary' : 'btn-danger'}`} onClick={decide} disabled={busy}>
              {busy ? 'Recording…' : decision === 'approve' ? 'Approve and dispatch' : 'Reject request'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <div className="note small">
            {decision === 'approve'
              ? 'Approval queues the action for dispatch. The provider may still reject it, time out, or return an ambiguous outcome. Those outcomes are recorded honestly.'
              : 'Rejection is terminal for this request. The requester can open a new request with new context.'}
          </div>
          <Field label="Decision note" hint="Recommended for both approvals and rejections.">
            <textarea
              className="textarea"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              autoFocus
            />
          </Field>
          {Boolean(error) && <ErrorText error={error} />}
        </div>
      </Modal>
    </div>
  );
}
