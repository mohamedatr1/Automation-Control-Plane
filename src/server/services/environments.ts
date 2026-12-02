import type { EnvironmentDto, EnvRole, Severity } from '../../shared/types.js';
import type { AppContext } from '../context.js';
import type { TeamRow, UserRow } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { assertEnvRole, listAccessibleEnvironments } from '../auth/access.js';
import { errors } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import type { AuditActor } from './audit.js';
import { recordAudit } from './audit.js';
import { ensureActionPolicies } from './actions.js';
import { ensureDefaultAlertRules } from './alerts.js';
import { environmentHealth } from './health.js';

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'environment'
  );
}

function uniqueSlug(ctx: AppContext, base: string): string {
  let slug = base;
  let i = 1;
  while (ctx.db.prepare('SELECT 1 FROM environments WHERE slug = ?').get(slug)) {
    slug = `${base}-${i}`;
    i += 1;
  }
  return slug;
}

export function environmentDto(ctx: AppContext, envId: string, user: AuthUser): EnvironmentDto {
  const accessible = listAccessibleEnvironments(ctx.db, user).find((e) => e.id === envId);
  if (!accessible) throw errors.notFound('Environment');
  const row = ctx.db.prepare('SELECT * FROM environments WHERE id = ?').get(envId) as
    | {
        created_at: string;
        description: string | null;
      }
    | undefined;
  if (!row) throw errors.notFound('Environment');
  const counts = ctx.db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM connections WHERE environment_id = ?) AS connections,
        (SELECT COUNT(*) FROM workflows WHERE environment_id = ? AND is_present = 1) AS workflows,
        (SELECT COUNT(*) FROM incidents WHERE environment_id = ? AND status IN ('open','acknowledged','investigating')) AS incidents`,
    )
    .get(envId, envId, envId) as { connections: number; workflows: number; incidents: number };
  const health = environmentHealth(ctx.db, envId, { stuckMinutes: ctx.config.alerts.stuckMinutes });
  return {
    id: envId,
    teamId: accessible.teamId,
    teamName: accessible.teamName,
    name: accessible.name,
    slug: accessible.slug,
    description: row.description,
    criticality: accessible.criticality,
    isSample: accessible.isSample,
    role: accessible.role,
    createdAt: row.created_at,
    connectionCount: counts.connections,
    workflowCount: counts.workflows,
    openIncidents: counts.incidents,
    health,
  };
}

export function listEnvironments(ctx: AppContext, user: AuthUser): EnvironmentDto[] {
  return listAccessibleEnvironments(ctx.db, user)
    .map((e) => environmentDto(ctx, e.id, user))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function assertTeamOwner(ctx: AppContext, user: AuthUser, teamId: string): void {
  if (user.isAdmin) return;
  const membership = ctx.db
    .prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?')
    .get(teamId, user.id) as { role: 'owner' | 'member' } | undefined;
  if (membership?.role !== 'owner') {
    throw errors.forbidden('Only team owners or administrators can manage team environments');
  }
}

export interface CreateEnvironmentInput {
  teamId: string;
  name: string;
  description?: string;
  criticality?: Severity;
}

export function createEnvironment(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  input: CreateEnvironmentInput,
): EnvironmentDto {
  assertTeamOwner(ctx, user, input.teamId);
  const name = input.name.trim();
  if (!name) throw errors.validation('Environment name is required');
  if (name.length > 100) throw errors.validation('Environment name is too long');
  const id = newId('env');
  const now = nowIso();
  const slug = uniqueSlug(ctx, slugify(name));
  const tx = ctx.db.transaction(() => {
    ctx.db
      .prepare(
        `INSERT INTO environments (id, team_id, name, slug, description, criticality, is_sample, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        input.teamId,
        name,
        slug,
        input.description ? input.description.slice(0, 2000) : null,
        input.criticality ?? 'medium',
        now,
        now,
      );
    ensureActionPolicies(ctx.db, id, user.id);
    ensureDefaultAlertRules(ctx, id, user.id);
  });
  tx.immediate();
  recordAudit(ctx.db, actor, 'environment.created', {
    targetType: 'environment',
    targetId: id,
    environmentId: id,
    metadata: { name, teamId: input.teamId, slug, criticality: input.criticality ?? 'medium' },
  });
  return environmentDto(ctx, id, user);
}

export function updateEnvironment(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  input: { name?: string; description?: string | null; criticality?: Severity },
): EnvironmentDto {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  const row = ctx.db.prepare('SELECT * FROM environments WHERE id = ?').get(environmentId) as
    | { name: string; description: string | null; criticality: Severity }
    | undefined;
  if (!row) throw errors.notFound('Environment');
  const name = input.name?.trim() || row.name;
  if (name.length > 100) throw errors.validation('Environment name is too long');
  ctx.db
    .prepare('UPDATE environments SET name = ?, description = ?, criticality = ?, updated_at = ? WHERE id = ?')
    .run(
      name,
      input.description === undefined ? row.description : input.description,
      input.criticality ?? row.criticality,
      nowIso(),
      environmentId,
    );
  recordAudit(ctx.db, actor, 'environment.updated', {
    targetType: 'environment',
    targetId: environmentId,
    environmentId,
    metadata: { nameChanged: name !== row.name, criticality: input.criticality },
  });
  return environmentDto(ctx, environmentId, user);
}

export function archiveEnvironment(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  confirmName: string,
): void {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  const row = ctx.db.prepare('SELECT name FROM environments WHERE id = ?').get(environmentId) as
    | { name: string }
    | undefined;
  if (!row) throw errors.notFound('Environment');
  if (confirmName !== row.name) throw errors.validation('Type the environment name exactly to confirm archiving');
  const openIncidents = (
    ctx.db
      .prepare(
        "SELECT COUNT(*) AS c FROM incidents WHERE environment_id = ? AND status IN ('open','acknowledged','investigating')",
      )
      .get(environmentId) as { c: number }
  ).c;
  if (openIncidents > 0) throw errors.conflict('Resolve or close open incidents before archiving the environment');
  ctx.db
    .prepare('UPDATE environments SET archived_at = ?, updated_at = ? WHERE id = ?')
    .run(nowIso(), nowIso(), environmentId);
  recordAudit(ctx.db, actor, 'environment.archived', {
    targetType: 'environment',
    targetId: environmentId,
    environmentId,
    metadata: { name: row.name },
  });
}

export interface AccessGrantDto {
  userId: string;
  name: string;
  email: string;
  role: EnvRole | 'manager (team owner)' | 'viewer (team member)';
  source: 'grant' | 'team_owner' | 'team_member' | 'admin';
}

export function listEnvironmentAccess(
  ctx: AppContext,
  user: AuthUser,
  environmentId: string,
): AccessGrantDto[] {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  const rows = ctx.db
    .prepare(
      `SELECT u.id, u.email, u.name, u.is_admin, ea.role AS grant_role, tm.role AS team_role, e.team_id
       FROM environments e
       JOIN team_members tm ON tm.team_id = e.team_id
       JOIN users u ON u.id = tm.user_id
       LEFT JOIN environment_access ea ON ea.environment_id = e.id AND ea.user_id = u.id
       WHERE e.id = ?
       UNION
       SELECT u.id, u.email, u.name, u.is_admin, ea.role AS grant_role, NULL AS team_role, ea.environment_id AS team_id
       FROM environment_access ea JOIN users u ON u.id = ea.user_id
       WHERE ea.environment_id = ?`,
    )
    .all(environmentId, environmentId) as Array<{
    id: string;
    email: string;
    name: string;
    is_admin: number;
    grant_role: EnvRole | null;
    team_role: 'owner' | 'member' | null;
  }>;
  const seen = new Set<string>();
  const out: AccessGrantDto[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    let role: AccessGrantDto['role'];
    let source: AccessGrantDto['source'];
    if (r.is_admin === 1) {
      role = 'manager (team owner)';
      source = 'admin';
    } else if (r.grant_role) {
      role = r.grant_role;
      source = 'grant';
    } else if (r.team_role === 'owner') {
      role = 'manager (team owner)';
      source = 'team_owner';
    } else {
      role = 'viewer (team member)';
      source = 'team_member';
    }
    out.push({ userId: r.id, name: r.name, email: r.email, role, source });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function grantEnvironmentAccess(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  userId: string,
  role: EnvRole,
): void {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  if (!['viewer', 'operator', 'approver', 'manager'].includes(role)) {
    throw errors.validation('Invalid role');
  }
  const target = ctx.db.prepare('SELECT id, is_active FROM users WHERE id = ?').get(userId) as
    | { id: string; is_active: number }
    | undefined;
  if (!target || target.is_active !== 1) throw errors.validation('User must be active');
  ctx.db
    .prepare(
      `INSERT INTO environment_access (environment_id, user_id, role, granted_by, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(environment_id, user_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by`,
    )
    .run(environmentId, userId, role, user.id, nowIso());
  recordAudit(ctx.db, actor, 'environment.access_granted', {
    targetType: 'environment_access',
    targetId: `${environmentId}:${userId}`,
    environmentId,
    metadata: { userId, role },
  });
}

export function revokeEnvironmentAccess(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  environmentId: string,
  userId: string,
): void {
  assertEnvRole(ctx.db, user, environmentId, 'manager');
  ctx.db
    .prepare('DELETE FROM environment_access WHERE environment_id = ? AND user_id = ?')
    .run(environmentId, userId);
  recordAudit(ctx.db, actor, 'environment.access_revoked', {
    targetType: 'environment_access',
    targetId: `${environmentId}:${userId}`,
    environmentId,
    metadata: { userId },
  });
}

// --- Teams -------------------------------------------------------------------

export interface TeamDto {
  id: string;
  name: string;
  slug: string;
  memberCount: number;
  environmentCount: number;
  role: 'owner' | 'member' | 'admin';
}

export function listTeams(ctx: AppContext, user: AuthUser): TeamDto[] {
  const rows = ctx.db
    .prepare(
      `SELECT t.id, t.name, t.slug,
         (SELECT COUNT(*) FROM team_members tm2 WHERE tm2.team_id = t.id) AS member_count,
         (SELECT COUNT(*) FROM environments e WHERE e.team_id = t.id AND e.archived_at IS NULL) AS environment_count,
         tm.role
       FROM teams t
       LEFT JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = ?
       ${user.isAdmin ? '' : 'WHERE tm.user_id IS NOT NULL'}
       ORDER BY t.name`,
    )
    .all(user.id) as Array<{
    id: string;
    name: string;
    slug: string;
    member_count: number;
    environment_count: number;
    role: 'owner' | 'member' | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    memberCount: r.member_count,
    environmentCount: r.environment_count,
    role: user.isAdmin ? 'admin' : (r.role ?? 'member'),
  }));
}

export function createTeam(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  input: { name: string },
): TeamDto {
  if (!user.isAdmin) throw errors.forbidden('Only administrators can create teams');
  const name = input.name.trim();
  if (!name) throw errors.validation('Team name is required');
  let slug = slugify(name);
  let i = 1;
  while (ctx.db.prepare('SELECT 1 FROM teams WHERE slug = ?').get(slug)) {
    slug = `${slugify(name)}-${i}`;
    i += 1;
  }
  const id = newId('team');
  const now = nowIso();
  const tx = ctx.db.transaction(() => {
    ctx.db.prepare('INSERT INTO teams (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(id, name, slug, now);
    ctx.db
      .prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
      .run(id, user.id, now);
  });
  tx.immediate();
  recordAudit(ctx.db, actor, 'team.created', {
    targetType: 'team',
    targetId: id,
    metadata: { name, slug },
  });
  return { id, name, slug, memberCount: 1, environmentCount: 0, role: 'admin' };
}

export function addTeamMember(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  teamId: string,
  input: { userId: string; role: 'owner' | 'member' },
): void {
  assertTeamOwner(ctx, user, teamId);
  const target = ctx.db.prepare('SELECT id, is_active FROM users WHERE id = ?').get(input.userId) as
    | { id: string; is_active: number }
    | undefined;
  if (!target || target.is_active !== 1) throw errors.validation('User must be active');
  if (!['owner', 'member'].includes(input.role)) throw errors.validation('Invalid team role');
  ctx.db
    .prepare(
      `INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(team_id, user_id) DO UPDATE SET role = excluded.role`,
    )
    .run(teamId, input.userId, input.role, nowIso());
  recordAudit(ctx.db, actor, 'team.member_added', {
    targetType: 'team',
    targetId: teamId,
    metadata: { userId: input.userId, role: input.role },
  });
}

export function removeTeamMember(
  ctx: AppContext,
  actor: AuditActor,
  user: AuthUser,
  teamId: string,
  userId: string,
): void {
  assertTeamOwner(ctx, user, teamId);
  const target = ctx.db
    .prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?')
    .get(teamId, userId) as { role: 'owner' | 'member' } | undefined;
  if (!target) throw errors.notFound('Team member');
  if (target.role === 'owner') {
    const owners = (
      ctx.db.prepare("SELECT COUNT(*) AS c FROM team_members WHERE team_id = ? AND role = 'owner'").get(teamId) as {
        c: number;
      }
    ).c;
    if (owners <= 1) throw errors.conflict('A team must retain at least one owner');
  }
  ctx.db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(teamId, userId);
  recordAudit(ctx.db, actor, 'team.member_removed', {
    targetType: 'team',
    targetId: teamId,
    metadata: { userId },
  });
}

export function listTeamMembers(ctx: AppContext, user: AuthUser, teamId: string): Array<{
  userId: string;
  name: string;
  email: string;
  role: 'owner' | 'member';
}> {
  const isAdmin = user.isAdmin;
  const membership = ctx.db
    .prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?')
    .get(teamId, user.id) as { role: 'owner' | 'member' } | undefined;
  if (!isAdmin && !membership) throw errors.notFound('Team');
  return ctx.db
    .prepare(
      `SELECT u.id, u.name, u.email, tm.role FROM team_members tm JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = ? ORDER BY u.name`,
    )
    .all(teamId)
    .map((r) => {
      const row = r as { id: string; name: string; email: string; role: 'owner' | 'member' };
      return { userId: row.id, name: row.name, email: row.email, role: row.role };
    });
}

/** Users who can be assigned work in an environment (team members, grants, admins). */
export function listAssignableUsers(ctx: AppContext, user: AuthUser, environmentId: string): Array<{
  id: string;
  name: string;
  email: string;
}> {
  assertEnvRole(ctx.db, user, environmentId, 'viewer');
  return ctx.db
    .prepare(
      `SELECT DISTINCT u.id, u.name, u.email
       FROM users u
       WHERE u.is_active = 1 AND (
         u.is_admin = 1
         OR EXISTS (SELECT 1 FROM team_members tm JOIN environments e ON e.team_id = tm.team_id
                    WHERE tm.user_id = u.id AND e.id = ?)
         OR EXISTS (SELECT 1 FROM environment_access ea WHERE ea.user_id = u.id AND ea.environment_id = ?)
       ) ORDER BY u.name`,
    )
    .all(environmentId, environmentId) as Array<{ id: string; name: string; email: string }>;
}

export function getTeam(ctx: AppContext, teamId: string): TeamRow {
  const row = ctx.db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId) as TeamRow | undefined;
  if (!row) throw errors.notFound('Team');
  return row;
}

export function getUserByEmail(ctx: AppContext, email: string): UserRow | undefined {
  return ctx.db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email) as UserRow | undefined;
}
