/**
 * Provision controlled workflows on a real n8n instance for live integration
 * verification of the Automation Control Plane.
 *
 * Usage:
 *   N8N_BASE_URL=http://127.0.0.1:5678 N8N_API_KEY=... node scripts/live-n8n/provision.mjs
 *
 * Creates (or recreates) two webhook-triggered workflows:
 *   - ACP Live Success: GET /webhook/acp-live-success -> responds 200
 *   - ACP Live Failure: GET /webhook/acp-live-failure -> Code node throws
 *
 * Nothing here touches the control plane database.
 */
const base = (process.env.N8N_BASE_URL ?? 'http://127.0.0.1:5678').replace(/\/+$/, '');
const apiKey = process.env.N8N_API_KEY;
if (!apiKey) {
  console.error('N8N_API_KEY is required');
  process.exit(1);
}

const headers = { 'x-n8n-api-key': apiKey, 'content-type': 'application/json' };

async function api(method, path, body) {
  const res = await fetch(`${base}/api/v1${path}`, {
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
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 400)}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed;
}

const PREFIX = 'ACP Live';

const successWorkflow = {
  name: `${PREFIX} Success`,
  nodes: [
    {
      id: 'acp-success-webhook',
      name: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2,
      position: [0, 0],
      parameters: {
        path: 'acp-live-success',
        httpMethod: 'GET',
        responseMode: 'onReceived',
        options: {},
      },
      webhookId: 'acp-live-success',
    },
    {
      id: 'acp-success-set',
      name: 'Record result',
      type: 'n8n-nodes-base.set',
      typeVersion: 3.4,
      position: [220, 0],
      parameters: {
        assignments: {
          assignments: [
            { id: 'ok', name: 'ok', value: true, type: 'boolean' },
            { id: 'source', name: 'source', value: 'automation-control-plane-live-test', type: 'string' },
          ],
        },
        options: {},
      },
    },
  ],
  connections: {
    Webhook: { main: [[{ node: 'Record result', type: 'main', index: 0 }]] },
  },
  settings: { executionOrder: 'v1' },
};

const failureWorkflow = {
  name: `${PREFIX} Failure`,
  nodes: [
    {
      id: 'acp-failure-webhook',
      name: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2,
      position: [0, 0],
      parameters: {
        path: 'acp-live-failure',
        httpMethod: 'GET',
        responseMode: 'onReceived',
        options: {},
      },
      webhookId: 'acp-live-failure',
    },
    {
      id: 'acp-failure-code',
      name: 'Fail deliberately',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: [220, 0],
      parameters: {
        jsCode: "throw new Error('ACP live failure probe: deliberate error');",
      },
    },
  ],
  connections: {
    Webhook: { main: [[{ node: 'Fail deliberately', type: 'main', index: 0 }]] },
  },
  settings: { executionOrder: 'v1' },
};

async function removeExisting() {
  let cursor;
  do {
    const page = await api('GET', `/workflows?limit=250${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const wf of page.data ?? []) {
      if (wf.name?.startsWith(PREFIX)) {
        try {
          if (wf.active) await api('POST', `/workflows/${wf.id}/deactivate`, {});
        } catch {
          /* best effort */
        }
        await api('DELETE', `/workflows/${wf.id}`);
        console.log(`removed previous ${wf.name} (${wf.id})`);
      }
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

async function createAndActivate(definition) {
  const created = await api('POST', '/workflows', definition);
  const id = created.id;
  console.log(`created ${definition.name} (${id}) active=${created.active}`);
  if (!created.active) {
    const activated = await api('POST', `/workflows/${id}/activate`, {});
    console.log(`activated ${definition.name} active=${activated.active}`);
  }
  return id;
}

await removeExisting();
const successId = await createAndActivate(successWorkflow);
const failureId = await createAndActivate(failureWorkflow);
console.log(JSON.stringify({ successId, failureId }, null, 2));
