/**
 * Boots an isolated, deterministically seeded instance for Playwright E2E.
 * It never writes to the development database and never contacts a provider.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const root = process.cwd();
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, 'e2e.db');
for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(file, { force: true });

process.env.NODE_ENV = 'development';
process.env.DATABASE_PATH = dbPath;
process.env.BACKUP_DIR = path.join(root, 'backups', 'e2e');
process.env.ARCHIVE_DIR = path.join(root, 'archives', 'e2e');
process.env.APP_ORIGIN = 'http://127.0.0.1:4200';
process.env.PORT = '4200';
process.env.HOST = '127.0.0.1';
process.env.COOKIE_SECURE = 'false';
process.env.ALLOW_INSECURE_HTTP = 'true';
process.env.ALLOW_PRIVATE_NETWORK = 'true';
process.env.MIGRATE_ON_START = 'false';
process.env.DEMO_MODE = 'true';
process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.APP_ENCRYPTION_KEY_ID = 'e2e';
process.env.WORKER_ENABLED = 'true';
process.env.LOGIN_IP_LIMIT = '1000';
process.env.LOGIN_EMAIL_LIMIT = '1000';

async function main(): Promise<void> {
  const { loadConfig } = await import('../config.js');
  const { openDatabase, runMigrations, closeDatabase } = await import('../db/index.js');
  const { configureAuditFromConfig } = await import('../services/audit.js');
  const { createLogger } = await import('../lib/logger.js');
  const { buildServer } = await import('../api/server.js');
  const { Worker } = await import('../worker.js');
  const { setup } = await import('../services/auth-service.js');
  const { encryptSecret, hashPassword } = await import('../lib/crypto.js');
  const { providerCapabilities } = await import('../providers/index.js');
  const { ensureActionPolicies, createAction } = await import('../services/actions.js');
  const { ensureDefaultAlertRules, evaluateAlerts } = await import('../services/alerts.js');
  const { createEnvironment } = await import('../services/environments.js');
  const { createIncident, addIncidentNote } = await import('../services/incidents.js');
  const { ingestExecutionPage, ingestWorkflowPage } = await import('../services/ingest.js');
  const { updateWorkflowMetadata } = await import('../services/workflows.js');
  const { newId } = await import('../lib/ids.js');
  const { nowIso } = await import('../lib/time.js');

  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  runMigrations(db, config.migrationsDir);
  configureAuditFromConfig(db, config);
  const log = createLogger(config);
  const ctx = { db, config, log };

  setup(ctx, null, 'e2e', {
    name: 'E2E Admin',
    email: 'e2e-admin@example.com',
    password: 'E2E-Control-2026!',
    teamName: 'E2E Operations',
  });
  const admin = db.prepare("SELECT * FROM users WHERE email = 'e2e-admin@example.com'").get() as {
    id: string;
    name: string;
    email: string;
  };
  const adminAuth = { id: admin.id, name: admin.name, email: admin.email, isAdmin: true };
  const team = db.prepare('SELECT id FROM teams LIMIT 1').get() as { id: string };
  const environment = createEnvironment(
    ctx,
    { type: 'user', id: admin.id, label: admin.name, ipHash: null },
    adminAuth,
    { teamId: team.id, name: 'E2E Sample Environment', criticality: 'high', description: 'Synthetic end-to-end test data.' },
  );
  db.prepare('UPDATE environments SET is_sample = 1 WHERE id = ?').run(environment.id);
  ensureActionPolicies(db, environment.id, admin.id);
  ensureDefaultAlertRules(ctx, environment.id, admin.id);

  // A second user with approver rights, used to prove separation of duties.
  const approverId = newId('usr');
  db.prepare(
    `INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at, updated_at)
     VALUES (?, 'e2e-approver@example.com', 'E2E Approver', ?, 0, 1, ?, ?)`,
  ).run(approverId, hashPassword('E2E-Control-2026!'), nowIso(), nowIso());
  db.prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)").run(
    team.id,
    approverId,
    nowIso(),
  );
  db.prepare(
    'INSERT INTO environment_access (environment_id, user_id, role, granted_by, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(environment.id, approverId, 'approver', admin.id, nowIso());

  const connectionId = newId('conn');
  const now = nowIso();
  db.prepare(
    `INSERT INTO connections
     (id, environment_id, provider, name, base_url, secret_ciphertext, secret_key_id, allow_insecure_tls,
      status, status_detail, last_sync_at, last_sync_status, capabilities_json, provider_meta_json, sync_state_json,
      is_enabled, created_by, created_at, updated_at)
     VALUES (?, ?, 'n8n', 'E2E n8n (disabled)', 'http://127.0.0.1:1/api/v1', ?, ?, 0, 'degraded',
      'Synthetic end-to-end data; no provider calls.', ?, 'success', ?, '{}', '{}', 1, ?, ?, ?)`,
  ).run(
    connectionId,
    environment.id,
    encryptSecret('e2e-placeholder-key', config),
    config.activeKeyId,
    now,
    JSON.stringify(providerCapabilities('n8n')),
    admin.id,
    now,
    now,
  );
  const connection = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId) as Parameters<
    typeof ingestWorkflowPage
  >[1];

  const workflows = [
    {
      id: 'e2e-wf-orders',
      name: 'Order Sync → ERP',
      active: true,
      archived: false,
      createdAt: now,
      updatedAt: now,
      versionId: 'v2',
      nodes: [
        { id: '1', name: 'Shopify webhook', type: 'n8n-nodes-base.webhook', disabled: false },
        { id: '2', name: 'Create ERP order', type: 'n8n-nodes-base.httpRequest', disabled: false },
      ],
      connections: {},
      tags: ['orders'],
    },
    {
      id: 'e2e-wf-invoices',
      name: 'Invoice Export',
      active: true,
      archived: false,
      createdAt: now,
      updatedAt: now,
      versionId: 'v1',
      nodes: [
        { id: '1', name: 'Daily trigger', type: 'n8n-nodes-base.scheduleTrigger', disabled: false },
        { id: '2', name: 'Post invoice', type: 'n8n-nodes-base.httpRequest', disabled: false },
      ],
      connections: {},
      tags: ['finance'],
    },
    {
      id: 'e2e-wf-legacy',
      name: 'Legacy CRM Sync',
      active: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      versionId: 'v1',
      nodes: [{ id: '1', name: 'Trigger', type: 'n8n-nodes-base.scheduleTrigger', disabled: false }],
      connections: {},
      tags: ['legacy'],
    },
  ];
  const ingested = ingestWorkflowPage(ctx, connection, workflows, now);
  const ordersWf = ingested.ids[0]!;
  const invoicesWf = ingested.ids[1]!;
  updateWorkflowMetadata(
    ctx,
    { type: 'user', id: admin.id, label: admin.name, ipHash: null },
    adminAuth,
    ordersWf,
    {
      importance: 'critical',
      ownerUserId: admin.id,
      tags: ['production', 'revenue-path'],
      description: 'Syncs paid Shopify orders into the ERP. Failure blocks warehouse picking.',
      expectedRunsPerDay: 120,
    },
  );
  ingestWorkflowPage(
    ctx,
    connection,
    [
      {
        ...workflows[0]!,
        versionId: 'v3',
        updatedAt: now,
        nodes: [
          ...workflows[0]!.nodes,
          { id: '3', name: 'Retry ERP on 5xx', type: 'n8n-nodes-base.noOp', disabled: false },
        ],
      },
    ],
    now,
  );

  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const executions = [
    {
      id: 'e2e-ex-1',
      workflowId: 'e2e-wf-orders',
      status: 'error' as const,
      rawStatus: 'error',
      finished: true,
      mode: 'trigger',
      startedAt: minutesAgo(8),
      stoppedAt: minutesAgo(7),
      waitTill: null,
      retryOf: null,
      retrySuccessId: null,
      error: {
        message: '401 Unauthorized: Shopify credential expired',
        nodeName: 'Create ERP order',
        nodeType: 'n8n-nodes-base.httpRequest',
        description: null,
        httpCode: 401,
      },
      data: null,
    },
    {
      id: 'e2e-ex-2',
      workflowId: 'e2e-wf-orders',
      status: 'running' as const,
      rawStatus: 'running',
      finished: false,
      mode: 'trigger',
      startedAt: minutesAgo(95),
      stoppedAt: null,
      waitTill: null,
      retryOf: null,
      retrySuccessId: null,
      error: null,
      data: null,
    },
    {
      id: 'e2e-ex-3',
      workflowId: 'e2e-wf-orders',
      status: 'success' as const,
      rawStatus: 'success',
      finished: true,
      mode: 'trigger',
      startedAt: minutesAgo(30),
      stoppedAt: minutesAgo(29),
      waitTill: null,
      retryOf: null,
      retrySuccessId: null,
      error: null,
      data: null,
    },
    {
      id: 'e2e-ex-5',
      workflowId: 'e2e-wf-orders',
      status: 'error' as const,
      rawStatus: 'error',
      finished: true,
      mode: 'trigger',
      startedAt: minutesAgo(6),
      stoppedAt: minutesAgo(5),
      waitTill: null,
      retryOf: null,
      retrySuccessId: null,
      error: {
        message: '401 Unauthorized: Shopify credential expired',
        nodeName: 'Create ERP order',
        nodeType: 'n8n-nodes-base.httpRequest',
        description: null,
        httpCode: 401,
      },
      data: null,
    },
    {
      id: 'e2e-ex-6',
      workflowId: 'e2e-wf-orders',
      status: 'error' as const,
      rawStatus: 'error',
      finished: true,
      mode: 'trigger',
      startedAt: minutesAgo(4),
      stoppedAt: minutesAgo(3),
      waitTill: null,
      retryOf: null,
      retrySuccessId: null,
      error: {
        message: '401 Unauthorized: Shopify credential expired',
        nodeName: 'Create ERP order',
        nodeType: 'n8n-nodes-base.httpRequest',
        description: null,
        httpCode: 401,
      },
      data: null,
    },
    {
      id: 'e2e-ex-4',
      workflowId: 'e2e-wf-invoices',
      status: 'success' as const,
      rawStatus: 'success',
      finished: true,
      mode: 'trigger',
      startedAt: minutesAgo(20),
      stoppedAt: minutesAgo(19),
      waitTill: null,
      retryOf: null,
      retrySuccessId: null,
      error: null,
      data: null,
    },
  ];
  ingestExecutionPage(ctx, connection, executions, now);
  const failedExecution = db
    .prepare("SELECT id FROM executions WHERE provider_execution_id = 'e2e-ex-1'")
    .get() as { id: string };

  const incident = createIncident(
    ctx,
    { type: 'user', id: admin.id, label: admin.name, ipHash: null },
    adminAuth,
    {
      environmentId: environment.id,
      title: 'Order sync failing after credential rotation',
      summary: 'Orders stopped reaching the ERP after the Shopify credential expired.',
      severity: 'high',
      assigneeUserId: admin.id,
      workflowIds: [ordersWf],
      executionIds: [failedExecution.id],
    },
  );
  addIncidentNote(
    ctx,
    { type: 'user', id: admin.id, label: admin.name, ipHash: null },
    adminAuth,
    incident.id,
    'Confirmed the workflow is receiving webhooks; the credential is the likely cause.',
  );

  createAction(
    ctx,
    { type: 'user', id: admin.id, label: admin.name, ipHash: null },
    adminAuth,
    {
      type: 'replay_execution',
      environmentId: environment.id,
      executionId: failedExecution.id,
      justification: 'Replay the order after rotating the Shopify credential.',
    },
  );
  db.prepare(
    `UPDATE connections SET is_enabled = 0, status = 'disabled',
     status_detail = 'Synthetic end-to-end data; no provider calls.' WHERE id = ?`,
  ).run(connectionId);
  evaluateAlerts(ctx, { environmentId: environment.id });
  void invoicesWf;

  const app = await buildServer(ctx);
  await app.listen({ port: 4200, host: '127.0.0.1' });
  const worker = new Worker(ctx);
  await worker.start();
  log.info({ db: dbPath, environment: environment.id }, 'e2e server ready');

  const shutdown = async () => {
    try {
      await worker.stop();
      await app.close();
      closeDatabase(db);
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
