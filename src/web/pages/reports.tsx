import { useState } from 'react';
import type { ReportOverviewDto } from '../../shared/types';
import { downloadUrl } from '../api';
import { useWorkspace } from '../app';
import {
  Card,
  DailyBarChart,
  EmptyState,
  ErrorState,
  Loading,
  Metric,
  PageHead,
  Pill,
  formatDuration,
  formatNumber,
  formatPercent,
  titleCase,
  useApi,
  useDocumentTitle,
} from '../ui';

export function ReportsPage() {
  useDocumentTitle('Reports');
  const { selectedEnvId, environments } = useWorkspace();
  const [days, setDays] = useState(30);
  const envId = selectedEnvId;
  const { data, error, loading, refresh } = useApi<ReportOverviewDto>(
    `/v1/reports/overview?days=${days}${envId ? `&environmentId=${envId}` : ''}`,
    { intervalMs: 60_000 },
  );

  const exportQuery = `days=${days}${envId ? `&environmentId=${envId}` : ''}`;

  return (
    <div className="stack">
      <PageHead
        title="Operational reports"
        subtitle="Metrics are derived from observed executions and incidents. Semantics are explicit: execution success rate, workflow health, incident MTTR and observed recovery are different measures."
        actions={
          <>
            <select className="select" value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 130 }}>
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
              <option value={365}>Last 365 days</option>
            </select>
            <button className="btn" onClick={refresh}>Refresh</button>
            <a className="btn" href={downloadUrl(`/v1/reports/executions.csv?${exportQuery}`)}>
              Export executions CSV
            </a>
            <a className="btn" href={downloadUrl(`/v1/reports/audit.csv?${exportQuery}`)}>
              Export audit CSV
            </a>
          </>
        }
      />

      {Boolean(error) && <ErrorState error={error} onRetry={refresh} />}
      {loading && !data && <Loading label="Calculating operational metrics…" />}
      {data && (
        <>
          <div className="grid grid-4">
            <Metric
              label="Execution success rate"
              value={formatPercent(data.totals.successRate)}
              meta={`${formatNumber(data.totals.success)} succeeded · ${formatNumber(data.totals.failed)} failed`}
              tone={
                data.totals.successRate === null
                  ? 'muted'
                  : data.totals.successRate >= 98
                    ? 'ok'
                    : data.totals.successRate >= 90
                      ? 'warn'
                      : 'danger'
              }
            />
            <Metric
              label="Executions observed"
              value={formatNumber(data.totals.executions)}
              meta={`${formatNumber(data.totals.canceled)} canceled · ${formatNumber(data.totals.running)} in flight`}
            />
            <Metric
              label="Incident MTTR"
              value={data.incidents.mttrMinutes === null ? '—' : formatDuration(data.incidents.mttrMinutes * 60_000)}
              meta={`${data.totals.incidentsOpened} opened · ${data.totals.incidentsResolved} resolved in range`}
            />
            <Metric
              label="Observed recovery"
              value={formatPercent(data.recovery.recoveryRate)}
              meta={`${formatNumber(data.recovery.recoveredWithin24h)} of ${formatNumber(data.recovery.failedExecutions)} failures had a later success ≤24h`}
              tone="info"
            />
          </div>

          <Card title="Daily execution volume" actions={<span className="tiny muted">{data.range.days} day window</span>}>
            {data.daily.every((day) => day.executions === 0) ? (
              <EmptyState title="No executions in this range">
                Connect a provider and synchronize, or choose a different reporting window.
              </EmptyState>
            ) : (
              <DailyBarChart data={data.daily} />
            )}
          </Card>

          <div className="grid grid-2">
            <Card title="Failure categories" flush>
              {data.failureCategories.length === 0 ? (
                <EmptyState title="No failures in range" />
              ) : (
                <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                  <table className="data">
                    <thead>
                      <tr><th>Category</th><th>Failures</th><th>Share</th></tr>
                    </thead>
                    <tbody>
                      {data.failureCategories.map((category) => {
                        const total = data.failureCategories.reduce((acc, c) => acc + c.count, 0);
                        return (
                          <tr key={category.category}>
                            <td className="cell-main">{titleCase(category.category)}</td>
                            <td className="num">{formatNumber(category.count)}</td>
                            <td className="num">{formatPercent((category.count / total) * 100)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card title="Top failing workflows" flush>
              {data.topFailingWorkflows.length === 0 ? (
                <EmptyState title="No failing workflows in range" />
              ) : (
                <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                  <table className="data">
                    <thead>
                      <tr><th>Workflow</th><th>Failures</th><th>Success rate</th></tr>
                    </thead>
                    <tbody>
                      {data.topFailingWorkflows.map((workflow) => (
                        <tr key={workflow.id}>
                          <td>
                            <a className="table-link" href={`/workflows/${workflow.id}`}>{workflow.name}</a>
                            <div className="cell-sub">{workflow.environmentName}</div>
                          </td>
                          <td className="num">{formatNumber(workflow.failures)} / {formatNumber(workflow.executions)}</td>
                          <td className="num">{formatPercent(workflow.successRate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </div>

          <div className="grid grid-3">
            <Card title="Incident outcomes">
              <dl className="dl">
                <dt>Opened</dt><dd>{formatNumber(data.totals.incidentsOpened)}</dd>
                <dt>Resolved</dt><dd>{formatNumber(data.totals.incidentsResolved)}</dd>
                <dt>MTTR</dt>
                <dd>{data.incidents.mttrMinutes === null ? '—' : formatDuration(data.incidents.mttrMinutes * 60_000)}</dd>
                <dt>With resolution text</dt><dd>{formatNumber(data.incidents.resolvedWithResolution)}</dd>
              </dl>
              <div className="divider" />
              <div className="stack-sm">
                {Object.entries(data.incidents.bySeverity).map(([severity, count]) => (
                  <div key={severity} className="between">
                    <Pill tone={severity === 'critical' ? 'danger' : severity === 'high' ? 'warn' : 'info'}>
                      {titleCase(severity)}
                    </Pill>
                    <span className="num small">{count}</span>
                  </div>
                ))}
              </div>
            </Card>

            <Card title="Latency">
              <div className="kpi-label">p50 finished duration</div>
              <div className="kpi-value" style={{ fontSize: 24 }}>{formatDuration(data.durations.p50Ms)}</div>
              <div className="divider" />
              <div className="kpi-label">p95 finished duration</div>
              <div className="kpi-value" style={{ fontSize: 24 }}>{formatDuration(data.durations.p95Ms)}</div>
              <div className="tiny muted" style={{ marginTop: 10 }}>
                Duration percentiles cover terminal executions with a stopped timestamp. Waiting executions are
                excluded.
              </div>
            </Card>

            <Card title="Notification delivery">
              <div className="stack-sm">
                <div className="between"><Pill tone="ok">Accepted / delivered</Pill><span className="num">{data.notificationHealth.accepted}</span></div>
                <div className="between"><Pill tone="danger">Failed</Pill><span className="num">{data.notificationHealth.failed}</span></div>
                <div className="between"><Pill tone="warn">Unknown</Pill><span className="num">{data.notificationHealth.unknown}</span></div>
                <div className="between"><Pill tone="info">Pending</Pill><span className="num">{data.notificationHealth.pending}</span></div>
              </div>
              <div className="tiny muted" style={{ marginTop: 10 }}>
                Slack acceptance is not proof of human delivery. Unknown means the receiver may have accepted the
                message but the control plane could not confirm it.
              </div>
            </Card>
          </div>

          <Card title="Metric semantics">
            <ul className="small" style={{ margin: 0, paddingLeft: 18, color: 'var(--text-soft)' }}>
              <li>
                <b>Execution success rate</b> = success ÷ (success + error + crashed). Canceled, running,
                waiting and new executions are excluded. It is not workflow availability.
              </li>
              <li>
                <b>Workflow health</b> combines consecutive failures, the observed success rate with a minimum
                sample, stuck executions and configured run expectations. Unknown is a real state, not zero.
              </li>
              <li>
                <b>Incident MTTR</b> = mean(resolved_at − created_at) for incidents resolved within the range.
                It measures how long incidents stayed open, not how quickly a workflow recovered.
              </li>
              <li>
                <b>Observed recovery</b> is a lower bound: {data.recovery.note}
              </li>
              <li>
                <b>Alert event</b> is a deduplicated condition occurrence. Notification delivery is tracked
                separately; an accepted webhook is not a human acknowledgement.
              </li>
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}
