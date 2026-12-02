import { Link } from 'react-router-dom';
import type { ActionRequestDto, ExecutionDto } from '../../shared/types';
import { useWorkspace } from '../app';
import {
  Card,
  EmptyState,
  ErrorState,
  HealthBar,
  HealthPill,
  Loading,
  Metric,
  PageHead,
  StatusPill,
  Pill,
  actionTone,
  formatNumber,
  formatPercent,
  relativeTime,
  titleCase,
  useDocumentTitle,
} from '../ui';

function FailureRow({ execution }: { execution: ExecutionDto }) {
  return (
    <tr>
      <td>
        <Link className="table-link" to={`/executions/${execution.id}`}>
          {execution.workflowName}
        </Link>
        <div className="cell-sub mono">#{execution.providerExecutionId}</div>
      </td>
      <td>
        <StatusPill status={execution.status} />
      </td>
      <td>
        <span className="pill pill-muted">{execution.errorCategory ? titleCase(execution.errorCategory) : 'Unclassified'}</span>
      </td>
      <td className="small" style={{ maxWidth: 320 }}>
        <div className="truncate" title={execution.errorMessage ?? ''}>
          {execution.errorMessage ?? 'No error detail captured'}
        </div>
      </td>
      <td className="nowrap small muted">{relativeTime(execution.startedAt)}</td>
    </tr>
  );
}

function ApprovalRow({ action }: { action: ActionRequestDto }) {
  return (
    <tr>
      <td>
        <Link className="table-link" to={`/approvals/${action.id}`}>
          {titleCase(action.actionType)}
        </Link>
        <div className="cell-sub">{action.workflowName ?? action.connectionName ?? 'Environment action'}</div>
      </td>
      <td className="small">{action.requestedByName}</td>
      <td className="nowrap small muted">{relativeTime(action.createdAt)}</td>
      <td>
        <Pill tone={actionTone(action.status)} dot>
          {titleCase(action.status)}
        </Pill>
      </td>
    </tr>
  );
}

export function OverviewPage() {
  useDocumentTitle('Overview');
  const { overview, overviewLoading, overviewError, refreshOverview, environments } = useWorkspace();

  if (overviewError) {
    return (
      <div className="stack">
        <PageHead title="Operational overview" subtitle="Health, risk and pending operational work across connected environments." />
        <ErrorState error={overviewError} onRetry={refreshOverview} />
      </div>
    );
  }
  if (overviewLoading && !overview) return <Loading label="Loading operational overview…" />;
  if (!overview) return null;

  if (environments.length === 0) {
    return (
      <div className="stack">
        <PageHead title="Operational overview" subtitle="Connect your first automation environment to begin." />
        <EmptyState
          title="No environments yet"
          action={
            <Link className="btn btn-primary" to="/environments">
              Set up an environment
            </Link>
          }
        >
          An environment groups one or more automation instances and defines who can view, operate and approve
          actions. Setup takes a team name and an n8n URL plus API key.
        </EmptyState>
      </div>
    );
  }

  const { totals } = overview;
  const failingEnvironments = overview.environments.filter((env) => env.health.state === 'failing');
  const successRate =
    overview.environments.reduce(
      (acc, env) => {
        acc.executions += env.health.executions24h;
        acc.failures += env.health.failures24h;
        return acc;
      },
      { executions: 0, failures: 0 },
    );
  const successRateValue =
    successRate.executions > 0
      ? Math.round(((successRate.executions - successRate.failures) / successRate.executions) * 1000) / 10
      : null;

  return (
    <div className="stack">
      <PageHead
        title="Operational overview"
        subtitle="What is running, what is failing, and which operational decisions are waiting for a human."
        actions={
          <button className="btn" onClick={refreshOverview}>
            Refresh
          </button>
        }
      />

      <div className="grid grid-4">
        <Metric
          label="Active workflows"
          value={formatNumber(totals.activeWorkflows)}
          meta={`${totals.environments} environment${totals.environments === 1 ? '' : 's'} connected`}
          to="/workflows"
        />
        <Metric
          label="Failing workflows"
          value={formatNumber(totals.failingWorkflows)}
          tone={totals.failingWorkflows > 0 ? 'danger' : 'ok'}
          meta={
            totals.failingWorkflows > 0
              ? `Across ${failingEnvironments.length} environment${failingEnvironments.length === 1 ? '' : 's'}`
              : 'No repeated failure patterns'
          }
          to="/workflows?health=failing"
        />
        <Metric
          label="Executions · 24h success"
          value={formatPercent(successRateValue)}
          tone={
            successRateValue === null ? 'muted' : successRateValue >= 98 ? 'ok' : successRateValue >= 90 ? 'warn' : 'danger'
          }
          meta={`${formatNumber(successRate.executions)} finished executions observed`}
          to="/executions"
        />
        <Metric
          label="Awaiting operators"
          value={formatNumber(totals.openIncidents + totals.pendingApprovals)}
          tone={totals.openIncidents > 0 ? 'warn' : 'ok'}
          meta={`${totals.openIncidents} open incident(s) · ${totals.pendingApprovals} approval(s) · ${totals.openAlerts} open alert(s)`}
          to="/incidents"
        />
      </div>

      <div className="grid grid-2-1">
        <Card
          title="Environment health"
          actions={
            <Link className="btn btn-sm" to="/environments">
              Manage environments
            </Link>
          }
        >
          <div className="stack-sm">
            {overview.environments.map((env) => (
              <Link
                key={env.id}
                to={`/environments/${env.id}`}
                style={{ color: 'inherit' }}
                className="card tight"
              >
                <div className="between">
                  <div className="row">
                    <strong>{env.name}</strong>
                    <HealthPill state={env.health.state} />
                    {env.isSample && <Pill tone="warn">Sample data</Pill>}
                    <Pill tone="muted">{titleCase(env.role)}</Pill>
                  </div>
                  <span className="small muted">{env.workflowCount} workflows</span>
                </div>
                <div className="row" style={{ marginTop: 10 }}>
                  <HealthBar score={env.health.score} />
                  <span className="small mono">{env.health.score ?? '—'}%</span>
                </div>
                <div className="row" style={{ marginTop: 8, gap: 16 }}>
                  <span className="small muted">
                    {env.health.executions24h} exec · {env.health.failures24h} failed ·{' '}
                    {formatPercent(env.health.successRate24h)}
                  </span>
                  {env.health.stuckExecutions > 0 && (
                    <span className="small" style={{ color: 'var(--warn)' }}>
                      {env.health.stuckExecutions} possibly stuck
                    </span>
                  )}
                  {env.openIncidents > 0 && (
                    <span className="small" style={{ color: 'var(--danger)' }}>
                      {env.openIncidents} open incident(s)
                    </span>
                  )}
                </div>
                {env.health.reasons.length > 0 && (
                  <ul className="reason-list">
                    {env.health.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                )}
              </Link>
            ))}
          </div>
        </Card>

        <Card
          title="Attention queue"
          actions={
            <Link className="btn btn-sm btn-ghost" to="/approvals">
              All approvals
            </Link>
          }
        >
          {overview.pendingApprovalRequests.length === 0 ? (
            <div className="empty-state" style={{ padding: '22px 10px' }}>
              <h3>No pending approvals</h3>
              <p>Sensitive actions are gated by policy. Nothing is waiting for a decision.</p>
            </div>
          ) : (
            <div className="stack-sm">
              {overview.pendingApprovalRequests.map((action) => (
                <Link key={action.id} to={`/approvals/${action.id}`} style={{ color: 'inherit' }}>
                  <div className="note">
                    <div className="between">
                      <strong className="small">{titleCase(action.actionType)}</strong>
                      <Pill tone="warn">Needs approval</Pill>
                    </div>
                    <div className="small muted" style={{ marginTop: 3 }}>
                      {action.workflowName ?? action.connectionName} · requested by {action.requestedByName}
                    </div>
                    <div className="tiny faint" style={{ marginTop: 3 }}>
                      {relativeTime(action.createdAt)}
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          )}
          <div className="divider" />
          <div className="tiny muted">
            Explicit authorization and separation of duties: requesters cannot approve their own actions unless
            policy explicitly allows it.
          </div>
        </Card>
      </div>

      <div className="grid grid-2">
        <Card
          title="Recent failures"
          flush
          actions={
            <Link className="btn btn-sm btn-ghost" to="/executions?status=error">
              Execution explorer
            </Link>
          }
        >
          {overview.recentFailures.length === 0 ? (
            <EmptyState title="No failed executions observed">
              Failures appear here as soon as they are ingested from a connected provider. Ingestion is
              idempotent and deduplicated by provider execution ID.
            </EmptyState>
          ) : (
            <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
              <table className="data">
                <thead>
                  <tr>
                    <th>Workflow</th>
                    <th>Status</th>
                    <th>Category</th>
                    <th>Error</th>
                    <th>When</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.recentFailures.map((execution) => (
                    <FailureRow key={execution.id} execution={execution} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card
          title="Open incidents"
          flush
          actions={
            <Link className="btn btn-sm btn-ghost" to="/incidents">
              Incident queue
            </Link>
          }
        >
          {overview.environments.filter((env) => env.openIncidents > 0).length === 0 ? (
            <EmptyState title="No open incidents">
              Start an incident from any failed execution when a failure needs ownership, a timeline and a
              documented resolution.
            </EmptyState>
          ) : (
            <div className="stack-sm" style={{ padding: 14 }}>
              {overview.environments
                .filter((env) => env.openIncidents > 0)
                .map((env) => (
                  <Link key={env.id} to={`/incidents?environmentId=${env.id}`} style={{ color: 'inherit' }}>
                    <div className="note between">
                      <div>
                        <strong>{env.name}</strong>
                        <div className="small muted">
                          {env.openIncidents} open incident{env.openIncidents === 1 ? '' : 's'} ·{' '}
                          {env.health.stuckExecutions} possibly stuck execution(s)
                        </div>
                      </div>
                      <Pill tone="danger" dot>
                        Needs attention
                      </Pill>
                    </div>
                  </Link>
                ))}
            </div>
          )}
          <div className="divider" style={{ margin: '0 14px 14px' }} />
          <div style={{ padding: '0 14px 14px' }}>
            <div className="tiny muted">
              Incidents group evidence manually. The control plane never merges unrelated failures or hides
              individual execution records.
            </div>
          </div>
        </Card>
      </div>

      <div className="grid grid-3">
        <Card title="Connect another instance">
          <p className="small muted">
            Each connection has its own encrypted credential, health state and capability matrix. n8n is the
            first provider adapter; the core is provider-agnostic.
          </p>
          <Link className="btn btn-sm" to="/environments">
            Manage connections
          </Link>
        </Card>
        <Card title="Tune approval policy">
          <p className="small muted">
            Retry and sync can run directly; replay and activation can require an approver. Policies are
            evaluated and enforced server-side, not in this interface.
          </p>
          <Link className="btn btn-sm" to="/settings">
            Open policies
          </Link>
        </Card>
        <Card title="Prove operational health">
          <p className="small muted">
            Export execution and audit history, verify the audit hash chain, and report recovery metrics with
            honest denominators.
          </p>
          <Link className="btn btn-sm" to="/reports">
            View reports
          </Link>
        </Card>
      </div>
    </div>
  );
}
