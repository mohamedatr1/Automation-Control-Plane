import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { dbStats } from '../db/index.js';
import { requireActor, requireAdmin, requireUser, parse, pagination, sendCsv } from './util.js';
import {
  changeOwnPassword,
  createApiToken,
  createUser,
  getSelf,
  listAllApiTokens,
  listApiTokens,
  listUsers,
  resetUserPassword,
  revokeApiToken,
  rotateApiToken,
  unlockUser,
  updateUser,
} from '../services/users.js';
import {
  addTeamMember,
  createTeam,
  getUserByEmail,
  listTeamMembers,
  listTeams,
  removeTeamMember,
} from '../services/environments.js';
import { listAuditEntries, exportAuditCsv, exportExecutionsCsv, reportOverview } from '../services/reports.js';
import { verifyAuditChain, recordAudit } from '../services/audit.js';
import { auditAnchorStatus, anchorAuditHead } from '../services/audit-anchor.js';
import { jobStats } from '../services/jobs.js';
import { getSetting, setSetting } from '../services/settings.js';
import { recoverInterruptedSyncRuns } from '../services/sync.js';
import { destroyUserSessions } from '../auth/sessions.js';
import { APP_VERSION } from './server.js';
import { errors } from '../lib/errors.js';

const userBody = z.object({
  email: z.string().min(3).max(320),
  name: z.string().min(1).max(200),
  password: z.string().min(12).max(256),
  isAdmin: z.boolean().optional(),
});

export async function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  // ---- Users --------------------------------------------------------------
  app.get('/api/v1/users', async (req) => {
    const user = requireUser(req);
    if (user.isAdmin) {
      return { data: listUsers(ctx, user) };
    }
    // Non-admins may see the assignable user list only through the
    // environment-scoped endpoint; this one stays admin-only.
    throw errors.forbidden('Administrator access required');
  });

  app.post('/api/v1/users', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(userBody, req.body);
    reply.status(201);
    return createUser(ctx, actor, user, body);
  });

  app.patch<{ Params: { id: string } }>('/api/v1/users/:id', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        name: z.string().min(1).max(200).optional(),
        isActive: z.boolean().optional(),
        isAdmin: z.boolean().optional(),
      }),
      req.body,
    );
    return updateUser(ctx, actor, user, req.params.id, body);
  });

  app.post<{ Params: { id: string } }>('/api/v1/users/:id/reset-password', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(z.object({ newPassword: z.string().min(12).max(256) }), req.body);
    resetUserPassword(ctx, actor, user, req.params.id, body.newPassword);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/v1/users/:id/unlock', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    unlockUser(ctx, actor, user, req.params.id);
    return { ok: true };
  });

  app.get('/api/v1/auth/self', async (req) => getSelf(ctx, requireUser(req)));

  app.post('/api/auth/self/password', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(12).max(256) }),
      req.body,
    );
    changeOwnPassword(ctx, actor, user, body.currentPassword, body.newPassword);
    if (req.authSession) destroyUserSessions(ctx.db, user.id, req.authSession.id);
    return { ok: true };
  });

  // ---- Teams --------------------------------------------------------------
  app.get('/api/v1/teams', async (req) => {
    const user = requireUser(req);
    return { data: listTeams(ctx, user) };
  });

  app.post('/api/v1/teams', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(z.object({ name: z.string().min(1).max(100) }), req.body);
    reply.status(201);
    return createTeam(ctx, actor, user, body);
  });

  app.get<{ Params: { id: string } }>('/api/v1/teams/:id/members', async (req) => {
    const user = requireUser(req);
    return { data: listTeamMembers(ctx, user, req.params.id) };
  });

  app.post<{ Params: { id: string } }>('/api/v1/teams/:id/members', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        userId: z.string().optional(),
        email: z.string().optional(),
        role: z.enum(['owner', 'member']).optional(),
      }),
      req.body,
    );
    let userId = body.userId;
    if (!userId && body.email) {
      const found = getUserByEmail(ctx, body.email);
      if (!found) throw errors.notFound('User with that email');
      userId = found.id;
    }
    if (!userId) throw errors.validation('userId or email is required');
    addTeamMember(ctx, actor, user, req.params.id, { userId, role: body.role ?? 'member' });
    reply.status(201);
    return { ok: true };
  });

  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/v1/teams/:id/members/:userId',
    async (req, reply) => {
      const user = requireUser(req);
      const actor = requireActor(req);
      removeTeamMember(ctx, actor, user, req.params.id, req.params.userId);
      reply.status(204);
      return null;
    },
  );

  // ---- API tokens (self-service) -----------------------------------------
  app.get('/api/v1/tokens', async (req) => {
    const user = requireUser(req);
    return { data: listApiTokens(ctx, user) };
  });

  app.post('/api/v1/tokens', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        name: z.string().min(1).max(100),
        readOnly: z.boolean().optional(),
        expiresInDays: z.number().int().min(1).max(3650).optional(),
        currentPassword: z.string().min(1).max(256),
      }),
      req.body,
    );
    const result = createApiToken(ctx, actor, user, body);
    reply.status(201);
    return { ...result.token, plaintext: result.plaintext };
  });

  app.post<{ Params: { id: string } }>('/api/v1/tokens/:id/rotate', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(
      z.object({
        currentPassword: z.string().min(1).max(256),
        expiresInDays: z.number().int().min(1).max(3650).optional(),
        name: z.string().min(1).max(100).optional(),
      }),
      req.body,
    );
    const result = rotateApiToken(ctx, actor, user, req.params.id, body);
    reply.status(201);
    return { ...result.token, plaintext: result.plaintext, rotatedFrom: result.rotatedFrom };
  });

  app.delete<{ Params: { id: string } }>('/api/v1/tokens/:id', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    revokeApiToken(ctx, actor, user, req.params.id);
    reply.status(204);
    return null;
  });

  app.get('/api/v1/admin/tokens', async (req) => {
    requireAdmin(req);
    return { data: listAllApiTokens(ctx) };
  });

  app.delete<{ Params: { id: string } }>('/api/v1/admin/tokens/:id', async (req, reply) => {
    const user = requireAdmin(req);
    const actor = requireActor(req);
    revokeApiToken(ctx, actor, user, req.params.id);
    reply.status(204);
    return null;
  });

  // ---- Audit --------------------------------------------------------------
  app.get('/api/v1/audit', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const { limit, offset } = pagination(q);
    const result = listAuditEntries(ctx, user, {
      environmentId: q.environmentId,
      action: q.action,
      actorId: q.actorId,
      from: q.from,
      to: q.to,
      limit,
      offset,
    });
    return { ...result, limit, offset };
  });

  app.post('/api/v1/audit/verify', async (req) => {
    requireAdmin(req);
    const actor = requireActor(req);
    const verification = verifyAuditChain(ctx.db);
    recordAudit(ctx.db, actor, 'audit.verified', {
      targetType: 'audit_log',
      targetId: null,
      metadata: {
        ok: verification.ok,
        checked: verification.checked,
        brokenAtId: verification.brokenAtId,
        gaps: verification.gaps,
        keyed: verification.keyed,
        anchoredHeadId: verification.anchoredHeadId,
      },
    });
    return verification;
  });

  app.get('/api/v1/audit/anchor', async (req) => {
    requireAdmin(req);
    return auditAnchorStatus(ctx);
  });

  app.post('/api/v1/audit/anchor', async (req) => {
    requireAdmin(req);
    return anchorAuditHead(ctx);
  });

  // ---- Reports ------------------------------------------------------------
  app.get('/api/v1/reports/overview', async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const days = Number(q.days ?? 30);
    return reportOverview(ctx, user, {
      environmentId: q.environmentId,
      days: Number.isFinite(days) ? days : 30,
    });
  });

  app.get('/api/v1/reports/executions.csv', async (req, reply) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const days = Number(q.days ?? 30);
    const result = exportExecutionsCsv(ctx, user, {
      environmentId: q.environmentId,
      days: Number.isFinite(days) ? days : 30,
    });
    sendCsv(reply, result.filename, result.content);
  });

  app.get('/api/v1/reports/audit.csv', async (req, reply) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    const days = Number(q.days ?? 30);
    const result = exportAuditCsv(ctx, user, {
      environmentId: q.environmentId,
      days: Number.isFinite(days) ? days : 30,
    });
    sendCsv(reply, result.filename, result.content);
  });

  // ---- System status (admin) ---------------------------------------------
  app.get('/api/v1/system/status', async (req) => {
    requireAdmin(req);
    const heartbeat = getSetting<string | null>(ctx.db, 'worker_heartbeat', null);
    const counts = ctx.db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM users) AS users,
          (SELECT COUNT(*) FROM teams) AS teams,
          (SELECT COUNT(*) FROM environments WHERE archived_at IS NULL) AS environments,
          (SELECT COUNT(*) FROM connections) AS connections,
          (SELECT COUNT(*) FROM workflows) AS workflows,
          (SELECT COUNT(*) FROM executions) AS executions,
          (SELECT COUNT(*) FROM incidents) AS incidents,
          (SELECT COUNT(*) FROM action_requests) AS actions,
          (SELECT COUNT(*) FROM audit_log) AS audit_entries`,
      )
      .get() as Record<string, number>;
    const syncRuns = ctx.db
      .prepare(
        `SELECT id, connection_id, status, started_at, finished_at, error_message FROM sync_runs
         ORDER BY started_at DESC LIMIT 10`,
      )
      .all();
    const deadJobs = ctx.db
      .prepare("SELECT id, kind, attempts, last_error, updated_at FROM jobs WHERE status = 'dead' ORDER BY updated_at DESC LIMIT 20")
      .all();
    return {
      version: APP_VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion: process.version,
      database: dbStats(ctx.db),
      jobs: jobStats(ctx.db),
      deadJobs,
      recentSyncRuns: syncRuns,
      counts,
      worker: {
        enabled: ctx.config.worker.enabled,
        heartbeat,
        stale: !heartbeat || Date.now() - new Date(heartbeat).getTime() > 90_000,
        concurrency: ctx.config.worker.concurrency,
      },
      retention: {
        executionsDays: ctx.config.data.executionRetentionDays,
        auditDays: ctx.config.data.auditRetentionDays,
        notificationsDays: ctx.config.data.notificationRetentionDays,
        archiveBeforeDelete: ctx.config.data.archiveBeforeDelete,
      },
      security: {
        cookieSecure: ctx.config.cookieSecure,
        privateNetworkAllowed: ctx.config.allowPrivateNetwork,
        insecureHttpAllowed: ctx.config.allowInsecureHttp,
        encryptionKeyId: ctx.config.activeKeyId,
        auditKeyId: ctx.config.activeAuditKeyId,
        auditAnchorConfigured: Boolean(ctx.config.auditAnchor.url),
      },
    };
  });

  app.get('/api/v1/system/settings', async (req) => {
    requireAdmin(req);
    return {
      instanceName: getSetting(ctx.db, 'instance_name', 'Automation Control Plane'),
      setupCompletedAt: getSetting(ctx.db, 'setup_completed_at', null),
    };
  });

  app.patch('/api/v1/system/settings', async (req) => {
    const user = requireAdmin(req);
    const actor = requireActor(req);
    const body = parse(z.object({ instanceName: z.string().min(1).max(100) }), req.body);
    setSetting(ctx.db, 'instance_name', body.instanceName);
    void user;
    void actor;
    return { instanceName: body.instanceName };
  });

  app.post('/api/v1/system/recover-sync', async (req) => {
    requireAdmin(req);
    const recovered = recoverInterruptedSyncRuns(ctx, { all: true });
    return { recovered };
  });
}
