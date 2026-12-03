/**
 * Live verification against a real n8n instance.
 *
 * Preconditions:
 *   - n8n is reachable and the API key is valid.
 *   - The control plane is running with ALLOW_INSECURE_HTTP=true and
 *     ALLOW_PRIVATE_NETWORK=true for a localhost target.
 *   - scripts/live-n8n/provision.mjs has created the controlled workflows.
 *
 * This script asserts real behavior and exits non-zero on failure. It prints a
 * JSON evidence summary that can be pasted into the audit documentation.
 */
const cpBase = (process.env.ACP_BASE_URL ?? 'http://127.0.0.1:4300').replace(/\/+$/, '');
const n8nBase = (process.env.N8N_BASE_URL ?? 'http://127.0.0.1:5678').replace(/\/+$/, '');
const email = process.env.ACP_EMAIL ?? 'live-admin@example.com';
const password = process.env.ACP_PASSWORD;
if (!password) {
  console.error('ACP_PASSWORD is required (no default test password is stored in this script)');
  process.exit(1);
}
const n8nApiKey = process.env.N8N_API_KEY;
const approverPassword = process.env.ACP_APPROVER_PASSWORD;
if (!approverPassword) {
  console.error('ACP_APPROVER_PASSWORD is required');
  process.exit(1);
}
if (!n8nApiKey) {
  console.error('N8N_API_KEY is required');
  process.exit(1);
}

const evidence = { startedAt: new Date().toISOString(), steps: [] };
let cookie = '';
let csrf = '';

function record(name, details) {
  evidence.steps.push({ name, at: new Date().toISOString(), ...details });
  console.log(`[ok] ${name}${details?.note ? ` â€” ${details.note}` : ''}`);
}

function fail(name, details) {
  evidence.steps.push({ name, at: new Date().toISOString(), ok: false, ...details });
  console.error(`[FAIL] ${name}: ${JSON.stringify(details)}`);
  console.error(JSON.stringify(evidence, null, 2));
  process.exit(1);
}

async function cp(method, path, body, expect = [200, 201]) {
  const headers = { accept: 'application/json' };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (csrf && method !== 'GET' && method !== 'HEAD') headers['x-csrf-token'] = csrf;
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
  if (!expect.includes(res.status)) {
    fail(`${method} ${path}`, { status: res.status, body: String(text).slice(0, 800) });
  }
  return parsed;
}

async function n8n(method, path, body) {
  const res = await fetch(`${n8nBase}/api/v1${path}`, {
    method,
    headers: { 'x-n8n-api-key': n8nApiKey, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) fail(`n8n ${method} ${path}`, { status: res.status, body: text.slice(0, 500) });
  return text ? JSON.parse(text) : null;
}

async function login() {
  const res = await fetch(`${cpBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const text = await res.text();
  if (res.status !== 200) fail('control plane login', { status: res.status, body: text.slice(0, 500) });
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const session = setCookies.find((c) => c.startsWith('acp_session='));
  if (!session) fail('control plane login cookie', { setCookies });
  cookie = session.split(';')[0];
  csrf = JSON.parse(text).csrfToken;
  record('control plane login', { user: JSON.parse(text).user.email });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(fn, predicate, timeoutMs, intervalMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await sleep(intervalMs);
  }
  fail(`${label} timed out after ${timeoutMs}ms`, { last });
}

async function main() {
  // 0. Health + login
  const health = await fetch(`${cpBase}/api/health`).then((r) => r.json());
  if (health.status !== 'ok') fail('health', health);
  record('control plane health', { status: health.status });
  await login();

  // 1. n8n API pagination contract (independent of the control plane)
  const page1 = await n8n('GET', '/workflows?limit=1');
  if (page1.data.length !== 1 || !page1.nextCursor) fail('n8n workflow cursor page 1', page1);
  const page2 = await n8n('GET', `/workflows?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`);
  if (page2.data.length !== 1) fail('n8n workflow cursor page 2', page2);
  record('n8n workflow cursor pagination', {
    page1Id: page1.data[0].id,
    page2Id: page2.data[0].id,
    nextCursor: page1.nextCursor,
  });
  const exPage1 = await n8n('GET', '/executions?limit=1');
  if (!exPage1.nextCursor && (exPage1.data?.length ?? 0) < 2) {
    fail('n8n execution cursor pagination precondition', exPage1);
  }
  record('n8n execution listing', { count: exPage1.data?.length ?? 0, hasNext: Boolean(exPage1.nextCursor) });

  // 2. Environment
  const teams = await cp('GET', '/api/v1/teams');
  if (!teams.data?.length) fail('teams', teams);
  const teamId = teams.data[0].id;
  const envs = await cp('GET', '/api/v1/environments');
  let environment = envs.data.find((e) => e.name === 'Live n8n Integration');
  if (!environment) {
    environment = await cp('POST', '/api/v1/environments', {
      teamId,
      name: 'Live n8n Integration',
      description: 'Real n8n 2.17.3 instance used for live compatibility verification.',
      criticality: 'high',
    });
    record('environment created', { id: environment.id });
  } else {
    record('environment reused', { id: environment.id });
  }

  // 3. Connection
  const connections = await cp('GET', `/api/v1/environments/${environment.id}/connections`);
  let connection = connections.data.find((c) => c.name === 'Live n8n 2.17.3');
  if (!connection) {
    connection = await cp('POST', `/api/v1/environments/${environment.id}/connections`, {
      provider: 'n8n',
      name: 'Live n8n 2.17.3',
      baseUrl: n8nBase,
      apiKey: n8nApiKey,
      allowSelfSignedTls: false,
    });
    record('connection created', { id: connection.id, baseUrl: connection.baseUrl });
  } else {
    record('connection reused', { id: connection.id });
  }
  if (connection.baseUrl !== `${n8nBase}/api/v1`) fail('normalized base URL', { got: connection.baseUrl });

  const test = await cp('POST', `/api/v1/connections/${connection.id}/test`);
  if (!test.ok || test.status !== 'healthy') fail('connection test', test);
  record('connection test', { status: test.status, latencyMs: test.latencyMs, detail: test.detail });

  // 4. Sync
  const syncRequestedAt = new Date().toISOString();
  const queued = await cp('POST', `/api/v1/connections/${connection.id}/sync`, { full: true }, [202]);
  if (!queued.queued) {
    record('sync already queued by scheduler', { message: queued.message });
  }
  const run = await poll(
    () =>
      cp('GET', `/api/v1/connections/${connection.id}/sync-runs?limit=10`).then(
        (r) => r.data.find((item) => item.startedAt >= syncRequestedAt && ['success', 'partial', 'failed'].includes(item.status)) ?? null,
      ),
    (r) => Boolean(r),
    120_000,
    2_000,
    'sync completion',
  );
  if (run.status !== 'success' && run.status !== 'partial') fail('sync status', run);
  record('sync completed', {
    status: run.status,
    workflowsSeen: run.stats?.workflowsSeen ?? null,
    executionsSeen: run.stats?.executionsSeen ?? null,
    executionsFiltered: run.stats?.executionsFiltered ?? null,
  });

  // 5. Workflows
  const workflows = await cp('GET', `/api/v1/workflows?environmentId=${environment.id}&limit=100`);
  const successPf = workflows.data.find((w) => w.name === 'ACP Live Success');
  const failurePf = workflows.data.find((w) => w.name === 'ACP Live Failure');
  if (!successPf || !failurePf) fail('workflow sync coverage', { names: workflows.data.map((w) => w.name) });
  record('workflows synchronized', {
    success: successPf.id,
    failure: failurePf.id,
    active: [successPf.active, failurePf.active],
  });

  // 6. Executions
  const executions = await cp('GET', `/api/v1/executions?environmentId=${environment.id}&limit=100`);
  const successEx = executions.data.find((e) => e.workflowId === successPf.id && e.status === 'success');
  const failedEx = executions.data.find((e) => e.workflowId === failurePf.id && e.status === 'error');
  if (!successEx || !failedEx) {
    fail('execution sync coverage', { statuses: executions.data.map((e) => ({ id: e.id, wf: e.workflowId, status: e.status })) });
  }
  record('executions synchronized', { success: successEx.providerExecutionId, error: failedEx.providerExecutionId });

  const failedDetail = await poll(
    () => cp('GET', `/api/v1/executions/${failedEx.id}`),
    (detail) => typeof detail.errorMessage === 'string' && detail.errorMessage.toLowerCase().includes('deliberate error'),
    60_000,
    2_000,
    'execution error evidence',
  );
  record('execution error evidence present', {
    errorCategory: failedDetail.errorCategory,
    errorNode: failedDetail.errorNode,
    message: failedDetail.errorMessage?.slice(0, 120) ?? null,
  });

  // 7. Retry action (no approval required by default)
  const existingRetries = await cp(
    'GET',
    `/api/v1/actions?environmentId=${environment.id}&type=retry_execution&limit=100`,
  );
  let retry = existingRetries.data.find(
    (a) => a.executionId === failedEx.id && ['accepted', 'completed', 'unknown'].includes(a.status),
  );
  if (!retry) {
    retry = await cp('POST', '/api/v1/actions', {
      type: 'retry_execution',
      environmentId: environment.id,
      executionId: failedEx.id,
      justification: 'Live verification: retry a deliberately failing webhook execution.',
    });
  } else {
    record('retry action reused', { actionId: retry.id, status: retry.status });
  }
  const retried = await poll(
    () => cp('GET', `/api/v1/actions/${retry.id}`),
    (a) => ['completed', 'accepted', 'failed', 'unknown', 'rejected', 'cancelled'].includes(a.status),
    120_000,
    2_000,
    'retry action',
  );
  if (!['completed', 'accepted'].includes(retried.status)) fail('retry action status', retried);
  const newExecId = retried.providerResult?.newExecutionId ?? null;
  if (!newExecId) fail('retry provider result did not include a new execution id', retried.providerResult);
  const after = await n8n('GET', '/executions?limit=100');
  const newExec = after.data.find((e) => e.id === newExecId);
  if (!newExec) {
    fail('retry new execution is not visible from n8n', { newExecId, ids: after.data.map((e) => e.id) });
  }
  record('retry action dispatched', {
    actionStatus: retried.status,
    newProviderExecutionId: newExec.id,
    newProviderStatus: newExec.status,
  });

  // 8. Second user, approver separation, deactivate/activate
  const users = await cp('GET', '/api/v1/users');
  let approver = users.data.find((u) => u.email === 'live-approver@example.com');
  if (!approver) {
    approver = await cp('POST', '/api/v1/users', {
      name: 'Live Approver',
      email: 'live-approver@example.com',
      password: approverPassword,
      isAdmin: false,
    });
  }
  const access = await cp('GET', `/api/v1/environments/${environment.id}/access`);
  if (!access.data.some((a) => a.userId === approver.id)) {
    await cp('POST', `/api/v1/environments/${environment.id}/access`, {
      userId: approver.id,
      role: 'approver',
    });
  }
  record('approver ready', { id: approver.id });

  // login as approver (separate cookie jar)
  const adminCookie = cookie;
  const adminCsrf = csrf;
  const loginRes = await fetch(`${cpBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'live-approver@example.com', password: approverPassword }),
  });
  if (loginRes.status !== 200) fail('approver login', { status: loginRes.status, body: await loginRes.text() });
  const approverCookie = loginRes.headers.getSetCookie().find((c) => c.startsWith('acp_session=')).split(';')[0];
  const approverCsrf = (await loginRes.json()).csrfToken;

  async function asApprover(method, path, body) {
    const res = await fetch(`${cpBase}${path}`, {
      method,
      headers: {
        cookie: approverCookie,
        'x-csrf-token': approverCsrf,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) fail(`approver ${method} ${path}`, { status: res.status, body: text.slice(0, 500) });
    return text ? JSON.parse(text) : null;
  }

  async function approvalFlow(type, workflowId, justification) {
    cookie = adminCookie;
    csrf = adminCsrf;
    const existing = await cp('GET', `/api/v1/actions?environmentId=${environment.id}&type=${type}&limit=100`);
    let action = existing.data.find(
      (a) => a.workflowId === workflowId && ['awaiting_approval', 'approved', 'accepted'].includes(a.status),
    );
    if (!action) {
      action = await cp('POST', '/api/v1/actions', {
        type,
        environmentId: environment.id,
        workflowId,
        justification,
      });
    } else {
      record(`${type} action reused`, { actionId: action.id, status: action.status });
    }
    if (action.status === 'awaiting_approval') {
      const approved = await asApprover('POST', `/api/v1/actions/${action.id}/approve`, {
        note: 'Live verification approval.',
      });
      if (['rejected', 'cancelled', 'failed'].includes(approved.status)) {
        fail(`${type} approval did not apply`, approved);
      }
    } else {
      record(`${type} already decided`, { actionId: action.id, status: action.status });
    }
    const settled = await poll(
      () => cp('GET', `/api/v1/actions/${action.id}`),
      (a) => ['completed', 'accepted', 'failed', 'unknown', 'rejected', 'cancelled'].includes(a.status),
      120_000,
      2_000,
      `${type} settlement`,
    );
    return { actionId: action.id, settled };
  }

  let wfLive = await n8n('GET', `/workflows/${successPf.providerWorkflowId}`);
  let deactivation = null;
  if (wfLive.active) {
    deactivation = await approvalFlow(
      'deactivate_workflow',
      successPf.id,
      'Live verification: prove publish/unpublish against n8n 2.17.3.',
    );
    if (!['completed', 'accepted'].includes(deactivation.settled.status)) {
      fail('deactivation result', deactivation.settled);
    }
    wfLive = await n8n('GET', `/workflows/${successPf.providerWorkflowId}`);
  } else {
    record('workflow already inactive', { providerWorkflowId: successPf.providerWorkflowId });
  }
  if (wfLive.active !== false) fail('n8n workflow still active after deactivation', wfLive);
  record('workflow deactivation verified', {
    actionId: deactivation?.actionId ?? null,
    actionStatus: deactivation?.settled.status ?? null,
    providerActive: wfLive.active,
  });

  let activation = null;
  if (!wfLive.active) {
    activation = await approvalFlow(
      'activate_workflow',
      successPf.id,
      'Live verification: restore the workflow to active.',
    );
    if (!['completed', 'accepted'].includes(activation.settled.status)) {
      fail('activation result', activation.settled);
    }
    wfLive = await n8n('GET', `/workflows/${successPf.providerWorkflowId}`);
  }
  if (wfLive.active !== true) fail('n8n workflow not active after activation', wfLive);
  record('workflow activation verified', {
    actionId: activation?.actionId ?? null,
    actionStatus: activation?.settled.status ?? null,
    providerActive: wfLive.active,
  });

  // 9. Webhook still works after the activation cycle
  const webhook = await fetch(`${n8nBase}/webhook/acp-live-success`);
  if (webhook.status !== 200) fail('webhook after activation cycle', { status: webhook.status });
  record('webhook reachable after activation cycle', { status: webhook.status });

  evidence.finishedAt = new Date().toISOString();
  evidence.ok = true;
  console.log(JSON.stringify(evidence, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
