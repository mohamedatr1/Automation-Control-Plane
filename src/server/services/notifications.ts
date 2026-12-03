import type {
  AlertEventDto,
  AlertRuleDto,
  CapabilityDto,
  NotificationChannelDto,
  NotificationDto,
  NotificationState,
} from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type {
  AlertEventRow,
  AlertRuleRow,
  NotificationChannelRow,
  NotificationRow,
} from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { assertEnvRole, listAccessibleEnvironments } from '../auth/access.js';
import { encryptSecret, decryptSecret } from '../lib/crypto.js';
import { signWebhook } from '../lib/webhook-signature.js';
import { AppError, errors } from '../lib/errors.js';
import { resolveAndValidateHost, validateUrlSyntax } from '../lib/egress.js';
import { guardedAgent } from '../lib/egress.js';
import { newId } from '../lib/ids.js';
import { backoffDelayMs, nowIso } from '../lib/time.js';
import { responseExcerpt, sanitizeErrorMessage } from '../lib/redact.js';
import { fetch } from 'undici';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';

export interface ChannelConfig {
  url: string;
  signingSecret?: string;
  signingSecretId?: string;
}

/**
 * Slack incoming webhooks have no delivery receipt: a 2xx means Slack accepted
 * the message. We model that as `accepted`, not `delivered`. A generic webhook
 * can explicitly return `{ "delivered": true }` (or status: "delivered") to be
 * recorded as delivered.
 */
export type DeliveryOutcome =
  | { kind: 'accepted'; httpStatus: number; responseExcerpt: string; providerMessageId: string | null }
  | { kind: 'delivered'; httpStatus: number; responseExcerpt: string; providerMessageId: string | null }
  | { kind: 'retryable'; error: string; httpStatus: number | null; retryAfterSeconds: number | null }
  | { kind: 'failed'; error: string; httpStatus: number | null }
  | { kind: 'unknown'; error: string; httpStatus: number | null };

function parseConfig(row: NotificationChannelRow, ctx: AppContext): ChannelConfig {
  const raw = decryptSecret(row.config_ciphertext, ctx.config);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError('INTERNAL', 'Notification channel configuration is corrupt', 500);
  }
  const config = parsed as ChannelConfig;
  if (!config.url) throw new AppError('INTERNAL', 'Notification channel has no URL', 500);
  return config;
}

export function channelToDto(row: NotificationChannelRow): NotificationChannelDto {
  const last = row as NotificationChannelRow & {
    last_state?: string | null;
    last_at?: string | null;
    last_error?: string | null;
  };
  return {
    id: row.id,
    environmentId: row.environment_id,
    name: row.name,
    kind: row.kind,
    enabled: row.is_enabled === 1,
    createdAt: row.created_at,
    lastDelivery:
      last.last_state && last.last_at
        ? {
            state: last.last_state as NotificationState,
            at: last.last_at,
            error: last.last_error ?? null,
          }
        : null,
  };
}

export function listChannels(
  ctx: AppContext,
  user: AuthUser,
  environmentId?: string,
): NotificationChannelDto[] {
  const envs = listAccessibleEnvironments(ctx.db, user);
  let ids = envs.map((e) => e.id);
  if (environmentId) {
    if (!ids.includes(environmentId)) throw errors.notFound('Environment');
    ids = [environmentId];
  }
  if (ids.length === 0) return [];
  const rows = ctx.db
    .prepare(
      `SELECT c.*,
         (SELECT n.state FROM notifications n WHERE n.channel_id = c.id ORDER BY n.created_at DESC LIMIT 1) AS last_state,
         (SELECT n.updated_at FROM notifications n WHERE n.channel_id = c.id ORDER BY n.created_at DESC LIMIT 1) AS last_at,
         (SELECT n.last_error FROM notifications n WHERE n.channel_id = c.id ORDER BY n.created_at DESC LIMIT 1) AS last_error
       FROM notification_channels c
       WHERE c.environment_id IN (${ids.map(() => '?').join(',')}) ORDER BY c.name`,
    )
    .all(...ids) as Array<
    NotificationChannelRow & { last_state: string | null; last_at: string | null; last_error: string | null }
  >;
  return rows.map(channelToDto);
}

export function getChannel(ctx: AppContext, id: string): NotificationChannelRow {
  const row = ctx.db.prepare('SELECT * FROM notification_channels WHERE id = ?').get(id) as
    | NotificationChannelRow
    | undefined;
  if (!row) throw errors.notFound('Notification channel');
  return row;
}

async function validateChannelConfig(
  ctx: AppContext,
  kind: NotificationChannelRow['kind'],
  config: ChannelConfig,
): Promise<void> {
  const { url } = validateUrlSyntax(
    config.url,
    {
      allowInsecureHttp: ctx.config.allowInsecureHttp,
      allowPrivateNetwork: ctx.config.allowPrivateNetwork,
      allowlist: ctx.config.egressAllowlist,
    },
    'Webhook URL',
  );
  if (!ctx.config.allowPrivateNetwork) {
    await resolveAndValidateHost(url.hostname, false);
  }
  if (kind === 'slack_webhook' && !/^https?:\/\/hooks\.slack\.com\//i.test(config.url) && ctx.config.isProduction) {
    throw errors.validation(
      'Slack channels must use a hooks.slack.com incoming webhook URL. Use a generic webhook channel for other endpoints.',
    );
  }
  if (config.signingSecret && config.signingSecret.length < 16) {
    throw errors.validation('Signing secret must be at least 16 characters');
  }
}

export interface ChannelInput {
  name: string;
  kind: NotificationChannelRow['kind'];
  url: string;
  signingSecret?: string;
  signingSecretId?: string;
  enabled?: boolean;
}

export async function createChannel(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  input: ChannelInput,
): Promise<NotificationChannelDto> {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  const name = input.name.trim();
  if (!name) throw errors.validation('Channel name is required');
  if (name.length > 100) throw errors.validation('Channel name is too long');
  if (!['slack_webhook', 'generic_webhook'].includes(input.kind)) throw errors.validation('Unsupported channel kind');
  const config: ChannelConfig = {
    url: input.url.trim(),
    ...(input.signingSecret ? { signingSecret: input.signingSecret } : {}),
    ...(input.signingSecretId ? { signingSecretId: input.signingSecretId } : {}),
  };
  await validateChannelConfig(ctx, input.kind, config);
  const id = newId('chan');
  const now = nowIso();
  try {
    ctx.db
      .prepare(
        `INSERT INTO notification_channels
         (id, environment_id, name, kind, config_ciphertext, config_key_id, is_enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        environmentId,
        name,
        input.kind,
        encryptSecret(JSON.stringify(config), ctx.config),
        ctx.config.activeKeyId,
        input.enabled === false ? 0 : 1,
        user.id,
        now,
        now,
      );
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint/.test(err.message)) {
      throw errors.conflict('A channel with this name already exists in the environment');
    }
    throw err;
  }
  recordAudit(ctx.db, actor, 'notification_channel.created', {
    targetType: 'notification_channel',
    targetId: id,
    environmentId,
    metadata: { name, kind: input.kind },
  });
  return channelToDto(getChannel(ctx, id));
}

export async function updateChannel(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  channelId: string,
  input: Partial<ChannelInput>,
): Promise<NotificationChannelDto> {
  const row = getChannel(ctx, channelId);
  assertEnvRole(ctx.db, user, row.environment_id!, 'manager');
  const current = parseConfig(row, ctx);
  const config: ChannelConfig = {
    url: input.url?.trim() || current.url,
    ...(input.signingSecret !== undefined
      ? input.signingSecret
        ? { signingSecret: input.signingSecret }
        : {}
      : current.signingSecret
        ? { signingSecret: current.signingSecret }
        : {}),
    ...(input.signingSecretId !== undefined
      ? { signingSecretId: input.signingSecretId }
      : current.signingSecretId
        ? { signingSecretId: current.signingSecretId }
        : {}),
  };
  if (input.url !== undefined || input.signingSecret !== undefined || input.kind !== undefined) {
    await validateChannelConfig(ctx, input.kind ?? row.kind, config);
  }
  if (input.name !== undefined && !input.name.trim()) throw errors.validation('Channel name cannot be empty');
  ctx.db
    .prepare(
      `UPDATE notification_channels SET name = ?, kind = ?, config_ciphertext = ?, config_key_id = ?,
       is_enabled = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      input.name?.trim() || row.name,
      input.kind ?? row.kind,
      encryptSecret(JSON.stringify(config), ctx.config),
      ctx.config.activeKeyId,
      input.enabled === undefined ? row.is_enabled : input.enabled ? 1 : 0,
      nowIso(),
      channelId,
    );
  recordAudit(ctx.db, actor, 'notification_channel.updated', {
    targetType: 'notification_channel',
    targetId: channelId,
    environmentId: row.environment_id,
    metadata: {
      nameChanged: input.name !== undefined && input.name.trim() !== row.name,
      urlChanged: input.url !== undefined,
      secretRotated: input.signingSecret !== undefined,
      enabled: input.enabled,
    },
  });
  return channelToDto(getChannel(ctx, channelId));
}

export function deleteChannel(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  channelId: string,
): void {
  const row = getChannel(ctx, channelId);
  assertEnvRole(ctx.db, user, row.environment_id!, 'manager');
  ctx.db.prepare('DELETE FROM notification_channels WHERE id = ?').run(channelId);
  recordAudit(ctx.db, actor, 'notification_channel.deleted', {
    targetType: 'notification_channel',
    targetId: channelId,
    environmentId: row.environment_id,
    metadata: { name: row.name, kind: row.kind },
  });
}

function escapeSlack(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildSlackPayload(
  ctx: AppContext,
  event: AlertEventRow,
  rule: Pick<AlertRuleRow, 'name' | 'type' | 'severity'>,
  context: { workflowName: string | null; environmentName: string | null },
): Record<string, unknown> {
  const severity = event.severity.toUpperCase();
  const target = context.workflowName
    ? `${escapeSlack(context.workflowName)} (${escapeSlack(context.environmentName ?? 'Unknown environment')})`
    : escapeSlack(context.environmentName ?? 'Environment');
  const summary = escapeSlack(event.summary);
  const link = event.workflow_id
    ? `${ctx.config.appOrigin}/workflows/${event.workflow_id}`
    : `${ctx.config.appOrigin}/alerts`;
  return {
    text: `[${severity}] ${escapeSlack(rule.name)} — ${target}: ${summary} ${link}`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `[${severity}] ${rule.name}`.slice(0, 150), emoji: false },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*${target}*\n${summary}\n<${link}|Open in Automation Control Plane>`,
        },
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `Rule: ${escapeSlack(rule.name)} · Alert ID: ${event.id.slice(0, 18)} · ${event.triggered_at}`,
          },
        ],
      },
    ],
  };
}

async function readCapped(body: ReadableStream<Uint8Array> | null, limit = 4096): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  reader.releaseLock();
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8').slice(0, limit);
}

async function postWebhook(
  ctx: AppContext,
  url: string,
  payload: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; text: string }> {
  const policy = {
    allowInsecureHttp: ctx.config.allowInsecureHttp,
    allowPrivateNetwork: ctx.config.allowPrivateNetwork,
    allowlist: ctx.config.egressAllowlist,
  };
  const { url: parsed } = validateUrlSyntax(url, policy, 'Webhook URL');
  await resolveAndValidateHost(parsed.hostname, ctx.config.allowPrivateNetwork);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(parsed, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: controller.signal,
      dispatcher: guardedAgent({
        allowPrivateNetwork: ctx.config.allowPrivateNetwork,
        allowSelfSignedTls: false,
        connectTimeoutMs: 10_000,
      }),
    });
    const text = await readCapped(res.body);
    return { status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function classifyHttpFailure(status: number, text: string): DeliveryOutcome {
  const excerpt = responseExcerpt(text, 500);
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return {
      kind: 'retryable',
      error: `Webhook returned ${status}: ${excerpt}`,
      httpStatus: status,
      retryAfterSeconds: null,
    };
  }
  return { kind: 'failed', error: `Webhook returned ${status}: ${excerpt}`, httpStatus: status };
}

async function deliver(
  ctx: AppContext,
  channel: NotificationChannelRow,
  payload: Record<string, unknown>,
  config: ChannelConfig,
  signingHeaders: Record<string, string> = {},
): Promise<DeliveryOutcome> {
  try {
    const res = await postWebhook(ctx, config.url, payload, signingHeaders);
    if (res.status >= 200 && res.status < 300) {
      let delivered = false;
      let providerMessageId: string | null = null;
      try {
        const body = JSON.parse(res.text) as Record<string, unknown>;
        delivered = body.delivered === true || body.status === 'delivered';
        if (typeof body.id === 'string') providerMessageId = body.id;
        if (typeof body.ts === 'string') providerMessageId = body.ts;
      } catch {
        /* Slack returns the plain text "ok" */
      }
      return {
        kind: delivered ? 'delivered' : 'accepted',
        httpStatus: res.status,
        responseExcerpt: responseExcerpt(res.text, 500),
        providerMessageId,
      };
    }
    if (res.status >= 300 && res.status < 400) {
      return { kind: 'failed', error: `Webhook returned a redirect (${res.status}); redirects are not followed`, httpStatus: res.status };
    }
    return classifyHttpFailure(res.status, res.text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof AppError && err.code === 'EGRESS_BLOCKED') {
      return { kind: 'failed', error: err.message, httpStatus: null };
    }
    const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
    if (causeCode && ['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'CERT_HAS_EXPIRED'].includes(causeCode)) {
      return { kind: 'failed', error: `Webhook connection failed (${causeCode}): ${message}`, httpStatus: null };
    }
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      return {
        kind: 'unknown',
        error: 'Webhook request timed out; delivery cannot be confirmed',
        httpStatus: null,
      };
    }
    return { kind: 'unknown', error: `Webhook outcome is ambiguous: ${message}`, httpStatus: null };
  }
}

export interface NotificationContext {
  workflowName: string | null;
  environmentName: string | null;
}

export function queueNotificationsForEvent(
  ctx: AppContext,
  event: AlertEventRow,
  rule: AlertRuleRow,
  context: NotificationContext,
): number {
  const channelIds = parseJson<string[]>(rule.notify_channel_ids_json, []);
  if (channelIds.length === 0) return 0;
  const now = nowIso();
  let queued = 0;
  for (const channelId of channelIds) {
    const channel = ctx.db
      .prepare('SELECT * FROM notification_channels WHERE id = ?')
      .get(channelId) as NotificationChannelRow | undefined;
    if (!channel || channel.is_enabled !== 1) continue;
    if (channel.environment_id && channel.environment_id !== event.environment_id) continue;
    const id = newId('notif');
    const result = ctx.db
      .prepare(
        `INSERT INTO notifications
         (id, alert_event_id, channel_id, state, attempts, max_attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, 5, ?, ?, ?)
         ON CONFLICT (alert_event_id, channel_id) DO NOTHING`,
      )
      .run(id, event.id, channelId, now, now, now);
    if (result.changes > 0) queued += 1;
  }
  if (queued > 0) {
    // Immediate attempt for responsiveness; the periodic sweep is the safety net.
    ctx.db
      .prepare(
        `INSERT INTO jobs (id, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_after, created_at, updated_at)
         VALUES (?, 'notifications.dispatch', ?, '{}', 'pending', 0, 1, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      .run(newId('job'), `notifications:${now.slice(0, 16)}`, now, now, now);
  }
  void context;
  return queued;
}

function selectNotificationContext(ctx: AppContext, event: AlertEventRow): {
  event: AlertEventRow;
  rule: AlertRuleRow;
  workflowName: string | null;
  environmentName: string;
} {
  const rule = ctx.db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(event.rule_id) as AlertRuleRow;
  const wf = event.workflow_id
    ? (ctx.db.prepare('SELECT name FROM workflows WHERE id = ?').get(event.workflow_id) as { name: string } | undefined)
    : undefined;
  const env = ctx.db.prepare('SELECT name FROM environments WHERE id = ?').get(event.environment_id) as {
    name: string;
  };
  return { event, rule, workflowName: wf?.name ?? null, environmentName: env.name };
}

function buildPayload(
  ctx: AppContext,
  kind: NotificationChannelRow['kind'],
  event: AlertEventRow,
  rule: AlertRuleRow,
  workflowName: string | null,
  environmentName: string,
): Record<string, unknown> {
  if (kind === 'slack_webhook') {
    return buildSlackPayload(ctx, event, rule, { workflowName, environmentName });
  }
  return {
    version: 1,
    event: 'alert',
    alert: {
      id: event.id,
      ruleId: event.rule_id,
      ruleName: rule.name,
      ruleType: rule.type,
      severity: event.severity,
      summary: event.summary,
      environmentId: event.environment_id,
      environmentName,
      workflowId: event.workflow_id,
      workflowName,
      connectionId: event.connection_id,
      executionId: event.execution_id,
      triggeredAt: event.triggered_at,
      occurrenceCount: event.occurrence_count,
      url: event.workflow_id
        ? `${ctx.config.appOrigin}/workflows/${event.workflow_id}`
        : `${ctx.config.appOrigin}/alerts`,
    },
  };
}

export function listNotifications(
  ctx: AppContext,
  user: AuthUser,
  filters: { environmentId?: string; state?: string; limit: number; offset: number },
): { data: NotificationDto[]; total: number } {
  const envs = listAccessibleEnvironments(ctx.db, user);
  let envIds = envs.map((e) => e.id);
  if (filters.environmentId) {
    if (!envIds.includes(filters.environmentId)) throw errors.notFound('Environment');
    envIds = [filters.environmentId];
  }
  if (envIds.length === 0) return { data: [], total: 0 };
  const where = [`ae.environment_id IN (${envIds.map(() => '?').join(',')})`];
  const params: unknown[] = [...envIds];
  if (filters.state) {
    where.push('n.state = ?');
    params.push(filters.state);
  }
  const whereSql = where.join(' AND ');
  const total = (
    ctx.db
      .prepare(
        `SELECT COUNT(*) AS c FROM notifications n JOIN alert_events ae ON ae.id = n.alert_event_id WHERE ${whereSql}`,
      )
      .get(...params) as { c: number }
  ).c;
  const rows = ctx.db
    .prepare(
      `SELECT n.*, ae.summary AS alert_summary, c.name AS channel_name
       FROM notifications n JOIN alert_events ae ON ae.id = n.alert_event_id
       JOIN notification_channels c ON c.id = n.channel_id
       WHERE ${whereSql} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, filters.limit, filters.offset) as Array<
    NotificationRow & { alert_summary: string; channel_name: string }
  >;
  return {
    data: rows.map((n) => ({
      id: n.id,
      alertEventId: n.alert_event_id,
      alertSummary: n.alert_summary,
      channelId: n.channel_id,
      channelName: n.channel_name,
      state: n.state,
      attempts: n.attempts,
      maxAttempts: n.max_attempts,
      nextAttemptAt: n.next_attempt_at,
      lastError: n.last_error,
      httpStatus: n.http_status,
      createdAt: n.created_at,
      updatedAt: n.updated_at,
      acceptedAt: n.accepted_at,
    })),
    total,
  };
}

export async function dispatchDueNotifications(
  ctx: AppContext,
  limit = 20,
): Promise<{ processed: number; accepted: number; delivered: number; failed: number; retried: number; unknown: number }> {
  const now = nowIso();
  const candidates = ctx.db
    .prepare(
      `SELECT n.* FROM notifications n JOIN notification_channels c ON c.id = n.channel_id
       WHERE n.state = 'pending' AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= ?)
         AND n.attempts < n.max_attempts AND c.is_enabled = 1
       ORDER BY n.created_at ASC LIMIT ?`,
    )
    .all(now, limit) as NotificationRow[];
  const stats = { processed: 0, accepted: 0, delivered: 0, failed: 0, retried: 0, unknown: 0 };

  for (const candidate of candidates) {
    const claim = ctx.db
      .prepare(
        `UPDATE notifications SET state = 'sending', attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND state = 'pending'`,
      )
      .run(now, candidate.id);
    if (claim.changes !== 1) continue;
    stats.processed += 1;
    const notification = ctx.db.prepare('SELECT * FROM notifications WHERE id = ?').get(candidate.id) as NotificationRow;
    const channel = ctx.db
      .prepare('SELECT * FROM notification_channels WHERE id = ?')
      .get(notification.channel_id) as NotificationChannelRow | undefined;
    if (!channel || channel.is_enabled !== 1) {
      ctx.db
        .prepare("UPDATE notifications SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
        .run('Notification channel is missing or disabled', nowIso(), notification.id);
      stats.failed += 1;
      continue;
    }
    const eventRow = ctx.db
      .prepare('SELECT * FROM alert_events WHERE id = ?')
      .get(notification.alert_event_id) as AlertEventRow;
    const context = selectNotificationContext(ctx, eventRow);
    let config: ChannelConfig;
    try {
      config = parseConfig(channel, ctx);
    } catch (err) {
      ctx.db
        .prepare("UPDATE notifications SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?")
        .run(sanitizeErrorMessage(err) ?? 'Invalid channel configuration', nowIso(), notification.id);
      stats.failed += 1;
      continue;
    }
    const payload = buildPayload(
      ctx,
      channel.kind,
      eventRow,
      context.rule,
      context.workflowName,
      context.environmentName,
    );
    const headers: Record<string, string> = { 'user-agent': 'automation-control-plane/1.0' };
    if (channel.kind === 'generic_webhook') {
      const eventId = notification.alert_event_id;
      const body = JSON.stringify(payload);
      const path = (() => {
        try {
          const url = new URL(config.url);
          return `${url.pathname}${url.search}`;
        } catch {
          return '/';
        }
      })();
      headers['x-acp-event'] = 'alert';
      if (config.signingSecret) {
        const signed = signWebhook(config.signingSecret, {
          method: 'POST',
          path,
          eventId,
          body,
        });
        Object.assign(headers, signed.headers);
        headers['x-acp-key-id'] = config.signingSecretId ?? 'v1';
      }
    }
    const attemptNo = notification.attempts;
    const startedAt = nowIso();
    const outcome = await deliver(ctx, channel, payload, config, headers);
    const finishedAt = nowIso();

    if (outcome.kind === 'accepted' || outcome.kind === 'delivered') {
      ctx.db
        .prepare(
          `UPDATE notifications SET state = ?, last_error = NULL, http_status = ?, response_excerpt = ?,
           provider_message_id = ?, accepted_at = ?, delivered_at = CASE WHEN ? = 'delivered' THEN ? ELSE delivered_at END,
           next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(
          outcome.kind,
          outcome.httpStatus,
          outcome.responseExcerpt,
          outcome.providerMessageId,
          finishedAt,
          outcome.kind,
          finishedAt,
          finishedAt,
          notification.id,
        );
      if (outcome.kind === 'accepted') stats.accepted += 1;
      else stats.delivered += 1;
      ctx.db
        .prepare(
          `INSERT INTO notification_attempts
           (id, notification_id, attempt, started_at, finished_at, outcome, http_status, error, response_excerpt)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(newId('natt'), notification.id, attemptNo, startedAt, finishedAt, outcome.kind, outcome.httpStatus, outcome.responseExcerpt);
      continue;
    }
    if (outcome.kind === 'retryable' && notification.attempts < notification.max_attempts) {
      const delay = outcome.retryAfterSeconds
        ? Math.min(60 * 60_000, outcome.retryAfterSeconds * 1000)
        : backoffDelayMs(notification.attempts, 30_000, 15 * 60_000);
      ctx.db
        .prepare(
          `UPDATE notifications SET state = 'pending', last_error = ?, http_status = ?, next_attempt_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(outcome.error.slice(0, 1000), outcome.httpStatus, new Date(Date.now() + delay).toISOString(), finishedAt, notification.id);
      ctx.db
        .prepare(
          `INSERT INTO notification_attempts
           (id, notification_id, attempt, started_at, finished_at, outcome, http_status, error, response_excerpt)
           VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, NULL)`,
        )
        .run(newId('natt'), notification.id, attemptNo, startedAt, finishedAt, outcome.httpStatus, outcome.error.slice(0, 1000));
      stats.retried += 1;
      continue;
    }
    let state: 'failed' | 'unknown';
    let errorText: string;
    let httpStatus: number | null;
    if (outcome.kind === 'retryable') {
      state = 'failed';
      errorText = `${outcome.error} (retry budget exhausted)`;
      httpStatus = outcome.httpStatus;
    } else if (outcome.kind === 'failed') {
      state = 'failed';
      errorText = outcome.error;
      httpStatus = outcome.httpStatus;
    } else {
      state = 'unknown';
      errorText = outcome.error;
      httpStatus = outcome.httpStatus;
    }
    ctx.db
      .prepare(
        `UPDATE notifications SET state = ?, last_error = ?, http_status = ?, updated_at = ? WHERE id = ?`,
      )
      .run(state, errorText.slice(0, 1000), httpStatus, finishedAt, notification.id);
    ctx.db
      .prepare(
        `INSERT INTO notification_attempts
         (id, notification_id, attempt, started_at, finished_at, outcome, http_status, error, response_excerpt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(newId('natt'), notification.id, attemptNo, startedAt, finishedAt, state, httpStatus, errorText.slice(0, 1000));
    if (state === 'unknown') stats.unknown += 1;
    else stats.failed += 1;
  }
  return stats;
}

export async function testChannel(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  channelId: string,
): Promise<{ ok: boolean; detail: string }> {
  const channel = getChannel(ctx, channelId);
  assertEnvRole(ctx.db, user, channel.environment_id!, 'operator');
  const config = parseConfig(channel, ctx);
  const payload =
    channel.kind === 'slack_webhook'
      ? {
          text: `Automation Control Plane test message for channel "${channel.name}". If you can read this, delivery works.`,
        }
      : {
          version: 1,
          event: 'test',
          message: `Automation Control Plane test message for channel "${channel.name}"`,
          at: nowIso(),
        };
  const headers: Record<string, string> = {};
  if (channel.kind === 'generic_webhook' && config.signingSecret) {
    const body = JSON.stringify(payload);
    const path = (() => {
      try {
        const url = new URL(config.url);
        return `${url.pathname}${url.search}`;
      } catch {
        return '/';
      }
    })();
    const signed = signWebhook(config.signingSecret, {
      method: 'POST',
      path,
      eventId: `test-${Date.now()}`,
      body,
    });
    Object.assign(headers, signed.headers);
    headers['x-acp-key-id'] = config.signingSecretId ?? 'v1';
  }
  const outcome = await deliver(ctx, channel, payload, config, headers);
  recordAudit(ctx.db, actor, 'notification_channel.tested', {
    targetType: 'notification_channel',
    targetId: channelId,
    environmentId: channel.environment_id,
    metadata: { outcome: outcome.kind, httpStatus: outcome.httpStatus ?? null },
  });
  const ok = outcome.kind === 'accepted' || outcome.kind === 'delivered';
  return {
    ok,
    detail:
      outcome.kind === 'accepted' || outcome.kind === 'delivered'
        ? `Webhook accepted the test message (HTTP ${outcome.httpStatus})`
        : outcome.error,
  };
}

/** Notifications left in 'sending' by a crash are retried or marked unknown. */
export function recoverStuckNotifications(ctx: AppContext): number {
  const cutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const rows = ctx.db
    .prepare("SELECT * FROM notifications WHERE state = 'sending' AND updated_at < ?")
    .all(cutoff) as NotificationRow[];
  for (const row of rows) {
    if (row.attempts >= row.max_attempts) {
      ctx.db
        .prepare(
          "UPDATE notifications SET state = 'unknown', last_error = ?, updated_at = ? WHERE id = ? AND state = 'sending'",
        )
        .run('Worker stopped during delivery; delivery cannot be confirmed', nowIso(), row.id);
    } else {
      ctx.db
        .prepare(
          "UPDATE notifications SET state = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'sending'",
        )
        .run(nowIso(), 'Worker stopped during delivery; retry scheduled', nowIso(), row.id);
    }
  }
  return rows.length;
}

export function channelCapabilities(): Record<string, CapabilityDto> {
  return {
    slack_webhook: {
      supported: 'yes',
      implemented: true,
      note: 'Slack incoming webhooks confirm acceptance with HTTP 2xx; they do not provide a delivery receipt.',
    },
    generic_webhook: {
      supported: 'yes',
      implemented: true,
      note: 'JSON POST with optional HMAC-SHA256 signature. A receiver may return {"delivered":true} for an explicit delivery receipt.',
    },
  };
}
