import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { ExecutionDto } from '../../shared/types';
import { useWorkspace } from '../app';
import {
  EmptyState,
  ErrorState,
  Loading,
  Pagination,
  PageHead,
  Pill,
  StatusPill,
  formatDateTime,
  formatDuration,
  formatNumber,
  relativeTime,
  titleCase,
  useApi,
  useDebounced,
  useDocumentTitle,
} from '../ui';

const STATUSES = ['success', 'error', 'crashed', 'running', 'waiting', 'canceled', 'unknown'];
const CATEGORIES = [
  'credential_auth',
  'rate_limit',
  'timeout',
  'network',
  'http_status',
  'validation',
  'not_found',
  'database',
  'expression',
  'workflow_config',
  'canceled',
  'provider_error',
  'unknown',
];

export function ExecutionsPage() {
  useDocumentTitle('Executions');
  const { selectedEnvId, environments } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get('search') ?? '');
  const debounced = useDebounced(search, 300);
  const [status, setStatus] = useState(params.get('status') ?? '');
  const [category, setCategory] = useState(params.get('errorCategory') ?? '');
  const [envId, setEnvId] = useState(params.get('environmentId') ?? selectedEnvId);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [offset, setOffset] = useState(0);
  const limit = 50;

  useEffect(() => {
    if (!params.get('environmentId') && selectedEnvId) setEnvId(selectedEnvId);
  }, [selectedEnvId, params]);

  const workflowId = params.get('workflowId') ?? '';
  const query = useMemo(() => {
    const q = new URLSearchParams();
    if (envId) q.set('environmentId', envId);
    if (workflowId) q.set('workflowId', workflowId);
    if (debounced) q.set('search', debounced);
    if (status) q.set('status', status);
    if (category) q.set('errorCategory', category);
    if (from) q.set('from', new Date(from).toISOString());
    if (to) q.set('to', new Date(to).toISOString());
    q.set('limit', String(limit));
    q.set('offset', String(offset));
    return q.toString();
  }, [envId, workflowId, debounced, status, category, from, to, offset]);

  const { data, error, loading, refresh } = useApi<{
    data: ExecutionDto[];
    total: number;
    limit: number;
    offset: number;
  }>(`/v1/executions?${query}`, { intervalMs: 20_000 });

  const clear = () => {
    const next = new URLSearchParams(params);
    next.delete('workflowId');
    next.delete('status');
    next.delete('errorCategory');
    next.delete('search');
    setParams(next, { replace: true });
    setSearch('');
    setStatus('');
    setCategory('');
    setFrom('');
    setTo('');
    setOffset(0);
  };

  return (
    <div className="stack">
      <PageHead
        title="Execution explorer"
        subtitle="Ingested from connected providers. Duplicate and out-of-order provider data is handled explicitly; a terminal state is never silently regressed."
        actions={
          <button className="btn" onClick={refresh}>
            Refresh
          </button>
        }
      />

      <div className="card">
        <div className="toolbar">
          <label className="field search">
            <span className="label">Search</span>
            <input
              className="input"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setOffset(0);
              }}
              placeholder="Provider execution ID, workflow or error text"
            />
          </label>
          <label className="field">
            <span className="label">Environment</span>
            <select
              className="select"
              value={envId}
              onChange={(e) => {
                setEnvId(e.target.value);
                setOffset(0);
              }}
            >
              <option value="">All environments</option>
              {environments.map((env) => (
                <option key={env.id} value={env.id}>
                  {env.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">Status</span>
            <select
              className="select"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setOffset(0);
              }}
            >
              <option value="">Any status</option>
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {titleCase(value)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">Failure category</span>
            <select
              className="select"
              value={category}
              onChange={(e) => {
                setCategory(e.target.value);
                setOffset(0);
              }}
            >
              <option value="">Any category</option>
              {CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {titleCase(value)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">From</span>
            <input
              className="input"
              type="datetime-local"
              value={from}
              onChange={(e) => {
                setFrom(e.target.value);
                setOffset(0);
              }}
            />
          </label>
          <label className="field">
            <span className="label">To</span>
            <input
              className="input"
              type="datetime-local"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setOffset(0);
              }}
            />
          </label>
          <button className="btn btn-ghost" onClick={clear}>
            Clear
          </button>
        </div>
        {workflowId && (
          <div className="row" style={{ marginTop: 10 }}>
            <Pill tone="info">Workflow filter active</Pill>
            <Link className="small" to="/workflows">
              Remove workflow filter
            </Link>
          </div>
        )}
      </div>

      {Boolean(error) && <ErrorState error={error} onRetry={refresh} />}
      {loading && !data && <Loading label="Loading executions…" />}
      {data && (
        <div className="card flush">
          <div className="between" style={{ padding: '12px 14px' }}>
            <span className="small muted">
              <b style={{ color: 'var(--text)' }}>{formatNumber(data.total)}</b> executions match
            </span>
            <span className="tiny faint">Canceled executions are excluded from success-rate denominators.</span>
          </div>
          {data.data.length === 0 ? (
            <EmptyState title="No executions match">
              If the registry is empty, synchronize a connection first. Execution retention at the provider
              also determines how far back this explorer can see.
            </EmptyState>
          ) : (
            <>
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>Execution</th>
                      <th>Workflow</th>
                      <th>Status</th>
                      <th>Started</th>
                      <th>Duration</th>
                      <th>Failure</th>
                      <th>Signals</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.map((execution) => (
                      <tr key={execution.id}>
                        <td>
                          <Link className="table-link mono" to={`/executions/${execution.id}`}>
                            #{execution.providerExecutionId}
                          </Link>
                          <div className="cell-sub">{execution.mode ?? 'unknown mode'}</div>
                        </td>
                        <td style={{ maxWidth: 240 }}>
                          <Link className="table-link" to={`/workflows/${execution.workflowId}`}>
                            {execution.workflowName}
                          </Link>
                        </td>
                        <td>
                          <StatusPill status={execution.status} />
                          {execution.stuck && (
                            <div style={{ marginTop: 3 }}>
                              <Pill tone="warn">Possibly stuck</Pill>
                            </div>
                          )}
                        </td>
                        <td className="small nowrap">
                          {relativeTime(execution.startedAt)}
                          <div className="cell-sub">{formatDateTime(execution.startedAt)}</div>
                        </td>
                        <td className="small">{formatDuration(execution.durationMs)}</td>
                        <td className="small" style={{ maxWidth: 280 }}>
                          {execution.errorCategory && (
                            <Pill tone={execution.errorCategory === 'canceled' ? 'muted' : 'danger'}>
                              {titleCase(execution.errorCategory)}
                            </Pill>
                          )}
                          <div className="cell-sub truncate" title={execution.errorMessage ?? ''}>
                            {execution.errorMessage ?? (execution.errorCategory ? '' : '—')}
                          </div>
                        </td>
                        <td className="small">
                          {execution.retryOf && (
                            <div title="Provider retry chain">
                              <Pill tone="violet">Retry of #{execution.retryOf}</Pill>
                            </div>
                          )}
                          {execution.hasData && <div className="tiny muted">Data excerpt stored</div>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination total={data.total} limit={data.limit} offset={data.offset} onChange={setOffset} />
            </>
          )}
        </div>
      )}
    </div>
  );
}
