import type { AppConfig } from '../config.js';
import type { DB } from '../db/index.js';
import { randomToken, sha256Hex } from '../lib/crypto.js';
import { nowIso } from '../lib/time.js';
import { hashIp } from '../lib/crypto.js';

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  csrf_token: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
  ip_hash: string | null;
  user_agent: string | null;
}

export interface SessionUserRow {
  id: string;
  email: string;
  name: string;
  is_admin: number;
  is_active: number;
}

export interface AuthenticatedSession {
  session: SessionRow;
  user: { id: string; email: string; name: string; isAdmin: boolean };
}

export function createSession(
  db: DB,
  config: AppConfig,
  userId: string,
  ip: string | null,
  userAgent: string | null,
): { token: string; csrfToken: string; expiresAt: string; sessionId: string } {
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const sessionId = randomToken(16);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 3600_000).toISOString();
  db.prepare(
    `INSERT INTO sessions (id, user_id, token_hash, csrf_token, created_at, expires_at, last_seen_at, ip_hash, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sessionId,
    userId,
    sha256Hex(token),
    csrfToken,
    now,
    expiresAt,
    now,
    hashIp(ip, config),
    userAgent ? userAgent.slice(0, 300) : null,
  );
  return { token, csrfToken, expiresAt, sessionId };
}

export function getSession(db: DB, token: string): AuthenticatedSession | null {
  const row = db
    .prepare(
      `SELECT s.*, u.id AS u_id, u.email, u.name, u.is_admin, u.is_active
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(sha256Hex(token)) as (SessionRow & SessionUserRow & { u_id: string }) | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) return null;
  if (row.is_active !== 1) return null;
  // Throttled touch: avoid a write on every request.
  if (Date.now() - new Date(row.last_seen_at).getTime() > 60_000) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), row.id);
  }
  return {
    session: row,
    user: {
      id: row.u_id,
      email: row.email,
      name: row.name,
      isAdmin: row.is_admin === 1,
    },
  };
}

export function destroySession(db: DB, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
}

export function destroyUserSessions(db: DB, userId: string, exceptSessionId?: string): number {
  const result = exceptSessionId
    ? db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(userId, exceptSessionId)
    : db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  return result.changes;
}

export function cleanupExpiredSessions(db: DB): number {
  return db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso()).changes;
}
