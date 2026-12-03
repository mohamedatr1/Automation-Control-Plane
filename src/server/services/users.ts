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

export function unlockUser(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  userId: string,
): void {
  if (!user.isAdmin) throw errors.forbidden('Only administrators can unlock accounts');
  const target = getUserById(ctx, userId);
  if (!target) throw errors.notFound('User');
  ctx.db
    .prepare('UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
    .run(nowIso(), userId);
  recordAudit(ctx.db, actor, 'user.login_unlocked', {
    targetType: 'user',
    targetId: userId,
    metadata: { clearedDelay: Boolean(target.locked_until), previousFailures: target.failed_login_count },
  });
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

export type ApiTokenScope = 'read' | 'write';

export interface ApiTokenDto {
  id: string;
  userId: string;
  userName?: string;
  userEmail?: string;
  name: string;
  readOnly: boolean;
  scopes: ApiTokenScope[];
  createdAt: string;
  expiresAt: string;
  legacy: boolean;
  expired: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  rotatedFrom: string | null;
}

interface ApiTokenRowFull {
  id: string;
  user_id: string;
  name: string;
  read_only: number;
  scopes_json: string;
  created_at: string;
  expires_at: string | null;
  legacy: number;
  last_used_at: string | null;
  revoked_at: string | null;
  rotated_from: string | null;
  user_name?: string;
  user_email?: string;
}

function parseScopes(raw: string, readOnly: number): ApiTokenScope[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.every((s) => s === 'read' || s === 'write')) {
      return parsed as ApiTokenScope[];
    }
  } catch {
    /* fall through */
  }
  return readOnly === 1 ? ['read'] : ['read', 'write'];
}

function tokenToDto(row: ApiTokenRowFull): ApiTokenDto {
  const now = Date.now();
  const expiresMs = row.expires_at ? Date.parse(row.expires_at) : NaN;
  return {
    id: row.id,
    userId: row.user_id,
    ...(row.user_name ? { userName: row.user_name } : {}),
    ...(row.user_email ? { userEmail: row.user_email } : {}),
    name: row.name,
    readOnly: row.read_only === 1,
    scopes: parseScopes(row.scopes_json, row.read_only),
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? row.created_at,
    legacy: row.legacy === 1,
    expired: !Number.isFinite(expiresMs) || expiresMs <= now,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    rotatedFrom: row.rotated_from,
  };
}

export function listApiTokens(ctx: AppContext, user: AuthUser): ApiTokenDto[] {
  const rows = ctx.db
    .prepare('SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC')
    .all(user.id) as ApiTokenRowFull[];
  return rows.map(tokenToDto);
}

export function listAllApiTokens(ctx: AppContext): ApiTokenDto[] {
  const rows = ctx.db
    .prepare(
      `SELECT t.*, u.name AS user_name, u.email AS user_email
       FROM api_tokens t JOIN users u ON u.id = t.user_id
       ORDER BY t.created_at DESC`,
    )
    .all() as ApiTokenRowFull[];
  return rows.map(tokenToDto);
}

function requireCurrentPassword(ctx: AppContext, user: AuthUser, password: string | undefined): void {
  if (!password) throw errors.unauthorized('Current password is required to change API tokens');
  const row = getUserById(ctx, user.id);
  if (!row || !verifyPassword(password, row.password_hash)) {
    throw errors.unauthorized('Current password is incorrect');
  }
}

function expiryFor(ctx: AppContext, expiresInDays: number | undefined): string {
  const days = expiresInDays ?? ctx.config.token.defaultDays;
  if (!Number.isInteger(days) || days < 1 || days > ctx.config.token.maxDays) {
    throw errors.validation(`Token expiry must be between 1 and ${ctx.config.token.maxDays} days`);
  }
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

function issueToken(
  ctx: AppContext,
  user: AuthUser,
  input: { name: string; readOnly?: boolean; expiresInDays?: number; rotatedFrom?: string | null },
): { id: string; plaintext: string; expiresAt: string } {
  const name = input.name.trim();
  if (!name) throw errors.validation('Token name is required');
  if (name.length > 100) throw errors.validation('Token name is too long');
  const expiresAt = expiryFor(ctx, input.expiresInDays);
  const plaintext = `acp_${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`;
  const id = newId('tok');
  const readOnly = input.readOnly === true;
  ctx.db
    .prepare(
      `INSERT INTO api_tokens
       (id, user_id, name, token_hash, read_only, scopes_json, created_at, expires_at, legacy, rotated_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      id,
      user.id,
      name,
      sha256Hex(plaintext),
      readOnly ? 1 : 0,
      JSON.stringify(readOnly ? ['read'] : ['read', 'write']),
      nowIso(),
      expiresAt,
      input.rotatedFrom ?? null,
    );
  return { id, plaintext, expiresAt };
}

export function createApiToken(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  input: { name: string; readOnly?: boolean; expiresInDays?: number; currentPassword?: string },
): { token: ApiTokenDto; plaintext: string } {
  requireCurrentPassword(ctx, user, input.currentPassword);
  const issued = issueToken(ctx, user, input);
  recordAudit(ctx.db, actor, 'api_token.created', {
    targetType: 'api_token',
    targetId: issued.id,
    metadata: { name: input.name.trim(), readOnly: input.readOnly === true, expiresAt: issued.expiresAt },
  });
  const dto = listApiTokens(ctx, user).find((t) => t.id === issued.id)!;
  return { token: dto, plaintext: issued.plaintext };
}

export function rotateApiToken(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  tokenId: string,
  input: { currentPassword?: string; expiresInDays?: number; name?: string },
): { token: ApiTokenDto; plaintext: string; rotatedFrom: string } {
  requireCurrentPassword(ctx, user, input.currentPassword);
  const row = ctx.db.prepare('SELECT * FROM api_tokens WHERE id = ? AND user_id = ?').get(tokenId, user.id) as
    | ApiTokenRowFull
    | undefined;
  if (!row) throw errors.notFound('API token');
  if (row.revoked_at) throw errors.conflict('Token is already revoked');
  const now = nowIso();
  const tx = ctx.db.transaction(() => {
    ctx.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(
      now,
      tokenId,
    );
    return issueToken(ctx, user, {
      name: input.name?.trim() || row.name,
      readOnly: row.read_only === 1,
      expiresInDays: input.expiresInDays,
      rotatedFrom: tokenId,
    });
  });
  const issued = tx.immediate();
  recordAudit(ctx.db, actor, 'api_token.rotated', {
    targetType: 'api_token',
    targetId: issued.id,
    metadata: { rotatedFrom: tokenId, name: input.name?.trim() || row.name, expiresAt: issued.expiresAt },
  });
  const dto = listApiTokens(ctx, user).find((t) => t.id === issued.id)!;
  return { token: dto, plaintext: issued.plaintext, rotatedFrom: tokenId };
}

export function revokeApiToken(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  tokenId: string,
): void {
  const row = ctx.db
    .prepare('SELECT * FROM api_tokens WHERE id = ? AND (user_id = ? OR ? = 1)')
    .get(tokenId, user.id, user.isAdmin ? 1 : 0) as ApiTokenRowFull | undefined;
  if (!row) throw errors.notFound('API token');
  if (row.revoked_at) return;
  ctx.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ?').run(nowIso(), tokenId);
  recordAudit(ctx.db, actor, 'api_token.revoked', {
    targetType: 'api_token',
    targetId: tokenId,
    metadata: { name: row.name, userId: row.user_id, legacy: row.legacy === 1, byAdmin: user.isAdmin },
  });
}
