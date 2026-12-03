import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { sha256Hex } from './crypto.js';

/**
 * Versioned generic-webhook signature.
 *
 * Signed message (UTF-8, newline separated):
 *   v1
 *   <unix timestamp seconds>
 *   <nonce, 32 hex chars>
 *   <HTTP method, uppercase>
 *   <request path>
 *   <event id>
 *   <SHA-256 hex of the exact raw body bytes>
 *
 * The signature is HMAC-SHA256 over that message. The receiver must use the
 * exact raw body bytes and reject timestamps outside its clock-skew window.
 */
export const WEBHOOK_SIGNATURE_VERSION = 'v1';
export const WEBHOOK_MAX_CLOCK_SKEW_SECONDS = 300;

export interface WebhookSignatureInput {
  timestamp: string;
  nonce: string;
  method: string;
  path: string;
  eventId: string;
  body: string;
}

export interface WebhookVerifyInput extends WebhookSignatureInput {
  signature: string;
  keyId: string;
  secrets: Record<string, string>;
  nowSeconds?: number;
  maxSkewSeconds?: number;
  seenNonces?: NonceStore;
}

export type WebhookVerifyResult =
  | { ok: true; keyId: string }
  | {
      ok: false;
      code:
        | 'missing'
        | 'malformed'
        | 'unknown_key'
        | 'stale_timestamp'
        | 'future_timestamp'
        | 'bad_signature'
        | 'replayed_nonce';
      reason: string;
    };

export function canonicalWebhookMessage(input: WebhookSignatureInput): string {
  return [
    WEBHOOK_SIGNATURE_VERSION,
    input.timestamp,
    input.nonce,
    input.method.toUpperCase(),
    input.path,
    input.eventId,
    sha256Hex(input.body),
  ].join('\n');
}

export function signWebhook(
  secret: string,
  input: Omit<WebhookSignatureInput, 'timestamp' | 'nonce'> & {
    timestamp?: string;
    nonce?: string;
  },
): { signature: string; headers: Record<string, string>; timestamp: string; nonce: string } {
  const timestamp = input.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = input.nonce ?? randomBytes(16).toString('hex');
  const signature = createHmac('sha256', secret)
    .update(canonicalWebhookMessage({ ...input, timestamp, nonce }))
    .digest('hex');
  return {
    signature,
    timestamp,
    nonce,
    headers: {
      'x-acp-signature': `${WEBHOOK_SIGNATURE_VERSION}=sha256=${signature}`,
      'x-acp-timestamp': timestamp,
      'x-acp-nonce': nonce,
      'x-acp-event-id': input.eventId,
      'x-acp-event': 'alert',
    },
  };
}

export function verifyWebhookSignature(input: WebhookVerifyInput): WebhookVerifyResult {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? WEBHOOK_MAX_CLOCK_SKEW_SECONDS;
  if (!input.signature || !input.timestamp || !input.nonce || !input.keyId || !input.eventId) {
    return { ok: false, code: 'missing', reason: 'Required signature headers are missing' };
  }
  if (!/^\d+$/.test(input.timestamp) || !/^[a-f0-9]{32}$/i.test(input.nonce)) {
    return { ok: false, code: 'malformed', reason: 'Timestamp or nonce has an invalid format' };
  }
  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkew) {
    const code = ts > now ? 'future_timestamp' : 'stale_timestamp';
    return { ok: false, code, reason: `Timestamp is outside the ${maxSkew}s clock-skew window` };
  }
  const secret = input.secrets[input.keyId];
  if (!secret) return { ok: false, code: 'unknown_key', reason: `Unknown signing key "${input.keyId}"` };
  const provided = input.signature.replace(/^v1=sha256=/, '').replace(/^sha256=/, '');
  if (!/^[a-f0-9]{64}$/i.test(provided)) {
    return { ok: false, code: 'malformed', reason: 'Signature has an invalid format' };
  }
  const expected = createHmac('sha256', secret)
    .update(canonicalWebhookMessage(input))
    .digest();
  const actual = Buffer.from(provided, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return { ok: false, code: 'bad_signature', reason: 'Signature verification failed' };
  }
  if (input.seenNonces && !input.seenNonces.consume(input.nonce, now + maxSkew)) {
    return { ok: false, code: 'replayed_nonce', reason: 'Nonce was already used' };
  }
  return { ok: true, keyId: input.keyId };
}

/** Bounded in-memory nonce store for a receiver process. */
export class NonceStore {
  private readonly entries = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000) {}

  consume(nonce: string, expiresAt: number): boolean {
    this.gc(Math.floor(Date.now() / 1000));
    if (this.entries.has(nonce)) return false;
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(nonce, expiresAt);
    return true;
  }

  private gc(now: number): void {
    for (const [nonce, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(nonce);
    }
  }
}
