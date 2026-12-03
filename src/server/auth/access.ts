import type { DB } from '../db/index.js';
import type { EnvRole } from '../../shared/types.js';
import { errors } from '../lib/errors.js';

export type EnvAccessRole = EnvRole | 'admin';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export const ROLE_RANK: Record<EnvRole, number> = {
  viewer: 1,
  operator: 2,
  approver: 3,
  manager: 4,
};

export function roleRank(role: EnvAccessRole): number {
  return role === 'admin' ? 100 : ROLE_RANK[role];
}

export function hasEnvRole(role: EnvAccessRole | null, minimum: EnvRole): boolean {
  if (!role) return false;
  return roleRank(role) >= roleRank(minimum);
}

interface AccessRow {
  team_id: string;
  access_role: EnvRole | null;
  team_role: 'owner' | 'member' | null;
  is_archived: number;
}

/** Team owners manage their team's environments; explicit grants override. */
export function effectiveEnvRole(db: DB, user: AuthUser, environmentId: string): EnvAccessRole | null {
  const row = db
    .prepare(
      `SELECT e.team_id, e.archived_at IS NOT NULL AS is_archived,
              ea.role AS access_role, tm.role AS team_role
       FROM environments e
       LEFT JOIN environment_access ea ON ea.environment_id = e.id AND ea.user_id = ?
       LEFT JOIN team_members tm ON tm.team_id = e.team_id AND tm.user_id = ?
       WHERE e.id = ?`,
    )
    .get(user.id, user.id, environmentId) as AccessRow | undefined;
  // Archived environments are retired. Treat direct-ID access as not found
  // unless the environment is explicitly unarchived; archive is an operational
  // boundary, not just a list filter.
  if (!row || row.is_archived === 1) return null;
  if (user.isAdmin) return 'admin';
  if (row.access_role) return row.access_role;
  if (row.team_role === 'owner') return 'manager';
  if (row.team_role === 'member') return 'viewer';
  return null;
}

export function assertEnvRole(
  db: DB,
  user: AuthUser,
  environmentId: string,
  minimum: EnvRole,
): EnvAccessRole {
  const role = effectiveEnvRole(db, user, environmentId);
  if (!role) throw errors.notFound('Environment');
  if (!hasEnvRole(role, minimum)) {
    throw errors.forbidden(`Requires the "${minimum}" role on this environment`);
  }
  return role;
}

export interface AccessibleEnvironment {
  id: string;
  teamId: string;
  teamName: string;
  name: string;
  slug: string;
  criticality: 'low' | 'medium' | 'high' | 'critical';
  isSample: boolean;
  role: EnvAccessRole;
}

export function listAccessibleEnvironments(db: DB, user: AuthUser): AccessibleEnvironment[] {
  const rows = db
    .prepare(
      `SELECT e.id, e.team_id, t.name AS team_name, e.name, e.slug, e.criticality, e.is_sample,
              ea.role AS access_role, tm.role AS team_role
       FROM environments e
       JOIN teams t ON t.id = e.team_id
       LEFT JOIN environment_access ea ON ea.environment_id = e.id AND ea.user_id = @uid
       LEFT JOIN team_members tm ON tm.team_id = e.team_id AND tm.user_id = @uid
       WHERE e.archived_at IS NULL
       ORDER BY e.name`,
    )
    .all({ uid: user.id }) as Array<{
    id: string;
    team_id: string;
    team_name: string;
    name: string;
    slug: string;
    criticality: AccessibleEnvironment['criticality'];
    is_sample: number;
    access_role: EnvRole | null;
    team_role: 'owner' | 'member' | null;
  }>;

  const result: AccessibleEnvironment[] = [];
  for (const r of rows) {
    let role: EnvAccessRole | null = null;
    if (user.isAdmin) role = 'admin';
    else if (r.access_role) role = r.access_role;
    else if (r.team_role === 'owner') role = 'manager';
    else if (r.team_role === 'member') role = 'viewer';
    if (!role) continue;
    result.push({
      id: r.id,
      teamId: r.team_id,
      teamName: r.team_name,
      name: r.name,
      slug: r.slug,
      criticality: r.criticality,
      isSample: r.is_sample === 1,
      role,
    });
  }
  return result;
}

export function accessibleEnvironmentIds(db: DB, user: AuthUser): string[] {
  return listAccessibleEnvironments(db, user).map((e) => e.id);
}
