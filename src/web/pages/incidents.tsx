import React, { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { IncidentDto } from '../../shared/types';
import { api, errorText } from '../api';
import { useWorkspace } from '../app';
import {
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Modal,
  PageHead,
  Pagination,
  Pill,
  formatDateTime,
  formatNumber,
  incidentTone,
  relativeTime,
  severityTone,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

export function IncidentsPage() {
  useDocumentTitle('Incidents');
  const { selectedEnvId, environments } = useWorkspace();
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const [status, setStatus] = useState(params.get('status') ?? '');
  const [severity, setSeverity] = useState(params.get('severity') ?? '');
  const [search, setSearch] = useState(params.get('search') ?? '');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [form, setForm] = useState({
    environmentId: params.get('environmentId') ?? selectedEnvId,
    title: '',
    summary: '',
    severity: 'high',
  });
  const limit = 25;

  const envId = params.get('environmentId') ?? selectedEnvId;
  const query = useMemo(() => {
    const q = new URLSearchParams();
    if (envId) q.set('environmentId', envId);
    if (status) q.set('status', status);
    if (severity) q.set('severity', severity);
    if (search) q.set('search', search);
    q.set('limit', String(limit));
    q.set('offset', String(offset));
    return q.toString();
  }, [envId, status, severity, search, offset]);

  const { data, error: loadError, loading, refresh } = useApi<{
    data: IncidentDto[];
    total: number;
    limit: number;
    offset: number;
  }>(`/v1/incidents?${query}`, { intervalMs: 30_000 });

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const incident = await api<{ id: string }>('/v1/incidents', {
        method: 'POST',
        body: {
          environmentId: form.environmentId,
          title: form.title,
          summary: form.summary || undefined,
          severity: form.severity,
        },
      });
      toast.push('Incident created');
      setOpen(false);
      setForm((current) => ({ ...current, title: '', summary: '' }));
      refresh();
      window.location.assign(`/incidents/${incident.id}`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <PageHead
        title="Incident management"
        subtitle="A durable record of an operational problem: evidence, ownership, decisions and resolution. Created deliberately by operators — never auto-merged."
        actions={
          <>
            <button className="btn" onClick={refresh}>Refresh</button>
            <button
              className="btn btn-primary"
              onClick={() => {
                setForm((current) => ({
                  ...current,
                  environmentId: current.environmentId || environments[0]?.id || '',
                }));
                setOpen(true);
              }}
              disabled={environments.length === 0}
            >
              Open incident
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
              onChange={(e) => { setSearch(e.target.value); setOffset(0); }}
              placeholder="Title or summary"
            />
          </label>
          <label className="field">
            <span className="label">Environment</span>
            <select
              className="select"
              value={envId}
              onChange={(e) => {
                const next = new URLSearchParams(params);
                if (e.target.value) next.set('environmentId', e.target.value);
                else next.delete('environmentId');
                setParams(next, { replace: true });
                setOffset(0);
              }}
            >
              <option value="">All environments</option>
              {environments.map((env) => (
                <option key={env.id} value={env.id}>{env.name}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">Status</span>
            <select className="select" value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }}>
              <option value="">Any</option>
              {['open', 'acknowledged', 'investigating', 'mitigated', 'resolved', 'closed'].map((value) => (
                <option key={value} value={value}>{titleCase(value)}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">Severity</span>
            <select className="select" value={severity} onChange={(e) => { setSeverity(e.target.value); setOffset(0); }}>
              <option value="">Any</option>
              {['critical', 'high', 'medium', 'low'].map((value) => (
                <option key={value} value={value}>{titleCase(value)}</option>
              ))}
            </select>
          </label>
          {(status || severity || search) && (
            <button className="btn btn-ghost" onClick={() => { setStatus(''); setSeverity(''); setSearch(''); setOffset(0); }}>
              Clear
            </button>
          )}
        </div>
      </div>

      {Boolean(loadError) && <ErrorState error={loadError} onRetry={refresh} />}
      {loading && !data && <Loading label="Loading incidents…" />}
      {data && (
        <div className="card flush">
          <div className="between" style={{ padding: '12px 14px' }}>
            <span className="small muted">
              <b style={{ color: 'var(--text)' }}>{formatNumber(data.total)}</b> incidents
            </span>
            <span className="tiny faint">
              Open, acknowledged, investigating and mitigated incidents count as unresolved.
            </span>
          </div>
          {data.data.length === 0 ? (
            <EmptyState
              title="No incidents match"
              action={<button className="btn btn-primary" onClick={() => setOpen(true)}>Open an incident</button>}
            >
              Incidents protect investigation context: timeline, ownership, notes and resolution. The control
              plane never groups failures automatically.
            </EmptyState>
          ) : (
            <>
              <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
                <table className="data">
                  <thead>
                    <tr>
                      <th>Incident</th>
                      <th>Severity</th>
                      <th>Status</th>
                      <th>Affected workflows</th>
                      <th>Assignee</th>
                      <th>Age</th>
                      <th>Resolution</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.map((incident) => (
                      <tr key={incident.id}>
                        <td style={{ maxWidth: 340 }}>
                          <Link className="table-link" to={`/incidents/${incident.id}`}>
                            {incident.title}
                          </Link>
                          <div className="cell-sub">
                            {incident.environmentName} · {incident.executionCount} linked execution(s)
                          </div>
                        </td>
                        <td><Pill tone={severityTone(incident.severity)} dot>{titleCase(incident.severity)}</Pill></td>
                        <td><Pill tone={incidentTone(incident.status)} dot>{titleCase(incident.status)}</Pill></td>
                        <td className="small">
                          {incident.workflows.length === 0
                            ? <span className="muted">None linked</span>
                            : incident.workflows.map((wf) => wf.name).join(', ')}
                        </td>
                        <td className="small">{incident.assigneeName ?? <span className="muted">Unassigned</span>}</td>
                        <td className="small nowrap">{relativeTime(incident.createdAt)}</td>
                        <td className="small" style={{ maxWidth: 240 }}>
                          <span className="truncate" style={{ display: 'block' }} title={incident.resolution ?? ''}>
                            {incident.resolution ?? '—'}
                          </span>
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

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Open incident"
        footer={
          <>
            <button className="btn" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={create} disabled={busy || !form.title || !form.environmentId}>
              {busy ? 'Creating…' : 'Open incident'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="Environment" full>
            <select
              className="select"
              value={form.environmentId}
              onChange={(e) => setForm({ ...form, environmentId: e.target.value })}
            >
              {environments.map((env) => (
                <option key={env.id} value={env.id}>{env.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Title" full>
            <input
              className="input"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder="Invoice export stopped producing files"
              autoFocus
            />
          </Field>
          <Field label="Severity">
            <select
              className="select"
              value={form.severity}
              onChange={(e) => setForm({ ...form, severity: e.target.value })}
            >
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </Field>
          <Field label="Summary" full hint="Load individual executions from the execution detail page to attach evidence.">
            <textarea
              className="textarea"
              value={form.summary}
              onChange={(e) => setForm({ ...form, summary: e.target.value })}
            />
          </Field>
          {Boolean(error) && <div className="full"><ErrorText error={error} /></div>}
        </div>
      </Modal>
    </div>
  );
}
