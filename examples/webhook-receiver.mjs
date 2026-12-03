/**
 * Example generic-webhook receiver for Automation Control Plane.
 *
 * Run:
 *   ACP_WEBHOOK_SECRETS='{"v1":"replace-with-a-32+-char-secret"}' \
 *   ACP_WEBHOOK_PORT=9099 node examples/webhook-receiver.mjs
 *
 * This example verifies the v1 signature, enforces a 5-minute clock-skew
 * window, rejects replayed nonces, and deduplicates event IDs for the process
 * lifetime. A production receiver must persist nonces/event IDs if it needs
 * replay protection across restarts.
 */
import http from 'node:http';
import { createHmac, timingSafeEqual, createHash } from 'node:crypto';

const PORT = Number(process.env.ACP_WEBHOOK_PORT ?? 9099);
const MAX_SKEW_SECONDS = Number(process.env.ACP_WEBHOOK_MAX_SKEW_SECONDS ?? 300);
const secrets = JSON.parse(process.env.ACP_WEBHOOK_SECRETS ?? '{}');
if (!secrets || typeof secrets !== 'object' || Object.keys(secrets).length === 0) {
  console.error('ACP_WEBHOOK_SECRETS must be a JSON object of keyId -> secret');
  process.exit(1);
}

const seenNonces = new Map();
const seenEvents = new Map();

function gc(now) {
  for (const [key, expires] of seenNonces) if (expires <= now) seenNonces.delete(key);
  for (const [key, expires] of seenEvents) if (expires <= now) seenEvents.delete(key);
}

function canonical({ timestamp, nonce, method, path, eventId, body }) {
  return ['v1', timestamp, nonce, method.toUpperCase(), path, eventId, createHash('sha256').update(body).digest('hex')].join(
    '\n',
  );
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const now = Math.floor(Date.now() / 1000);
    gc(now);
    const timestamp = String(req.headers['x-acp-timestamp'] ?? '');
    const nonce = String(req.headers['x-acp-nonce'] ?? '');
    const eventId = String(req.headers['x-acp-event-id'] ?? '');
    const keyId = String(req.headers['x-acp-key-id'] ?? '');
    const provided = String(req.headers['x-acp-signature'] ?? '')
      .replace(/^v1=sha256=/, '')
      .replace(/^sha256=/, '');
    if (!timestamp || !nonce || !eventId || !keyId || !provided) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'missing signature headers' }));
    }
    if (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > MAX_SKEW_SECONDS) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'stale or future timestamp' }));
    }
    if (!/^[a-f0-9]{32}$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(provided)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'malformed signature' }));
    }
    const secret = secrets[keyId];
    if (!secret) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unknown key id' }));
    }
    const expected = createHmac('sha256', secret)
      .update(canonical({ timestamp, nonce, method: req.method, path: req.url, eventId, body }))
      .digest();
    const actual = Buffer.from(provided, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'bad signature' }));
    }
    if (seenNonces.has(nonce)) {
      res.writeHead(409, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'replayed nonce' }));
    }
    if (seenEvents.has(eventId)) {
      res.writeHead(409, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'duplicate event id' }));
    }
    seenNonces.set(nonce, now + MAX_SKEW_SECONDS);
    seenEvents.set(eventId, now + 24 * 60 * 60);
    console.log(`accepted event ${eventId} key=${keyId}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ delivered: true, eventId }));
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`webhook receiver listening on http://127.0.0.1:${PORT}`));
