import { describe, expect, it } from 'vitest';
import {
  NonceStore,
  signWebhook,
  verifyWebhookSignature,
  type WebhookVerifyInput,
} from '../../src/server/lib/webhook-signature';

const SECRET = 'test-signing-secret-0123456789';
const BODY = '{"event":"alert","message":"hello"}';
const base = {
  method: 'POST',
  path: '/hooks/acp?tenant=one',
  eventId: 'evt_123',
  body: BODY,
};

function verify(overrides: Partial<WebhookVerifyInput> = {}) {
  const signed = signWebhook(SECRET, base);
  return verifyWebhookSignature({
    ...base,
    timestamp: signed.timestamp,
    nonce: signed.nonce,
    signature: signed.signature,
    keyId: 'v1',
    secrets: { v1: SECRET },
    ...overrides,
  });
}

describe('generic webhook signatures', () => {
  it('accepts a valid v1 signature', () => {
    expect(verify()).toEqual({ ok: true, keyId: 'v1' });
  });

  it('rejects a modified body', () => {
    const result = verify({ body: `${BODY} ` });
    expect(result).toMatchObject({ ok: false, code: 'bad_signature' });
  });

  it('rejects a wrong key and unknown key identifier', () => {
    expect(verify({ secrets: { v1: 'another-secret-0123456789' } })).toMatchObject({
      ok: false,
      code: 'bad_signature',
    });
    expect(verify({ keyId: 'v2' })).toMatchObject({ ok: false, code: 'unknown_key' });
  });

  it('rejects stale and future timestamps', () => {
    const signed = signWebhook(SECRET, base);
    const now = Number(signed.timestamp);
    expect(verify({ timestamp: String(now - 301), nowSeconds: now })).toMatchObject({
      ok: false,
      code: 'stale_timestamp',
    });
    expect(verify({ timestamp: String(now + 301), nowSeconds: now })).toMatchObject({
      ok: false,
      code: 'future_timestamp',
    });
  });

  it('rejects malformed headers', () => {
    expect(verify({ signature: 'not-a-signature' })).toMatchObject({ ok: false, code: 'malformed' });
    expect(verify({ nonce: 'short' })).toMatchObject({ ok: false, code: 'malformed' });
  });

  it('rejects a replayed nonce', () => {
    const signed = signWebhook(SECRET, base);
    const store = new NonceStore();
    const now = Math.floor(Date.now() / 1000);
    const input: WebhookVerifyInput = {
      ...base,
      timestamp: String(now),
      nonce: signed.nonce,
      signature: signed.signature,
      keyId: 'v1',
      secrets: { v1: SECRET },
      nowSeconds: now,
      seenNonces: store,
    };
    expect(verifyWebhookSignature(input).ok).toBe(true);
    expect(verifyWebhookSignature(input)).toMatchObject({ ok: false, code: 'replayed_nonce' });
  });

  it('supports key rotation by key identifier', () => {
    const signed = signWebhook('new-secret-0123456789', base);
    const result = verifyWebhookSignature({
      ...base,
      timestamp: signed.timestamp,
      nonce: signed.nonce,
      signature: signed.signature,
      keyId: 'v2',
      secrets: { v1: SECRET, v2: 'new-secret-0123456789' },
    });
    expect(result).toEqual({ ok: true, keyId: 'v2' });
  });
});
