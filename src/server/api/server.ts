import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import type { SessionRow } from '../auth/sessions.js';
import { destroySession, destroyUserSessions, getSession } from '../auth/sessions.js';
import { getSetting } from '../services/settings.js';
import { isSetupRequired, login, setup } from '../services/auth-service.js';
import { listAccessibleEnvironments } from '../auth/access.js';
import { hashIp, sha256Hex } from '../lib/crypto.js';
import { AppError, errors } from '../lib/errors.js';
import { RateLimiter } from '../lib/rate-limit.js';
import { nowIso } from '../lib/time.js';
import { recordAudit } from '../services/audit.js';
import { changeOwnPassword, getSelf } from '../services/users.js';
import { parse, requireActor, requireUser } from './util.js';
import { registerDataRoutes } from './routes-data.js';
import { registerOperationsRoutes } from './routes-operations.js';
import { registerAdminRoutes } from './routes-admin.js';
import type { ApiTokenRow, UserRow } from '../db/rows.js';

export const APP_VERSION = '1.0.0';
const SESSION_COOKIE = 'acp_session';

function isLoopbackAddress(address: string): boolean {
  return (
    address === '::1' ||
    address.startsWith('127.') ||
    address.startsWith('::ffff:127.')
  );
}

/**
 * Fastify's hop-count trust is fail-closed because a hop count alone cannot
 * validate the immediate peer. Trust the peer only when it is loopback or an
 * explicitly configured proxy address, then trust exactly N hops.
 */
function trustProxyFn(ctx: AppContext): ((address: string, hop: number) => boolean) | true {
  const hops = ctx.config.trustProxyHops;
  if (hops <= 0) return true;
  const allowed = ctx.config.trustProxyAddresses;
  return (address: string, hop: number) => {
    if (hop === 0) {
      return isLoopbackAddress(address) || allowed.includes(address);
    }
    return hop < hops;
  };
}

const loginBody = z.object({
  email: z.string().min(3).max(320),
  password: z.string().min(1).max(256),
});

const setupBody = z.object({
  name: z.string().min(1).max(200),
  email: z.string().min(3).max(320),
  password: z.string().min(12).max(256),
  teamName: z.string().min(1).max(200),
});

const passwordBody = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(12).max(256),
});

function setSessionCookie(reply: import('fastify').FastifyReply, ctx: AppContext, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: ctx.config.cookieSecure,
    path: '/',
    maxAge: ctx.config.sessionTtlHours * 3600,
  });
}

function clearSessionCookie(reply: import('fastify').FastifyReply, ctx: AppContext): void {
  reply.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'strict',
    secure: ctx.config.cookieSecure,
    path: '/',
  });
}

function allowedOrigins(ctx: AppContext): Set<string> {
  const origins = new Set<string>([ctx.config.appOrigin]);
  if (!ctx.config.isProduction) {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }
  return origins;
}

async function resolveAuth(ctx: AppContext, req: FastifyRequest): Promise<void> {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    if (token) {
      const row = ctx.db
        .prepare(
          `SELECT t.*, u.email, u.name AS user_name, u.is_admin, u.is_active
           FROM api_tokens t JOIN users u ON u.id = t.user_id
           WHERE t.token_hash = ? AND t.revoked_at IS NULL
             AND t.expires_at IS NOT NULL AND t.expires_at > ?`,
        )
        .get(sha256Hex(token), nowIso()) as
        | (ApiTokenRow & { email: string; user_name: string; is_admin: number; is_active: number })
        | undefined;
      if (row && row.is_active === 1) {
        req.authKind = 'bearer';
        req.authUser = {
          id: row.user_id,
          email: row.email,
          name: row.user_name,
          isAdmin: row.is_admin === 1,
        };
        req.actor = {
          type: 'api',
          id: row.user_id,
          label: `${row.user_name} (API token: ${row.name})`,
          ipHash: hashIp(req.ip, ctx.config),
        };
        if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 60_000) {
          ctx.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
        }
        (req as FastifyRequest & { tokenReadOnly?: boolean }).tokenReadOnly = row.read_only === 1;
        return;
      }
    }
    throw errors.unauthorized('Invalid, expired or revoked API token');
  }

  const token = req.cookies[SESSION_COOKIE];
  if (!token) return;
  const session = getSession(ctx.db, token);
  if (!session) {
    req.log.debug('session cookie present but not valid');
    return;
  }
  req.authKind = 'session';
  req.authSession = session.session as unknown as SessionRow;
  req.authUser = session.user;
  req.actor = {
    type: 'user',
    id: session.user.id,
    label: session.user.name,
    ipHash: hashIp(req.ip, ctx.config),
  };
}

export async function buildServer(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: ctx.log,
    trustProxy: ctx.config.trustProxy ? trustProxyFn(ctx) : false,
    bodyLimit: 1024 * 1024,
    requestIdHeader: 'x-request-id',
    routerOptions: { ignoreTrailingSlash: true },
  }) as unknown as FastifyInstance;
  const origins = allowedOrigins(ctx);
  const loginIpLimiter = new RateLimiter(ctx.config.login.ipLimit, 15 * 60_000);
  const loginEmailLimiter = new RateLimiter(ctx.config.login.emailLimit, 15 * 60_000);
  const setupLimiter = new RateLimiter(10, 60 * 60_000);
  const mutationLimiter = new RateLimiter(600, 60_000);

  await app.register(cookie);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    if (ctx.config.cookieSecure) {
      reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    if (req.url.startsWith('/api/')) {
      reply.header('cache-control', 'no-store');
    }
    if (req.url !== '/api/health') {
      req.log.info({ method: req.method, url: req.url }, 'request');
    }
  });

  app.addHook('preHandler', async (req) => {
    await resolveAuth(ctx, req);
    const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (mutating) {
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) {
        throw errors.forbidden('Request origin is not allowed');
      }
      if (req.authKind === 'session') {
        const csrf = req.headers['x-csrf-token'];
        const token = Array.isArray(csrf) ? csrf[0] : csrf;
        if (!req.authSession || !token || token !== req.authSession.csrf_token) {
          throw errors.forbidden('Missing or invalid CSRF token');
        }
      }
      if (req.authUser) {
        const limit = mutationLimiter.tryConsume(`u:${req.authUser.id}`);
        if (!limit.allowed) {
          throw errors.rateLimited('Too many write requests; slow down');
        }
      }
      if (req.authKind === 'bearer' && (req as FastifyRequest & { tokenReadOnly?: boolean }).tokenReadOnly) {
        throw errors.forbidden('This API token is read-only');
      }
    }
  });

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode >= 500) {
        req.log.error({ err: error, code: error.code }, 'request failed');
      }
      reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
          requestId: req.id,
        },
      });
      return;
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      reply.status(status).send({
        error: { code: 'BAD_REQUEST', message: (error as Error).message, requestId: req.id },
      });
      return;
    }
    req.log.error({ err: error }, 'unhandled request error');
    reply.status(500).send({
      error: {
        code: 'INTERNAL',
        message: 'Internal server error',
        requestId: req.id,
      },
    });
  });

  // ---- Public ------------------------------------------------------------
  app.get('/api/health', async () => {
    let dbOk = true;
    try {
      ctx.db.prepare('SELECT 1').get();
    } catch {
      dbOk = false;
    }
    const heartbeat = getSetting<string | null>(ctx.db, 'worker_heartbeat', null);
    const workerAlive = Boolean(
      heartbeat && Date.now() - new Date(heartbeat).getTime() < 90_000,
    );
    const worker = !ctx.config.worker.enabled ? 'disabled' : workerAlive ? 'healthy' : 'stale';
    return {
      status: dbOk && (worker === 'healthy' || worker === 'disabled') ? 'ok' : 'degraded',
      version: APP_VERSION,
      time: nowIso(),
      db: dbOk ? 'ok' : 'error',
      worker,
      workerHeartbeat: heartbeat,
      setupRequired: isSetupRequired(ctx),
    };
  });

  app.get('/api/meta', async () => ({
    name: 'Automation Control Plane',
    version: APP_VERSION,
    setupRequired: isSetupRequired(ctx),
    demoMode: ctx.config.demoMode,
  }));

  app.post('/api/setup', async (req, reply) => {
    const limit = setupLimiter.tryConsume(req.ip);
    if (!limit.allowed) throw errors.rateLimited('Too many setup attempts');
    const body = parse(setupBody, req.body);
    const { assertSetupAllowed } = await import('../services/auth-service.js');
    const header = req.headers['x-setup-token'];
    assertSetupAllowed(ctx, req.ip, Array.isArray(header) ? header[0] : header);
    const result = setup(ctx, req.ip, req.headers['user-agent'] ?? null, body);
    setSessionCookie(reply, ctx, result.token);
    reply.status(201);
    return { user: result.user, csrfToken: result.csrfToken };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const ipLimit = loginIpLimiter.tryConsume(`ip:${req.ip}`);
    if (!ipLimit.allowed) {
      reply.header('retry-after', String(ipLimit.retryAfterSeconds));
      throw errors.rateLimited('Too many login attempts from this address');
    }
    const body = parse(loginBody, req.body);
    const emailLimit = loginEmailLimiter.tryConsume(`email:${body.email.trim().toLowerCase()}`);
    if (!emailLimit.allowed) {
      reply.header('retry-after', String(emailLimit.retryAfterSeconds));
      throw errors.rateLimited('Too many login attempts for this account');
    }
    const result = login(ctx, req.ip, req.headers['user-agent'] ?? null, body.email, body.password);
    setSessionCookie(reply, ctx, result.token);
    return { user: result.user, csrfToken: result.csrfToken };
  });

  // ---- Authenticated session --------------------------------------------
  app.get('/api/auth/me', async (req) => {
    const user = requireUser(req);
    return {
      user,
      csrfToken: req.authSession?.csrf_token ?? '',
      environments: listAccessibleEnvironments(ctx.db, user),
      setupRequired: false,
      demoMode: ctx.config.demoMode,
      authKind: req.authKind,
    };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    if (req.authKind === 'session') {
      const token = req.cookies[SESSION_COOKIE];
      if (token) destroySession(ctx.db, token);
    }
    recordAudit(ctx.db, actor, 'auth.logout', {
      targetType: 'user',
      targetId: user.id,
      metadata: { kind: req.authKind },
    });
    clearSessionCookie(reply, ctx);
    return { ok: true };
  });

  app.post('/api/auth/password', async (req) => {
    const user = requireUser(req);
    const actor = requireActor(req);
    const body = parse(passwordBody, req.body);
    changeOwnPassword(ctx, actor, user, body.currentPassword, body.newPassword);
    if (req.authSession) destroyUserSessions(ctx.db, user.id, req.authSession.id);
    return { ok: true };
  });

  app.get('/api/auth/self', async (req) => getSelf(ctx, requireUser(req)));

  // ---- Data / operations / admin ----------------------------------------
  await registerDataRoutes(app, ctx);
  await registerOperationsRoutes(app, ctx);
  await registerAdminRoutes(app, ctx);

  // ---- Static SPA --------------------------------------------------------
  const staticDir = ctx.config.staticDir;
  const hasStatic = fs.existsSync(path.join(staticDir, 'index.html'));
  if (hasStatic) {
    await app.register(fastifyStatic, {
      root: staticDir,
      prefix: '/',
      index: ['index.html'],
      cacheControl: true,
      maxAge: '1h',
      immutable: false,
      setHeaders: (reply, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          reply.header('cache-control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('index.html')) {
          reply.header('cache-control', 'no-store');
        }
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      reply.status(404).send({
        error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.url}`, requestId: req.id },
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      return;
    }
    if (hasStatic) {
      reply.header('cache-control', 'no-store');
      void reply.sendFile('index.html');
      return;
    }
    reply
      .type('text/plain')
      .status(404)
      .send(
        'Automation Control Plane API is running. The web console has not been built. Run: npm run build:web',
      );
  });

  return app;
}
