import React, { useState } from 'react';
import { api, errorText } from '../api';
import { useAuth } from '../app';
import { ErrorText, Field, useDocumentTitle } from '../ui';

function Panel() {
  return (
    <div className="auth-aside">
      <div>
        <div className="row" style={{ marginBottom: 26 }}>
          <div className="brand-mark" style={{ width: 34, height: 34 }}>
            ACP
          </div>
          <div>
            <div className="brand-name">Automation Control Plane</div>
            <div className="brand-sub">Operate with evidence</div>
          </div>
        </div>
        <h1>Know what your automations are doing — before your customers do.</h1>
        <p>
          A governance and observability layer for n8n estates. Register every workflow, watch execution
          health, investigate failures with real evidence, and apply controlled fixes with approvals and an
          immutable audit trail.
        </p>
        <div className="auth-points">
          <div className="auth-point">
            <b>01</b>
            <span>Multi-instance registry with source identity, ownership and observed configuration history.</span>
          </div>
          <div className="auth-point">
            <b>02</b>
            <span>Execution observability that distinguishes failure, delay, duplication and unknown provider outcomes.</span>
          </div>
          <div className="auth-point">
            <b>03</b>
            <span>Least-privilege roles, separation of duties and approval-gated operations.</span>
          </div>
          <div className="auth-point">
            <b>04</b>
            <span>Immutable audit history, alert delivery evidence and backup/restore procedures.</span>
          </div>
        </div>
      </div>
      <p className="small muted">
        Self-hosted. No telemetry leaves your deployment. Provider credentials are encrypted at rest with
        AES-256-GCM and never returned by the API.
      </p>
    </div>
  );
}

export function LoginPage() {
  const { login, meta } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useDocumentTitle('Sign in');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await login(email, password);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <Panel />
      <div className="auth-main">
        <div className="auth-card">
          <h2>Sign in</h2>
          <p className="sub">
            {meta?.demoMode
              ? 'Demonstration mode is enabled. Only synthetic sample data is present unless you connected a provider.'
              : 'Use your control plane account. Sessions are HttpOnly and CSRF-protected.'}
          </p>
          {Boolean(error) && <ErrorText error={error} />}
          <form className="stack-sm" onSubmit={submit} style={{ marginTop: 14 }}>
            <Field label="Email">
              <input
                className="input"
                type="email"
                autoComplete="username"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
              />
            </Field>
            <Field label="Password">
              <input
                className="input"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
              />
            </Field>
            <button className="btn btn-primary" type="submit" disabled={busy} style={{ marginTop: 6 }}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
          <div className="auth-foot">
            First run? Setup was completed already or first-run setup is restricted to loopback. See the
            deployment guide for recovery.
          </div>
        </div>
      </div>
    </div>
  );
}

export function SetupPage() {
  const { setup } = useAuth();
  const [form, setForm] = useState({
    name: '',
    email: '',
    password: '',
    teamName: '',
    setupToken: '',
  });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useDocumentTitle('First-run setup');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (form.setupToken) {
        const result = await api<{ csrfToken: string }>('/setup', {
          method: 'POST',
          headers: { 'x-setup-token': form.setupToken },
          body: {
            name: form.name,
            email: form.email,
            password: form.password,
            teamName: form.teamName,
          },
        });
        window.location.reload();
        void result;
        return;
      }
      await setup({
        name: form.name,
        email: form.email,
        password: form.password,
        teamName: form.teamName,
      });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <Panel />
      <div className="auth-main">
        <div className="auth-card">
          <h2>First-run setup</h2>
          <p className="sub">
            Create the first administrator. This account owns the initial team and can add users, connect
            n8n instances and configure approval policies.
          </p>
          {Boolean(error) && <ErrorText error={error} />}
          <form className="stack-sm" onSubmit={submit} style={{ marginTop: 14 }}>
            <Field label="Your name">
              <input
                className="input"
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Alex Operator"
              />
            </Field>
            <Field label="Email">
              <input
                className="input"
                type="email"
                required
                autoComplete="username"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
                placeholder="you@company.com"
              />
            </Field>
            <Field
              label="Password"
              hint="At least 12 characters. Do not use the email name or a common password."
            >
              <input
                className="input"
                type="password"
                required
                minLength={12}
                autoComplete="new-password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
              />
            </Field>
            <Field label="Team or organisation">
              <input
                className="input"
                required
                value={form.teamName}
                onChange={(e) => setForm({ ...form, teamName: e.target.value })}
                placeholder="Acme Operations"
              />
            </Field>
            <Field
              label="Setup token (only if required)"
              hint="Required when the API is exposed beyond loopback. Configured as SETUP_TOKEN."
            >
              <input
                className="input"
                type="password"
                value={form.setupToken}
                onChange={(e) => setForm({ ...form, setupToken: e.target.value })}
                autoComplete="off"
              />
            </Field>
            <button className="btn btn-primary" type="submit" disabled={busy} style={{ marginTop: 6 }}>
              {busy ? 'Creating administrator…' : 'Create administrator'}
            </button>
          </form>
          <div className="auth-foot">
            By continuing you are responsible for securing this deployment: HTTPS, a strong encryption key, a
            trusted network boundary and backups.
          </div>
        </div>
      </div>
    </div>
  );
}
