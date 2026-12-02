import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { ActionRequestDto } from '../../shared/types';
import { useWorkspace } from '../app';
import {
  EmptyState,
  ErrorState,
  Loading,
  PageHead,
  Pagination,
  Pill,
  Tabs,
  actionTone,
  formatDateTime,
  formatNumber,
  relativeTime,
  titleCase,
  useApi,
  useDocumentTitle,
} from '../ui';

export function ApprovalsPage() {
  useDocumentTitle('Approvals');
  const { selectedEnvId, environments } = useWorkspace();
  const [params] = useSearchParams();
  const [tab, setTab] = useState('awaiting');
  const [offset, setOffset] = useState(0);
  const envId = params.get('environmentId') ?? selectedEnvId;
  const limit = 25;

  const query = useMemo(() => {
    const q = new URLSearchParams();
    if (envId) q.set('environmentId', envId);
    if (tab === 'awaiting') q.set('status', 'awaiting_approval');
    if (tab === 'mine') q.set('mine', 'true');
    q.set('limit', String(limit));
    q.set('offset', String(offset));
    return q.toString();
  }, [envId, tab, offset]);

  const { data, error, loading, refresh } = useApi<{
    data: ActionRequestDto[];
    total: number;
    limit: number;
    offset: number;
  }>(`/v1/actions?${query}`, { intervalMs: 20_000 });

  return (
    <div className="stack">
      <PageHead
        title="Operational actions"
        subtitle="Every provider mutation is requested, authorized, optionally approved, then dispatched. Ambiguous provider outcomes are recorded as unknown — never as success."
        actions={<button className="btn" onClick={refresh}>Refresh</button>}
      />

      <div className="grid grid-3">
        <div className="card tight">
          <div className="kpi-label">Awaiting approval</div>
          <div className="kpi-value" style={{ fontSize: 24 }}>{data && tab === 'awaiting' ? formatNumber(data.total) : '—'}</div>
          <div className="kpi-meta">Separation of duties is enforced server-side.</div>
        </div>
        <div className="card tight">
          <div className="kpi-label">Approval policy</div>
          <div className="kpi-value" style={{ fontSize: 16 }}>Policy-driven</div>
          <div className="kpi-meta">Retry may run directly; replay and activation default to approval.</div>
        </div>
        <div className="card tight">
          <div className="kpi-label">Idempotency</div>
          <div className="kpi-value" style={{ fontSize: 16 }}>Per request key</div>
          <div className="kpi-meta">Duplicate submissions return the existing action.</div>
        </div>
      </div>

      <div className="card flush">
        <div style={{ padding: '10px 14px 0' }}>
          <Tabs
            active={tab}
            onChange={(next) => {
              setTab(next);
              setOffset(0);
            }}
            tabs={[
              { id: 'awaiting', label: 'Awaiting approval' },
              { id: 'all', label: 'All actions' },
              { id: 'mine', label: 'Requested by me' },
            ]}
          />
        </div>
        <div className="between" style={{ padding: '4px 14px 12px' }}>
          <span className="small muted">
            {data ? <><b style={{ color: 'var(--text)' }}>{formatNumber(data.total)}</b> actions</> : ' '}
          </span>
          <span className="tiny faint">
            Environment: {envId ? environments.find((env) => env.id === envId)?.name ?? envId : 'All accessible'}
          </span>
        </div>
        {Boolean(error) && <div style={{ padding: 14 }}><ErrorState error={error} onRetry={refresh} /></div>}
        {loading && !data && <Loading label="Loading action requests…" />}
        {data && data.data.length === 0 ? (
          <EmptyState title={tab === 'awaiting' ? 'Nothing awaiting approval' : 'No action requests'}>
            Sensitive operations requested by operators appear here with full context. Approval decisions are
            recorded with the actor, note and timestamp.
          </EmptyState>
        ) : (
          data && (
            <>
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>Action</th>
                      <th>Status</th>
                      <th>Requested by</th>
                      <th>Justification</th>
                      <th>Created</th>
                      <th>Last error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.map((action) => (
                      <tr key={action.id}>
                        <td style={{ maxWidth: 320 }}>
                          <Link className="table-link" to={`/approvals/${action.id}`}>
                            {titleCase(action.actionType)}
                          </Link>
                          <div className="cell-sub">
                            {action.workflowName ?? action.connectionName ?? 'Environment-level action'}
                          </div>
                        </td>
                        <td>
                          <Pill tone={actionTone(action.status)} dot>{titleCase(action.status)}</Pill>
                          {action.requiresApproval && (
                            <div className="cell-sub">Approval required</div>
                          )}
                        </td>
                        <td className="small">{action.requestedByName}</td>
                        <td className="small" style={{ maxWidth: 280 }}>
                          <span className="truncate" style={{ display: 'block' }} title={action.justification ?? ''}>
                            {action.justification ?? '—'}
                          </span>
                        </td>
                        <td className="small nowrap">
                          {relativeTime(action.createdAt)}
                          <div className="cell-sub">{formatDateTime(action.createdAt)}</div>
                        </td>
                        <td className="small" style={{ maxWidth: 240 }}>
                          <span className="truncate" style={{ display: 'block' }} title={action.lastError ?? ''}>
                            {action.lastError ?? '—'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination total={data.total} limit={data.limit} offset={data.offset} onChange={setOffset} />
            </>
          )
        )}
      </div>
    </div>
  );
}
