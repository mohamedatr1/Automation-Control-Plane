import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import pino from 'pino';
import { loadConfig, type AppConfig } from '../../src/server/config.js';
import { openDatabase, runMigrations, closeDatabase, type DB } from '../../src/server/db/index.js';
import type { AppContext } from '../../src/server/context.js';
import type { AuthUser } from '../../src/server/auth/access.js';
import { hashPassword } from '../../src/server/lib/crypto.js';
import { newId } from '../../src/server/lib/ids.js';
import { nowIso } from '../../src/server/lib/time.js';
import { encryptSecret } from '../../src/server/lib/crypto.js';
import { ensureActionPolicies } from '../../src/server/services/actions.js';
import { ensureDefaultAlertRules } from '../../src/server/services/alerts.js';
import { configureAuditFromConfig } from '../../src/server/services/audit.js';
import type { ConnectionRow, EnvironmentRow, TeamRow, UserRow } from '../../src/server/db/rows.js';

export interface TestHarness {
  ctx: AppContext;
  dir: string;
  dbPath: string;
  admin: UserRow;
  adminAuth: AuthUser;
  team: TeamRow;
  environment: EnvironmentRow;
  connection: ConnectionRow;
  cleanup: () => void;
}

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-test-'));
  const key = randomBytes(32).toString('base64');
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_PATH: path.join(dir, 'acp-test.db'),
    BACKUP_DIR: path.join(dir, 'backups'),
    ARCHIVE_DIR: path.join(dir, 'archives'),
    APP_ENCRYPTION_KEY: key,
    APP_ENCRYPTION_KEY_ID: 'test',
    COOKIE_SECURE: 'false',
    ALLOW_INSECURE_HTTP: 'true',
    ALLOW_PRIVATE_NETWORK: 'true',
    APP_ORIGIN: 'http://127.0.0.1:3999',
    MIGRATE_ON_START: 'false',
    WORKER_ENABLED: 'false',
    STATIC_DIR: path.join(dir, 'no-static'),
    SYNC_PAGE_LIMIT: '10',
    SYNC_ERROR_DETAIL_LIMIT: '5',
    SYNC_INTERVAL_SECONDS: '30',
    ...overrides,
  } as NodeJS.ProcessEnv);
  return config;
}

export function createTestDb(config: AppConfig): { db: DB; dbPath: string } {
  const db = openDatabase(config.dbPath);
  runMigrations(db, config.migrationsDir);
  return { db, dbPath: config.dbPath };
}

export function createHarness(overrides: Record<string, string> = {}): TestHarness {
  const config = testConfig(overrides);
  const db = openDatabase(config.dbPath);
  runMigrations(db, config.migrationsDir);
  const log = pino({ level: 'silent' });
  const ctx: AppContext = { db, config, log };
  configureAuditFromConfig(db, config);
  const now = nowIso();

  const userId = newId('usr');
  const email = `admin-${userId.slice(-6)}@example.com`;
  db.prepare(
    `INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at, updated_at)
     VALUES (?, ?, 'Test Admin', ?, 1, 1, ?, ?)`,
  ).run(userId, email, hashPassword('Correct-Horse-Battery-9'), now, now);

  const teamId = newId('team');
  db.prepare('INSERT INTO teams (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(
    teamId,
    'Test Team',
    `test-team-${teamId.slice(-6)}`,
    now,
  );
  db.prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(
    teamId,
    userId,
    now,
  );

  const envId = newId('env');
  db.prepare(
    `INSERT INTO environments (id, team_id, name, slug, description, criticality, is_sample, created_at, updated_at)
     VALUES (?, ?, 'Test Environment', ?, 'Synthetic test environment', 'high', 0, ?, ?)`,
  ).run(envId, teamId, `test-env-${envId.slice(-6)}`, now, now);
  ensureActionPolicies(db, envId, userId);
  ensureDefaultAlertRules(ctx, envId, userId);

  const connId = newId('conn');
  db.prepare(
    `INSERT INTO connections
     (id, environment_id, provider, name, base_url, secret_ciphertext, secret_key_id, allow_insecure_tls,
      status, is_enabled, capabilities_json, provider_meta_json, sync_state_json, created_by, created_at, updated_at)
     VALUES (?, ?, 'n8n', 'Test n8n', 'http://127.0.0.1:1/api/v1', ?, 'test', 0, 'healthy', 1, '{}', '{}', '{}', ?, ?, ?)`,
  ).run(connId, envId, encryptSecret('test-api-key-12345', config), userId, now, now);

  const admin = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow;
  const cleanup = () => {
    try {
      closeDatabase(db);
    } finally {
      fs.rmSync(config.dbPath, { force: true });
      fs.rmSync(`${config.dbPath}-wal`, { force: true });
      fs.rmSync(`${config.dbPath}-shm`, { force: true });
      fs.rmSync(path.dirname(config.dbPath), { recursive: true, force: true });
    }
  };
  return {
    ctx,
    dir: path.dirname(config.dbPath),
    dbPath: config.dbPath,
    admin,
    adminAuth: { id: admin.id, email: admin.email, name: admin.name, isAdmin: true },
    team: db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId) as TeamRow,
    environment: db.prepare('SELECT * FROM environments WHERE id = ?').get(envId) as EnvironmentRow,
    connection: db.prepare('SELECT * FROM connections WHERE id = ?').get(connId) as ConnectionRow,
    cleanup,
  };
}

export function addUser(
  ctx: AppContext,
  role: 'viewer' | 'operator' | 'approver' | 'manager',
  isAdmin = false,
): { user: UserRow; auth: AuthUser } {
  const id = newId('usr');
  const email = `${role}-${id.slice(-6)}@example.com`;
  const now = nowIso();
  ctx.db
    .prepare(
      `INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(id, email, `Test ${role}`, hashPassword('Correct-Horse-Battery-9'), isAdmin ? 1 : 0, now, now);
  const env = ctx.db.prepare('SELECT team_id FROM environments LIMIT 1').get() as { team_id: string };
  ctx.db.prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)").run(
    env.team_id,
    id,
    now,
  );
  const envRow = ctx.db.prepare('SELECT id FROM environments LIMIT 1').get() as { id: string };
  ctx.db
    .prepare('INSERT INTO environment_access (environment_id, user_id, role, created_at) VALUES (?, ?, ?, ?)')
    .run(envRow.id, id, role, now);
  const user = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow;
  return { user, auth: { id, email, name: user.name, isAdmin } };
}

export function updateConnectionBaseUrl(ctx: AppContext, connectionId: string, baseUrl: string): void {
  ctx.db.prepare('UPDATE connections SET base_url = ? WHERE id = ?').run(baseUrl, connectionId);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
