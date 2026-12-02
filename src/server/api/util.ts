import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import { ZodError } from 'zod';
import type { AuthUser } from '../auth/access.js';
import type { SessionRow } from '../auth/sessions.js';
import { AppError, errors } from '../lib/errors.js';
import type { AuditActor } from '../services/audit.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
    authSession?: SessionRow;
    authKind?: 'session' | 'bearer';
    actor?: AuditActor;
  }
}

export function parse<T>(schema: ZodType<T>, data: unknown): T {
  try {
    return schema.parse(data);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Request validation failed',
        422,
        {
          details: err.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        },
      );
    }
    throw err;
  }
}

export function requireUser(req: FastifyRequest): AuthUser {
  if (!req.authUser) throw errors.unauthorized();
  return req.authUser;
}

export function requireActor(req: FastifyRequest): AuditActor {
  if (!req.actor) throw errors.unauthorized();
  return req.actor;
}

export function requireAdmin(req: FastifyRequest): AuthUser {
  const user = requireUser(req);
  if (!user.isAdmin) throw errors.forbidden('Administrator access required');
  return user;
}

export function requireCsrf(req: FastifyRequest): void {
  if (req.authKind !== 'session') return;
  const header = req.headers['x-csrf-token'];
  const token = Array.isArray(header) ? header[0] : header;
  if (!req.authSession || !token || token !== req.authSession.csrf_token) {
    throw errors.forbidden('Missing or invalid CSRF token');
  }
}

export function pagination(query: unknown): { limit: number; offset: number } {
  const q = (query ?? {}) as Record<string, unknown>;
  const rawLimit = Number(q.limit ?? 50);
  const rawOffset = Number(q.offset ?? 0);
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.round(rawLimit))) : 50;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.round(rawOffset)) : 0;
  return { limit, offset };
}

export function isTruthy(value: unknown): boolean {
  return value === true || value === 'true' || value === '1' || value === 1;
}

export function sendCsv(reply: FastifyReply, filename: string, content: string): void {
  reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${filename.replace(/"/g, '')}"`)
    .header('cache-control', 'no-store')
    .send(content);
}
