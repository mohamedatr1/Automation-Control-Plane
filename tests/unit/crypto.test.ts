import { describe, expect, it } from 'vitest';
import {
  auditHash,
  canonicalJson,
  decryptSecret,
  encryptSecret,
  hashPassword,
  needsKeyRotation,
  safeEqual,
  validatePassword,
  verifyPassword,
} from '../../src/server/lib/crypto';
import { testConfig } from '../helpers/harness';

describe('password hashing', () => {
  it('hashes and verifies passwords', () => {
    const hash = hashPassword('Correct-Horse-Battery-9');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(verifyPassword('Correct-Horse-Battery-9', hash)).toBe(true);
    expect(verifyPassword('wrong-password-123', hash)).toBe(false);
  });

  it('produces different hashes for the same password', () => {
    const a = hashPassword('Correct-Horse-Battery-9');
    const b = hashPassword('Correct-Horse-Battery-9');
    expect(a).not.toBe(b);
    expect(verifyPassword('Correct-Horse-Battery-9', a)).toBe(true);
    expect(verifyPassword('Correct-Horse-Battery-9', b)).toBe(true);
  });

  it('rejects malformed stored hashes without throwing', () => {
    expect(verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(verifyPassword('x', 'scrypt$abc$8$1$zz$zz')).toBe(false);
  });

  it('enforces password policy', () => {
    expect(validatePassword('short')).toMatch(/12 characters/);
    expect(validatePassword('password123')).toMatch(/12 characters/);
    expect(validatePassword('letmein12345')).toMatch(/common/);
    expect(validatePassword('Alex-Horse-Battery-9', 'alex@example.com')).toMatch(/email name/);
    expect(validatePassword('Correct-Horse-Battery-9', 'alex@example.com')).toBeNull();
  });
});

describe('credential envelope encryption', () => {
  it('round-trips a secret with AES-256-GCM', () => {
    const config = testConfig({ APP_ENCRYPTION_KEY_ID: 'k1' });
    const envelope = encryptSecret('super-secret-api-key', config);
    expect(envelope).not.toContain('super-secret-api-key');
    expect(decryptSecret(envelope, config)).toBe('super-secret-api-key');
  });

  it('detects tampering in the ciphertext', () => {
    const config = testConfig({ APP_ENCRYPTION_KEY_ID: 'k1' });
    const envelope = JSON.parse(encryptSecret('super-secret-api-key', config)) as {
      ct: string;
      iv: string;
      tag: string;
      keyId: string;
      v: number;
      createdAt: string;
    };
    const buffer = Buffer.from(envelope.ct, 'base64');
    buffer[0] = buffer[0]! ^ 0xff;
    envelope.ct = buffer.toString('base64');
    expect(() => decryptSecret(JSON.stringify(envelope), config)).toThrow(/decryption failed/i);
  });

  it('supports key rotation and reports when rotation is needed', () => {
    const config = testConfig({ APP_ENCRYPTION_KEY_ID: 'k1' });
    const envelope = encryptSecret('rotation-secret', config);
    expect(needsKeyRotation(envelope, config)).toBe(false);
    const rotated = testConfig({ APP_ENCRYPTION_KEY_ID: 'k2' });
    expect(needsKeyRotation(envelope, rotated)).toBe(true);
    expect(() => decryptSecret(envelope, rotated)).toThrow(/not configured/);
  });
});

describe('canonical JSON and audit hash', () => {
  it('is stable regardless of object key order', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
    expect(canonicalJson({ a: [1, { d: 4, c: 3 }] })).toBe(canonicalJson({ a: [1, { c: 3, d: 4 }] }));
  });

  it('changes when payload or previous hash changes', () => {
    const payload = { action: 'test', at: '2026-01-01T00:00:00.000Z' };
    expect(auditHash('GENESIS', payload)).toBe(auditHash('GENESIS', payload));
    expect(auditHash('GENESIS', payload)).not.toBe(auditHash('other', payload));
    expect(auditHash('GENESIS', { ...payload, action: 'other' })).not.toBe(auditHash('GENESIS', payload));
  });

  it('compares strings in constant time', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'ab')).toBe(false);
  });
});
