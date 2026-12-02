import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { WorkflowDto } from '../../shared/types';
import { useWorkspace } from '../app';
import {
  EmptyState,
  ErrorState,
  HealthPill,
  Loading,
  Pagination,
  PageHead,
  Pill,
  formatDateTime,
  formatNumber,
  formatPercent,
  relativeTime,
  titleCase,
  useApi,
  useDebounced,
  useDocumentTitle,
  useToast,
} from '../ui';

const HEALTH_OPTIONS = ['healthy', 'degraded', 'failing', 'paused', 'unknown'];
const IMPORTANCE_OPTIONS = ['critical', 'high', 'normal', 'low'];

export function WorkflowsPage() {
  useDocumentTitle('Workflows');
  const { selectedEnvId, environments } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const [search, setSearch] = useState(params.get('search') ?? '');
  const debouncedSearch = useDebounced(search, 300);
  const [health, setHealth] = useState(params.get('health') ?? '');
  const [active, setActive] = useState(params.get('active') ?? '');
  const [importance, setImportance] = useState(params.get('importance') ?? '');
  const [offset, setOffset] = useState(0);
  const limit = 50;

  const envId = params.get('environmentId') ?? selectedEnvId;
  const query = useMemo(() => {
    const q = new URLSearchParams();
    if (envId) q.set('environmentId', envId);
    if (debouncedSearch) q.set('search', debouncedSearch);
    if (health) q.set('health', health);
    if (active) q.set('active', active);
    if (importance) q.set('importance', importance);
    q.set('limit', String(limit));
    q.set('offset', String(offset));
    return q.toString();
  }, [envId, debouncedSearch, health, active, importance, offset]);

  const { data, error, loading, refresh } = useApi<{
    data: WorkflowDto[];
    total: number;
    limit: number;
    offset: number;
  }>(`/v1/workflows?${query}`, { intervalMs: 30_000 });

  const updateFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
    setOffset(0);
  };

  const activeCount = data?.data.filter((w) => w.active).length ?? 0;

  return (
    <div className="stack">
      <PageHead
        title="Workflow registry"
        subtitle="Provider-sourced identity plus operator-owned context: importance, ownership, business process and operational tags. Synchronization never overwrites operator metadata."
        actions={
          <>
            <Link className="btn" to="/environments">
              Connections
            </Link>
            <button className="btn" onClick={refresh}>
              Refresh
            </button>
          </>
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
              placeholder="Workflow name, description or provider ID"
            />
          </label>
          <label className="field">
            <span className="label">Environment</span>
            <select
              className="select"
              value={envId}
              onChange={(e) => updateFilter('environmentId', e.target.value)}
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
            <span className="label">Health</span>
            <select className="select" value={health} onChange={(e) => { setHealth(e.target.value); setOffset(0); }}>
              <option value="">Any state</option>
              {HEALTH_OPTIONS.map((state) => (
                <option key={state} value={state}>
                  {titleCase(state)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">Activation</span>
            <select className="select" value={active} onChange={(e) => { setActive(e.target.value); setOffset(0); }}>
              <option value="">Any</option>
              <option value="true">Active</option>
              <option value="false">Inactive</option>
            </select>
          </label>
          <label className="field">
            <span className="label">Importance</span>
            <select
              className="select"
              value={importance}
              onChange={(e) => { setImportance(e.target.value); setOffset(0); }}
            >
              <option value="">Any</option>
              {IMPORTANCE_OPTIONS.map((value) => (
                <option key={value} value={value}>
                  {titleCase(value)}
                </option>
              ))}
            </select>
          </label>
          {(search || health || active || importance) && (
            <button
              className="btn btn-ghost"
              onClick={() => {
                setSearch('');
                setHealth('');
                setActive('');
                setImportance('');
                setOffset(0);
              }}
            >
              Clear filters
            </button>
          )}
        </div>
      </div>

      {Boolean(error) && <ErrorState error={error} onRetry={refresh} />}
      {loading && !data && <Loading label="Loading workflow registry…" />}

      {data && (
        <div className="card flush">
          <div className="between" style={{ padding: '12px 14px' }}>
            <span className="small muted">
              <b style={{ color: 'var(--text)' }}>{formatNumber(data.total)}</b> workflows
              {data.data.length > 0 && ` · ${activeCount} active on this page`}
            </span>
            <span className="tiny faint">Health is derived from the last 24h of observed executions.</span>
          </div>
          {data.data.length === 0 ? (
            <EmptyState
              title="No workflows match"
              action={
                <button className="btn" onClick={() => { setSearch(''); setHealth(''); setActive(''); setImportance(''); }}>
                  Reset filters
                </button>
              }
            >
              Workflows appear after a connection synchronizes. If this environment has no connection yet,
              add one from the environment page.
            </EmptyState>
          ) : (
            <>
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>Workflow</th>
                      <th>Health</th>
                      <th>Activation</th>
                      <th>Importance</th>
                      <th>Success · 24h</th>
                      <th>Last run</th>
                      <th>Owner</th>
                      <th>Tags</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.map((workflow) => (
                      <tr key={workflow.id}>
                        <td style={{ maxWidth: 330 }}>
                          <Link className="table-link" to={`/workflows/${workflow.id}`}>
                            {workflow.name}
                          </Link>
                          <div className="cell-sub">
                            {workflow.environmentName} · {workflow.nodeCount ?? 0} nodes ·{' '}
                            {workflow.triggerTypes.join(', ') || 'no trigger detected'}
                          </div>
                        </td>
                        <td>
                          <HealthPill state={workflow.health.state} />
                          {workflow.health.reasons[0] && (
                            <div className="cell-sub" style={{ maxWidth: 220 }}>
                              {workflow.health.reasons[0]}
                            </div>
                          )}
                        </td>
                        <td>
                          <Pill tone={workflow.active ? 'ok' : 'muted'} dot>
                            {workflow.active ? 'Active' : 'Inactive'}
                          </Pill>
                          {!workflow.present && <div className="cell-sub">Missing at provider</div>}
                        </td>
                        <td>
                          <Pill
                            tone={
                              workflow.importance === 'critical'
                                ? 'danger'
                                : workflow.importance === 'high'
                                  ? 'warn'
                                  : workflow.importance === 'low'
                                    ? 'muted'
                                    : 'info'
                            }
                          >
                            {titleCase(workflow.importance)}
                          </Pill>
                        </td>
                        <td className="num small">
                          {formatPercent(workflow.health.successRate)}
                          <div className="cell-sub">
                            {workflow.health.failures} failed / {workflow.health.executions}
                          </div>
                        </td>
                        <td className="small nowrap">
                          {workflow.health.lastExecutionAt ? relativeTime(workflow.health.lastExecutionAt) : 'never'}
                          <div className="cell-sub">{workflow.health.lastExecutionAt ? formatDateTime(workflow.health.lastExecutionAt) : '—'}</div>
                        </td>
                        <td className="small">{workflow.ownerName ?? <span className="muted">Unassigned</span>}</td>
                        <td>
                          <div className="kv-inline">
                            {workflow.tags.slice(0, 3).map((tag) => (
                              <span key={tag} className="pill pill-muted pill-sm">
                                {tag}
                              </span>
                            ))}
                            {workflow.tags.length > 3 && <span className="tiny muted">+{workflow.tags.length - 3}</span>}
                          </div>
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

      {data && data.total === 0 && !error && (
        <div className="banner banner-info">
          <span>
            A synchronized workflow is keyed by <code>connection + provider workflow ID</code>, so repeated
            synchronizations are idempotent and never create duplicates.
          </span>
        </div>
      )}
    </div>
  );
}
