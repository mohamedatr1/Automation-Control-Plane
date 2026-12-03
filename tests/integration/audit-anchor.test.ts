import http from 'node:http';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type TestHarness } from '../helpers/harness';
import { recordAudit } from '../../src/server/services/audit';
import { anchorAuditHead, auditAnchorStatus } from '../../src/server/services/audit-anchor';

let h: TestHarness;
let server: http.Server | null = null;
let failsRemaining = 0;
let lastHeaders: http.IncomingHttpHeaders = {};
let lastBody = '';

beforeEach(() => {
  h = createHarness({ ALLOW_INSECURE_HTTP: 'true', ALLOW_PRIVATE_NETWORK: 'true' });
});
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
  h.cleanup();
});

async function startSink(): Promise<void> {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      lastHeaders = req.headers;
      lastBody = Buffer.concat(chunks).toString('utf8');
      if (failsRemaining > 0) {
        failsRemaining -= 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"error":"temporarily unavailable"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-anchor-id': 'anchor-42' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server!.address() as { port: number };
  h.ctx.config.auditAnchor.url = `http://127.0.0.1:${address.port}/anchor`;
  h.ctx.config.auditAnchor.secret = 'anchor-test-secret-0123456789';
  h.ctx.config.auditAnchor.keyId = 'anchor-v1';
}

describe('external audit anchoring', () => {
  it('signs and delivers the current head, and does not duplicate an anchored head', async () => {
    await startSink();
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.one', {});
    const first = await anchorAuditHead(h.ctx);
    expect(first.status).toBe('anchored');
    expect(first.externalRef).toBe('anchor-42');
    const signature = String(lastHeaders['x-acp-anchor-signature']).replace(/^sha256=/, '');
    const expected = createHmac('sha256', h.ctx.config.auditAnchor.secret!)
      .update(`${lastHeaders['x-acp-anchor-timestamp']}.${lastBody}`)
      .digest('hex');
    expect(signature).toBe(expected);
    const payload = JSON.parse(lastBody) as { headId: number; headHash: string; organizationId: string };
    expect(payload.organizationId).toBe(h.ctx.config.organizationId);
    expect(payload.headId).toBeGreaterThan(0);

    const second = await anchorAuditHead(h.ctx);
    expect(second.status).toBe('up_to_date');
    expect(second.anchorId).toBe(first.anchorId);
  });

  it('records a failed delivery and retries the same head', async () => {
    await startSink();
    failsRemaining = 1;
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.one', {});
    const failed = await anchorAuditHead(h.ctx);
    expect(failed.status).toBe('failed');
    const status = auditAnchorStatus(h.ctx);
    expect(status.counts.failed).toBe(1);
    const retried = await anchorAuditHead(h.ctx);
    expect(retried.status).toBe('anchored');
    expect(retried.anchorId).toBe(failed.anchorId);
  });

  it('leaves anchors pending when no sink is configured', async () => {
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.one', {});
    const result = await anchorAuditHead(h.ctx);
    expect(result.status).toBe('not_configured');
    expect(auditAnchorStatus(h.ctx).configured).toBe(false);
  });
});
