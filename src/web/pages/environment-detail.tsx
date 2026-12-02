import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type {
  CapabilityDto,
  ConnectionDto,
  EnvironmentDto,
  EnvRole,
  SyncRunDto,
} from '../../shared/types';
import { api, errorText } from '../api';
import {
  Card,
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  HealthBar,
  HealthPill,
  Loading,
  Modal,
  PageHead,
  Pagination,
  Pill,
  connectionTone,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatPercent,
  relativeTime,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

interface AccessRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  source: string;
}

export function EnvironmentDetailPage() {
  const { id = '' } = useParams();
  useDocumentTitle('Environment');
  const toast = useToast();
  const navigate = useNavigate();
  const env = useApi<EnvironmentDto>(`/v1/environments/${id}`, { intervalMs: 20_000 });
  const connections = useApi<{ data: ConnectionDto[] }>(`/v1/environments/${id}/connections`, {
    intervalMs: 20_000,
  });
  const providers = useApi<{
    providers: Array<{ id: string; label: string; baseUrlHint: string; apiKeyHint: string; docsUrl: string }>;
  }>('/v1/providers');
  const [selectedId, setSelectedId] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ConnectionDto | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [grantOpen, setGrantOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const [connForm, setConnForm] = useState({
    provider: 'n8n',
    name: '',
    baseUrl: '',
    apiKey: '',
    allowSelfSignedTls: false,
  });
  const [grantForm, setGrantForm] = useState<{ userId: string; role: EnvRole }>({
    userId: '',
    role: 'viewer',
  });

  const list = connections.data?.data ?? [];
  useEffect(() => {
    if (list.length === 0) {
      setSelectedId('');
      return;
    }
    if (!selectedId || !list.some((c) => c.id === selectedId)) setSelectedId(list[0]!.id);
  }, [list, selectedId]);

  const selected = list.find((c) => c.id === selectedId) ?? null;
  const syncRuns = useApi<{ data: SyncRunDto[]; total: number; limit: number; offset: number }>(
    selectedId ? `/v1/connections/${selectedId}/sync-runs` : null,
    { intervalMs: selected?.lastSyncStatus === 'running' ? 4000 : 20_000 },
  );
  const canManage = env.data?.role === 'admin' || env.data?.role === 'manager';
  const access = useApi<{ data: AccessRow[] }>(
    canManage ? `/v1/environments/${id}/access` : null,
  );
  const assignable = useApi<{ data: Array<{ id: string; name: string; email: string }> }>(
    canManage ? `/v1/environments/${id}/assignable-users` : null,
  );

  const provider = useMemo(
    () => providers.data?.providers.find((p) => p.id === connForm.provider) ?? providers.data?.providers[0],
    [providers.data, connForm.provider],
  );

  const refreshAll = () => {
    env.refresh();
    connections.refresh();
    syncRuns.refresh();
  };

  const testConnection = async (connection: ConnectionDto) => {
    try {
      const result = await api<{ ok: boolean; detail: string; latencyMs: number }>(
        `/v1/connections/${connection.id}/test`,
        { method: 'POST' },
      );
      toast.push(
        result.ok
          ? `Connection test passed in ${result.latencyMs}ms`
          : `Connection test failed: ${result.detail}`,
        result.ok ? 'success' : 'error',
      );
      refreshAll();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const syncNow = async (connection: ConnectionDto, full = false) => {
    try {
      const result = await api<{ queued: boolean; message?: string }>(
        `/v1/connections/${connection.id}/sync`,
        { method: 'POST', body: { full } },
      );
      toast.push(result.queued ? 'Synchronization queued' : result.message ?? 'Synchronization already queued');
      setTimeout(refreshAll, 800);
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const createConnection = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFormError(null);
    try {
      const created = await api<ConnectionDto>(`/v1/environments/${id}/connections`, {
        method: 'POST',
        body: {
          provider: connForm.provider,
          name: connForm.name,
          baseUrl: connForm.baseUrl,
          apiKey: connForm.apiKey,
          allowSelfSignedTls: connForm.allowSelfSignedTls,
        },
      });
      toast.push('Connection created; credential encrypted at rest');
      setAddOpen(false);
      setConnForm({ provider: 'n8n', name: '', baseUrl: '', apiKey: '', allowSelfSignedTls: false });
      setSelectedId(created.id);
      refreshAll();
      try {
        await api(`/v1/connections/${created.id}/test`, { method: 'POST' });
        refreshAll();
      } catch (err) {
        toast.push(`Connection saved but test failed: ${errorText(err)}`, 'error');
      }
    } catch (err) {
      setFormError(err);
    } finally {
      setBusy(false);
    }
  };

  const deleteConnection = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await api(`/v1/connections/${deleteTarget.id}?confirmName=${encodeURIComponent(confirmName)}`, {
        method: 'DELETE',
      });
      toast.push('Connection and its synchronized records deleted');
      setDeleteTarget(null);
      setConfirmName('');
      refreshAll();
    } catch (err) {
      toast.push(errorText(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const archiveEnvironment = async () => {
    setBusy(true);
    try {
      await api(`/v1/environments/${id}/archive`, { method: 'POST', body: { confirmName } });
      toast.push('Environment archived');
      navigate('/environments');
    } catch (err) {
      toast.push(errorText(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const grant = async () => {
    try {
      await api(`/v1/environments/${id}/access`, {
        method: 'POST',
        body: { userId: grantForm.userId, role: grantForm.role },
      });
      toast.push('Environment access granted');
      setGrantOpen(false);
      access.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const revoke = async (userId: string) => {
    try {
      await api(`/v1/environments/${id}/access/${userId}`, { method: 'DELETE' });
      toast.push('Access grant revoked');
      access.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  if (env.error) {
    return (
      <div className="stack">
        <PageHead title="Environment" />
        <ErrorState error={env.error} onRetry={env.refresh} />
      </div>
    );
  }
  if (!env.data) return <Loading label="Loading environment…" />;
  const environment = env.data;

  return (
    <div className="stack">
      <div>
        <div className="breadcrumb">
          <Link to="/environments">Environments</Link>
          <span>/</span>
          <span>{environment.name}</span>
        </div>
        <PageHead
          title={
            <>
              {environment.name} <HealthPill state={environment.health.state} />{' '}
              {environment.isSample && <Pill tone="warn">Sample data</Pill>}
            </>
          }
          subtitle={
            <>
              {environment.teamName} · {titleCase(environment.criticality)} criticality ·{' '}
              {environment.description ?? 'No environment description yet.'}
            </>
          }
          actions={
            <>
              <Link className="btn" to={`/workflows?environmentId=${environment.id}`}>
                View workflows
              </Link>
              {canManage && (
                <button className="btn" onClick={() => { setConfirmName(''); setArchiveOpen(true); }}>
                  Archive environment
                </button>
              )}
              <button className="btn btn-primary" onClick={() => setAddOpen(true)} disabled={!canManage}>
                Add connection
              </button>
            </>
          }
        />
      </div>

      <div className="grid grid-4">
        <Card tight>
          <div className="kpi-label">Health score</div>
          <div className="row" style={{ marginTop: 6 }}>
            <span className="kpi-value" style={{ fontSize: 24 }}>{environment.health.score ?? '—'}%</span>
            <HealthBar score={environment.health.score} />
          </div>
          <div className="kpi-meta">{environment.health.activeWorkflows} active workflows</div>
        </Card>
        <Card tight>
          <div className="kpi-label">24h success rate</div>
          <div className="kpi-value" style={{ fontSize: 24 }}>{formatPercent(environment.health.successRate24h)}</div>
          <div className="kpi-meta">
            {formatNumber(environment.health.executions24h)} executions · {environment.health.failures24h} failed
          </div>
        </Card>
        <Card tight>
          <div className="kpi-label">Possibly stuck</div>
          <div className="kpi-value" style={{ fontSize: 24 }}>{environment.health.stuckExecutions}</div>
          <div className="kpi-meta">Running longer than the configured threshold</div>
        </Card>
        <Card tight>
          <div className="kpi-label">Open incidents</div>
          <div className="kpi-value" style={{ fontSize: 24 }}>{environment.openIncidents}</div>
          <div className="kpi-meta">Last sync {relativeTime(environment.health.lastSyncAt)}</div>
        </Card>
      </div>

      {environment.health.reasons.length > 0 && (
        <div className="banner banner-warn">
          <strong>Why this state</strong>
          <span>{environment.health.reasons.join(' · ')}</span>
        </div>
      )}

      <div className="grid grid-2-1">
        <div className="stack">
          <Card
            title="Connections"
            actions={<span className="small muted">{list.length} configured</span>}
            flush
          >
            {connections.loading && !connections.data ? (
              <Loading label="Loading connections…" />
            ) : list.length === 0 ? (
              <EmptyState
                title="No connections yet"
                action={
                  <button className="btn btn-primary" onClick={() => setAddOpen(true)} disabled={!canManage}>
                    Connect n8n
                  </button>
                }
              >
                Add an n8n instance with an API key. The control plane will list workflows and executions; it
                never asks for n8n credentials or secrets stored in n8n.
              </EmptyState>
            ) : (
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>Connection</th>
                      <th>Status</th>
                      <th>Last sync</th>
                      <th>Provider</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {list.map((connection) => (
                      <tr key={connection.id}>
                        <td>
                          <button className="link-button cell-main" onClick={() => setSelectedId(connection.id)}>
                            {connection.name}
                          </button>
                          <div className="cell-sub mono">{connection.baseUrl}</div>
                        </td>
                        <td>
                          <Pill tone={connectionTone(connection.status)} dot>
                            {titleCase(connection.status)}
                          </Pill>
                          {connection.statusDetail && (
                            <div className="cell-sub" style={{ maxWidth: 260 }}>
                              {connection.statusDetail}
                            </div>
                          )}
                        </td>
                        <td className="small nowrap">
                          {connection.lastSyncAt ? relativeTime(connection.lastSyncAt) : 'never'}
                          <div className="cell-sub">{connection.lastSyncStatus ?? '—'}</div>
                        </td>
                        <td className="small">{connection.providerLabel}</td>
                        <td className="right nowrap">
                          <button className="btn btn-sm" onClick={() => testConnection(connection)}>
                            Test
                          </button>{' '}
                          <button className="btn btn-sm" onClick={() => syncNow(connection)}>
                            Sync now
                          </button>{' '}
                          {canManage && (
                            <button
                              className="btn btn-sm btn-danger"
                              onClick={() => {
                                setDeleteTarget(connection);
                                setConfirmName('');
                              }}
                            >
                              Remove
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {selected && (
            <Card
              title={
                <span className="row-tight">
                  Capability matrix <span className="small muted">· {selected.name}</span>
                </span>
              }
              actions={
                <button className="btn btn-sm" onClick={() => syncNow(selected, true)}>
                  Full re-sync
                </button>
              }
            >
              <div className="small muted" style={{ marginBottom: 10 }}>
                Provider support is separate from what this release implements. Unverified means the provider
                may expose it, but the control plane does not rely on it.
              </div>
              <div className="table-wrap" style={{ border: 0 }}>
                <table className="data" style={{ minWidth: 560 }}>
                  <thead>
                    <tr>
                      <th>Capability</th>
                      <th>Provider</th>
                      <th>Implemented</th>
                      <th>Mechanism / note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(selected.capabilities).map(([key, cap]: [string, CapabilityDto]) => (
                      <tr key={key}>
                        <td className="cell-main">{titleCase(key)}</td>
                        <td>
                          <Pill
                            tone={
                              cap.supported === 'yes' ? 'ok' : cap.supported === 'no' ? 'muted' : 'warn'
                            }
                          >
                            {titleCase(cap.supported)}
                          </Pill>
                        </td>
                        <td>
                          <Pill tone={cap.implemented ? 'ok' : 'muted'}>
                            {cap.implemented ? 'Yes' : 'No'}
                          </Pill>
                        </td>
                        <td className="small muted" style={{ maxWidth: 380 }}>
                          {cap.note ?? cap.mechanism ?? '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}

          <Card title="Synchronization runs" flush>
            {!selected ? (
              <EmptyState title="Select a connection" />
            ) : syncRuns.loading && !syncRuns.data ? (
              <Loading />
            ) : !syncRuns.data || syncRuns.data.data.length === 0 ? (
              <EmptyState title="No synchronizations yet">
                Trigger a synchronization to pull workflows and executions. Every run records per-resource
                stats and errors.
              </EmptyState>
            ) : (
              <>
                <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Started</th>
                        <th>Status</th>
                        <th>Workflows</th>
                        <th>Executions</th>
                        <th>Duration</th>
                        <th>Error</th>
                      </tr>
                    </thead>
                    <tbody>
                      {syncRuns.data.data.map((run) => {
                        const stats = run.stats ?? {};
                        const duration =
                          run.startedAt && run.finishedAt
                            ? new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()
                            : null;
                        return (
                          <tr key={run.id}>
                            <td className="small nowrap">{formatDateTime(run.startedAt)}</td>
                            <td>
                              <Pill
                                tone={
                                  run.status === 'success'
                                    ? 'ok'
                                    : run.status === 'partial'
                                      ? 'warn'
                                      : run.status === 'failed'
                                        ? 'danger'
                                        : 'info'
                                }
                                dot
                              >
                                {titleCase(run.status)}
                              </Pill>
                            </td>
                            <td className="small num">{stats.workflowsSeen ?? '—'}</td>
                            <td className="small num">
                              {stats.executionsSeen ?? '—'}
                              <div className="cell-sub">
                                +{stats.executionsInserted ?? 0} new · {stats.executionsUpdated ?? 0} updated
                              </div>
                            </td>
                            <td className="small">{formatDuration(duration)}</td>
                            <td className="small" style={{ maxWidth: 280 }}>
                              {run.errorMessage ? (
                                <span title={run.errorMessage} className="truncate" style={{ display: 'block' }}>
                                  {run.errorCode}: {run.errorMessage}
                                </span>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  total={syncRuns.data.total}
                  limit={syncRuns.data.limit}
                  offset={syncRuns.data.offset}
                  onChange={() => undefined}
                />
              </>
            )}
          </Card>
        </div>

        <div className="stack">
          <Card title="Onboarding checklist">
            <div className="stack-sm">
              <div className="row-tight">
                <Pill tone={list.length > 0 ? 'ok' : 'warn'}>{list.length > 0 ? '✓' : '1'}</Pill>
                <span className="small">Connect an n8n instance</span>
              </div>
              <div className="row-tight">
                <Pill tone={(environment.workflowCount ?? 0) > 0 ? 'ok' : 'muted'}>
                  {(environment.workflowCount ?? 0) > 0 ? '✓' : '2'}
                </Pill>
                <span className="small">Synchronize workflows</span>
              </div>
              <div className="row-tight">
                <Pill tone={environment.health.executions24h > 0 ? 'ok' : 'muted'}>
                  {environment.health.executions24h > 0 ? '✓' : '3'}
                </Pill>
                <span className="small">Observe executions</span>
              </div>
              <div className="row-tight">
                <Pill tone="muted">4</Pill>
                <Link className="small" to="/alerts">
                  Route alerts to Slack or a webhook
                </Link>
              </div>
            </div>
            <div className="divider" />
            <div className="tiny muted">
              Connections are independent. Each has its own encrypted API key, health state, sync watermark
              and capability observations.
            </div>
          </Card>

          <Card title="People and access" actions={<Pill tone="muted">{environment.role}</Pill>}>
            {canManage ? (
              <>
                <div className="stack-sm">
                  {(access.data?.data ?? []).map((row) => (
                    <div key={row.userId} className="between">
                      <div className="grow" style={{ minWidth: 0 }}>
                        <div className="small truncate">{row.name}</div>
                        <div className="tiny muted truncate">{row.email}</div>
                      </div>
                      <div className="row-tight">
                        <Pill tone="muted">{row.role}</Pill>
                        {row.source === 'grant' && (
                          <button className="btn btn-ghost btn-sm" onClick={() => revoke(row.userId)}>
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                <button
                  className="btn btn-sm"
                  style={{ marginTop: 12 }}
                  onClick={() => {
                    const first = assignable.data?.data?.[0];
                    setGrantForm({ userId: first?.id ?? '', role: 'viewer' });
                    setGrantOpen(true);
                  }}
                >
                  Grant environment access
                </button>
                <div className="tiny muted" style={{ marginTop: 8 }}>
                  Team owners are implicit managers. Explicit grants can raise or lower access for this
                  environment only.
                </div>
              </>
            ) : (
              <div className="small muted">
                Only environment managers can view or change access grants. Server-side authorization enforces
                this boundary.
              </div>
            )}
          </Card>

          {canManage && (
            <Card title="Danger zone">
              <p className="small muted">
                Deleting a connection removes its synchronized workflows and executions. Archiving an
                environment hides it and stops scheduled synchronization but preserves history.
              </p>
              <button className="btn btn-danger btn-sm" onClick={() => { setConfirmName(''); setArchiveOpen(true); }}>
                Archive environment
              </button>
            </Card>
          )}
        </div>
      </div>

      <Modal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title="Connect an automation instance"
        large
        footer={
          <>
            <button className="btn" onClick={() => setAddOpen(false)}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={createConnection} disabled={busy || !connForm.name || !connForm.baseUrl || !connForm.apiKey}>
              {busy ? 'Saving…' : 'Save and test connection'}
            </button>
          </>
        }
      >
        <form className="form-grid" onSubmit={createConnection}>
          <Field label="Provider">
            <select
              className="select"
              value={connForm.provider}
              onChange={(e) => setConnForm({ ...connForm, provider: e.target.value })}
            >
              {(providers.data?.providers ?? [{ id: 'n8n', label: 'n8n' }]).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Connection name">
            <input
              className="input"
              required
              value={connForm.name}
              onChange={(e) => setConnForm({ ...connForm, name: e.target.value })}
              placeholder="Production n8n"
            />
          </Field>
          <Field label="Base URL" full hint={provider?.baseUrlHint ?? 'https://your-n8n.example.com'}>
            <input
              className="input"
              required
              value={connForm.baseUrl}
              onChange={(e) => setConnForm({ ...connForm, baseUrl: e.target.value })}
              placeholder="https://n8n.example.com"
            />
          </Field>
          <Field
            label="API key"
            full
            hint={provider?.apiKeyHint ?? 'Create an API key in the provider settings.'}
          >
            <input
              className="input"
              required
              type="password"
              autoComplete="off"
              value={connForm.apiKey}
              onChange={(e) => setConnForm({ ...connForm, apiKey: e.target.value })}
              placeholder="Provider API key"
            />
          </Field>
          <label className="checkbox full">
            <input
              type="checkbox"
              checked={connForm.allowSelfSignedTls}
              onChange={(e) => setConnForm({ ...connForm, allowSelfSignedTls: e.target.checked })}
            />
            Allow a self-signed TLS certificate (only for a trusted internal instance)
          </label>
          <div className="full tiny muted">
            Credentials are encrypted with AES-256-GCM using the deployment key. They are never returned by the
            API and are not included in audit metadata. Outbound requests are validated against private-network
            policy, block redirects and enforce timeouts.
          </div>
          {Boolean(formError) && <div className="full"><ErrorText error={formError} /></div>}
        </form>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="Delete connection"
        footer={
          <>
            <button className="btn" onClick={() => setDeleteTarget(null)}>
              Cancel
            </button>
            <button
              className="btn btn-danger"
              onClick={deleteConnection}
              disabled={busy || confirmName !== deleteTarget?.name}
            >
              {busy ? 'Deleting…' : 'Delete permanently'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <p className="small">
            This deletes <strong>{deleteTarget?.name}</strong>, its workflow registry entries and all
            synchronized executions. Incidents keep their links? No — linked workflows and executions are
            removed by referential integrity. Export anything you need first.
          </p>
          <Field label={`Type "${deleteTarget?.name ?? ''}" to confirm`}>
            <input
              className="input"
              value={confirmName}
              onChange={(e) => setConfirmName(e.target.value)}
              autoFocus
            />
          </Field>
        </div>
      </Modal>

      <Modal
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        title="Archive environment"
        footer={
          <>
            <button className="btn" onClick={() => setArchiveOpen(false)}>
              Cancel
            </button>
            <button
              className="btn btn-danger"
              onClick={archiveEnvironment}
              disabled={busy || confirmName !== environment.name}
            >
              {busy ? 'Archiving…' : 'Archive environment'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <p className="small">
            Archiving stops scheduled synchronization and removes the environment from the console. History is
            retained. Open incidents must be resolved first.
          </p>
          <Field label={`Type "${environment.name}" to confirm`}>
            <input className="input" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} autoFocus />
          </Field>
        </div>
      </Modal>

      <Modal
        open={grantOpen}
        onClose={() => setGrantOpen(false)}
        title="Grant environment access"
        footer={
          <>
            <button className="btn" onClick={() => setGrantOpen(false)}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={grant} disabled={!grantForm.userId}>
              Grant access
            </button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="User" full>
            <select
              className="select"
              value={grantForm.userId}
              onChange={(e) => setGrantForm({ ...grantForm, userId: e.target.value })}
            >
              {(assignable.data?.data ?? []).map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name} ({user.email})
                </option>
              ))}
            </select>
          </Field>
          <Field label="Role" full hint="viewer reads, operator operates, approver approves, manager administers.">
            <select
              className="select"
              value={grantForm.role}
              onChange={(e) => setGrantForm({ ...grantForm, role: e.target.value as EnvRole })}
            >
              <option value="viewer">Viewer</option>
              <option value="operator">Operator</option>
              <option value="approver">Approver</option>
              <option value="manager">Manager</option>
            </select>
          </Field>
        </div>
      </Modal>
    </div>
  );
}
