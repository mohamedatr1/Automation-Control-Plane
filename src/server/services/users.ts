import type { EnvRole, UserDto } from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { UserRow } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { destroyUserSessions } from '../auth/sessions.js';
import { hashPassword, validatePassword, verifyPassword, sha256Hex } from '../lib/crypto.js';
import { errors } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function getUserById(ctx: AppContext, id: string): UserRow | undefined {
  return ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
}

export function serializeUser(ctx: AppContext, row: UserRow): UserDto {
  const teams = ctx.db
    .prepare(
      `SELECT t.id, t.name, tm.role FROM team_members tm JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = ? ORDER BY t.name`,
    )
    .all(row.id) as Array<{ id: string; name: string; role: string }>;
  const envRoles = ctx.db
    .prepare(
      `SELECT ea.environment_id, e.name, ea.role FROM environment_access ea
       JOIN environments e ON e.id = ea.environment_id WHERE ea.user_id = ? ORDER BY e.name`,
    )
    .all(row.id) as Array<{ environment_id: string; name: string; role: EnvRole }>;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    isAdmin: row.is_admin === 1,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    teams,
    environmentRoles: envRoles.map((r) => ({
      environmentId: r.environment_id,
      environmentName: r.name,
      role: r.role,
    })),
  };
}

export function listUsers(ctx: AppContext, user: AuthUser): UserDto[] {
  if (!user.isAdmin) throw errors.forbidden('Only administrators can list all users');
  const rows = ctx.db.prepare('SELECT * FROM users ORDER BY name').all() as UserRow[];
  return rows.map((r) => serializeUser(ctx, r));
}

function activeAdminCount(ctx: AppContext): number {
  return (
    ctx.db
      .prepare("SELECT COUNT(*) AS c FROM users WHERE is_admin = 1 AND is_active = 1")
      .get() as { c: number }
  ).c;
}

export interface CreateUserInput {
  email: string;
  name: string;
  password: string;
  isAdmin?: boolean;
}

export function createUser(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  input: CreateUserInput,
): UserDto {
  if (!user.isAdmin) throw errors.forbidden('Only administrators can create users');
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw errors.validation('A valid email address is required');
  const name = input.name.trim();
  if (!name) throw errors.validation('Name is required');
  const passwordError = validatePassword(input.password, email);
  if (passwordError) throw errors.validation(passwordError);
  const id = newId('usr');
  const now = nowIso();
  try {
    ctx.db
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, email, name, hashPassword(input.password), input.isAdmin ? 1 : 0, now, now);
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint/.test(err.message)) {
      throw errors.conflict('A user with this email already exists');
    }
    throw err;
  }
  recordAudit(ctx.db, actor, 'user.created', {
    targetType: 'user',
    targetId: id,
    metadata: { email, name, isAdmin: input.isAdmin === true },
  });
  return serializeUser(ctx, getUserById(ctx, id)!);
}

export function updateUser(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  userId: string,
  input: { name?: string; isActive?: boolean; isAdmin?: boolean },
): UserDto {
  if (!user.isAdmin) throw errors.forbidden('Only administrators can update users');
  const row = getUserById(ctx, userId);
  if (!row) throw errors.notFound('User');
  if (userId === user.id && (input.isActive === false || input.isAdmin === false)) {
    throw errors.conflict('You cannot deactivate or demote your own account');
  }
  const willRemainAdmin = (input.isAdmin ?? row.is_admin === 1) && (input.isActive ?? row.is_active === 1);
  if (row.is_admin === 1 && !willRemainAdmin && activeAdminCount(ctx) <= 1) {
    throw errors.conflict('At least one active administrator is required');
  }
  const now = nowIso();
  ctx.db
    .prepare('UPDATE users SET name = ?, is_active = ?, is_admin = ?, updated_at = ? WHERE id = ?')
    .run(
      input.name?.trim() || row.name,
      input.isActive === undefined ? row.is_active : input.isActive ? 1 : 0,
      input.isAdmin === undefined ? row.is_admin : input.isAdmin ? 1 : 0,
      now,
      userId,
    );
  if (input.isActive === false) destroyUserSessions(ctx.db, userId);
  recordAudit(ctx.db, actor, 'user.updated', {
    targetType: 'user',
    targetId: userId,
    metadata: {
      nameChanged: input.name !== undefined && input.name.trim() !== row.name,
      isActive: input.isActive,
      isAdmin: input.isAdmin,
    },
  });
  return serializeUser(ctx, getUserById(ctx, userId)!);
}

function revokeUserTokens(db: AppContext['db'], userId: string): number {
  return db
    .prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .run(nowIso(), userId).changes;
}

export function resetUserPassword(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  userId: string,
  newPassword: string,
): void {
  if (!user.isAdmin) throw errors.forbidden('Only administrators can reset passwords');
  const row = getUserById(ctx, userId);
  if (!row) throw errors.notFound('User');
  const passwordError = validatePassword(newPassword, row.email);
  if (passwordError) throw errors.validation(passwordError);
  ctx.db
    .prepare('UPDATE users SET password_hash = ?, failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(hashPassword(newPassword), nowIso(), userId);
  destroyUserSessions(ctx.db, userId);
  const tokensRevoked = revokeUserTokens(ctx.db, userId);
  recordAudit(ctx.db, actor, 'user.password_reset', {
    targetType: 'user',
    targetId: userId,
    metadata: { sessionsRevoked: true, tokensRevoked },
  });
}

export function changeOwnPassword(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  currentPassword: string,
  newPassword: string,
): void {
  const row = getUserById(ctx, user.id);
  if (!row) throw errors.notFound('User');
  if (!verifyPassword(currentPassword, row.password_hash)) {
    throw errors.validation('Current password is incorrect');
  }
  const passwordError = validatePassword(newPassword, row.email);
  if (passwordError) throw errors.validation(passwordError);
  ctx.db
    .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(hashPassword(newPassword), nowIso(), user.id);
  const tokensRevoked = revokeUserTokens(ctx.db, user.id);
  recordAudit(ctx.db, actor, 'user.password_changed', {
    targetType: 'user',
    targetId: user.id,
    metadata: { tokensRevoked },
  });
}

export function getSelf(ctx: AppContext, user: AuthUser): UserDto {
  const row = getUserById(ctx, user.id);
  if (!row) throw errors.notFound('User');
  return serializeUser(ctx, row);
}

export interface ApiTokenDto {
  id: string;
  name: string;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export function listApiTokens(ctx: AppContext, user: AuthUser): ApiTokenDto[] {
  return ctx.db
    .prepare(
      `SELECT id, name, read_only, created_at, last_used_at, revoked_at FROM api_tokens
       WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .all(user.id)
    .map((r) => {
      const row = r as {
        id: string;
        name: string;
        read_only: number;
        created_at: string;
        last_used_at: string | null;
        revoked_at: string | null;
      };
      return {
        id: row.id,
        name: row.name,
        readOnly: row.read_only === 1,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
        revokedAt: row.revoked_at,
      };
    });
}

export function createApiToken(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  input: { name: string; readOnly?: boolean },
): { token: ApiTokenDto; plaintext: string } {
  const name = input.name.trim();
  if (!name) throw errors.validation('Token name is required');
  if (name.length > 100) throw errors.validation('Token name is too long');
  const plaintext = `acp_${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`;
  const id = newId('tok');
  ctx.db
    .prepare(
      'INSERT INTO api_tokens (id, user_id, name, token_hash, read_only, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(id, user.id, name, sha256Hex(plaintext), input.readOnly ? 1 : 0, nowIso());
  recordAudit(ctx.db, actor, 'api_token.created', {
    targetType: 'api_token',
    targetId: id,
    metadata: { name, readOnly: input.readOnly === true },
  });
  const dto = listApiTokens(ctx, user).find((t) => t.id === id)!;
  return { token: dto, plaintext };
}

export function revokeApiToken(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  tokenId: string,
): void {
  const row = ctx.db.prepare('SELECT * FROM api_tokens WHERE id = ? AND user_id = ?').get(tokenId, user.id) as
    | { id: string; name: string; revoked_at: string | null }
    | undefined;
  if (!row) throw errors.notFound('API token');
  if (row.revoked_at) return;
  ctx.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ?').run(nowIso(), tokenId);
  recordAudit(ctx.db, actor, 'api_token.revoked', {
    targetType: 'api_token',
    targetId: tokenId,
    metadata: { name: row.name },
  });
}
