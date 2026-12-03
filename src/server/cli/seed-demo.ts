import 'dotenv/config';
import { loadConfig } from '../config.js';
import { closeDatabase, openDatabase, runMigrations } from '../db/index.js';
import { createLogger } from '../lib/logger.js';
import type { AppContext } from '../context.js';
import type { ConnectionRow, UserRow, WorkflowRow } from '../db/rows.js';
import type { AuthUser } from '../auth/access.js';
import { newId } from '../lib/ids.js';
import { nowIso } from '../lib/time.js';
import { encryptSecret } from '../lib/crypto.js';
import { providerCapabilities } from '../providers/index.js';
import type { ProviderExecution, ProviderWorkflow } from '../providers/types.js';
import { ingestExecutionPage, ingestWorkflowPage } from '../services/ingest.js';
import { ensureActionPolicies } from '../services/actions.js';
import { ensureDefaultAlertRules, evaluateAlerts } from '../services/alerts.js';
import { updateWorkflowMetadata } from '../services/workflows.js';
import { addIncidentNote, createIncident, updateIncident } from '../services/incidents.js';
import { setSetting } from '../services/settings.js';
import { recordAudit, configureAuditFromConfig } from '../services/audit.js';

const SAMPLE_ENV_NAME = 'Sample n8n Estate';
const SAMPLE_TEAM_NAME = 'Sample Operations';

function makeRng(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function workflow(
  id: string,
  name: string,
  active: boolean,
  nodes: Array<[string, string]>,
  updatedDaysAgo: number,
  tags: string[],
): ProviderWorkflow {
  return {
    id,
    name,
    active,
    archived: false,
    createdAt: new Date(Date.now() - 90 * 86_400_000).toISOString(),
    updatedAt: new Date(Date.now() - updatedDaysAgo * 86_400_000).toISOString(),
    versionId: `v-${id}-1`,
    nodes: nodes.map(([nodeName, type], index) => ({
      id: `${id}-node-${index}`,
      name: nodeName,
      type,
      disabled: false,
    })),
    connections: { [nodes[0]?.[0] ?? 'Start']: [] },
    tags,
  };
}

function execution(
  id: number,
  workflowId: string,
  status: ProviderExecution['status'],
  startedAt: Date,
  options: { durationMs?: number; error?: ProviderExecution['error']; retryOf?: string | null } = {},
): ProviderExecution {
  const duration = options.durationMs ?? 1500;
  const stoppedAt =
    status === 'running' || status === 'waiting' || status === 'new'
      ? null
      : new Date(startedAt.getTime() + duration);
  return {
    id: String(id),
    workflowId,
    status,
    rawStatus: status,
    finished: stoppedAt !== null,
    mode: 'trigger',
    startedAt: startedAt.toISOString(),
    stoppedAt: stoppedAt?.toISOString() ?? null,
    waitTill: null,
    retryOf: options.retryOf ?? null,
    retrySuccessId: null,
    error: options.error ?? null,
    data: null,
  };
}

function errorFor(
  message: string,
  nodeName: string,
  nodeType: string,
  httpCode: number | null,
): ProviderExecution['error'] {
  return { message, nodeName, nodeType, httpCode, description: null };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config);
  const db = openDatabase(config.dbPath);
  const ctx: AppContext = { db, config, log };
  configureAuditFromConfig(db, config);
  try {
    runMigrations(db, config.migrationsDir);
    const existingSample = db.prepare('SELECT id, name FROM environments WHERE is_sample = 1 LIMIT 1').get() as
      | { id: string; name: string }
      | undefined;
    if (existingSample) {
      console.log(
        `Sample data already exists (environment ${existingSample.name}, id ${existingSample.id}). Nothing to do.`,
      );
      return;
    }
    const admin = db
      .prepare('SELECT * FROM users WHERE is_admin = 1 AND is_active = 1 ORDER BY created_at LIMIT 1')
      .get() as UserRow | undefined;
    if (!admin) {
      console.error('Create the first administrator through the setup flow before seeding sample data.');
      process.exitCode = 1;
      return;
    }
    const adminAuth: AuthUser = {
      id: admin.id,
      email: admin.email,
      name: admin.name,
      isAdmin: true,
    };
    const actor = { type: 'user' as const, id: admin.id, label: admin.name, ipHash: null };

    let team = db
      .prepare(
        `SELECT t.* FROM teams t JOIN team_members tm ON tm.team_id = t.id
         WHERE tm.user_id = ? AND t.name = ? ORDER BY t.created_at LIMIT 1`,
      )
      .get(admin.id, SAMPLE_TEAM_NAME) as { id: string; name: string } | undefined;
    if (!team) {
      const teamId = newId('team');
      const slug = `${SAMPLE_TEAM_NAME.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${teamId.slice(-6)}`;
      db.prepare('INSERT INTO teams (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(
        teamId,
        SAMPLE_TEAM_NAME,
        slug,
        nowIso(),
      );
      db.prepare("INSERT INTO team_members (team_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(
        teamId,
        admin.id,
        nowIso(),
      );
      team = { id: teamId, name: SAMPLE_TEAM_NAME };
    }

    const now = nowIso();
    const envId = newId('env');
    const slug = `sample-n8n-estate-${Date.now().toString(36)}`;
    db.prepare(
      `INSERT INTO environments (id, team_id, name, slug, description, criticality, is_sample, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'high', 1, ?, ?)`,
    ).run(
      envId,
      team.id,
      SAMPLE_ENV_NAME,
      slug,
      'Synthetic demonstration environment. It contains no connection to a real n8n instance and every record here is generated sample data.',
      now,
      now,
    );
    ensureActionPolicies(db, envId, admin.id);
    ensureDefaultAlertRules(ctx, envId, admin.id);

    const connectionId = newId('conn');
    db.prepare(
      `INSERT INTO connections
       (id, environment_id, provider, name, base_url, secret_ciphertext, secret_key_id, allow_insecure_tls,
        status, status_detail, last_sync_at, last_sync_status, capabilities_json, provider_meta_json,
        sync_state_json, is_enabled, created_by, created_at, updated_at)
       VALUES (?, ?, 'n8n', ?, 'https://n8n.sample.invalid', ?, ?, 0, 'disabled', ?, ?, 'success', ?, '{}', '{}', 0, ?, ?, ?)`,
    ).run(
      connectionId,
      envId,
      'Sample production n8n (not connected)',
      encryptSecret('sample-placeholder-not-a-real-api-key', config),
      config.activeKeyId,
      'Synthetic sample data. This is not a real connection and will never contact a provider.',
      now,
      JSON.stringify(providerCapabilities('n8n')),
      admin.id,
      now,
      now,
    );

    const processIds = {
      fulfillment: newId('bp'),
      finance: newId('bp'),
      customer: newId('bp'),
    };
    const insertProcess = db.prepare(
      `INSERT INTO business_processes (id, environment_id, name, description, criticality, owner_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertProcess.run(
      processIds.fulfillment,
      envId,
      'Order fulfillment',
      'Order intake, inventory checks and shipment handoff.',
      'critical',
      admin.id,
      now,
    );
    insertProcess.run(
      processIds.finance,
      envId,
      'Finance operations',
      'Invoicing and revenue reporting.',
      'high',
      admin.id,
      now,
    );
    insertProcess.run(
      processIds.customer,
      envId,
      'Customer operations',
      'Onboarding and lifecycle messaging.',
      'medium',
      admin.id,
      now,
    );

    const definitions: Array<{ wf: ProviderWorkflow; processId: string; importance: 'low' | 'normal' | 'high' | 'critical'; tags: string[]; description: string; expected: number }> = [
      {
        wf: workflow(
          'sample-wf-orders',
          'Order Sync → ERP',
          true,
          [
            ['Shopify order webhook', 'n8n-nodes-base.webhook'],
            ['Map order fields', 'n8n-nodes-base.set'],
            ['Create ERP order', 'n8n-nodes-base.httpRequest'],
            ['Notify fulfillment', 'n8n-nodes-base.slack'],
          ],
          0.2,
          ['shopify', 'erp', 'revenue'],
        ),
        processId: processIds.fulfillment,
        importance: 'critical',
        tags: ['production', 'revenue-path'],
        description: 'Syncs paid Shopify orders into the ERP. Failure blocks warehouse picking.',
        expected: 120,
      },
      {
        wf: workflow(
          'sample-wf-invoices',
          'Invoice Export to Accounting',
          true,
          [
            ['Daily trigger', 'n8n-nodes-base.scheduleTrigger'],
            ['Fetch uninvoiced orders', 'n8n-nodes-base.postgres'],
            ['Build invoice payload', 'n8n-nodes-base.code'],
            ['Post to accounting API', 'n8n-nodes-base.httpRequest'],
          ],
          0.5,
          ['finance', 'invoices'],
        ),
        processId: processIds.finance,
        importance: 'high',
        tags: ['finance', 'daily'],
        description: 'Exports billable orders to the accounting system every morning.',
        expected: 1,
      },
      {
        wf: workflow(
          'sample-wf-onboarding',
          'Customer Onboarding Sequence',
          true,
          [
            ['New customer webhook', 'n8n-nodes-base.webhook'],
            ['Create CRM contact', 'n8n-nodes-base.httpRequest'],
            ['Send welcome email', 'n8n-nodes-base.emailSend'],
            ['Create onboarding tasks', 'n8n-nodes-base.httpRequest'],
          ],
          1.2,
          ['crm', 'email'],
        ),
        processId: processIds.customer,
        importance: 'high',
        tags: ['customer-facing'],
        description: 'Creates CRM records and onboarding tasks for new customers.',
        expected: 20,
      },
      {
        wf: workflow(
          'sample-wf-inventory',
          'Nightly Inventory Reconciliation',
          true,
          [
            ['Nightly trigger', 'n8n-nodes-base.scheduleTrigger'],
            ['Read warehouse stock', 'n8n-nodes-base.httpRequest'],
            ['Compare with ERP', 'n8n-nodes-base.code'],
            ['Write adjustments', 'n8n-nodes-base.postgres'],
          ],
          2,
          ['inventory', 'warehouse'],
        ),
        processId: processIds.fulfillment,
        importance: 'critical',
        tags: ['critical', 'nightly'],
        description: 'Reconciles warehouse stock counts with the ERP. Drift causes overselling.',
        expected: 1,
      },
      {
        wf: workflow(
          'sample-wf-report',
          'Weekly Operations Report',
          true,
          [
            ['Weekly trigger', 'n8n-nodes-base.scheduleTrigger'],
            ['Query warehouse metrics', 'n8n-nodes-base.postgres'],
            ['Render report', 'n8n-nodes-base.code'],
            ['Email stakeholders', 'n8n-nodes-base.emailSend'],
          ],
          3,
          ['reporting'],
        ),
        processId: processIds.finance,
        importance: 'normal',
        tags: ['reporting'],
        description: 'Builds the weekly operations PDF and emails stakeholders.',
        expected: 0.15,
      },
      {
        wf: workflow(
          'sample-wf-legacy',
          'Legacy CRM Contact Sync',
          false,
          [
            ['Hourly trigger', 'n8n-nodes-base.scheduleTrigger'],
            ['Read contacts', 'n8n-nodes-base.httpRequest'],
            ['Update CRM', 'n8n-nodes-base.httpRequest'],
          ],
          40,
          ['legacy'],
        ),
        processId: processIds.customer,
        importance: 'low',
        tags: ['legacy', 'decommissioning'],
        description: 'Old CRM sync retained for historical records. Intentionally inactive.',
        expected: 0,
      },
    ];

    ingestWorkflowPage(
      ctx,
      db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId) as ConnectionRow,
      definitions.map((d) => d.wf),
      now,
    );

    const workflowRows = db
      .prepare('SELECT * FROM workflows WHERE connection_id = ? ORDER BY name')
      .all(connectionId) as WorkflowRow[];
    const byProvider = new Map(workflowRows.map((w) => [w.provider_workflow_id, w]));
    for (const def of definitions) {
      const row = byProvider.get(def.wf.id);
      if (!row) continue;
      updateWorkflowMetadata(ctx, actor, adminAuth, row.id, {
        importance: def.importance,
        tags: def.tags,
        description: def.description,
        businessProcessId: def.processId,
        ownerUserId: admin.id,
        expectedRunsPerDay: def.expected,
      });
    }

    // A second observed configuration change for the order workflow.
    const updated = definitions[0]!.wf;
    updated.nodes.push({
      id: 'sample-wf-orders-node-extra',
      name: 'Retry ERP on 5xx',
      type: 'n8n-nodes-base.noOp',
      disabled: false,
    });
    updated.updatedAt = new Date(Date.now() - 3 * 3600_000).toISOString();
    ingestWorkflowPage(
      ctx,
      db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId) as ConnectionRow,
      [updated],
      now,
    );

    // ---- Executions ------------------------------------------------------
    const rng = makeRng(1337);
    const base = Date.now();
    let execId = 700000;
    const statuses: Array<{ workflowId: string; failureRate: number; error: () => ProviderExecution['error']; durationMs: () => number }> = [
      {
        workflowId: 'sample-wf-orders',
        failureRate: 0.12,
        error: () => errorFor('401 Unauthorized: Shopify API credential expired', 'Create ERP order', 'n8n-nodes-base.httpRequest', 401),
        durationMs: () => 1200 + rng() * 3000,
      },
      {
        workflowId: 'sample-wf-invoices',
        failureRate: 0.06,
        error: () => errorFor('Validation failed: invoice address is missing', 'Post to accounting API', 'n8n-nodes-base.httpRequest', 422),
        durationMs: () => 2500 + rng() * 6000,
      },
      {
        workflowId: 'sample-wf-onboarding',
        failureRate: 0.2,
        error: () => errorFor('The service responded with status code 503', 'Create CRM contact', 'n8n-nodes-base.httpRequest', 503),
        durationMs: () => 800 + rng() * 2000,
      },
      {
        workflowId: 'sample-wf-inventory',
        failureRate: 0.35,
        error: () => errorFor('ETIMEDOUT: warehouse API did not respond within 30000ms', 'Read warehouse stock', 'n8n-nodes-base.httpRequest', null),
        durationMs: () => 1800 + rng() * 4000,
      },
      {
        workflowId: 'sample-wf-report',
        failureRate: 0.03,
        error: () => errorFor('Expression failed: Cannot read properties of undefined (reading "orders")', 'Render report', 'n8n-nodes-base.code', null),
        durationMs: () => 5000 + rng() * 8000,
      },
      {
        workflowId: 'sample-wf-legacy',
        failureRate: 0.3,
        error: () => errorFor('connection reset by peer', 'Update CRM', 'n8n-nodes-base.httpRequest', null),
        durationMs: () => 900 + rng() * 1200,
      },
    ];

    const executions: ProviderExecution[] = [];
    for (const spec of statuses) {
      const count = spec.workflowId === 'sample-wf-orders' ? 120 : spec.workflowId === 'sample-wf-inventory' ? 45 : 24;
      for (let i = 0; i < count; i += 1) {
        const age = rng() * 7 * 86_400_000;
        const started = new Date(base - age);
        const failed = rng() < spec.failureRate;
        execId += 1;
        executions.push(
          execution(execId, spec.workflowId, failed ? 'error' : 'success', started, {
            durationMs: spec.durationMs(),
            error: failed ? spec.error() : null,
          }),
        );
      }
    }

    // Guarantee three consecutive recent failures for the inventory workflow.
    for (let i = 0; i < 3; i += 1) {
      execId += 1;
      executions.push(
        execution(execId, 'sample-wf-inventory', 'error', new Date(base - (i + 1) * 12 * 60_000), {
          durationMs: 30_000,
          error: errorFor(`ETIMEDOUT: warehouse API attempt ${3 - i} did not respond`, 'Read warehouse stock', 'n8n-nodes-base.httpRequest', null),
        }),
      );
    }
    // A possibly stuck running execution.
    execId += 1;
    executions.push(
      execution(execId, 'sample-wf-orders', 'running', new Date(base - 95 * 60_000), { durationMs: 0 }),
    );

    const connectionRow = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId) as ConnectionRow;
    for (let offset = 0; offset < executions.length; offset += 100) {
      ingestExecutionPage(ctx, connectionRow, executions.slice(offset, offset + 100), now);
    }

    const inventory = byProvider.get('sample-wf-inventory');
    const orders = byProvider.get('sample-wf-orders');
    const recentInventoryFailures = db
      .prepare(
        `SELECT id FROM executions WHERE workflow_id = ? AND status = 'error' ORDER BY started_at DESC LIMIT 3`,
      )
      .all(inventory!.id) as Array<{ id: string }>;
    const recentOrderFailures = db
      .prepare(`SELECT id FROM executions WHERE workflow_id = ? AND status = 'error' ORDER BY started_at DESC LIMIT 2`)
      .all(orders!.id) as Array<{ id: string }>;

    const inventoryIncident = createIncident(ctx, actor, adminAuth, {
      environmentId: envId,
      title: 'Inventory reconciliation failing repeatedly',
      summary:
        'Three consecutive nightly reconciliation attempts timed out against the warehouse API. Stock counts are drifting and overselling risk is increasing.',
      severity: 'high',
      assigneeUserId: admin.id,
      workflowIds: [inventory!.id],
      executionIds: recentInventoryFailures.map((e) => e.id),
    });
    addIncidentNote(
      ctx,
      actor,
      adminAuth,
      inventoryIncident.id,
      'SAMPLE DATA: Warehouse API latency is the leading hypothesis. Next step is checking the provider status page and the n8n execution timeline.',
    );
    updateIncident(ctx, actor, adminAuth, inventoryIncident.id, {
      status: 'investigating',
      assigneeUserId: admin.id,
    });

    const ordersIncident = createIncident(ctx, actor, adminAuth, {
      environmentId: envId,
      title: 'Expired Shopify credential blocked order sync',
      summary: 'Orders failed with 401 responses until the Shopify credential was rotated.',
      severity: 'critical',
      assigneeUserId: admin.id,
      workflowIds: [orders!.id],
      executionIds: recentOrderFailures.map((e) => e.id),
    });
    updateIncident(ctx, actor, adminAuth, ordersIncident.id, {
      status: 'resolved',
      resolution: 'Rotated the Shopify credential, replayed the failed executions and confirmed orders resumed.',
    });

    evaluateAlerts(ctx, { environmentId: envId });
    setSetting(db, 'demo_seeded_at', now);
    setSetting(db, 'demo_environment_id', envId);
    recordAudit(db, actor, 'sample_data.seeded', {
      targetType: 'environment',
      targetId: envId,
      environmentId: envId,
      metadata: {
        workflows: definitions.length,
        executions: executions.length,
        incidents: 2,
        note: 'Synthetic sample data; no provider connection is active.',
      },
    });

    const workflowsCount = (db.prepare('SELECT COUNT(*) AS c FROM workflows WHERE environment_id = ?').get(envId) as { c: number }).c;
    const executionsCount = (db.prepare('SELECT COUNT(*) AS c FROM executions WHERE environment_id = ?').get(envId) as { c: number }).c;
    const alertsCount = (db.prepare('SELECT COUNT(*) AS c FROM alert_events WHERE environment_id = ?').get(envId) as { c: number }).c;
    console.log('Sample data seeded (clearly marked as sample).');
    console.log(`  Environment: ${SAMPLE_ENV_NAME} (${envId})`);
    console.log(`  Workflows:   ${workflowsCount}`);
    console.log(`  Executions:  ${executionsCount}`);
    console.log(`  Incidents:   2`);
    console.log(`  Alert events:${alertsCount}`);
    console.log('  Connection:  disabled placeholder; no network calls will be made.');
  } finally {
    closeDatabase(db);
  }
}

main().catch((err) => {
  console.error('Sample data seeding failed:', err);
  process.exit(1);
});
