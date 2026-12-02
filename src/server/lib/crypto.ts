import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import type { AppConfig } from '../config.js';
import { AppError } from './errors.js';

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hmacSha256Hex(secret: string | Buffer, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

export function hashIp(ip: string | null | undefined, config: AppConfig): string | null {
  if (!ip) return null;
  return createHmac('sha256', config.encryptionKeys[config.activeKeyId]!)
    .update(ip)
    .digest('hex')
    .slice(0, 32);
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// --- Password hashing (scrypt, OWASP-acceptable memory-hard KDF) -------------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 128 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![n, r, p].every((v) => Number.isInteger(v) && v > 0)) return false;
  try {
    const salt = Buffer.from(parts[4]!, 'base64');
    const expected = Buffer.from(parts[5]!, 'base64');
    const actual = scryptSync(password, salt, expected.length, {
      N: n,
      r,
      p,
      maxmem: 128 * 1024 * 1024,
    });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const COMMON_PASSWORDS = new Set([
  'password',
  'password1',
  'password123',
  'letmein12345',
  'adminadmin',
  'qwertyuiop',
  '123456789012',
  'changeme1234',
]);

export function validatePassword(password: string, email?: string): string | null {
  if (typeof password !== 'string') return 'Password must be a string';
  if (password.length < 12) return 'Password must be at least 12 characters';
  if (password.length > 256) return 'Password must be at most 256 characters';
  if (/^[a-z]+$/i.test(password) && password.length < 20) {
    return 'Use a longer passphrase or a mix of character classes';
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return 'Password is too common';
  if (email) {
    const local = email.split('@')[0]?.toLowerCase();
    if (local && local.length >= 4 && password.toLowerCase().includes(local)) {
      return 'Password must not contain the email name';
    }
  }
  return null;
}

// --- Credential encryption (AES-256-GCM, key-id envelope) -------------------

export interface SecretEnvelope {
  v: 1;
  keyId: string;
  iv: string;
  tag: string;
  ct: string;
  createdAt: string;
}

export function encryptSecret(plaintext: string, config: AppConfig): string {
  const keyId = config.activeKeyId;
  const key = config.encryptionKeys[keyId];
  if (!key) throw new AppError('INTERNAL', `Encryption key ${keyId} is not available`, 500);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`acp:v1:${keyId}`));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const envelope: SecretEnvelope = {
    v: 1,
    keyId,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
    createdAt: new Date().toISOString(),
  };
  return JSON.stringify(envelope);
}

export function decryptSecret(envelopeJson: string, config: AppConfig): string {
  let envelope: SecretEnvelope;
  try {
    envelope = JSON.parse(envelopeJson) as SecretEnvelope;
  } catch {
    throw new AppError('INTERNAL', 'Stored credential is not a valid envelope', 500);
  }
  if (envelope.v !== 1) throw new AppError('INTERNAL', 'Unsupported credential envelope version', 500);
  const key = config.encryptionKeys[envelope.keyId];
  if (!key) {
    throw new AppError(
      'INTERNAL',
      `Credential was encrypted with key "${envelope.keyId}", which is not configured. Add it to APP_ENCRYPTION_KEYS.`,
      500,
    );
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAAD(Buffer.from(`acp:v1:${envelope.keyId}`));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ct, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new AppError('INTERNAL', 'Credential decryption failed (wrong key or tampered ciphertext)', 500);
  }
}

export function needsKeyRotation(envelopeJson: string, config: AppConfig): boolean {
  try {
    const envelope = JSON.parse(envelopeJson) as SecretEnvelope;
    return envelope.keyId !== config.activeKeyId;
  } catch {
    return true;
  }
}

// --- Canonical JSON + audit hashing -----------------------------------------

export function canonicalJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v as object)) return '[circular]';
    seen.add(v as object);
    if (Array.isArray(v)) return v.map(walk);
    const obj = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) out[key] = walk(obj[key]);
    return out;
  };
  return JSON.stringify(walk(value));
}

export function auditHash(prevHash: string, payload: Record<string, unknown>): string {
  return sha256Hex(prevHash + '|' + canonicalJson(payload));
}
