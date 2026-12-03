/**
 * Live n8n replay drill:
 * - creates a controlled webhook workflow with version v1
 * - executes it
 * - updates the workflow definition to v2
 * - asks automation-control-plane to replay the old execution with the
 *   current workflow (loadWorkflow=true)
 * - inspects the new n8n execution to determine which definition ran
 *
 * The result is reported, not assumed. If the provider uses the old snapshot,
 * the script exits non-zero with the observed version.
 */
const cpBase = (process.env.ACP_BASE_URL ?? 'http://127.0.0.1:4300').replace(/\/+$/, '');
const n8nBase = (process.env.N8N_BASE_URL ?? 'http://127.0.0.1:5678').replace(/\/+$/, '');
const email = process.env.ACP_EMAIL ?? 'live-admin@example.com';
const password = process.env.ACP_PASSWORD;
const approverEmail = process.env.ACP_APPROVER_EMAIL ?? 'live-approver@example.com';
const approverPassword = process.env.ACP_APPROVER_PASSWORD;
const n8nApiKey = process.env.N8N_API_KEY;
if (!password || !approverPassword || !n8nApiKey) {
  console.error('ACP_PASSWORD, ACP_APPROVER_PASSWORD and N8N_API_KEY are required');
  process.exit(1);
}

let cookie = '';
let csrf = '';
const evidence = { steps: [], observed: {} };
const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function record(name, details = {}) {
  evidence.steps.push({ name, at: now(), ...details });
  console.log(`[ok] ${name}`);
}
function fail(name, details = {}) {
  console.error(`[FAIL] ${name}`, JSON.stringify(details));
  console.error(JSON.stringify(evidence, null, 2));
  process.exit(1);
}
async function cp(method, path, body, expected = [200, 201, 202, 204]) {
  const headers = { accept: 'application/json', ...(cookie ? { cookie } : {}) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (csrf && method !== 'GET') headers['x-csrf-token'] = csrf;
  const res = await fetch(`${cpBase}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!expected.includes(res.status)) fail(`${method} ${path}`, { status: res.status, body: text.slice(0, 800) });
  return parsed;
}
async function n8n(method, path, body) {
  const res = await fetch(`${n8nBase}/api/v1${path}`, {
    method,
    headers: { 'x-n8n-api-key': n8nApiKey, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!res.ok) fail(`n8n ${method} ${path}`, { status: res.status, body: text.slice(0, 800) });
  return parsed;
}
async function poll(fn, predicate, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await sleep(2000);
  }
  fail(`${label} timed out`, last);
}

function workflowDefinition(version) {
  return {
    name: 'ACP Replay Probe',
    nodes: [
      {
        id: 'replay-webhook',
        name: 'Webhook',
        type: 'n8n-nodes-base.webhook',
        typeVersion: 2,
        position: [0, 0],
        parameters: { path: 'acp-replay-probe', httpMethod: 'GET', responseMode: 'onReceived', options: {} },
        webhookId: 'acp-replay-probe',
      },
      {
        id: 'replay-set',
        name: 'Version',
        type: 'n8n-nodes-base.set',
        typeVersion: 3.4,
        position: [220, 0],
        parameters: {
          assignments: {
            assignments: [{ id: 'version', name: 'version', value: version, type: 'string' }],
          },
          options: {},
        },
      },
      {
        id: 'replay-finish',
        name: 'Finish',
        type: 'n8n-nodes-base.code',
        typeVersion: 2,
        position: [440, 0],
        parameters: {
          jsCode:
            version === 'v1'
              ? "throw new Error('replay v1 deliberate failure');"
              : "return [{ json: { version: 'v2', definition: 'current' } }];",
        },
      },
    ],
    connections: {
      Webhook: { main: [[{ node: 'Version', type: 'main', index: 0 }]] },
      Version: { main: [[{ node: 'Finish', type: 'main', index: 0 }]] },
    },
    settings: { executionOrder: 'v1' },
  };
}

async function main() {
  // Login as admin and approver.
  let res = await fetch(`${cpBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) fail('admin login', { status: res.status, body: await res.text() });
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('acp_session=')).split(';')[0];
  csrf = (await res.json()).csrfToken;

  let ar = await fetch(`${cpBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: approverEmail, password: approverPassword }),
  });
  if (ar.status !== 200) fail('approver login', { status: ar.status, body: await ar.text() });
  const approverCookie = ar.headers.getSetCookie().find((c) => c.startsWith('acp_session=')).split(';')[0];
  const approverCsrf = (await ar.json()).csrfToken;

  // Find the live environment and connection.
  const envs = await cp('GET', '/api/v1/environments');
  const env = envs.data.find((e) => e.name === 'Live n8n Integration');
  if (!env) fail('live environment missing');
  const connections = await cp('GET', `/api/v1/environments/${env.id}/connections`);
  const connection = connections.data.find((c) => c.name === 'Live n8n 2.17.3');
  if (!connection) fail('live connection missing');

  // Replace the controlled workflow.
  let existing = null;
  const listed = await n8n('GET', '/workflows?limit=250');
  existing = listed.data.find((w) => w.name === 'ACP Replay Probe');
  if (existing) {
    if (existing.active) await n8n('POST', `/workflows/${existing.id}/deactivate`, {});
    await n8n('DELETE', `/workflows/${existing.id}`);
  }
  const created = await n8n('POST', '/workflows', workflowDefinition('v1'));
  await n8n('POST', `/workflows/${created.id}/activate`, {});
  record('workflow v1 created', { id: created.id });

  // Execute v1 and find its execution.
  const trigger = await fetch(`${n8nBase}/webhook/acp-replay-probe`);
  if (trigger.status !== 200) fail('webhook v1', { status: trigger.status });
  let executionList = [];
  for (let i = 0; i < 15; i += 1) {
    const page = await n8n('GET', `/executions?workflowId=${created.id}&limit=10`);
    executionList = page.data;
    if (executionList.length > 0) break;
    await sleep(1000);
  }
  if (executionList.length === 0) fail('no v1 execution');
  const originalExecution = executionList.sort((a, b) => Number(b.id) - Number(a.id))[0];
  record('v1 execution observed', { id: originalExecution.id, status: originalExecution.status });

  // Update the saved workflow to v2.
  const updated = await n8n('PUT', `/workflows/${created.id}`, workflowDefinition('v2'));
  if (updated.versionId === existing?.versionId) fail('workflow update did not create a new version');
  record('workflow updated to v2', { id: created.id, versionId: updated.versionId });

  // Sync so the control plane knows the execution.
  const syncRequested = now();
  await cp('POST', `/api/v1/connections/${connection.id}/sync`, { full: true });
  await poll(
    () =>
      cp('GET', `/api/v1/connections/${connection.id}/sync-runs?limit=10`).then(
        (r) => r.data.find((x) => x.startedAt >= syncRequested && x.status !== 'running') ?? null,
      ),
    Boolean,
    120_000,
    'sync',
  );
  const executions = await cp('GET', `/api/v1/executions?environmentId=${env.id}&limit=100`);
  const cpExecution = executions.data.find((e) => e.providerExecutionId === originalExecution.id);
  if (!cpExecution) fail('control plane did not ingest the v1 execution');

  // Request replay; approve with a different user.
  const action = await cp('POST', '/api/v1/actions', {
    type: 'replay_execution',
    environmentId: env.id,
    executionId: cpExecution.id,
    justification: 'Live replay semantic verification: compare current workflow v2 with original v1.',
  });
  if (action.status !== 'awaiting_approval') fail('replay policy', { status: action.status });
  const approved = await fetch(`${cpBase}/api/v1/actions/${action.id}/approve`, {
    method: 'POST',
    headers: {
      cookie: approverCookie,
      'x-csrf-token': approverCsrf,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ note: 'Live replay approval' }),
  });
  if (approved.status !== 200) fail('replay approval', { status: approved.status, body: await approved.text() });
  record('replay approved', { actionId: action.id });

  cookie = res.headers.getSetCookie().find((c) => c.startsWith('acp_session=')).split(';')[0];
  const settled = await poll(
    () => cp('GET', `/api/v1/actions/${action.id}`),
    (a) => ['completed', 'failed', 'unknown', 'rejected', 'cancelled'].includes(a.status),
    120_000,
    'replay settlement',
  );
  if (!['completed', 'failed'].includes(settled.status)) fail('replay outcome', settled);
  const newExecutionId = settled.providerNewExecutionId ?? settled.providerResult?.newExecutionId;
  if (!newExecutionId) fail('replay did not return a new execution id', settled);

  const detail = await n8n(
    'GET',
    `/executions/${newExecutionId}?includeData=true&redactExecutionData=false`,
  );
  const runData = detail.data?.resultData?.runData ?? {};
  const finishRuns = runData.Finish ?? runData['Finish'] ?? [];
  const finishOutput = finishRuns?.[0]?.data?.main?.[0]?.[0]?.json ?? null;
  const setRuns = runData.Version ?? runData['Version'] ?? [];
  const setOutput = setRuns?.[0]?.data?.main?.[0]?.[0]?.json ?? null;
  const observed = {
    actionStatus: settled.status,
    originalExecutionId: originalExecution.id,
    newExecutionId,
    newExecutionStatus: detail.status,
    finishOutput,
    preservedUpstreamVersion: setOutput?.version ?? null,
    usedCurrentDefinition: finishOutput?.version === 'v2',
  };
  evidence.observed = observed;
  console.log(JSON.stringify(observed, null, 2));
  if (!observed.usedCurrentDefinition) {
    fail('replay did not use the current workflow definition for the resumed node', observed);
  }
  record('replay used current workflow v2 for the resumed node', observed);

  // Audit evidence for the action.
  const audit = await cp('GET', `/api/v1/audit?limit=100`);
  const actionAudit = audit.data.find((a) => a.action?.startsWith('action.') && a.targetId === action.id);
  evidence.observed.audit = actionAudit?.action ?? null;
  if (!actionAudit) fail('replay action audit event missing');
  record('replay audit event present', { action: actionAudit.action });

  evidence.ok = true;
  evidence.finishedAt = now();
  console.log(JSON.stringify(evidence, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
