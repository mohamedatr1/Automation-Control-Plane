import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { ConnectionRow, SyncRunRow } from '../db/rows.js';
import { assertEnvRole } from '../auth/access.js';
import { errors } from '../lib/errors.js';
import { nowIso } from '../lib/time.js';
import {
  connectionToDto,
  createConnection,
  deleteConnection,
  getConnection,
  requireConnectionAccess,
  testConnection,
  updateConnection,
} from '../services/connections.js';
import { enqueueSync, syncRunToDto } from '../services/sync.js';
import {
  getExecutionDetail,
  listExecutions,
} from '../services/executions.js';
import {
  createBusinessProcess,
  getWorkflowDetail,
  listBusinessProcesses,
  listWorkflowVersions,
  listWorkflows,
  updateWorkflowMetadata,
} from '../services/workflows.js';
import { environmentDto, listEnvironments } from '../services/environments.js';
import { environmentHealth } from '../services/health.js';
import {
  PROVIDERS,
  providerCapabilities,
  getProvider,
} from '../providers/index.js';
import { channelCapabilities } from '../services/notifications.js';
import { pagination, parse, requireActor, requireUser } from './util.js';
import { suggestRelatedFailures } from '../services/incidents.js';
import { listActions } from '../services/actions.js';

const connectionBody = z.object({
  provider: z.string().min(1).max(50),
  name: z.string().min(1).max(100),
  baseUrl: z.string().min(5).max(2000),
  apiKey: z.string().min(8).max(1000),
  allowSelfSignedTls: z.boolean().optional(),
});

const connectionUpdateBody = z.object({
  name: z.string().min(1).max(100).optional(),
  baseUrl: z.string().min(5).max(2000).optional(),
  apiKey: z.string().min(8).max(1000).optional(),
  allowSelfSignedTls: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

const workflowUpdateBody = z.object({
  importance: z.enum(['low', 'normal', 'high', 'critical']).optional(),
  ownerUserId: z.string().nullable().optional(),
  businessProcessId: z.string().nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string().max(40)).max(12).optional(),
  expectedRunsPerDay: z.number().min(0).max(100000).nullable().optional(),
  slaMinutes: z.number().int().min(1).max(100000).nullable().optional(),
});

export async function registerDataRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/v1/providers', async (req) => {
    requireUser(req);
    return {
      providers: PROVIDERS.map((p) => ({
        ...p,
        capabilities: providerCapabilities(p.id),
      })),
      notificationChannels: channelCapabilities(),
    };
  });

  // ---- Environments -------------------------------------------------------
  app.get('/api/v1/environments', async (req) => {
    const user = requireUser(req);
    return { data: listEnvironments(ctx, user) };
  });

  app.get<{ Params: { id: string } }>('/api/v1/environments/:id', async (req) => {
    const user = requireUser(req);
    assertEnvRole(ctx.db, user, req.params.id, 'viewer');
    return environmentDto(ctx, req.params.id, user);
  });

  app.get<{ Params: { id: string } }>('/api/v1/environments/:id/health', async (req) => {
    const user = requireUser(req);
    assertEnvRole(ctx.db, user, req.params.id, 'viewer');
    return environmentHealth(ctx.db, req.params.id, { stuckMinutes: ctx.config.alerts.stuckMinutes });
  });

  // ---- Connections --------------------------------------------------------
  app.get<{ Params: { id: string } }>('/api/v1/environments/:id/connections', async (req) => {
    const user = requireUser(req);
    assertEnvRole(ctx.db, user, req.params.id, 'viewer');
    const rows = ctx.db
      .prepare('SELECT * FROM connections WHERE environment_id = ? ORDER BY name')
      .all(req.params.id) as ConnectionRow[];
    return { data: rows.map(connectionToDto) };
  });

  app.post<{ Params: { id: string } }>('/api/v1/environments/:id/connections', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(connectionBody, req.body);
    const row = await createConnection(ctx, actor, user, req.params.id, body);
    reply.status(201);
    return connectionToDto(row);
  });

  app.get<{ Params: { id: string } }>('/api/v1/connections/:id', async (req) => {
    const user = requireUser(req);
    return connectionToDto(requireConnectionAccess(ctx, user, req.params.id, 'viewer'));
  });

  app.patch<{ Params: { id: string } }>('/api/v1/connections/:id', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(connectionUpdateBody, req.body);
    return connectionToDto(await updateConnection(ctx, actor, user, req.params.id, body));
  });

  app.delete<{ Params: { id: string }; Querystring: { confirmName?: string } }>(
    '/api/v1/connections/:id',
    async (req, reply) => {
      const user = requireUser(req);
      const actor = requireActor(req);
      deleteConnection(ctx, actor, user, req.params.id, req.query.confirmName ?? '');
      reply.status(204);
      return null;
    },
  );

  app.post<{ Params: { id: string } }>('/api/v1/connections/:id/test', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    return testConnection(ctx, actor, user, req.params.id);
  });

  app.post<{ Params: { id: string }; Body: { full?: boolean } }>(
    '/api/v1/connections/:id/sync',
    async (req, reply) => {
      const user = requireUser(req);
      const actor = requireActor(req);
      requireConnectionAccess(ctx, user, req.params.id, 'operator');
      const body = (req.body ?? {}) as { full?: boolean };
      const result = enqueueSync(ctx, req.params.id, {
        trigger: 'manual',
        full: body.full === true,
      });
      if (!result.enqueued) {
        reply.status(202);
        return { queued: false, message: 'A synchronization is already queued or running' };
      }
      reply.status(202);
      return { queued: true, jobId: result.jobId };
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/connections/:id/sync-runs', async (req) => {
    const user = requireUser(req);
    requireConnectionAccess(ctx, user, req.params.id, 'viewer');
    const { limit, offset } = pagination({ limit: 20, offset: 0 });
    const rows = ctx.db
      .prepare('SELECT * FROM sync_runs WHERE connection_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?')
      .all(req.params.id, limit, offset) as SyncRunRow[];
    const total = (
      ctx.db.prepare('SELECT COUNT(*) AS c FROM sync_runs WHERE connection_id = ?').get(req.params.id) as {
        c: number;
      }
    ).c;
    return { data: rows.map(syncRunToDto), total, limit, offset };
  });

  app.get<{ Params: { id: string } }>('/api/v1/connections/:id/capabilities', async (req) => {
    const user = requireUser(req);
    const row = requireConnectionAccess(ctx, user, req.params.id, 'viewer');
    return {
      provider: row.provider,
      providerLabel: getProvider(row.provider)?.label ?? row.provider,
      capabilities: connectionToDto(row).capabilities,
    };
  });

  // ---- Workflows ----------------------------------------------------------
  app.get('/api/v1/workflows', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const active =
      q.active === undefined ? undefined : q.active === 'true' ? true : q.active === 'false' ? false : undefined;
    const result = listWorkflows(ctx, user, {
      environmentId: q.environmentId,
      search: q.search,
      active,
      importance: q.importance as 'low' | 'normal' | 'high' | 'critical' | undefined,
      tag: q.tag,
      businessProcessId: q.businessProcessId,
      ownerUserId: q.ownerUserId,
      health: q.health as 'healthy' | 'degraded' | 'failing' | 'unknown' | 'paused' | undefined,
      includeArchived: q.includeArchived === 'true',
      includeMissing: q.includeMissing === 'true',
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  app.get<{ Params: { id: string } }>('/api/v1/workflows/:id', async (req) => {
    const user = requireUser(req);
    return getWorkflowDetail(ctx, user, req.params.id);
  });

  app.patch<{ Params: { id: string } }>('/api/v1/workflows/:id', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(workflowUpdateBody, req.body);
    return updateWorkflowMetadata(ctx, actor, user, req.params.id, body);
  });

  app.get<{ Params: { id: string } }>('/api/v1/workflows/:id/versions', async (req) => {
    const user = requireUser(req);
    const detail = getWorkflowDetail(ctx, user, req.params.id);
    return { data: detail.versions };
  });

  app.get<{ Params: { id: string } }>('/api/v1/workflows/:id/health', async (req) => {
    const user = requireUser(req);
    return getWorkflowDetail(ctx, user, req.params.id).workflow.health;
  });

  app.get('/api/v1/business-processes', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    if (!q.environmentId) throw errors.validation('environmentId is required');
    return { data: listBusinessProcesses(ctx, user, q.environmentId) };
  });

  app.post('/api/v1/business-processes', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        environmentId: z.string().min(1),
        name: z.string().min(1).max(200),
        description: z.string().max(2000).optional(),
        criticality: z.enum(['low', 'medium', 'high', 'critical']).optional(),
        ownerUserId: z.string().optional(),
      }),
      req.body,
    );
    reply.status(201);
    return createBusinessProcess(ctx, actor, user, body.environmentId, body);
  });

  // ---- Executions ---------------------------------------------------------
  app.get('/api/v1/executions', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const result = listExecutions(ctx, user, {
      environmentId: q.environmentId,
      workflowId: q.workflowId,
      status: q.status as
        | 'success'
        | 'error'
        | 'crashed'
        | 'running'
        | 'waiting'
        | 'canceled'
        | 'new'
        | 'unknown'
        | undefined,
      from: q.from,
      to: q.to,
      search: q.search,
      errorCategory: q.errorCategory,
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  app.get<{ Params: { id: string } }>('/api/v1/executions/:id', async (req) => {
    const user = requireUser(req);
    return getExecutionDetail(ctx, user, req.params.id);
  });

  app.get<{ Params: { id: string } }>('/api/v1/executions/:id/suggestions', async (req) => {
    const user = requireUser(req);
    const hours = Number((req.query as { hours?: string }).hours ?? 6);
    return {
      data: suggestRelatedFailures(ctx, user, req.params.id, Number.isFinite(hours) ? Math.min(72, Math.max(1, hours)) : 6),
    };
  });

  app.get<{ Params: { id: string } }>('/api/v1/workflows/:id/executions', async (req) => {
    const user = requireUser(req);
    const detail = getWorkflowDetail(ctx, user, req.params.id);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const result = listExecutions(ctx, user, {
      environmentId: detail.workflow.environmentId,
      workflowId: req.params.id,
      status: q.status as
        | 'success'
        | 'error'
        | 'crashed'
        | 'running'
        | 'waiting'
        | 'canceled'
        | 'new'
        | 'unknown'
        | undefined,
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  // ---- Environment access (manager) --------------------------------------
  app.get<{ Params: { id: string } }>('/api/v1/environments/:id/assignable-users', async (req) => {
    const user = requireUser(req);
    const { listAssignableUsers } = await import('../services/environments.js');
    return { data: listAssignableUsers(ctx, user, req.params.id) };
  });

  app.get<{ Params: { id: string } }>('/api/v1/environments/:id/access', async (req) => {
    const user = requireUser(req);
    const { listEnvironmentAccess } = await import('../services/environments.js');
    return { data: listEnvironmentAccess(ctx, user, req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/v1/environments/:id/access', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({ userId: z.string().min(1), role: z.enum(['viewer', 'operator', 'approver', 'manager']) }),
      req.body,
    );
    const { grantEnvironmentAccess } = await import('../services/environments.js');
    grantEnvironmentAccess(ctx, actor, user, req.params.id, body.userId, body.role);
    reply.status(201);
    return { ok: true };
  });

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/v1/environments/:id/access/:userId',
    async (req, reply) => {
      const user = requireUser(req);
      const actor = requireActor(req);
      const { revokeEnvironmentAccess } = await import('../services/environments.js');
      revokeEnvironmentAccess(ctx, actor, user, req.params.id, req.params.userId);
      reply.status(204);
      return null;
    },
  );

  // ---- Onboarding helper: recent actions for the current user -------------
  app.get('/api/v1/overview', async (req) => {
    const user = requireUser(req);
    const envs = listEnvironments(ctx, user);
    const envIds = envs.map((e) => e.id);
    const openIncidents = envIds.length
      ? (
          ctx.db
            .prepare(
              `SELECT COUNT(*) AS c FROM incidents WHERE environment_id IN (${envIds.map(() => '?').join(',')})
               AND status IN ('open','acknowledged','investigating')`,
            )
            .get(...envIds) as { c: number }
        ).c
      : 0;
    const openIncidentList = envIds.length
      ? (ctx.db
          .prepare(
            `SELECT i.id, i.title, i.severity, i.status, i.updated_at, e.name AS environment_name
             FROM incidents i JOIN environments e ON e.id = i.environment_id
             WHERE i.environment_id IN (${envIds.map(() => '?').join(',')})
               AND i.status IN ('open','acknowledged','investigating','mitigated')
             ORDER BY CASE i.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
                      i.updated_at DESC LIMIT 5`,
          )
          .all(...envIds) as Array<{
          id: string;
          title: string;
          severity: string;
          status: string;
          updated_at: string;
          environment_name: string;
        }>)
      : [];
    const pendingApprovals = envIds.length
      ? (
          ctx.db
            .prepare(
              `SELECT COUNT(*) AS c FROM action_requests WHERE environment_id IN (${envIds.map(() => '?').join(',')})
               AND status = 'awaiting_approval'`,
            )
            .get(...envIds) as { c: number }
        ).c
      : 0;
    const recentFailures = listExecutions(ctx, user, { status: 'error', limit: 8, offset: 0 }).data;
    const actions = listActions(ctx, user, { status: 'awaiting_approval', limit: 5, offset: 0 }).data;
    const alertEvents = envIds.length
      ? (
          ctx.db
            .prepare(
              `SELECT COUNT(*) AS c FROM alert_events WHERE environment_id IN (${envIds.map(() => '?').join(',')})
               AND status = 'open'`,
            )
            .get(...envIds) as { c: number }
        ).c
      : 0;
    return {
      environments: envs,
      totals: {
        environments: envs.length,
        activeWorkflows: envs.reduce((acc, e) => acc + e.health.activeWorkflows, 0),
        failingWorkflows: envs.reduce((acc, e) => acc + e.health.failingWorkflows, 0),
        openIncidents,
        pendingApprovals,
        openAlerts: alertEvents,
      },
      recentFailures,
      pendingApprovalRequests: actions,
      openIncidentList,
      generatedAt: nowIso(),
    };
  });
}
