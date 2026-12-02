import { useState } from 'react';
import type { AuditEntryDto } from '../../shared/types';
import { api, errorText } from '../api';
import { useAuth, useWorkspace } from '../app';
import {
  Card,
  EmptyState,
  ErrorState,
  Pagination,
  PageHead,
  Pill,
  formatDateTime,
  formatNumber,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

export function AuditPage() {
  useDocumentTitle('Audit');
  const { me } = useAuth();
  const { selectedEnvId, environments } = useWorkspace();
  const toast = useToast();
  const [action, setAction] = useState('');
  const [offset, setOffset] = useState(0);
  const [verification, setVerification] = useState<{
    ok: boolean;
    checked: number;
    brokenAtId: number | null;
    reason: string | null;
    gaps: number;
  } | null>(null);
  const [verifying, setVerifying] = useState(false);
  const limit = 50;

  const query = new URLSearchParams();
  if (selectedEnvId) query.set('environmentId', selectedEnvId);
  if (action) query.set('action', action);
  query.set('limit', String(limit));
  query.set('offset', String(offset));
  const { data, error, loading, refresh } = useApi<{
    data: AuditEntryDto[];
    total: number;
    limit: number;
    offset: number;
  }>(`/v1/audit?${query.toString()}`);

  const verify = async () => {
    setVerifying(true);
    try {
      const result = await api<typeof verification>('/v1/audit/verify', { method: 'POST' });
      setVerification(result);
      toast.push(result?.ok ? `Audit chain verified (${result.checked} entries)` : 'Audit chain verification failed', result?.ok ? 'success' : 'error');
      refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="stack">
      <PageHead
        title="Audit history"
        subtitle="Append-only operational history with a SHA-256 hash chain. Entries cannot be updated or deleted through SQL without breaking verification."
        actions={
          <>
            {me?.user.isAdmin && (
              <button className="btn" onClick={verify} disabled={verifying}>
                {verifying ? 'Verifying…' : 'Verify hash chain'}
              </button>
            )}
            <button className="btn" onClick={refresh}>Refresh</button>
            <a className="btn" href="/api/v1/reports/audit.csv?days=365">
              Export CSV
            </a>
          </>
        }
      />

      {verification && (
        <div className={`banner ${verification.ok ? 'banner-info' : 'banner-danger'}`} role="status">
          <strong>{verification.ok ? 'Chain valid' : 'Chain broken'}</strong>
          <span>
            {verification.ok
              ? `${formatNumber(verification.checked)} entries verified; ${verification.gaps} id gap(s) observed.`
              : `Verification failed at entry ${verification.brokenAtId}: ${verification.reason}. Investigate direct database access.`}
          </span>
        </div>
      )}

      <div className="card">
        <div className="toolbar">
          <label className="field search">
            <span className="label">Action prefix</span>
            <input
              className="input"
              value={action}
              onChange={(e) => {
                setAction(e.target.value);
                setOffset(0);
              }}
              placeholder="action.requested, connection., auth."
            />
          </label>
          <label className="field">
            <span className="label">Environment scope</span>
            <select className="select" value={selectedEnvId} onChange={() => undefined} disabled>
              <option value="">{selectedEnvId ? environments.find((env) => env.id === selectedEnvId)?.name : 'All accessible environments'}</option>
            </select>
          </label>
          <div className="field">
            <span className="label">Integrity</span>
            <span className="small muted">
              Audit rows are write-only. Authentication events with no environment are visible to administrators only.
            </span>
          </div>
        </div>
      </div>

      {Boolean(error) && <ErrorState error={error} onRetry={refresh} />}
      {loading && !data && <div className="loading-block">Loading audit history…</div>}
      {data && (
        <Card flush>
          <div className="between" style={{ padding: '12px 14px' }}>
            <span className="small muted"><b style={{ color: 'var(--text)' }}>{formatNumber(data.total)}</b> entries</span>
            <span className="tiny faint">Newest first · hash chained from GENESIS</span>
          </div>
          {data.data.length === 0 ? (
            <EmptyState title="No audit entries match">
              Operational writes, authentication events, actions, policy changes and synchronization outcomes are
              recorded here.
            </EmptyState>
          ) : (
            <>
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Actor</th>
                      <th>Action</th>
                      <th>Target</th>
                      <th>Environment</th>
                      <th>Hash</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.map((entry) => (
                      <tr key={entry.id}>
                        <td className="small nowrap">{formatDateTime(entry.at)}</td>
                        <td className="small">
                          {entry.actorLabel}
                          <div className="cell-sub">{entry.actorType}</div>
                        </td>
                        <td>
                          <div className="small mono">{entry.action}</div>
                          {Boolean(entry.metadata) && Object.keys(entry.metadata as object).length > 0 && (
                            <details>
                              <summary className="tiny muted" style={{ cursor: 'pointer' }}>metadata</summary>
                              <div className="code-block" style={{ marginTop: 5, maxWidth: 440 }}>
                                {JSON.stringify(entry.metadata, null, 2)}
                              </div>
                            </details>
                          )}
                        </td>
                        <td className="small">
                          {entry.targetType ? (
                            <>
                              {entry.targetType}
                              <div className="cell-sub mono truncate" title={entry.targetId ?? ''}>
                                {entry.targetId ?? '—'}
                              </div>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="small mono">{entry.environmentId ? entry.environmentId.slice(0, 12) : '—'}</td>
                        <td className="small mono" title={entry.hash}>
                          {entry.hash.slice(0, 12)}…
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination total={data.total} limit={data.limit} offset={data.offset} onChange={setOffset} />
            </>
          )}
        </Card>
      )}

      <div className="banner banner-info">
        <span>
          Verification recomputes every hash from its predecessor. A truncated tail cannot be detected from hashes
          alone; export the current head hash and entry count to an external system for stronger evidence.
        </span>
      </div>
    </div>
  );
}
