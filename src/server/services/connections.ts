import type { CapabilityDto, ConnectionDto, ConnectionStatus } from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { ConnectionRow } from '../db/rows.js';
import { parseJson } from '../db/rows.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';
import type { AuthUser } from '../auth/access.js';
import { assertEnvRole } from '../auth/access.js';
import { encryptSecret } from '../lib/crypto.js';
import { AppError, errors } from '../lib/errors.js';
import { resolveAndValidateHost, validateUrlSyntax } from '../lib/egress.js';
import { nowIso } from '../lib/time.js';
import { sanitizeErrorMessage } from '../lib/redact.js';
import { enqueueJob } from './jobs.js';
import {
  buildAdapter,
  getProvider,
  normalizeConnectionBaseUrl,
  providerCapabilities,
} from '../providers/index.js';
import type { ProviderCapabilities } from '../providers/types.js';

export function getConnection(ctx: AppContext, id: string): ConnectionRow {
  const row = ctx.db.prepare('SELECT * FROM connections WHERE id = ?').get(id) as ConnectionRow | undefined;
  if (!row) throw errors.notFound('Connection');
  return row;
}

export function requireConnectionAccess(
  ctx: AppContext,
  user: AuthUser,
  connectionId: string,
  minimum: 'viewer' | 'operator' | 'manager',
): ConnectionRow {
  const row = getConnection(ctx, connectionId);
  assertEnvRole(ctx.db, user, row.environment_id, minimum);
  return row;
}

export function capabilitiesFor(row: ConnectionRow): Record<string, CapabilityDto> {
  const observed = parseJson<Record<string, unknown>>(row.provider_meta_json, {});
  const stored = parseJson<Record<string, CapabilityDto>>(row.capabilities_json, {});
  const source =
    Object.keys(stored).length > 0 ? stored : (providerCapabilities(row.provider, observed) as Record<string, CapabilityDto>);
  return source;
}

export function connectionToDto(row: ConnectionRow): ConnectionDto {
  const meta = parseJson<Record<string, unknown>>(row.provider_meta_json, {});
  const provider = getProvider(row.provider);
  return {
    id: row.id,
    environmentId: row.environment_id,
    provider: row.provider,
    providerLabel: provider?.label ?? row.provider,
    name: row.name,
    baseUrl: row.base_url,
    status: row.status,
    statusDetail: row.status_detail,
    enabled: row.is_enabled === 1,
    lastCheckedAt: row.last_checked_at,
    lastSyncAt: row.last_sync_at,
    lastSyncStatus: row.last_sync_status,
    capabilities: capabilitiesFor(row),
    createdAt: row.created_at,
  providerMeta: {
      apiBase: typeof meta.apiBase === 'string' ? meta.apiBase : null,
      latencyMs: typeof meta.latencyMs === 'number' ? meta.latencyMs : null,
      activationMechanism:
        typeof meta.activationMechanism === 'string' ? meta.activationMechanism : null,
    },
  };
}

export interface CreateConnectionInput {
  provider: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  allowSelfSignedTls?: boolean;
}

export async function createConnection(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  input: CreateConnectionInput,
): Promise<ConnectionRow> {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  const provider = getProvider(input.provider);
  if (!provider) throw errors.validation(`Unknown provider "${input.provider}"`);
  if (!input.name.trim()) throw errors.validation('Connection name is required');
  if (!input.apiKey || input.apiKey.length < 8) throw errors.validation('A valid provider API key is required');
  if (input.apiKey.length > 1000) throw errors.validation('API key is too long');

  let baseUrl: string;
  let url: URL;
  try {
    baseUrl = normalizeConnectionBaseUrl(input.provider, input.baseUrl);
    const validated = validateUrlSyntax(
      baseUrl,
      {
        allowInsecureHttp: ctx.config.allowInsecureHttp,
        allowPrivateNetwork: ctx.config.allowPrivateNetwork,
        allowlist: ctx.config.egressAllowlist,
      },
      'Provider base URL',
    );
    url = validated.url;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw errors.validation('Provider base URL is not a valid URL');
  }
  if (!ctx.config.allowPrivateNetwork) {
    await resolveAndValidateHost(url.hostname, false);
  }

  const now = nowIso();
  const id = crypto.randomUUID();
  try {
    ctx.db
      .prepare(
        `INSERT INTO connections
         (id, environment_id, provider, name, base_url, secret_ciphertext, secret_key_id,
          allow_insecure_tls, status, is_enabled, capabilities_json, provider_meta_json, sync_state_json,
          created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, '{}', '{}', ?, ?, ?)`,
      )
      .run(
        id,
        environmentId,
        input.provider,
        input.name.trim(),
        baseUrl,
        encryptSecret(input.apiKey.trim(), ctx.config),
        ctx.config.activeKeyId,
        input.allowSelfSignedTls ? 1 : 0,
        JSON.stringify(providerCapabilities(input.provider)),
        user.id,
        now,
        now,
      );
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) {
      throw errors.conflict('A connection with this name already exists in the environment');
    }
    throw err;
  }

  recordAudit(ctx.db, actor, 'connection.created', {
    targetType: 'connection',
    targetId: id,
    environmentId,
    metadata: { provider: input.provider, name: input.name.trim(), baseUrl, allowSelfSignedTls: !!input.allowSelfSignedTls },
  });
  enqueueJob(ctx.db, {
    kind: 'connection.sync',
    dedupeKey: `sync:${id}`,
    payload: { connectionId: id, trigger: 'scheduled' },
    maxAttempts: ctx.config.worker.maxAttempts,
  });
  return getConnection(ctx, id);
}

export async function updateConnection(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  connectionId: string,
  input: {
    name?: string;
    baseUrl?: string;
    apiKey?: string;
    allowSelfSignedTls?: boolean;
    enabled?: boolean;
  },
): Promise<ConnectionRow> {
  assertEnvRole(ctx.db, user, getConnection(ctx, connectionId).environment_id, 'manager');
  const row = getConnection(ctx, connectionId);
  const now = nowIso();
  let status = row.status;
  let statusDetail = row.status_detail;
  let baseUrl = row.base_url;
  let ciphertext = row.secret_ciphertext;
  let keyId = row.secret_key_id;
  let tls = row.allow_insecure_tls;
  let resetSync = false;

  if (input.baseUrl !== undefined && input.baseUrl.trim() && input.baseUrl.trim() !== row.base_url) {
    baseUrl = normalizeConnectionBaseUrl(row.provider, input.baseUrl.trim());
    validateUrlSyntax(
      baseUrl,
      {
        allowInsecureHttp: ctx.config.allowInsecureHttp,
        allowPrivateNetwork: ctx.config.allowPrivateNetwork,
        allowlist: ctx.config.egressAllowlist,
      },
      'Provider base URL',
    );
    if (!ctx.config.allowPrivateNetwork) {
      await resolveAndValidateHost(new URL(baseUrl).hostname, false);
    }
    resetSync = true;
  }
  if (input.apiKey !== undefined && input.apiKey.trim()) {
    if (input.apiKey.trim().length < 8) throw errors.validation('API key is too short');
    ciphertext = encryptSecret(input.apiKey.trim(), ctx.config);
    keyId = ctx.config.activeKeyId;
    resetSync = true;
  }
  if (input.allowSelfSignedTls !== undefined) {
    tls = input.allowSelfSignedTls ? 1 : 0;
    resetSync = true;
  }
  if (input.enabled !== undefined) {
    status = input.enabled ? (row.status === 'disabled' ? 'pending' : row.status) : 'disabled';
    statusDetail = input.enabled ? null : 'Disabled by operator';
    if (input.enabled && row.is_enabled === 0) resetSync = true;
  }
  if (resetSync) {
    status = input.enabled === false ? 'disabled' : 'pending';
    statusDetail = null;
  }

  ctx.db
    .prepare(
      `UPDATE connections SET name = COALESCE(?, name), base_url = ?, secret_ciphertext = ?, secret_key_id = ?,
       allow_insecure_tls = ?, is_enabled = ?, status = ?, status_detail = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      input.name?.trim() || null,
      baseUrl,
      ciphertext,
      keyId,
      tls,
      input.enabled === undefined ? row.is_enabled : input.enabled ? 1 : 0,
      status,
      statusDetail,
      now,
      connectionId,
    );

  recordAudit(ctx.db, actor, 'connection.updated', {
    targetType: 'connection',
    targetId: connectionId,
    environmentId: row.environment_id,
    metadata: {
      nameChanged: input.name !== undefined && input.name.trim() !== row.name,
      baseUrlChanged: baseUrl !== row.base_url,
      baseUrl: baseUrl,
      credentialRotated: input.apiKey !== undefined && input.apiKey.trim().length > 0,
      tlsChanged: tls !== row.allow_insecure_tls,
      enabled: input.enabled,
    },
  });

  if (resetSync) {
    enqueueJob(ctx.db, {
      kind: 'connection.test',
      dedupeKey: `test:${connectionId}`,
      payload: { connectionId },
      maxAttempts: 3,
    });
    enqueueJob(ctx.db, {
      kind: 'connection.sync',
      dedupeKey: `sync:${connectionId}`,
      payload: { connectionId, trigger: 'scheduled' },
      maxAttempts: ctx.config.worker.maxAttempts,
    });
  }
  return getConnection(ctx, connectionId);
}

export async function testConnection(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  connectionId: string,
): Promise<{ ok: boolean; status: ConnectionStatus; detail: string; latencyMs: number }> {
  const row = requireConnectionAccess(ctx, user, connectionId, 'operator');
  if (row.is_enabled === 0) throw errors.conflict('Connection is disabled');
  const adapter = buildAdapter(ctx, row);
  let ok = false;
  let detail = '';
  let latencyMs = 0;
  let status: ConnectionStatus;
  try {
    const result = await adapter.testConnection();
    ok = result.ok;
    detail = sanitizeErrorMessage(result.detail) ?? '';
    latencyMs = result.latencyMs;
    status = ok ? 'healthy' : result.workflowAccess || result.executionAccess ? 'degraded' : 'unreachable';
    const observed = parseJson<Record<string, unknown>>(row.provider_meta_json, {});
    const caps = providerCapabilities(row.provider, observed);
    ctx.db
      .prepare(
        `UPDATE connections SET status = ?, status_detail = ?, last_checked_at = ?,
         capabilities_json = ?, provider_meta_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        status,
        detail.slice(0, 1000),
        nowIso(),
        JSON.stringify(caps),
        JSON.stringify({ ...observed, ...result.providerMeta, latencyMs }),
        nowIso(),
        connectionId,
      );
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    status =
      err.code === 'PROVIDER_AUTH_FAILED'
        ? 'auth_failed'
        : err.code === 'PROVIDER_TIMEOUT' || err.code === 'PROVIDER_UNAVAILABLE' || err.code === 'EGRESS_BLOCKED'
          ? 'unreachable'
          : 'degraded';
    detail = err.message;
    ctx.db
      .prepare(
        'UPDATE connections SET status = ?, status_detail = ?, last_checked_at = ?, updated_at = ? WHERE id = ?',
      )
      .run(status, detail.slice(0, 1000), nowIso(), nowIso(), connectionId);
  }

  recordAudit(ctx.db, actor, 'connection.tested', {
    targetType: 'connection',
    targetId: connectionId,
    environmentId: row.environment_id,
    metadata: { ok, status, latencyMs },
  });
  return { ok, status, detail, latencyMs };
}

export function deleteConnection(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  connectionId: string,
  confirmName: string,
): void {
  const row = requireConnectionAccess(ctx, user, connectionId, 'manager');
  if (confirmName !== row.name) {
    throw errors.validation('Type the connection name exactly to confirm deletion');
  }
  const counts = ctx.db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM workflows WHERE connection_id = ?) AS workflows,
              (SELECT COUNT(*) FROM executions WHERE connection_id = ?) AS executions`,
    )
    .get(connectionId, connectionId) as { workflows: number; executions: number };
  ctx.db.prepare('DELETE FROM connections WHERE id = ?').run(connectionId);
  recordAudit(ctx.db, actor, 'connection.deleted', {
    targetType: 'connection',
    targetId: connectionId,
    environmentId: row.environment_id,
    metadata: { name: row.name, provider: row.provider, workflowsDeleted: counts.workflows, executionsDeleted: counts.executions },
  });
}
