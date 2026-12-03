import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { requireActor, requireUser, parse, pagination } from './util.js';
import type { AuthUser } from '../auth/access.js';
import { effectiveEnvRole } from '../auth/access.js';
import {
  acknowledgeAlertEvent,
  createAlertRule,
  deleteAlertRule,
  listAlertEvents,
  listAlertRules,
  updateAlertRule,
} from '../services/alerts.js';
import {
  createChannel,
  deleteChannel,
  listChannels,
  listNotifications,
  testChannel,
  updateChannel,
} from '../services/notifications.js';
import {
  addIncidentNote,
  createIncident,
  getIncidentDetail,
  linkIncidentExecution,
  listIncidents,
  updateIncident,
} from '../services/incidents.js';
import {
  cancelAction,
  createAction,
  decideAction,
  getActionWithNames,
  listActionPolicies,
  listActions,
  updateActionPolicy,
  ACTION_TYPES,
  DEFAULT_ACTION_POLICIES,
  ensureActionPolicies,
} from '../services/actions.js';
import {
  archiveEnvironment,
  createEnvironment,
  environmentDto,
  listEnvironments,
  updateEnvironment,
} from '../services/environments.js';
import { errors } from '../lib/errors.js';

const actionBody = z.object({
  type: z.enum(ACTION_TYPES as [string, ...string[]]),
  environmentId: z.string().min(1),
  workflowId: z.string().optional(),
  executionId: z.string().optional(),
  connectionId: z.string().optional(),
  justification: z.string().max(2000).optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
});

const incidentBody = z.object({
  environmentId: z.string().min(1),
  title: z.string().min(1).max(200),
  summary: z.string().max(5000).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  assigneeUserId: z.string().nullable().optional(),
  workflowIds: z.array(z.string()).max(50).optional(),
  executionIds: z.array(z.string()).max(200).optional(),
});

const alertRuleBody = z.object({
  environmentId: z.string().min(1),
  name: z.string().min(1).max(120),
  type: z.enum(['consecutive_failures', 'failure_rate', 'stuck_execution', 'sync_failure', 'no_recent_success']),
  config: z.record(z.string(), z.union([z.number(), z.string()])).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  cooldownMinutes: z.number().int().min(1).max(10080).optional(),
  enabled: z.boolean().optional(),
  notifyChannelIds: z.array(z.string()).max(20).optional(),
});

const channelBody = z.object({
  environmentId: z.string().min(1),
  name: z.string().min(1).max(100),
  kind: z.enum(['slack_webhook', 'generic_webhook']),
  url: z.string().min(10).max(2000),
  signingSecret: z.string().min(16).max(200).optional(),
  signingSecretId: z.string().min(1).max(64).optional(),
  enabled: z.boolean().optional(),
});

function actionIdempotencyKey(req: { headers: Record<string, unknown>; body: unknown }): string | undefined {
  const header = req.headers['idempotency-key'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader.trim();
  const body = req.body as { idempotencyKey?: string } | undefined;
  return body?.idempotencyKey;
}

export async function registerOperationsRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  // ---- Environments (write) ----------------------------------------------
  app.post('/api/v1/environments', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        teamId: z.string().min(1),
        name: z.string().min(1).max(100),
        description: z.string().max(2000).optional(),
        criticality: z.enum(['low', 'medium', 'high', 'critical']).optional(),
      }),
      req.body,
    );
    reply.status(201);
    return createEnvironment(ctx, actor, user, body);
  });

  app.patch<{ Params: { id: string } }>('/api/v1/environments/:id', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        name: z.string().min(1).max(100).optional(),
        description: z.string().max(2000).nullable().optional(),
        criticality: z.enum(['low', 'medium', 'high', 'critical']).optional(),
      }),
      req.body,
    );
    return updateEnvironment(ctx, actor, user, req.params.id, body);
  });

  app.post<{ Params: { id: string } }>('/api/v1/environments/:id/archive', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(z.object({ confirmName: z.string() }), req.body);
    archiveEnvironment(ctx, actor, user, req.params.id, body.confirmName);
    reply.status(204);
    return null;
  });

  // ---- Incidents ----------------------------------------------------------
  app.get('/api/v1/incidents', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const result = listIncidents(ctx, user, {
      environmentId: q.environmentId,
      status: q.status as
        | 'open'
        | 'acknowledged'
        | 'investigating'
        | 'mitigated'
        | 'resolved'
        | 'closed'
        | undefined,
      severity: q.severity as 'low' | 'medium' | 'high' | 'critical' | undefined,
      assigneeUserId: q.assigneeUserId,
      search: q.search,
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  app.post('/api/v1/incidents', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(incidentBody, req.body);
    reply.status(201);
    return createIncident(ctx, actor, user, body);
  });

  app.get<{ Params: { id: string } }>('/api/v1/incidents/:id', async (req) => {
    const user = requireUser(req);
    return getIncidentDetail(ctx, user, req.params.id);
  });

  app.patch<{ Params: { id: string } }>('/api/v1/incidents/:id', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        title: z.string().min(1).max(200).optional(),
        summary: z.string().max(5000).nullable().optional(),
        severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
        status: z.enum(['open', 'acknowledged', 'investigating', 'mitigated', 'resolved', 'closed']).optional(),
        assigneeUserId: z.string().nullable().optional(),
        resolution: z.string().max(5000).nullable().optional(),
      }),
      req.body,
    );
    return updateIncident(ctx, actor, user, req.params.id, body);
  });

  app.post<{ Params: { id: string } }>('/api/v1/incidents/:id/notes', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(z.object({ message: z.string().min(1).max(5000) }), req.body);
    return addIncidentNote(ctx, actor, user, req.params.id, body.message);
  });

  app.post<{ Params: { id: string } }>('/api/v1/incidents/:id/link-execution', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(z.object({ executionId: z.string().min(1) }), req.body);
    return linkIncidentExecution(ctx, actor, user, req.params.id, body.executionId);
  });

  // ---- Actions ------------------------------------------------------------
  app.get('/api/v1/actions', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const result = listActions(ctx, user, {
      environmentId: q.environmentId,
      status: q.status,
      type: q.type,
      mine: q.mine === 'true',
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  app.post('/api/v1/actions', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(actionBody, req.body);
    const result = createAction(ctx, actor, user, {
      type: body.type as (typeof ACTION_TYPES)[number],
      environmentId: body.environmentId,
      workflowId: body.workflowId,
      executionId: body.executionId,
      connectionId: body.connectionId,
      justification: body.justification,
      idempotencyKey: actionIdempotencyKey(req as never),
    });
    reply.status(result.created ? 201 : 200);
    return result.action;
  });

  app.get<{ Params: { id: string } }>('/api/v1/actions/:id', async (req) => {
    const user = requireUser(req);
    const row = getActionWithNames(ctx, req.params.id);
    const role = effectiveEnvRole(ctx.db, user, row.environment_id);
    if (!role) throw errors.notFound('Action request');
    const { actionToDto } = await import('../services/actions.js');
    return actionToDto(ctx, row, role, user);
  });

  app.post<{ Params: { id: string } }>('/api/v1/actions/:id/approve', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(z.object({ note: z.string().max(2000).optional() }), req.body ?? {});
    return decideAction(ctx, actor, user, req.params.id, 'approve', body.note);
  });

  app.post<{ Params: { id: string } }>('/api/v1/actions/:id/reject', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(z.object({ note: z.string().max(2000).optional() }), req.body ?? {});
    return decideAction(ctx, actor, user, req.params.id, 'reject', body.note);
  });

  app.post<{ Params: { id: string } }>('/api/v1/actions/:id/cancel', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    return cancelAction(ctx, actor, user, req.params.id);
  });

  app.get('/api/v1/action-policies', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    if (!q.environmentId) throw errors.validation('environmentId is required');
    const role = effectiveEnvRole(ctx.db, user, q.environmentId);
    if (!role) throw errors.notFound('Environment');
    ensureActionPolicies(ctx.db, q.environmentId);
    return {
      data: listActionPolicies(ctx.db, q.environmentId).map((p) => ({
        actionType: p.action_type,
        requiresApproval: p.requires_approval === 1,
        approverRole: p.approver_role,
        allowSelfApproval: p.allow_self_approval === 1,
        enabled: p.enabled === 1,
        defaults: DEFAULT_ACTION_POLICIES[p.action_type],
      })),
    };
  });

  app.patch<{ Params: { environmentId: string; type: string } }>(
    '/api/v1/action-policies/:environmentId/:type',
    async (req) => {
      const user = requireUser(req);
      const actor = requireActor(req);
      const type = req.params.type as (typeof ACTION_TYPES)[number];
      if (!ACTION_TYPES.includes(type)) throw errors.validation('Invalid action type');
      const body = parse(
        z.object({
          requiresApproval: z.boolean().optional(),
          approverRole: z.enum(['approver', 'manager']).optional(),
          allowSelfApproval: z.boolean().optional(),
          enabled: z.boolean().optional(),
        }),
        req.body,
      );
      const row = updateActionPolicy(ctx, actor, user, req.params.environmentId, type, body);
      return {
        actionType: row.action_type,
        requiresApproval: row.requires_approval === 1,
        approverRole: row.approver_role,
        allowSelfApproval: row.allow_self_approval === 1,
        enabled: row.enabled === 1,
      };
    },
  );

  // ---- Alert rules --------------------------------------------------------
  app.get('/api/v1/alert-rules', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    return { data: listAlertRules(ctx, user, q.environmentId) };
  });

  app.post('/api/v1/alert-rules', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(alertRuleBody, req.body);
    reply.status(201);
    return createAlertRule(ctx, actor, user, body.environmentId, {
      name: body.name,
      type: body.type,
      config: body.config,
      severity: body.severity,
      cooldownMinutes: body.cooldownMinutes,
      enabled: body.enabled,
      notifyChannelIds: body.notifyChannelIds,
    });
  });

  app.patch<{ Params: { id: string } }>('/api/v1/alert-rules/:id', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(alertRuleBody.partial(), req.body);
    return updateAlertRule(ctx, actor, user, req.params.id, {
      name: body.name,
      type: body.type,
      config: body.config,
      severity: body.severity,
      cooldownMinutes: body.cooldownMinutes,
      enabled: body.enabled,
      notifyChannelIds: body.notifyChannelIds,
    });
  });

  app.delete<{ Params: { id: string } }>('/api/v1/alert-rules/:id', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    deleteAlertRule(ctx, actor, user, req.params.id);
    reply.status(204);
    return null;
  });

  app.get('/api/v1/alert-events', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const result = listAlertEvents(ctx, user, {
      environmentId: q.environmentId,
      status: q.status,
      severity: q.severity,
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  app.post<{ Params: { id: string } }>('/api/v1/alert-events/:id/acknowledge', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    return acknowledgeAlertEvent(ctx, actor, user, req.params.id);
  });

  // ---- Notification channels ---------------------------------------------
  app.get('/api/v1/notification-channels', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    return { data: listChannels(ctx, user, q.environmentId) };
  });

  app.post('/api/v1/notification-channels', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(channelBody, req.body);
    reply.status(201);
    return createChannel(ctx, actor, user, body.environmentId, body);
  });

  app.patch<{ Params: { id: string } }>('/api/v1/notification-channels/:id', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(channelBody.partial(), req.body);
    return updateChannel(ctx, actor, user, req.params.id, body);
  });

  app.delete<{ Params: { id: string } }>('/api/v1/notification-channels/:id', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    deleteChannel(ctx, actor, user, req.params.id);
    reply.status(204);
    return null;
  });

  app.post<{ Params: { id: string } }>('/api/v1/notification-channels/:id/test', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    return testChannel(ctx, actor, user, req.params.id);
  });

  app.get('/api/v1/notifications', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const result = listNotifications(ctx, user, {
      environmentId: q.environmentId,
      state: q.state,
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  // ---- Overview refresh (used by the console) ----------------------------
  app.get('/api/v1/workspace', async (req) => {
    const user = requireUser(req) as AuthUser;
    return { environments: listEnvironments(ctx, user) };
  });
}
