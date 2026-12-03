import React, { useEffect, useMemo, useState } from 'react';
import type { TeamDto, UserDto } from '../../shared/types';
import { api, errorText } from '../api';
import { useAuth, useWorkspace } from '../app';
import {
  Card,
  CopyButton,
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Modal,
  PageHead,
  Pill,
  Tabs,
  formatDateTime,
  formatDuration,
  formatNumber,
  relativeTime,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

interface ApiToken {
  id: string;
  name: string;
  readOnly: boolean;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  legacy: boolean;
  expired: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  rotatedFrom: string | null;
}

interface PolicyRow {
  actionType: string;
  requiresApproval: boolean;
  approverRole: 'approver' | 'manager';
  allowSelfApproval: boolean;
  enabled: boolean;
}

interface SystemStatus {
  version: string;
  uptimeSeconds: number;
  nodeVersion: string;
  database: { sizeBytes: number; pageCount: number; walSizeBytes: number; integrity: string };
  jobs: Record<string, { pending: number; running: number; dead: number }>;
  deadJobs: Array<{ id: string; kind: string; attempts: number; last_error: string | null; updated_at: string }>;
  recentSyncRuns: Array<{ id: string; connection_id: string; status: string; started_at: string; finished_at: string | null; error_message: string | null }>;
  counts: Record<string, number>;
  worker: { enabled: boolean; heartbeat: string | null; stale: boolean; concurrency: number };
  retention: { executionsDays: number; auditDays: number; notificationsDays: number; archiveBeforeDelete: boolean };
  security: {
    cookieSecure: boolean;
    privateNetworkAllowed: boolean;
    insecureHttpAllowed: boolean;
    encryptionKeyId: string;
  };
}

export function SettingsPage() {
  useDocumentTitle('Settings');
  const { me, meta, refreshMe } = useAuth();
  const { environments, selectedEnvId } = useWorkspace();
  const toast = useToast();
  const isAdmin = me?.user.isAdmin === true;
  const [tab, setTab] = useState('profile');
  const [envId, setEnvId] = useState(selectedEnvId || environments[0]?.id || '');
  const [selectedTeam, setSelectedTeam] = useState('');
  const [error, setError] = useState<unknown>(null);

  const users = useApi<{ data: UserDto[] }>(isAdmin ? '/v1/users' : null);
  const teams = useApi<{ data: TeamDto[] }>('/v1/teams');
  const policies = useApi<{ data: PolicyRow[] }>(
    envId ? `/v1/action-policies?environmentId=${encodeURIComponent(envId)}` : null,
  );
  const status = useApi<SystemStatus>(isAdmin ? '/v1/system/status' : null);
  const tokens = useApi<{ data: ApiToken[] }>('/v1/tokens');
  const members = useApi<{ data: Array<{ userId: string; name: string; email: string; role: string }> }>(
    selectedTeam ? `/v1/teams/${selectedTeam}/members` : null,
  );

  useEffect(() => {
    if (!envId && environments.length > 0) setEnvId(environments[0]!.id);
  }, [envId, environments]);
  useEffect(() => {
    if (!selectedTeam && teams.data?.data.length) setSelectedTeam(teams.data.data[0]!.id);
  }, [selectedTeam, teams.data]);

  const [userOpen, setUserOpen] = useState(false);
  const [userForm, setUserForm] = useState({ name: '', email: '', password: '', isAdmin: false });
  const [resetUser, setResetUser] = useState<UserDto | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [teamOpen, setTeamOpen] = useState(false);
  const [teamName, setTeamName] = useState('');
  const [memberEmail, setMemberEmail] = useState('');
  const [memberRole, setMemberRole] = useState<'owner' | 'member'>('member');
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenForm, setTokenForm] = useState({ name: '', readOnly: false, expiresInDays: 30, currentPassword: '' });
  const [tokenPlaintext, setTokenPlaintext] = useState<string | null>(null);
  const [rotateToken, setRotateToken] = useState<ApiToken | null>(null);
  const [rotateForm, setRotateForm] = useState({ currentPassword: '', expiresInDays: 30 });
  const [passwordForm, setPasswordForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [busy, setBusy] = useState(false);
  const [verify, setVerify] = useState<{ ok: boolean; checked: number; reason: string | null; gaps: number } | null>(null);

  const team = teams.data?.data.find((t) => t.id === selectedTeam) ?? null;

  const createUser = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/v1/users', { method: 'POST', body: userForm });
      toast.push('User created');
      setUserOpen(false);
      setUserForm({ name: '', email: '', password: '', isAdmin: false });
      users.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const updateUser = async (user: UserDto, body: Record<string, unknown>, success: string) => {
    try {
      await api(`/v1/users/${user.id}`, { method: 'PATCH', body });
      toast.push(success);
      users.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const ownReset = async (user: UserDto) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/v1/users/${user.id}/reset-password`, {
        method: 'POST',
        body: { newPassword: resetPassword },
      });
      toast.push('Password reset; user sessions revoked');
      setResetUser(null);
      setResetPassword('');
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const createTeam = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await api<TeamDto>('/v1/teams', { method: 'POST', body: { name: teamName } });
      toast.push('Team created');
      setTeamOpen(false);
      setTeamName('');
      teams.refresh();
      setSelectedTeam(created.id);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const addMember = async () => {
    if (!selectedTeam) return;
    try {
      await api(`/v1/teams/${selectedTeam}/members`, {
        method: 'POST',
        body: { email: memberEmail, role: memberRole },
      });
      toast.push('Team member added');
      setMemberEmail('');
      members.refresh();
      teams.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const savePolicy = async (policy: PolicyRow, patch: Partial<PolicyRow>) => {
    if (!envId) return;
    try {
      await api(`/v1/action-policies/${envId}/${policy.actionType}`, {
        method: 'PATCH',
        body: patch,
      });
      toast.push('Approval policy updated');
      policies.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const changePassword = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (passwordForm.newPassword !== passwordForm.confirm) {
      setError(new Error('New password and confirmation do not match'));
      return;
    }
    setBusy(true);
    try {
      await api('/auth/password', {
        method: 'POST',
        body: {
          currentPassword: passwordForm.currentPassword,
          newPassword: passwordForm.newPassword,
        },
      });
      toast.push('Password changed; other sessions revoked');
      setPasswordForm({ currentPassword: '', newPassword: '', confirm: '' });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const tabs = [
    { id: 'profile', label: 'Profile & tokens' },
    { id: 'teams', label: 'Teams' },
    ...(isAdmin ? [{ id: 'users', label: 'Users' }] : []),
    { id: 'policies', label: 'Approval policies' },
    ...(isAdmin ? [{ id: 'system', label: 'System' }] : []),
  ];

  return (
    <div className="stack">
      <PageHead
        title="Settings"
        subtitle="Identity, access, approval policy and deployment health. Authorization is enforced by the API and service layer — this screen only reflects what your role permits."
        actions={
          <button className="btn" onClick={() => { users.refresh(); teams.refresh(); policies.refresh(); status.refresh(); tokens.refresh(); }}>
            Refresh
          </button>
        }
      />

      <div className="card flush">
        <div style={{ padding: '10px 14px 0' }}>
          <Tabs active={tab} onChange={setTab} tabs={tabs} />
        </div>
        <div style={{ padding: 16 }}>
          {tab === 'profile' && (
            <div className="grid grid-2">
              <Card title="Your account">
                <dl className="dl">
                  <dt>Name</dt><dd>{me?.user.name}</dd>
                  <dt>Email</dt><dd>{me?.user.email}</dd>
                  <dt>Role</dt><dd>{me?.user.isAdmin ? 'Administrator' : 'Member'}</dd>
                  <dt>Session</dt><dd>{me?.authKind === 'bearer' ? 'API token' : 'Browser cookie'}</dd>
                </dl>
                <div className="divider" />
                <form className="stack-sm" onSubmit={changePassword}>
                  <Field label="Current password">
                    <input
                      className="input"
                      type="password"
                      autoComplete="current-password"
                      value={passwordForm.currentPassword}
                      onChange={(e) => setPasswordForm({ ...passwordForm, currentPassword: e.target.value })}
                      required
                    />
                  </Field>
                  <Field label="New password" hint="At least 12 characters. All other sessions are revoked.">
                    <input
                      className="input"
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      value={passwordForm.newPassword}
                      onChange={(e) => setPasswordForm({ ...passwordForm, newPassword: e.target.value })}
                      required
                    />
                  </Field>
                  <Field label="Confirm new password">
                    <input
                      className="input"
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      value={passwordForm.confirm}
                      onChange={(e) => setPasswordForm({ ...passwordForm, confirm: e.target.value })}
                      required
                    />
                  </Field>
                  {Boolean(error) && <ErrorText error={error} />}
                  <button className="btn" type="submit" disabled={busy}>Change password</button>
                </form>
              </Card>

              <Card
                title="API tokens"
                actions={<button className="btn btn-sm" onClick={() => setTokenOpen(true)}>Create token</button>}
                flush
              >
                {Boolean(tokens.error) && <div style={{ padding: 14 }}><ErrorState error={tokens.error} onRetry={tokens.refresh} /></div>}
                {!tokens.data || tokens.data.data.length === 0 ? (
                  <EmptyState title="No API tokens">
                    Tokens authenticate scripts and CI against the REST API. A read-only token can view but never
                    mutate. Tokens inherit your environment permissions.
                  </EmptyState>
                ) : (
                  <div className="table-wrap" style={{ border: 0 }}>
                    <table className="data" style={{ minWidth: 480 }}>
                      <thead>
                        <tr><th>Name</th><th>Access</th><th>Expires</th><th>Last used</th><th /></tr>
                      </thead>
                      <tbody>
                        {tokens.data.data.map((token) => (
                          <tr key={token.id}>
                            <td>
                              <div className="cell-main">{token.name}</div>
                              <div className="cell-sub">
                                created {relativeTime(token.createdAt)}
                                {token.rotatedFrom ? ' · rotated' : ''}
                              </div>
                            </td>
                            <td><Pill tone={token.readOnly ? 'info' : 'warn'}>{token.readOnly ? 'Read-only' : 'Read/write'}</Pill></td>
                            <td className="small">
                              {token.expired ? (
                                <Pill tone="danger">expired</Pill>
                              ) : token.legacy ? (
                                <Pill tone="warn">legacy · {relativeTime(token.expiresAt)}</Pill>
                              ) : (
                                relativeTime(token.expiresAt)
                              )}
                            </td>
                            <td className="small">{token.revokedAt ? 'revoked' : relativeTime(token.lastUsedAt)}</td>
                            <td className="right">
                              {!token.revokedAt && !token.expired && (
                                <button
                                  className="btn btn-sm"
                                  style={{ marginRight: 8 }}
                                  onClick={() => {
                                    setRotateToken(token);
                                    setRotateForm({ currentPassword: '', expiresInDays: 30 });
                                  }}
                                >
                                  Rotate
                                </button>
                              )}
                              {!token.revokedAt && (
                                <button
                                  className="btn btn-sm btn-danger"
                                  onClick={async () => {
                                    if (!window.confirm(`Revoke token "${token.name}"?`)) return;
                                    try {
                                      await api(`/v1/tokens/${token.id}`, { method: 'DELETE' });
                                      toast.push('Token revoked');
                                      tokens.refresh();
                                    } catch (err) {
                                      toast.push(errorText(err), 'error');
                                    }
                                  }}
                                >
                                  Revoke
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div style={{ padding: 14 }} className="tiny muted">
                  The plaintext token is displayed once at creation. Only its SHA-256 hash is stored.
                </div>
              </Card>
            </div>
          )}

          {tab === 'teams' && (
            <div className="grid grid-2">
              <Card
                title="Teams"
                actions={isAdmin ? <button className="btn btn-sm" onClick={() => setTeamOpen(true)}>Create team</button> : undefined}
                flush
              >
                {Boolean(teams.error) && <div style={{ padding: 14 }}><ErrorState error={teams.error} onRetry={teams.refresh} /></div>}
                {!teams.data || teams.data.data.length === 0 ? (
                  <EmptyState title="No teams" />
                ) : (
                  <div className="table-wrap" style={{ border: 0 }}>
                    <table className="data" style={{ minWidth: 420 }}>
                      <thead><tr><th>Team</th><th>Role</th><th>Environments</th><th /></tr></thead>
                      <tbody>
                        {teams.data.data.map((t) => (
                          <tr key={t.id} className={selectedTeam === t.id ? 'clickable' : ''}>
                            <td>
                              <button className="link-button cell-main" onClick={() => setSelectedTeam(t.id)}>{t.name}</button>
                              <div className="cell-sub">{t.memberCount} member(s)</div>
                            </td>
                            <td><Pill tone="muted">{t.role}</Pill></td>
                            <td className="num">{t.environmentCount}</td>
                            <td className="right">
                              <button className="btn btn-sm" onClick={() => setSelectedTeam(t.id)}>Members</button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div style={{ padding: 14 }} className="tiny muted">
                  Team owners implicitly manage their team's environments. Explicit environment grants can raise or
                  lower access for an individual environment.
                </div>
              </Card>

              <Card title={team ? `${team.name} members` : 'Select a team'}>
                {!selectedTeam ? (
                  <div className="small muted">Choose a team to view its members.</div>
                ) : (
                  <>
                    <div className="stack-sm">
                      {(members.data?.data ?? []).map((member) => (
                        <div key={member.userId} className="between">
                          <div>
                            <div className="small">{member.name}</div>
                            <div className="tiny muted">{member.email}</div>
                          </div>
                          <div className="row-tight">
                            <Pill tone={member.role === 'owner' ? 'warn' : 'muted'}>{member.role}</Pill>
                            {isAdmin && member.role !== 'owner' && (
                              <button
                                className="btn btn-ghost btn-sm"
                                onClick={async () => {
                                  try {
                                    await api(`/v1/teams/${selectedTeam}/members/${member.userId}`, { method: 'DELETE' });
                                    toast.push('Team member removed');
                                    members.refresh();
                                    teams.refresh();
                                  } catch (err) {
                                    toast.push(errorText(err), 'error');
                                  }
                                }}
                              >
                                Remove
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                    {isAdmin && (
                      <>
                        <div className="divider" />
                        <div className="form-grid">
                          <Field label="Add member by email">
                            <input
                              className="input"
                              type="email"
                              value={memberEmail}
                              onChange={(e) => setMemberEmail(e.target.value)}
                              placeholder="teammate@company.com"
                            />
                          </Field>
                          <Field label="Team role">
                            <select
                              className="select"
                              value={memberRole}
                              onChange={(e) => setMemberRole(e.target.value as 'owner' | 'member')}
                            >
                              <option value="member">Member</option>
                              <option value="owner">Owner</option>
                            </select>
                          </Field>
                        </div>
                        <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={addMember} disabled={!memberEmail}>
                          Add member
                        </button>
                      </>
                    )}
                  </>
                )}
              </Card>
            </div>
          )}

          {tab === 'users' && isAdmin && (
            <Card
              title="Users"
              actions={<button className="btn btn-sm btn-primary" onClick={() => setUserOpen(true)}>Create user</button>}
              flush
            >
              {Boolean(users.error) && <div style={{ padding: 14 }}><ErrorState error={users.error} onRetry={users.refresh} /></div>}
              {!users.data ? (
                <Loading />
              ) : (
                <div className="table-wrap" style={{ border: 0 }}>
                  <table className="data">
                    <thead>
                      <tr><th>User</th><th>Admin</th><th>Active</th><th>Teams</th><th>Last login</th><th /></tr>
                    </thead>
                    <tbody>
                      {users.data.data.map((user) => (
                        <tr key={user.id}>
                          <td>
                            <div className="cell-main">{user.name}{user.id === me?.user.id ? ' (you)' : ''}</div>
                            <div className="cell-sub">{user.email}</div>
                          </td>
                          <td><Pill tone={user.isAdmin ? 'warn' : 'muted'}>{user.isAdmin ? 'Admin' : 'Member'}</Pill></td>
                          <td><Pill tone={user.isActive ? 'ok' : 'danger'}>{user.isActive ? 'Active' : 'Disabled'}</Pill></td>
                          <td className="small">{user.teams.map((t) => t.name).join(', ') || '—'}</td>
                          <td className="small">{relativeTime(user.lastLoginAt)}</td>
                          <td className="right nowrap">
                            <button
                              className="btn btn-sm"
                              onClick={() => updateUser(user, { isAdmin: !user.isAdmin }, user.isAdmin ? 'Admin rights removed' : 'Admin rights granted')}
                            >
                              {user.isAdmin ? 'Remove admin' : 'Make admin'}
                            </button>{' '}
                            <button className="btn btn-sm" onClick={() => setResetUser(user)}>Reset password</button>{' '}
                            <button
                              className="btn btn-sm"
                              onClick={() => updateUser(user, { isActive: !user.isActive }, user.isActive ? 'User disabled' : 'User enabled')}
                              disabled={user.id === me?.user.id}
                            >
                              {user.isActive ? 'Disable' : 'Enable'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}

          {tab === 'policies' && (
            <div className="stack">
              <Card>
                <div className="toolbar">
                  <label className="field">
                    <span className="label">Environment</span>
                    <select className="select" value={envId} onChange={(e) => setEnvId(e.target.value)}>
                      {environments.map((env) => (
                        <option key={env.id} value={env.id}>{env.name}</option>
                      ))}
                    </select>
                  </label>
                  <div className="field">
                    <span className="label">How enforcement works</span>
                    <span className="small muted">
                      Policies are evaluated when a request is created and re-checked before dispatch. Requesters
                      cannot approve their own action unless explicitly allowed.
                    </span>
                  </div>
                </div>
              </Card>
              {Boolean(policies.error) && <ErrorState error={policies.error} onRetry={policies.refresh} />}
              {!policies.data ? (
                <Loading />
              ) : (
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Action</th>
                        <th>Enabled</th>
                        <th>Requires approval</th>
                        <th>Approver role</th>
                        <th>Self-approval</th>
                      </tr>
                    </thead>
                    <tbody>
                      {policies.data.data.map((policy) => (
                        <tr key={policy.actionType}>
                          <td>
                            <div className="cell-main">{titleCase(policy.actionType)}</div>
                            <div className="cell-sub">
                              {policy.actionType.includes('activation') || policy.actionType === 'deactivate_workflow'
                                ? 'Provider mutation with state read-back'
                                : policy.actionType.includes('retry') || policy.actionType.includes('replay')
                                  ? 'May duplicate downstream side effects'
                                  : 'Read-mostly operation'}
                            </div>
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={policy.enabled}
                              onChange={(e) => savePolicy(policy, { enabled: e.target.checked })}
                              aria-label={`Enable ${policy.actionType}`}
                            />
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={policy.requiresApproval}
                              onChange={(e) => savePolicy(policy, { requiresApproval: e.target.checked })}
                              aria-label={`Require approval for ${policy.actionType}`}
                            />
                          </td>
                          <td>
                            <select
                              className="select"
                              value={policy.approverRole}
                              onChange={(e) => savePolicy(policy, { approverRole: e.target.value as 'approver' | 'manager' })}
                              style={{ minHeight: 30, padding: '3px 26px 3px 8px', width: 130 }}
                            >
                              <option value="approver">Approver</option>
                              <option value="manager">Manager</option>
                            </select>
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={policy.allowSelfApproval}
                              onChange={(e) => savePolicy(policy, { allowSelfApproval: e.target.checked })}
                              aria-label={`Allow self approval for ${policy.actionType}`}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="banner banner-warn">
                <strong>Default policy</strong>
                <span>
                  Retry and synchronization run for operators without approval. Replay and activation/deactivation
                  require an approver, and self-approval is off. Change this only with a documented operational
                  reason.
                </span>
              </div>
            </div>
          )}

          {tab === 'system' && isAdmin && (
            <div className="stack">
              {Boolean(status.error) && <ErrorState error={status.error} onRetry={status.refresh} />}
              {!status.data ? (
                <Loading label="Loading system status…" />
              ) : (
                <>
                  <div className="grid grid-4">
                    <Card tight>
                      <div className="kpi-label">Application</div>
                      <div className="kpi-value" style={{ fontSize: 20 }}>v{status.data.version}</div>
                      <div className="kpi-meta">Node {status.data.nodeVersion} · up {formatDuration(status.data.uptimeSeconds * 1000)}</div>
                    </Card>
                    <Card tight>
                      <div className="kpi-label">Database</div>
                      <div className="kpi-value" style={{ fontSize: 20 }}>{formatNumber(Math.round(status.data.database.sizeBytes / 1024 / 1024))} MB</div>
                      <div className="kpi-meta">integrity: {status.data.database.integrity} · WAL {formatNumber(Math.round(status.data.database.walSizeBytes / 1024))} KB</div>
                    </Card>
                    <Card tight>
                      <div className="kpi-label">Worker</div>
                      <div className="kpi-value" style={{ fontSize: 20 }}>
                        {status.data.worker.enabled ? (status.data.worker.stale ? 'Stale' : 'Healthy') : 'Disabled'}
                      </div>
                      <div className="kpi-meta">
                        heartbeat {status.data.worker.heartbeat ? relativeTime(status.data.worker.heartbeat) : 'never'} · concurrency {status.data.worker.concurrency}
                      </div>
                    </Card>
                    <Card tight>
                      <div className="kpi-label">Executions</div>
                      <div className="kpi-value" style={{ fontSize: 20 }}>{formatNumber(status.data.counts.executions)}</div>
                      <div className="kpi-meta">{formatNumber(status.data.counts.workflows)} workflows · {formatNumber(status.data.counts.audit_entries)} audit entries</div>
                    </Card>
                  </div>

                  <div className="grid grid-2">
                    <Card title="Job queue">
                      <div className="table-wrap" style={{ border: 0 }}>
                        <table className="data" style={{ minWidth: 400 }}>
                          <thead><tr><th>Kind</th><th>Pending</th><th>Running</th><th>Dead</th></tr></thead>
                          <tbody>
                            {Object.entries(status.data.jobs).map(([kind, counts]) => (
                              <tr key={kind}>
                                <td className="small mono">{kind}</td>
                                <td className="num">{counts.pending}</td>
                                <td className="num">{counts.running}</td>
                                <td className="num" style={{ color: counts.dead > 0 ? 'var(--danger)' : undefined }}>{counts.dead}</td>
                              </tr>
                            ))}
                            {Object.keys(status.data.jobs).length === 0 && (
                              <tr><td colSpan={4} className="empty-row">No jobs recorded yet.</td></tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                      <div className="divider" />
                      <div className="row">
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            try {
                              const result = await api<{ recovered: number }>('/v1/system/recover-sync', { method: 'POST' });
                              toast.push(`Recovered ${result.recovered} interrupted synchronization run(s)`);
                              status.refresh();
                            } catch (err) {
                              toast.push(errorText(err), 'error');
                            }
                          }}
                        >
                          Recover interrupted syncs
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            try {
                              const result = await api<{ ok: boolean; checked: number; reason: string | null; gaps: number }>(
                                '/v1/audit/verify',
                                { method: 'POST' },
                              );
                              setVerify(result);
                              toast.push(result.ok ? `Audit verified: ${result.checked} entries` : 'Audit verification failed', result.ok ? 'success' : 'error');
                            } catch (err) {
                              toast.push(errorText(err), 'error');
                            }
                          }}
                        >
                          Verify audit chain
                        </button>
                      </div>
                      {verify && (
                        <div className={`banner ${verify.ok ? 'banner-info' : 'banner-danger'}`} style={{ marginTop: 10 }}>
                          {verify.ok
                            ? `Valid: ${verify.checked} entries, ${verify.gaps} id gap(s).`
                            : `Broken: ${verify.reason}`}
                        </div>
                      )}
                    </Card>

                    <Card title="Deployment posture">
                      <dl className="dl">
                        <dt>Secure cookies</dt>
                        <dd><Pill tone={status.data.security.cookieSecure ? 'ok' : 'warn'}>{status.data.security.cookieSecure ? 'Enabled' : 'Disabled (dev)'}</Pill></dd>
                        <dt>Private network egress</dt>
                        <dd><Pill tone={status.data.security.privateNetworkAllowed ? 'warn' : 'ok'}>{status.data.security.privateNetworkAllowed ? 'Allowed' : 'Blocked'}</Pill></dd>
                        <dt>Insecure HTTP</dt>
                        <dd><Pill tone={status.data.security.insecureHttpAllowed ? 'warn' : 'ok'}>{status.data.security.insecureHttpAllowed ? 'Allowed (dev)' : 'Blocked'}</Pill></dd>
                        <dt>Encryption key id</dt>
                        <dd className="mono">{status.data.security.encryptionKeyId}</dd>
                        <dt>Execution retention</dt>
                        <dd>{status.data.retention.executionsDays} days · archive {status.data.retention.archiveBeforeDelete ? 'on' : 'off'}</dd>
                        <dt>Audit retention</dt>
                        <dd>{status.data.retention.auditDays} days (never deleted by retention)</dd>
                        <dt>Notification retention</dt>
                        <dd>{status.data.retention.notificationsDays} days</dd>
                      </dl>
                      <div className="divider" />
                      <div className="small muted">
                        Backups are created with <code>npm run backup</code>; restore requires the service to be
                        stopped and uses <code>npm run restore -- &lt;file&gt;</code>. Keep the encryption key
                        separate from the backup.
                      </div>
                    </Card>
                  </div>

                  <Card title="Recent synchronizations" flush>
                    {status.data.recentSyncRuns.length === 0 ? (
                      <EmptyState title="No synchronization runs yet" />
                    ) : (
                      <div className="table-wrap" style={{ border: 0 }}>
                        <table className="data">
                          <thead><tr><th>Started</th><th>Connection</th><th>Status</th><th>Finished</th><th>Error</th></tr></thead>
                          <tbody>
                            {status.data.recentSyncRuns.map((run) => (
                              <tr key={run.id}>
                                <td className="small nowrap">{formatDateTime(run.started_at)}</td>
                                <td className="small mono">{run.connection_id.slice(0, 14)}…</td>
                                <td><Pill tone={run.status === 'success' ? 'ok' : run.status === 'failed' ? 'danger' : 'warn'}>{titleCase(run.status)}</Pill></td>
                                <td className="small nowrap">{run.finished_at ? formatDateTime(run.finished_at) : '—'}</td>
                                <td className="small" style={{ maxWidth: 300 }}>{run.error_message ?? '—'}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Card>

                  {status.data.deadJobs.length > 0 && (
                    <Card title="Dead-letter jobs">
                      <div className="stack-sm">
                        {status.data.deadJobs.map((job) => (
                          <div key={job.id} className="note">
                            <div className="between">
                              <span className="small mono">{job.kind}</span>
                              <span className="tiny muted">{job.attempts} attempt(s) · {relativeTime(job.updated_at)}</span>
                            </div>
                            <div className="small" style={{ color: 'var(--danger)' }}>{job.last_error}</div>
                          </div>
                        ))}
                      </div>
                    </Card>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <Modal
        open={userOpen}
        onClose={() => setUserOpen(false)}
        title="Create user"
        footer={
          <>
            <button className="btn" onClick={() => setUserOpen(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={createUser} disabled={busy || !userForm.email || !userForm.password}>
              {busy ? 'Creating…' : 'Create user'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="Name"><input className="input" value={userForm.name} onChange={(e) => setUserForm({ ...userForm, name: e.target.value })} /></Field>
          <Field label="Email"><input className="input" type="email" value={userForm.email} onChange={(e) => setUserForm({ ...userForm, email: e.target.value })} /></Field>
          <Field label="Initial password" full hint="At least 12 characters. Communicate it out of band; the user can change it after signing in.">
            <input className="input" type="password" value={userForm.password} onChange={(e) => setUserForm({ ...userForm, password: e.target.value })} />
          </Field>
          <label className="checkbox full">
            <input type="checkbox" checked={userForm.isAdmin} onChange={(e) => setUserForm({ ...userForm, isAdmin: e.target.checked })} />
            Grant administrator rights
          </label>
          {Boolean(error) && <div className="full"><ErrorText error={error} /></div>}
        </div>
      </Modal>

      <Modal
        open={Boolean(resetUser)}
        onClose={() => setResetUser(null)}
        title={`Reset password for ${resetUser?.name ?? ''}`}
        footer={
          <>
            <button className="btn" onClick={() => setResetUser(null)}>Cancel</button>
            <button className="btn btn-primary" onClick={() => resetUser && ownReset(resetUser)} disabled={busy || resetPassword.length < 12}>
              {busy ? 'Resetting…' : 'Reset password'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <p className="small">All sessions for this user will be revoked. Communicate the new password out of band.</p>
          <Field label="New password">
            <input className="input" type="password" value={resetPassword} onChange={(e) => setResetPassword(e.target.value)} minLength={12} />
          </Field>
          {Boolean(error) && <ErrorText error={error} />}
        </div>
      </Modal>

      <Modal
        open={teamOpen}
        onClose={() => setTeamOpen(false)}
        title="Create team"
        footer={
          <>
            <button className="btn" onClick={() => setTeamOpen(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={createTeam} disabled={busy || !teamName}>
              {busy ? 'Creating…' : 'Create team'}
            </button>
          </>
        }
      >
        <Field label="Team name">
          <input className="input" value={teamName} onChange={(e) => setTeamName(e.target.value)} autoFocus />
        </Field>
        {Boolean(error) && <div style={{ marginTop: 10 }}><ErrorText error={error} /></div>}
      </Modal>

      <Modal
        open={tokenOpen}
        onClose={() => setTokenOpen(false)}
        title="Create API token"
        footer={
          <>
            <button className="btn" onClick={() => setTokenOpen(false)}>Cancel</button>
            <button
              className="btn btn-primary"
              disabled={busy || !tokenForm.name || !tokenForm.currentPassword}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  const result = await api<ApiToken & { plaintext: string }>('/v1/tokens', {
                    method: 'POST',
                    body: tokenForm,
                  });
                  setTokenPlaintext(result.plaintext);
                  setTokenOpen(false);
                  setTokenForm({ name: '', readOnly: false, expiresInDays: 30, currentPassword: '' });
                  tokens.refresh();
                } catch (err) {
                  setError(err);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Creating…' : 'Create token'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="Token name" full><input className="input" value={tokenForm.name} onChange={(e) => setTokenForm({ ...tokenForm, name: e.target.value })} placeholder="CI reporting script" /></Field>
          <Field label="Expires in days"><input className="input" type="number" min={1} max={3650} value={tokenForm.expiresInDays} onChange={(e) => setTokenForm({ ...tokenForm, expiresInDays: Number(e.target.value) })} /></Field>
          <Field label="Current password (required)"><input className="input" type="password" autoComplete="current-password" value={tokenForm.currentPassword} onChange={(e) => setTokenForm({ ...tokenForm, currentPassword: e.target.value })} /></Field>
          <label className="checkbox full">
            <input type="checkbox" checked={tokenForm.readOnly} onChange={(e) => setTokenForm({ ...tokenForm, readOnly: e.target.checked })} />
            Read-only token (no mutations)
          </label>
          {Boolean(error) && <div className="full"><ErrorText error={error} /></div>}
        </div>
      </Modal>

      <Modal
        open={rotateToken !== null}
        onClose={() => setRotateToken(null)}
        title="Rotate API token"
        footer={
          <>
            <button className="btn" onClick={() => setRotateToken(null)}>Cancel</button>
            <button
              className="btn btn-primary"
              disabled={busy || !rotateForm.currentPassword}
              onClick={async () => {
                if (!rotateToken) return;
                setBusy(true);
                setError(null);
                try {
                  const result = await api<ApiToken & { plaintext: string }>(`/v1/tokens/${rotateToken.id}/rotate`, {
                    method: 'POST',
                    body: rotateForm,
                  });
                  setTokenPlaintext(result.plaintext);
                  setRotateToken(null);
                  tokens.refresh();
                } catch (err) {
                  setError(err);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Rotating…' : 'Rotate token'}
            </button>
          </>
        }
      >
        <div className="stack-sm">
          <div className="banner banner-warn">
            <span>The old token is revoked immediately. The new token is shown once.</span>
          </div>
          <Field label="Current password (required)">
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={rotateForm.currentPassword}
              onChange={(e) => setRotateForm({ ...rotateForm, currentPassword: e.target.value })}
            />
          </Field>
          <Field label="New expiry in days">
            <input
              className="input"
              type="number"
              min={1}
              max={3650}
              value={rotateForm.expiresInDays}
              onChange={(e) => setRotateForm({ ...rotateForm, expiresInDays: Number(e.target.value) })}
            />
          </Field>
          {Boolean(error) && <ErrorText error={error} />}
        </div>
      </Modal>

      <Modal
        open={tokenPlaintext !== null}
        onClose={() => setTokenPlaintext(null)}
        title="Copy your token now"
        footer={<button className="btn btn-primary" onClick={() => setTokenPlaintext(null)}>Done</button>}
      >
        <div className="stack-sm">
          <div className="banner banner-warn">
            <span>This value is shown once. Store it in a secret manager, not in source control.</span>
          </div>
          <div className="code-block">{tokenPlaintext}</div>
          {tokenPlaintext && <CopyButton value={tokenPlaintext} label="Copy token" />}
        </div>
      </Modal>
    </div>
  );
}
