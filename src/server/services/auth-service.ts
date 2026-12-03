import type { AppConfig } from '../config.js';
import type { AppContext } from '../context.js';
import type { UserRow } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { createSession } from '../auth/sessions.js';
import { hashPassword, safeEqual, validatePassword, verifyPassword } from '../lib/crypto.js';
import { errors } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import type { AuditActor } from '../services/audit.js';
import { recordAudit } from '../services/audit.js';

// A dummy hash keeps failed-login timing similar for unknown accounts.
const DUMMY_HASH = hashPassword('this-is-not-a-real-password-42');

export function isSetupRequired(ctx: AppContext): boolean {
  const row = ctx.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  return row.c === 0;
}

function isLoopback(ip: string | null): boolean {
  if (!ip) return false;
  const normalized = ip.replace(/^::ffff:/, '');
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
}

export function assertSetupAllowed(
  ctx: AppContext,
  ip: string | null,
  providedToken: string | undefined,
): void {
  if (!isSetupRequired(ctx)) throw errors.conflict('Setup has already been completed');
  if (ctx.config.isProduction && !ctx.config.setupToken) {
    throw errors.forbidden(
      'SETUP_TOKEN is required in production. Set it in the environment and send it in the x-setup-token header.',
    );
  }
  if (ctx.config.setupToken) {
    if (!providedToken || !safeEqual(providedToken, ctx.config.setupToken)) {
      throw errors.forbidden('A valid setup token is required (x-setup-token header)');
    }
    return;
  }
  if (!isLoopback(ip)) {
    throw errors.forbidden(
      'First-run setup is only allowed from loopback. Set SETUP_TOKEN and send it in the x-setup-token header to bootstrap remotely.',
    );
  }
}

export interface SetupInput {
  name: string;
  email: string;
  password: string;
  teamName: string;
}

export interface AuthResult {
  user: AuthUser;
  token: string;
  csrfToken: string;
  expiresAt: string;
}

export function setup(
  ctx: AppContext,
  ip: string | null,
  userAgent: string | null,
  input: SetupInput,
): AuthResult {
  if (!isSetupRequired(ctx)) throw errors.conflict('Setup has already been completed');
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();
  const teamName = input.teamName.trim();
  if (!name) throw errors.validation('Your name is required');
  if (!teamName) throw errors.validation('Organization or team name is required');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw errors.validation('A valid email address is required');
  const passwordError = validatePassword(input.password, email);
  if (passwordError) throw errors.validation(passwordError);
  const now = nowIso();
  const userId = newId('usr');
  const teamId = newId('team');

  const tx = ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at, updated_at, last_login_at)
         VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`,
      )
      .run(userId, email, name, hashPassword(input.password), now, now, now);
    const slug =
      teamName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'team';
    ctx.db.prepare('INSERT INTO teams (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(teamId, teamName, slug, now);
    ctx.db
      .prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
      .run(teamId, userId, now);
  });
  tx.immediate();

  recordAudit(
    ctx.db,
    { type: 'user', id: userId, label: name, ipHash: null },
    'auth.setup_completed',
    { targetType: 'user', targetId: userId, metadata: { email, teamName } },
  );
  const settingsAt = nowIso();
  ctx.db
    .prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('setup_completed_at', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    )
    .run(JSON.stringify(settingsAt), settingsAt);
  const session = createSession(ctx.db, ctx.config, userId, ip, userAgent);
  return {
    user: { id: userId, email, name, isAdmin: true },
    token: session.token,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt,
  };
}

export function login(
  ctx: AppContext,
  ip: string | null,
  userAgent: string | null,
  emailInput: string,
  password: string,
): AuthResult {
  const email = emailInput.trim().toLowerCase();
  const row = ctx.db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email) as UserRow | undefined;
  const now = nowIso();
  const failActor: AuditActor = {
    type: 'user',
    id: row?.id ?? null,
    label: row?.name ?? email.slice(0, 100),
    ipHash: null,
  };

  if (!row) {
    verifyPassword(password, DUMMY_HASH);
    recordAudit(ctx.db, failActor, 'auth.login_failed', {
      targetType: 'user',
      targetId: null,
      metadata: { reason: 'unknown_account' },
    });
    throw errors.unauthorized('Invalid email or password');
  }
  if (row.is_active !== 1) {
    recordAudit(ctx.db, failActor, 'auth.login_failed', {
      targetType: 'user',
      targetId: row.id,
      metadata: { reason: 'inactive' },
    });
    throw errors.unauthorized('Invalid email or password');
  }
  if (row.locked_until && row.locked_until > now) {
    recordAudit(ctx.db, failActor, 'auth.login_blocked', {
      targetType: 'user',
      targetId: row.id,
      metadata: { lockedUntil: row.locked_until },
    });
    throw errors.unauthorized('Invalid email or password');
  }
  if (!verifyPassword(password, row.password_hash)) {
    const failed = Math.min(row.failed_login_count + 1, 1000);
    const delaySeconds =
      failed >= 3 ? Math.min(ctx.config.login.maxDelaySeconds, 2 ** Math.min(failed - 3, 6)) : 0;
    const lock = delaySeconds > 0 ? new Date(Date.now() + delaySeconds * 1000).toISOString() : null;
    ctx.db
      .prepare('UPDATE users SET failed_login_count = ?, locked_until = ?, updated_at = ? WHERE id = ?')
      .run(failed, lock, now, row.id);
    recordAudit(ctx.db, failActor, 'auth.login_failed', {
      targetType: 'user',
      targetId: row.id,
      metadata: { reason: 'bad_password', failedAttempts: failed, delaySeconds },
    });
    throw errors.unauthorized('Invalid email or password');
  }

  ctx.db
    .prepare(
      'UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?',
    )
    .run(now, now, row.id);
  const session = createSession(ctx.db, ctx.config, row.id, ip, userAgent);
  recordAudit(
    ctx.db,
    { type: 'user', id: row.id, label: row.name, ipHash: null },
    'auth.login',
    { targetType: 'user', targetId: row.id, metadata: { sessionId: session.sessionId } },
  );
  return {
    user: { id: row.id, email: row.email, name: row.name, isAdmin: row.is_admin === 1 },
    token: session.token,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt,
  };
}

export function assertAuthConfig(config: AppConfig): void {
  // Configuration validation already guarantees production cookie security;
  // this hook exists for future policy checks without changing call sites.
  if (config.isProduction && !config.cookieSecure) {
    throw new Error('Insecure cookie configuration in production');
  }
}
