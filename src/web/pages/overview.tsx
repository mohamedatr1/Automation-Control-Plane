import { Link } from 'react-router-dom';
import type { ExecutionDto } from '../../shared/types';
import { useWorkspace } from '../app';
import {
  Card,
  EmptyState,
  ErrorState,
  HealthBar,
  HealthPill,
  Loading,
  PageHead,
  Pill,
  StatusPill,
  actionTone,
  formatDateTime,
  formatNumber,
  formatPercent,
  incidentTone,
  relativeTime,
  severityTone,
  titleCase,
  useDocumentTitle,
} from '../ui';

function FailureRow({ execution }: { execution: ExecutionDto }) {
  return (
    <tr>
      <td style={{ minWidth: 190 }}>
        <Link className="table-link" to={`/executions/${execution.id}`}>
          {execution.workflowName}
        </Link>
        <div className="cell-sub mono">#{execution.providerExecutionId}</div>
      </td>
      <td style={{ maxWidth: 760 }}>
        <div className="failure-message" title={execution.errorMessage ?? ''}>
          {execution.errorMessage ?? 'No error detail was available from the provider.'}
        </div>
        <div className="row-tight" style={{ marginTop: 5 }}>
          <Pill tone={execution.errorCategory === 'canceled' ? 'muted' : 'danger'}>
            {execution.errorCategory ? titleCase(execution.errorCategory) : 'Unclassified'}
          </Pill>
          {execution.errorNode && <span className="tiny faint">at {execution.errorNode}</span>}
        </div>
      </td>
      <td className="nowrap" style={{ minWidth: 110 }}>
        <div className="small">{relativeTime(execution.startedAt)}</div>
        <div className="cell-sub">{formatDateTime(execution.startedAt)}</div>
      </td>
      <td className="nowrap">
        <StatusPill status={execution.status} />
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
        <PageHead title="Overview" subtitle="Operational state across connected environments." />
        <ErrorState error={overviewError} onRetry={refreshOverview} />
      </div>
    );
  }
  if (overviewLoading && !overview) return <Loading label="Loading operational state…" />;
  if (!overview) return null;

  if (environments.length === 0) {
    return (
      <div className="stack">
        <PageHead title="Overview" subtitle="Connect your first automation environment to begin." />
        <EmptyState
          title="No environments yet"
          action={
            <Link className="btn btn-primary" to="/environments">
              Set up an environment
            </Link>
          }
        >
          An environment groups automation instances and defines who can view, operate and approve actions.
        </EmptyState>
      </div>
    );
  }

  const { totals } = overview;
  const namedScores = overview.environments
    .map((env) => env.health.score)
    .filter((score): score is number => score !== null);
  const estateScore =
    namedScores.length > 0
      ? Math.round(namedScores.reduce((sum, score) => sum + score, 0) / namedScores.length)
      : null;
  const hasFailingEnvironment = overview.environments.some((env) => env.health.state === 'failing');
  const hasDegradedEnvironment = overview.environments.some((env) => env.health.state === 'degraded');
  const estateState =
    hasFailingEnvironment || totals.failingWorkflows > 0
      ? 'failing'
      : hasDegradedEnvironment ||
          totals.openIncidents > 0 ||
          overview.environments.some((env) => env.health.stuckExecutions > 0)
        ? 'degraded'
        : estateScore === null
          ? 'unknown'
          : 'healthy';
  const stateColor =
    estateState === 'failing'
      ? 'var(--danger)'
      : estateState === 'degraded'
        ? 'var(--warn)'
        : estateState === 'healthy'
          ? 'var(--ok)'
          : 'var(--muted)';

  const executions = overview.environments.reduce(
    (acc, env) => {
      acc.total += env.health.executions24h;
      acc.failures += env.health.failures24h;
      return acc;
    },
    { total: 0, failures: 0 },
  );
  const successRate =
    executions.total > 0
      ? Math.round(((executions.total - executions.failures) / executions.total) * 1000) / 10
      : null;
  const attentionCount = totals.openIncidents + totals.pendingApprovals;
  const attentionRows =
    overview.openIncidentList.length + overview.pendingApprovalRequests.length + (totals.openAlerts > 0 ? 1 : 0);

  return (
    <div className="stack">
      <PageHead
        title="Overview"
        subtitle="What is running, what is failing, and which operational decisions are waiting for a human."
        actions={
          <>
            <span className="eyebrow" style={{ marginRight: 4 }}>
              Updated {relativeTime(overview.generatedAt)}
            </span>
            <button className="btn" onClick={refreshOverview}>
              Refresh
            </button>
          </>
        }
      />

      <section className="status-band" aria-label="Estate status">
        <div className="status-band-score">
          <div className="eyebrow">Estate health</div>
          <div className="status-score" style={{ color: stateColor }}>
            <span>{estateScore ?? '—'}</span>
            <span>/100</span>
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <Pill
              tone={
                estateState === 'failing'
                  ? 'danger'
                  : estateState === 'degraded'
                    ? 'warn'
                    : estateState === 'healthy'
                      ? 'ok'
                      : 'muted'
              }
              dot
            >
              {titleCase(estateState)}
            </Pill>
            <span className="small muted">
              {environments.length} environment{environments.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="tiny faint" style={{ marginTop: 8 }}>
            Average workflow health across accessible environments.
          </div>
        </div>
        <div className="status-band-metrics">
          <div className="status-metric">
            <div className="status-metric-label">Active workflows</div>
            <div className="status-metric-value">{formatNumber(totals.activeWorkflows)}</div>
            <div className="status-metric-meta">{formatNumber(totals.failingWorkflows)} failing repeatedly</div>
          </div>
          <div className="status-metric">
            <div className="status-metric-label">Executions · 24h</div>
            <div className="status-metric-value">{formatNumber(executions.total)}</div>
            <div className="status-metric-meta">{formatNumber(executions.failures)} failed</div>
          </div>
          <div className="status-metric">
            <div className="status-metric-label">Success rate · 24h</div>
            <div
              className="status-metric-value"
              style={{
                color:
                  successRate === null
                    ? undefined
                    : successRate >= 98
                      ? 'var(--ok)'
                      : successRate >= 90
                        ? 'var(--warn)'
                        : 'var(--danger)',
              }}
            >
              {formatPercent(successRate)}
            </div>
            <div className="status-metric-meta">Canceled and in-flight excluded</div>
          </div>
          <div className="status-metric">
            <div className="status-metric-label">Needs attention</div>
            <div className="status-metric-value" style={{ color: attentionCount > 0 ? 'var(--warn)' : undefined }}>
              {formatNumber(attentionCount)}
            </div>
            <div className="status-metric-meta">
              {totals.openIncidents} incident{totals.openIncidents === 1 ? '' : 's'} · {totals.pendingApprovals}{' '}
              approval{totals.pendingApprovals === 1 ? '' : 's'} · {totals.openAlerts} alert
              {totals.openAlerts === 1 ? '' : 's'}
            </div>
          </div>
        </div>
      </section>

      <div className="overview-grid">
        <Card
          title="Needs attention"
          actions={
            <Link className="btn btn-sm btn-ghost" to="/incidents">
              Incident queue
            </Link>
          }
        >
          {attentionRows === 0 ? (
            <div className="row" style={{ padding: '10px 0 6px' }}>
              <Pill tone="ok" dot>
                All clear
              </Pill>
              <span className="small muted">No open incidents, pending approvals or open alert events.</span>
            </div>
          ) : (
            <div className="attention-list">
              {overview.openIncidentList.map((incident) => (
                <Link key={incident.id} to={`/incidents/${incident.id}`} className="attention-row">
                  <span className="attention-kind">Incident</span>
                  <div style={{ minWidth: 0 }}>
                    <div className="attention-title">{incident.title}</div>
                    <div className="attention-meta">
                      {incident.environment_name} · {titleCase(incident.severity)} · updated{' '}
                      {relativeTime(incident.updated_at)}
                    </div>
                  </div>
                  <div className="row-tight">
                    <Pill tone={incidentTone(incident.status)}>{titleCase(incident.status)}</Pill>
                    <span className="attention-arrow" aria-hidden="true">
                      →
                    </span>
                  </div>
                </Link>
              ))}
              {overview.pendingApprovalRequests.map((action) => (
                <Link key={action.id} to={`/approvals/${action.id}`} className="attention-row">
                  <span className="attention-kind">Approval</span>
                  <div style={{ minWidth: 0 }}>
                    <div className="attention-title">{titleCase(action.actionType)}</div>
                    <div className="attention-meta">
                      {action.workflowName ?? action.connectionName ?? 'Environment action'} · requested by{' '}
                      {action.requestedByName} {relativeTime(action.createdAt)}
                    </div>
                  </div>
                  <div className="row-tight">
                    <Pill tone={actionTone(action.status)}>{titleCase(action.status)}</Pill>
                    <span className="attention-arrow" aria-hidden="true">
                      →
                    </span>
                  </div>
                </Link>
              ))}
              {totals.openAlerts > 0 && (
                <Link to="/alerts" className="attention-row">
                  <span className="attention-kind">Alerts</span>
                  <div style={{ minWidth: 0 }}>
                    <div className="attention-title">
                      {totals.openAlerts} open alert event{totals.openAlerts === 1 ? '' : 's'}
                    </div>
                    <div className="attention-meta">Review routing, cooldowns and delivery state.</div>
                  </div>
                  <span className="attention-arrow" aria-hidden="true">
                    →
                  </span>
                </Link>
              )}
            </div>
          )}
        </Card>

        <Card
          title="Environment health"
          actions={
            <Link className="btn btn-sm btn-ghost" to="/environments">
              Manage
            </Link>
          }
        >
          <div>
            {overview.environments.map((env) => (
              <Link key={env.id} to={`/environments/${env.id}`} className="env-health-row" style={{ color: 'inherit' }}>
                <div className="env-health-top">
                  <div className="env-health-name">
                    <span>{env.name}</span>
                    <HealthPill state={env.health.state} />
                    {env.isSample && <Pill tone="warn">Sample</Pill>}
                  </div>
                  <span className="mono small" style={{ color: 'var(--muted)' }}>
                    {env.health.score ?? '—'}%
                  </span>
                </div>
                <div className="health-line" style={{ marginTop: 9 }}>
                  <HealthBar score={env.health.score} />
                  <span className="tiny faint nowrap">
                    {formatPercent(env.health.successRate24h)} success
                  </span>
                </div>
                <div className="env-health-meta">
                  <span>
                    <b>{env.workflowCount}</b> workflows
                  </span>
                  <span>
                    <b>{env.health.failingWorkflows}</b> failing
                  </span>
                  <span>
                    <b>{env.health.stuckExecutions}</b> stuck
                  </span>
                  <span>
                    <b>{env.openIncidents}</b> incidents
                  </span>
                </div>
              </Link>
            ))}
          </div>
        </Card>
      </div>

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
            Failures appear as soon as they are ingested from a connected provider. Ingestion is idempotent and
            deduplicated by provider execution ID.
          </EmptyState>
        ) : (
          <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
            <table className="data overview-failures">
              <thead>
                <tr>
                  <th>Workflow</th>
                  <th>Failure</th>
                  <th>When</th>
                  <th>Status</th>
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

      <div className="next-grid">
        <Link className="next-card" to="/environments">
          <div>
            <div className="next-card-title">
              <span>Connect an instance</span>
              <span className="faint" aria-hidden="true">
                →
              </span>
            </div>
            <div className="next-card-desc">
              Each connection has its own encrypted credential, health state, sync watermark and capability
              matrix.
            </div>
          </div>
        </Link>
        <Link className="next-card" to="/alerts">
          <div>
            <div className="next-card-title">
              <span>Route alerts</span>
              <span className="faint" aria-hidden="true">
                →
              </span>
            </div>
            <div className="next-card-desc">
              Configure failure thresholds, cooldowns and Slack or signed webhook delivery with auditable
              attempts.
            </div>
          </div>
        </Link>
        <Link className="next-card" to="/reports">
          <div>
            <div className="next-card-title">
              <span>Prove operational health</span>
              <span className="faint" aria-hidden="true">
                →
              </span>
            </div>
            <div className="next-card-desc">
              Export execution and audit history, verify the hash chain, and report recovery with honest
              denominators.
            </div>
          </div>
        </Link>
      </div>

      <div className="tiny faint" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <span>{formatNumber(totals.activeWorkflows)} active workflows</span>
        <span>·</span>
        <span>{formatNumber(totals.openIncidents)} open incidents</span>
        <span>·</span>
        <span>{formatNumber(totals.pendingApprovals)} pending approvals</span>
        <span>·</span>
        <span>{formatNumber(totals.openAlerts)} open alert events</span>
      </div>
    </div>
  );
}
