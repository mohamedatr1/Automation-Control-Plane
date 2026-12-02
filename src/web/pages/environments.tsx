import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import type { EnvironmentDto, Severity } from '../../shared/types';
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
  Pill,
  formatNumber,
  formatPercent,
  relativeTime,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

export function EnvironmentsPage() {
  useDocumentTitle('Environments');
  const toast = useToast();
  const { data, error, loading, refresh } = useApi<{ data: EnvironmentDto[] }>('/v1/environments', {
    intervalMs: 30_000,
  });
  const teams = useApi<{ data: Array<{ id: string; name: string; role: string }> }>('/v1/teams');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<unknown>(null);
  const [form, setForm] = useState({
    teamId: '',
    name: '',
    description: '',
    criticality: 'medium' as Severity,
  });

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFormError(null);
    try {
      const created = await api<EnvironmentDto>('/v1/environments', {
        method: 'POST',
        body: {
          teamId: form.teamId,
          name: form.name,
          description: form.description || undefined,
          criticality: form.criticality,
        },
      });
      toast.push(`Environment "${created.name}" created`);
      setOpen(false);
      setForm({ teamId: form.teamId, name: '', description: '', criticality: 'medium' });
      refresh();
    } catch (err) {
      setFormError(err);
    } finally {
      setBusy(false);
    }
  };

  const teamOptions = teams.data?.data ?? [];
  const canCreate = teamOptions.length > 0;

  return (
    <div className="stack">
      <PageHead
        title="Environments"
        subtitle="Each environment is a governed boundary around one or more automation instances. Access, approval policy and alert routing are enforced per environment."
        actions={
          <>
            <button className="btn" onClick={refresh}>
              Refresh
            </button>
            <button
              className="btn btn-primary"
              onClick={() => {
                setForm((current) => ({ ...current, teamId: current.teamId || teamOptions[0]?.id || '' }));
                setOpen(true);
              }}
              disabled={!canCreate}
              title={canCreate ? undefined : 'You need a team where you are an owner'}
            >
              New environment
            </button>
          </>
        }
      />

      {Boolean(error) && <ErrorState error={error} onRetry={refresh} />}
      {loading && !data && <Loading label="Loading environments…" />}
      {data && data.data.length === 0 && (
        <EmptyState
          title="No environments yet"
          action={
            <button className="btn btn-primary" onClick={() => setOpen(true)} disabled={!canCreate}>
              Create the first environment
            </button>
          }
        >
          Create an environment, then connect an n8n instance. Workflows and executions will be synchronized
          into the registry, and health/alerting takes over from there.
        </EmptyState>
      )}

      {data && data.data.length > 0 && (
        <div className="grid grid-2">
          {data.data.map((env) => (
            <Link key={env.id} to={`/environments/${env.id}`} style={{ color: 'inherit' }}>
              <Card className="stack-sm">
                <div className="between">
                  <div className="row" style={{ gap: 8 }}>
                    <h2 style={{ fontSize: 16 }}>{env.name}</h2>
                    <HealthPill state={env.health.state} />
                    {env.isSample && <Pill tone="warn">Sample data</Pill>}
                  </div>
                  <span className="pill pill-muted">{titleCase(env.role)}</span>
                </div>
                <div className="small muted">{env.teamName} · {titleCase(env.criticality)} criticality</div>
                {env.description && <div className="small">{env.description}</div>}
                <div className="row" style={{ gap: 20, marginTop: 6 }}>
                  <div>
                    <div className="tiny muted">WORKFLOWS</div>
                    <div className="num" style={{ fontWeight: 650 }}>{formatNumber(env.workflowCount)}</div>
                  </div>
                  <div>
                    <div className="tiny muted">CONNECTIONS</div>
                    <div className="num" style={{ fontWeight: 650 }}>{formatNumber(env.connectionCount)}</div>
                  </div>
                  <div>
                    <div className="tiny muted">24H SUCCESS</div>
                    <div className="num" style={{ fontWeight: 650 }}>{formatPercent(env.health.successRate24h)}</div>
                  </div>
                  <div>
                    <div className="tiny muted">OPEN INCIDENTS</div>
                    <div className="num" style={{ fontWeight: 650 }}>{env.openIncidents}</div>
                  </div>
                </div>
                <div className="row" style={{ marginTop: 8 }}>
                  <HealthBar score={env.health.score} />
                  <span className="small mono">{env.health.score ?? '—'}%</span>
                </div>
                {env.health.reasons.length > 0 ? (
                  <ul className="reason-list">
                    {env.health.reasons.slice(0, 3).map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : (
                  <div className="small" style={{ color: 'var(--ok)' }}>
                    No active health warnings.
                  </div>
                )}
                <div className="tiny faint">
                  Last synchronization: {relativeTime(env.health.lastSyncAt)}
                </div>
              </Card>
            </Link>
          ))}
        </div>
      )}

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Create environment"
        footer={
          <>
            <button className="btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={create} disabled={busy || !form.name || !form.teamId}>
              {busy ? 'Creating…' : 'Create environment'}
            </button>
          </>
        }
      >
        <form className="form-grid" onSubmit={create}>
          <Field label="Team" full>
            <select
              className="select"
              value={form.teamId}
              onChange={(e) => setForm({ ...form, teamId: e.target.value })}
              required
            >
              {teamOptions.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Name" full>
            <input
              className="input"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Production automations"
              required
              autoFocus
            />
          </Field>
          <Field label="Description" full hint="What business operations depend on this environment?">
            <textarea
              className="textarea"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="Customer-facing order and billing automations."
            />
          </Field>
          <Field label="Criticality">
            <select
              className="select"
              value={form.criticality}
              onChange={(e) => setForm({ ...form, criticality: e.target.value as Severity })}
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="critical">Critical</option>
            </select>
          </Field>
          <div className="field">
            <span className="label">What happens next</span>
            <span className="hint">
              Default approval policies and alert rules are created. Add a connection, then trigger the first
              synchronization.
            </span>
          </div>
          {Boolean(formError) && <div className="full"><ErrorText error={formError} /></div>}
        </form>
      </Modal>
    </div>
  );
}
