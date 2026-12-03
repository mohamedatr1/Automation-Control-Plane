/**
 * Live ambiguity check: a retry mutation reaches n8n, n8n applies it, but the
 * HTTP response is lost. The control plane must record `unknown`, and the n8n
 * execution list must show a new execution created by the mutation.
 *
 * Preconditions: n8n is running, the proxy is running on :5677, and the
 * control plane is running. The control plane must allow local HTTP/private
 * network for this drill.
 */
const cpBase = (process.env.ACP_BASE_URL ?? 'http://127.0.0.1:4300').replace(/\/+$/, '');
const n8nBase = (process.env.N8N_BASE_URL ?? 'http://127.0.0.1:5678').replace(/\/+$/, '');
const proxyBase = (process.env.PROXY_BASE_URL ?? 'http://127.0.0.1:5677').replace(/\/+$/, '');
const email = process.env.ACP_EMAIL ?? 'live-admin@example.com';
const password = process.env.ACP_PASSWORD;
if (!password) {
  console.error('ACP_PASSWORD is required');
  process.exit(1);
}
const n8nApiKey = process.env.N8N_API_KEY;
if (!n8nApiKey) {
  console.error('N8N_API_KEY is required');
  process.exit(1);
}

let cookie = '';
let csrf = '';
const evidence = { steps: [] };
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

async function cp(method, path, body, expect = [200, 201, 202]) {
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
  if (!expect.includes(res.status)) fail(`${method} ${path}`, { status: res.status, body: text.slice(0, 500) });
  return parsed;
}

async function n8n(method, path) {
  const res = await fetch(`${n8nBase}/api/v1${path}`, {
    method,
    headers: { 'x-n8n-api-key': n8nApiKey },
  });
  const text = await res.text();
  if (!res.ok) fail(`n8n ${method} ${path}`, { status: res.status, body: text.slice(0, 500) });
  return JSON.parse(text);
}

async function poll(fn, predicate, timeoutMs, intervalMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await sleep(intervalMs);
  }
  fail(`${label} timed out`, last);
}

async function main() {
  const login = await fetch(`${cpBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (login.status !== 200) fail('login', { status: login.status, body: await login.text() });
  cookie = login.headers.getSetCookie().find((c) => c.startsWith('acp_session='))?.split(';')[0] ?? '';
  csrf = (await login.json()).csrfToken;
  record('control plane login');

  const teams = await cp('GET', '/api/v1/teams');
  const teamId = teams.data[0].id;
  const envs = await cp('GET', '/api/v1/environments');
  let env = envs.data.find((e) => e.name === 'Live Ambiguous');
  if (!env) {
    env = await cp('POST', '/api/v1/environments', {
      teamId,
      name: 'Live Ambiguous',
      description: 'Fault-injected proxy used to prove unknown-outcome handling.',
      criticality: 'medium',
    });
    record('environment created');
  }
  const conns = await cp('GET', `/api/v1/environments/${env.id}/connections`);
  let conn = conns.data.find((c) => c.name === 'Live n8n via ambiguous proxy');
  if (!conn) {
    conn = await cp('POST', `/api/v1/environments/${env.id}/connections`, {
      provider: 'n8n',
      name: 'Live n8n via ambiguous proxy',
      baseUrl: proxyBase,
      apiKey: n8nApiKey,
      allowSelfSignedTls: false,
    });
    record('proxy connection created', { baseUrl: conn.baseUrl });
  }
  const test = await cp('POST', `/api/v1/connections/${conn.id}/test`);
  if (!test.ok) fail('proxy connection test', test);

  const requestedAt = now();
  const queued = await cp('POST', `/api/v1/connections/${conn.id}/sync`, { full: true });
  const run = await poll(
    () =>
      cp('GET', `/api/v1/connections/${conn.id}/sync-runs?limit=10`).then(
        (r) => r.data.find((x) => x.startedAt >= requestedAt && ['success', 'partial', 'failed'].includes(x.status)) ?? null,
      ),
    Boolean,
    120_000,
    2_000,
    'sync',
  );
  if (run.status === 'failed') fail('proxy sync failed', run);
  record('proxy sync completed', { status: run.status, executionsSeen: run.stats?.executionsSeen });

  const workflows = await cp('GET', `/api/v1/workflows?environmentId=${env.id}&limit=100`);
  const failureWorkflow = workflows.data.find((w) => w.name === 'ACP Live Failure');
  const executions = await cp('GET', `/api/v1/executions?environmentId=${env.id}&limit=100`);
  const failed = executions.data.find((e) => e.workflowId === failureWorkflow?.id && e.status === 'error');
  if (!failed) fail('no failed execution to retry');

  const before = await n8n('GET', '/executions?limit=100');
  const beforeIds = new Set(before.data.map((e) => e.id));
  const action = await cp('POST', '/api/v1/actions', {
    type: 'retry_execution',
    environmentId: env.id,
    executionId: failed.id,
    justification: 'Fault injection: the provider response is intentionally lost after the mutation is applied.',
  });
  record('retry action requested', { actionId: action.id, status: action.status });

  const settled = await poll(
    () => cp('GET', `/api/v1/actions/${action.id}`),
    (a) => ['completed', 'failed', 'unknown', 'rejected', 'cancelled'].includes(a.status),
    120_000,
    2_000,
    'ambiguous action settlement',
  );
  if (settled.status !== 'unknown') fail('ambiguous outcome was not preserved', settled);

  const after = await n8n('GET', '/executions?limit=100');
  const newExecutions = after.data.filter((e) => !beforeIds.has(e.id));
  if (newExecutions.length === 0) fail('provider did not apply the mutation; test is inconclusive');
  record('ambiguous mutation preserved as unknown', {
    actionStatus: settled.status,
    lastError: settled.lastError,
    newProviderExecutionIds: newExecutions.map((e) => e.id),
    newProviderStatuses: newExecutions.map((e) => e.status),
  });

  evidence.ok = true;
  evidence.finishedAt = now();
  console.log(JSON.stringify(evidence, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
