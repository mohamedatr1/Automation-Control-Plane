import React, { useMemo, useState } from 'react';
import type {
  AlertEventDto,
  AlertRuleDto,
  AlertRuleType,
  NotificationChannelDto,
  NotificationDto,
} from '../../shared/types';
import { api, errorText } from '../api';
import { useWorkspace } from '../app';
import {
  Card,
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
  formatNumber,
  notificationTone,
  relativeTime,
  severityTone,
  titleCase,
  useApi,
  useDocumentTitle,
  useToast,
} from '../ui';

const RULE_TYPES: Array<{ value: AlertRuleType; label: string; description: string }> = [
  {
    value: 'consecutive_failures',
    label: 'Consecutive failures',
    description: 'Alert when a workflow ends in N failed/crashed executions in a row.',
  },
  {
    value: 'failure_rate',
    label: 'Failure rate',
    description: 'Alert when the observed failure rate crosses a threshold with enough samples.',
  },
  {
    value: 'stuck_execution',
    label: 'Possibly stuck execution',
    description: 'Alert when a running or waiting execution exceeds an age threshold.',
  },
  {
    value: 'sync_failure',
    label: 'Synchronization problem',
    description: 'Alert on authentication failures, unreachable providers or stale/partial synchronization.',
  },
  {
    value: 'no_recent_success',
    label: 'No recent success',
    description: 'Alert when a workflow with an expected run rate has no success in the window.',
  },
];

export function AlertsPage() {
  useDocumentTitle('Alerts');
  const { selectedEnvId, environments } = useWorkspace();
  const toast = useToast();
  const [tab, setTab] = useState('rules');
  const [ruleOpen, setRuleOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<AlertRuleDto | null>(null);
  const [channelOpen, setChannelOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [ruleForm, setRuleForm] = useState({
    environmentId: selectedEnvId || environments[0]?.id || '',
    name: '',
    type: 'consecutive_failures' as AlertRuleType,
    severity: 'high',
    cooldownMinutes: 30,
    enabled: true,
    channels: [] as string[],
    threshold: 3,
    windowMinutes: 1440,
    thresholdPercent: 25,
    minExecutions: 5,
    afterMinutes: 30,
    staleMinutes: 15,
    hours: 24,
  });
  const [channelForm, setChannelForm] = useState({
    environmentId: selectedEnvId || environments[0]?.id || '',
    name: '',
    kind: 'slack_webhook' as 'slack_webhook' | 'generic_webhook',
    url: '',
    signingSecret: '',
  });

  const envQuery = selectedEnvId ? `?environmentId=${selectedEnvId}` : '';
  const rules = useApi<{ data: AlertRuleDto[] }>(`/v1/alert-rules${envQuery}`, { intervalMs: 30_000 });
  const channels = useApi<{ data: NotificationChannelDto[] }>(
    `/v1/notification-channels${envQuery}`,
    { intervalMs: 30_000 },
  );
  const events = useApi<{ data: AlertEventDto[]; total: number }>(
    `/v1/alert-events${envQuery ? `${envQuery}&` : '?'}limit=50&offset=0`,
    { intervalMs: 20_000 },
  );
  const notifications = useApi<{ data: NotificationDto[]; total: number }>(
    `/v1/notifications${envQuery ? `${envQuery}&` : '?'}limit=50&offset=0`,
    { intervalMs: 20_000 },
  );

  const channelOptions = channels.data?.data ?? [];
  const envChannels = useMemo(
    () => channelOptions.filter((channel) => !ruleForm.environmentId || channel.environmentId === ruleForm.environmentId),
    [channelOptions, ruleForm.environmentId],
  );

  const openCreateRule = () => {
    setEditingRule(null);
    setError(null);
    setRuleForm((current) => ({
      ...current,
      environmentId: selectedEnvId || environments[0]?.id || '',
      name: '',
      type: 'consecutive_failures',
      channels: [],
    }));
    setRuleOpen(true);
  };

  const openEditRule = (rule: AlertRuleDto) => {
    setEditingRule(rule);
    setError(null);
    setRuleForm({
      environmentId: rule.environmentId,
      name: rule.name,
      type: rule.type,
      severity: rule.severity,
      cooldownMinutes: rule.cooldownMinutes,
      enabled: rule.enabled,
      channels: rule.notifyChannelIds,
      threshold: rule.config.threshold ?? 3,
      windowMinutes: rule.config.windowMinutes ?? 1440,
      thresholdPercent: rule.config.thresholdPercent ?? 25,
      minExecutions: rule.config.minExecutions ?? 5,
      afterMinutes: rule.config.afterMinutes ?? 30,
      staleMinutes: rule.config.staleMinutes ?? 15,
      hours: rule.config.hours ?? 24,
    });
    setRuleOpen(true);
  };

  const ruleConfig = (): Record<string, number> => {
    switch (ruleForm.type) {
      case 'consecutive_failures':
        return { threshold: ruleForm.threshold, windowMinutes: ruleForm.windowMinutes };
      case 'failure_rate':
        return {
          thresholdPercent: ruleForm.thresholdPercent,
          minExecutions: ruleForm.minExecutions,
          windowMinutes: ruleForm.windowMinutes,
        };
      case 'stuck_execution':
        return { afterMinutes: ruleForm.afterMinutes };
      case 'sync_failure':
        return { staleMinutes: ruleForm.staleMinutes };
      case 'no_recent_success':
        return { hours: ruleForm.hours };
      default:
        return {};
    }
  };

  const saveRule = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = {
        environmentId: ruleForm.environmentId,
        name: ruleForm.name,
        type: ruleForm.type,
        severity: ruleForm.severity,
        cooldownMinutes: ruleForm.cooldownMinutes,
        enabled: ruleForm.enabled,
        notifyChannelIds: ruleForm.channels,
        config: ruleConfig(),
      };
      if (editingRule) {
        await api(`/v1/alert-rules/${editingRule.id}`, { method: 'PATCH', body });
        toast.push('Alert rule updated');
      } else {
        await api('/v1/alert-rules', { method: 'POST', body });
        toast.push('Alert rule created');
      }
      setRuleOpen(false);
      rules.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const toggleRule = async (rule: AlertRuleDto) => {
    try {
      await api(`/v1/alert-rules/${rule.id}`, { method: 'PATCH', body: { enabled: !rule.enabled } });
      toast.push(rule.enabled ? 'Rule disabled' : 'Rule enabled');
      rules.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const deleteRule = async (rule: AlertRuleDto) => {
    if (!window.confirm(`Delete alert rule "${rule.name}"? Its alert history will also be removed.`)) return;
    try {
      await api(`/v1/alert-rules/${rule.id}`, { method: 'DELETE' });
      toast.push('Alert rule deleted');
      rules.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const saveChannel = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/v1/notification-channels', {
        method: 'POST',
        body: {
          environmentId: channelForm.environmentId,
          name: channelForm.name,
          kind: channelForm.kind,
          url: channelForm.url,
          signingSecret: channelForm.signingSecret || undefined,
        },
      });
      toast.push('Notification channel created');
      setChannelOpen(false);
      setChannelForm((current) => ({ ...current, name: '', url: '', signingSecret: '' }));
      channels.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const testChannel = async (channel: NotificationChannelDto) => {
    try {
      const result = await api<{ ok: boolean; detail: string }>(
        `/v1/notification-channels/${channel.id}/test`,
        { method: 'POST' },
      );
      toast.push(result.detail, result.ok ? 'success' : 'error');
      channels.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  const acknowledge = async (event: AlertEventDto) => {
    try {
      await api(`/v1/alert-events/${event.id}/acknowledge`, { method: 'POST' });
      toast.push('Alert acknowledged; notification escalation is suppressed while acknowledged');
      events.refresh();
    } catch (err) {
      toast.push(errorText(err), 'error');
    }
  };

  return (
    <div className="stack">
      <PageHead
        title="Alerting and notification"
        subtitle="Rules evaluate observed execution evidence. Events deduplicate by rule and target, respect cooldowns, and record each notification attempt separately."
        actions={
          <>
            <button className="btn" onClick={() => { rules.refresh(); channels.refresh(); events.refresh(); notifications.refresh(); }}>
              Refresh
            </button>
            <button className="btn" onClick={() => setChannelOpen(true)} disabled={environments.length === 0}>
              Add channel
            </button>
            <button className="btn btn-primary" onClick={openCreateRule} disabled={environments.length === 0}>
              New rule
            </button>
          </>
        }
      />

      <div className="card flush">
        <div style={{ padding: '10px 14px 0' }}>
          <Tabs
            active={tab}
            onChange={setTab}
            tabs={[
              { id: 'rules', label: 'Rules', count: rules.data?.data.length },
              { id: 'events', label: 'Alert events', count: events.data?.total },
              { id: 'channels', label: 'Channels', count: channels.data?.data.length },
              { id: 'deliveries', label: 'Deliveries', count: notifications.data?.total },
            ]}
          />
        </div>

        <div style={{ padding: 16 }}>
          {tab === 'rules' && (
            <div className="stack">
              {Boolean(rules.error) && <ErrorState error={rules.error} onRetry={rules.refresh} />}
              {rules.loading && !rules.data && <Loading />}
              {rules.data && rules.data.data.length === 0 && (
                <EmptyState title="No alert rules" action={<button className="btn btn-primary" onClick={openCreateRule}>Create a rule</button>}>
                  Rules are evaluated by the background worker every minute and after synchronization.
                </EmptyState>
              )}
              <div className="grid grid-2">
                {rules.data?.data.map((rule) => (
                  <Card key={rule.id} className="stack-sm">
                    <div className="between">
                      <div>
                        <div className="row-tight">
                          <strong>{rule.name}</strong>
                          <Pill tone={severityTone(rule.severity)}>{titleCase(rule.severity)}</Pill>
                          <Pill tone={rule.enabled ? 'ok' : 'muted'} dot>{rule.enabled ? 'Enabled' : 'Disabled'}</Pill>
                        </div>
                        <div className="small muted" style={{ marginTop: 3 }}>
                          {RULE_TYPES.find((t) => t.value === rule.type)?.label ?? titleCase(rule.type)} · cooldown{' '}
                          {rule.cooldownMinutes}m
                        </div>
                      </div>
                    </div>
                    <div className="small">
                      {Object.entries(rule.config)
                        .map(([key, value]) => `${titleCase(key)}: ${value}`)
                        .join(' · ')}
                    </div>
                    <div className="row-tight">
                      <span className="tiny muted">Routes to:</span>
                      {rule.notifyChannelIds.length === 0 ? (
                        <Pill tone="warn">No channel — event only</Pill>
                      ) : (
                        rule.notifyChannelIds.map((id) => (
                          <Pill key={id} tone="muted">
                            {channelOptions.find((channel) => channel.id === id)?.name ?? id.slice(0, 10)}
                          </Pill>
                        ))
                      )}
                    </div>
                    <div className="row-tight">
                      <button className="btn btn-sm" onClick={() => openEditRule(rule)}>Edit</button>
                      <button className="btn btn-sm" onClick={() => toggleRule(rule)}>
                        {rule.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button className="btn btn-sm btn-danger" onClick={() => deleteRule(rule)}>Delete</button>
                    </div>
                  </Card>
                ))}
              </div>
              <div className="banner banner-info">
                <span>
                  Delivery semantics: Slack 2xx is recorded as <b>accepted</b>, not delivered. A generic
                  webhook can return <code>{'{"delivered": true}'}</code> for an explicit receipt. Timeouts are
                  recorded as <b>unknown</b> rather than guessed.
                </span>
              </div>
            </div>
          )}

          {tab === 'events' && (
            <div className="stack">
              {Boolean(events.error) && <ErrorState error={events.error} onRetry={events.refresh} />}
              {events.loading && !events.data && <Loading />}
              {events.data && events.data.data.length === 0 && (
                <EmptyState title="No alert events">
                  Rules create events only when their condition is observed. With no channel configured, events
                  remain visible here with a clear “event only” state.
                </EmptyState>
              )}
              {events.data && events.data.data.length > 0 && (
                <div className="table-wrap" style={{ border: 0 }}>
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Alert</th>
                        <th>Severity</th>
                        <th>Status</th>
                        <th>Triggered</th>
                        <th>Repeats</th>
                        <th>Notifications</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {events.data.data.map((event) => (
                        <tr key={event.id}>
                          <td style={{ maxWidth: 380 }}>
                            <div className="cell-main">{event.ruleName}</div>
                            <div className="cell-sub">{event.summary}</div>
                            {event.workflowName && (
                              <div className="cell-sub">{event.workflowName}</div>
                            )}
                          </td>
                          <td><Pill tone={severityTone(event.severity)}>{titleCase(event.severity)}</Pill></td>
                          <td>
                            <Pill tone={event.status === 'open' ? 'danger' : event.status === 'acknowledged' ? 'warn' : 'ok'} dot>
                              {titleCase(event.status)}
                            </Pill>
                          </td>
                          <td className="small nowrap">{relativeTime(event.triggeredAt)}</td>
                          <td className="small num">{event.occurrenceCount}</td>
                          <td className="small">
                            {event.notificationCount === 0
                              ? <span className="muted">None</span>
                              : `${event.notificationCount} total · ${event.failedNotifications} failed`}
                          </td>
                          <td>
                            {event.status === 'open' && (
                              <button className="btn btn-sm" onClick={() => acknowledge(event)}>Acknowledge</button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'channels' && (
            <div className="stack">
              <div className="banner banner-info">
                <span>
                  A genuinely working integration ships in this release: Slack-compatible incoming webhooks and
                  signed generic webhooks. Channel URLs are encrypted at rest and validated against the egress
                  policy at send time.
                </span>
              </div>
              {Boolean(channels.error) && <ErrorState error={channels.error} onRetry={channels.refresh} />}
              {channels.loading && !channels.data && <Loading />}
              {channels.data && channels.data.data.length === 0 && (
                <EmptyState title="No notification channels" action={<button className="btn btn-primary" onClick={() => setChannelOpen(true)}>Add a webhook channel</button>}>
                  Create a Slack incoming webhook or a generic JSON endpoint. Test delivery is available before
                  routing production alerts.
                </EmptyState>
              )}
              {channels.data && channels.data.data.length > 0 && (
                <div className="table-wrap" style={{ border: 0 }}>
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Channel</th>
                        <th>Kind</th>
                        <th>Enabled</th>
                        <th>Last delivery</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {channels.data.data.map((channel) => (
                        <tr key={channel.id}>
                          <td>
                            <div className="cell-main">{channel.name}</div>
                            <div className="cell-sub">{channel.environmentId ?? 'Global'}</div>
                          </td>
                          <td className="small">{titleCase(channel.kind)}</td>
                          <td><Pill tone={channel.enabled ? 'ok' : 'muted'}>{channel.enabled ? 'Enabled' : 'Disabled'}</Pill></td>
                          <td className="small">
                            {channel.lastDelivery ? (
                              <>
                                <Pill tone={notificationTone(channel.lastDelivery.state)}>
                                  {titleCase(channel.lastDelivery.state)}
                                </Pill>
                                <div className="cell-sub">{relativeTime(channel.lastDelivery.at)}</div>
                              </>
                            ) : (
                              <span className="muted">Never used</span>
                            )}
                          </td>
                          <td className="right nowrap">
                            <button className="btn btn-sm" onClick={() => testChannel(channel)}>Send test</button>{' '}
                            <button
                              className="btn btn-sm"
                              onClick={async () => {
                                try {
                                  await api(`/v1/notification-channels/${channel.id}`, {
                                    method: 'PATCH',
                                    body: { enabled: !channel.enabled },
                                  });
                                  channels.refresh();
                                } catch (err) {
                                  toast.push(errorText(err), 'error');
                                }
                              }}
                            >
                              {channel.enabled ? 'Disable' : 'Enable'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {tab === 'deliveries' && (
            <div className="stack">
              {Boolean(notifications.error) && <ErrorState error={notifications.error} onRetry={notifications.refresh} />}
              {notifications.loading && !notifications.data && <Loading />}
              {notifications.data && notifications.data.data.length === 0 && (
                <EmptyState title="No deliveries yet">
                  Notifications are created only for alert events routed to an enabled channel. Every attempt is
                  logged with HTTP status and a sanitized error.
                </EmptyState>
              )}
              {notifications.data && notifications.data.data.length > 0 && (
                <div className="table-wrap" style={{ border: 0 }}>
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Notification</th>
                        <th>Channel</th>
                        <th>State</th>
                        <th>Attempts</th>
                        <th>Last error</th>
                        <th>Created</th>
                      </tr>
                    </thead>
                    <tbody>
                      {notifications.data.data.map((notification) => (
                        <tr key={notification.id}>
                          <td style={{ maxWidth: 360 }}>
                            <div className="cell-main">{notification.alertSummary}</div>
                            <div className="cell-sub mono">{notification.alertEventId.slice(0, 18)}…</div>
                          </td>
                          <td className="small">{notification.channelName}</td>
                          <td><Pill tone={notificationTone(notification.state)} dot>{titleCase(notification.state)}</Pill></td>
                          <td className="small num">
                            {notification.attempts}/{notification.maxAttempts}
                            {notification.httpStatus && <div className="cell-sub">HTTP {notification.httpStatus}</div>}
                          </td>
                          <td className="small" style={{ maxWidth: 300 }}>
                            <span className="truncate" style={{ display: 'block' }} title={notification.lastError ?? ''}>
                              {notification.lastError ?? '—'}
                            </span>
                          </td>
                          <td className="small nowrap">{relativeTime(notification.createdAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="tiny muted">
                Bounded retries apply to rate limits and server errors. Explicit 4xx responses fail the
                notification. A timeout is recorded as unknown because the receiver may have accepted the
                message.
              </div>
            </div>
          )}
        </div>
      </div>

      <Modal
        open={ruleOpen}
        onClose={() => setRuleOpen(false)}
        title={editingRule ? 'Edit alert rule' : 'New alert rule'}
        large
        footer={
          <>
            <button className="btn" onClick={() => setRuleOpen(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={saveRule} disabled={busy || !ruleForm.name}>
              {busy ? 'Saving…' : editingRule ? 'Save rule' : 'Create rule'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="Environment">
            <select
              className="select"
              value={ruleForm.environmentId}
              onChange={(e) => setRuleForm({ ...ruleForm, environmentId: e.target.value, channels: [] })}
              disabled={Boolean(editingRule)}
            >
              {environments.map((env) => (
                <option key={env.id} value={env.id}>{env.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Name">
            <input
              className="input"
              value={ruleForm.name}
              onChange={(e) => setRuleForm({ ...ruleForm, name: e.target.value })}
              placeholder="Order sync consecutive failures"
              autoFocus
            />
          </Field>
          <Field label="Rule type" full>
            <select
              className="select"
              value={ruleForm.type}
              onChange={(e) => setRuleForm({ ...ruleForm, type: e.target.value as AlertRuleType })}
            >
              {RULE_TYPES.map((type) => (
                <option key={type.value} value={type.value}>{type.label}</option>
              ))}
            </select>
            <span className="hint">{RULE_TYPES.find((t) => t.value === ruleForm.type)?.description}</span>
          </Field>
          {ruleForm.type === 'consecutive_failures' && (
            <>
              <Field label="Consecutive failures">
                <input
                  className="input"
                  type="number"
                  min={2}
                  value={ruleForm.threshold}
                  onChange={(e) => setRuleForm({ ...ruleForm, threshold: Number(e.target.value) })}
                />
              </Field>
              <Field label="Window (minutes)">
                <input
                  className="input"
                  type="number"
                  min={5}
                  value={ruleForm.windowMinutes}
                  onChange={(e) => setRuleForm({ ...ruleForm, windowMinutes: Number(e.target.value) })}
                />
              </Field>
            </>
          )}
          {ruleForm.type === 'failure_rate' && (
            <>
              <Field label="Failure rate threshold (%)">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={100}
                  value={ruleForm.thresholdPercent}
                  onChange={(e) => setRuleForm({ ...ruleForm, thresholdPercent: Number(e.target.value) })}
                />
              </Field>
              <Field label="Minimum executions">
                <input
                  className="input"
                  type="number"
                  min={1}
                  value={ruleForm.minExecutions}
                  onChange={(e) => setRuleForm({ ...ruleForm, minExecutions: Number(e.target.value) })}
                />
              </Field>
            </>
          )}
          {ruleForm.type === 'stuck_execution' && (
            <Field label="Stuck after (minutes)" full>
              <input
                className="input"
                type="number"
                min={5}
                value={ruleForm.afterMinutes}
                onChange={(e) => setRuleForm({ ...ruleForm, afterMinutes: Number(e.target.value) })}
              />
            </Field>
          )}
          {ruleForm.type === 'sync_failure' && (
            <Field label="Stale after (minutes)" full>
              <input
                className="input"
                type="number"
                min={5}
                value={ruleForm.staleMinutes}
                onChange={(e) => setRuleForm({ ...ruleForm, staleMinutes: Number(e.target.value) })}
              />
            </Field>
          )}
          {ruleForm.type === 'no_recent_success' && (
            <Field label="No success for (hours)" full hint="Only applies to workflows with an expected runs/day value.">
              <input
                className="input"
                type="number"
                min={1}
                value={ruleForm.hours}
                onChange={(e) => setRuleForm({ ...ruleForm, hours: Number(e.target.value) })}
              />
            </Field>
          )}
          <Field label="Cooldown (minutes)">
            <input
              className="input"
              type="number"
              min={1}
              value={ruleForm.cooldownMinutes}
              onChange={(e) => setRuleForm({ ...ruleForm, cooldownMinutes: Number(e.target.value) })}
            />
          </Field>
          <Field label="Severity">
            <select
              className="select"
              value={ruleForm.severity}
              onChange={(e) => setRuleForm({ ...ruleForm, severity: e.target.value })}
            >
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </Field>
          <Field label="Notification channels" full hint="No channel means the alert event is recorded without delivery.">
            <div className="stack-sm">
              {envChannels.length === 0 && <span className="small muted">No channels in this environment.</span>}
              {envChannels.map((channel) => (
                <label key={channel.id} className="checkbox">
                  <input
                    type="checkbox"
                    checked={ruleForm.channels.includes(channel.id)}
                    onChange={(e) =>
                      setRuleForm({
                        ...ruleForm,
                        channels: e.target.checked
                          ? [...ruleForm.channels, channel.id]
                          : ruleForm.channels.filter((id) => id !== channel.id),
                      })
                    }
                  />
                  {channel.name} <span className="tiny muted">({channel.kind})</span>
                </label>
              ))}
            </div>
          </Field>
          <label className="checkbox full">
            <input
              type="checkbox"
              checked={ruleForm.enabled}
              onChange={(e) => setRuleForm({ ...ruleForm, enabled: e.target.checked })}
            />
            Rule is enabled
          </label>
          {Boolean(error) && <div className="full"><ErrorText error={error} /></div>}
        </div>
      </Modal>

      <Modal
        open={channelOpen}
        onClose={() => setChannelOpen(false)}
        title="Add notification channel"
        footer={
          <>
            <button className="btn" onClick={() => setChannelOpen(false)}>Cancel</button>
            <button className="btn btn-primary" onClick={saveChannel} disabled={busy || !channelForm.name || !channelForm.url}>
              {busy ? 'Saving…' : 'Create channel'}
            </button>
          </>
        }
      >
        <div className="form-grid">
          <Field label="Environment" full>
            <select
              className="select"
              value={channelForm.environmentId}
              onChange={(e) => setChannelForm({ ...channelForm, environmentId: e.target.value })}
            >
              {environments.map((env) => (
                <option key={env.id} value={env.id}>{env.name}</option>
              ))}
            </select>
          </Field>
          <Field label="Name">
            <input
              className="input"
              value={channelForm.name}
              onChange={(e) => setChannelForm({ ...channelForm, name: e.target.value })}
              placeholder="Ops Slack alerts"
              autoFocus
            />
          </Field>
          <Field label="Kind">
            <select
              className="select"
              value={channelForm.kind}
              onChange={(e) => setChannelForm({ ...channelForm, kind: e.target.value as typeof channelForm.kind })}
            >
              <option value="slack_webhook">Slack incoming webhook</option>
              <option value="generic_webhook">Generic JSON webhook</option>
            </select>
          </Field>
          <Field
            label="Webhook URL"
            full
            hint={
              channelForm.kind === 'slack_webhook'
                ? 'https://hooks.slack.com/services/… — the URL itself is the secret.'
                : 'HTTPS endpoint that accepts a JSON POST.'
            }
          >
            <input
              className="input"
              value={channelForm.url}
              onChange={(e) => setChannelForm({ ...channelForm, url: e.target.value })}
              placeholder="https://hooks.slack.com/services/…"
            />
          </Field>
          {channelForm.kind === 'generic_webhook' && (
            <Field label="HMAC signing secret (optional)" full hint="Sent as X-ACP-Signature: sha256=<hex>.">
              <input
                className="input"
                type="password"
                value={channelForm.signingSecret}
                onChange={(e) => setChannelForm({ ...channelForm, signingSecret: e.target.value })}
              />
            </Field>
          )}
          {Boolean(error) && <div className="full"><ErrorText error={error} /></div>}
          <div className="full tiny muted">
            URLs are encrypted at rest. Delivery validates the URL against the egress policy at send time and
            never follows redirects.
          </div>
        </div>
      </Modal>
    </div>
  );
}
