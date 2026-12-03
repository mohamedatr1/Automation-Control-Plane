import { createHmac } from 'node:crypto';
import type { DB } from '../db/index.js';
import { auditHash, canonicalJson } from '../lib/crypto.js';
import { deepRedact } from '../lib/redact.js';
import { nowIso } from '../lib/time.js';

export interface AuditKeyring {
  keys: Record<string, Buffer>;
  activeKeyId: string;
}

const keyrings = new WeakMap<DB, AuditKeyring>();

/** Configure the keyed audit signer for this database handle. */
export function configureAuditKeys(db: DB, keyring: AuditKeyring): void {
  if (!keyring.keys[keyring.activeKeyId]) {
    throw new Error(`Active audit key "${keyring.activeKeyId}" is not configured`);
  }
  keyrings.set(db, keyring);
}

function auditHmac(key: Buffer, prevHash: string, payload: unknown): string {
  return createHmac('sha256', key).update(`${prevHash}.${canonicalJson(payload)}`).digest('hex');
}

export interface AuditActor {
  type: 'user' | 'system' | 'api';
  id?: string | null;
  label: string;
  ipHash?: string | null;
}

export interface AuditInput {
  targetType?: string | null;
  targetId?: string | null;
  environmentId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AuditRow {
  id: number;
  at: string;
  actor_type: 'user' | 'system' | 'api';
  actor_id: string | null;
  actor_label: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  environment_id: string | null;
  ip_hash: string | null;
  metadata_json: string;
  prev_hash: string;
  hash: string;
  hash_version: string;
  key_id: string | null;
  anchor_state: string;
  anchored_at: string | null;
}

export function configureAuditFromConfig(
  db: DB,
  config: { auditKeys: Record<string, Buffer>; activeAuditKeyId: string },
): void {
  configureAuditKeys(db, { keys: config.auditKeys, activeKeyId: config.activeAuditKeyId });
}

export function recordAudit(db: DB, actor: AuditActor, action: string, input: AuditInput = {}): number {
  const metadata = deepRedact(input.metadata ?? {}) as Record<string, unknown>;
  const at = nowIso();
  const payload = {
    at,
    actorType: actor.type,
    actorId: actor.id ?? null,
    actorLabel: actor.label,
    action,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    environmentId: input.environmentId ?? null,
    metadata,
  };
  const ring = keyrings.get(db);
  const hashVersion = ring ? 'hmac-sha256:v1' : 'sha256';
  const keyId = ring?.activeKeyId ?? null;
  const tx = db.transaction(() => {
    const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as
      | { hash: string }
      | undefined;
    const prevHash = last?.hash ?? 'GENESIS';
    const hash = ring
      ? auditHmac(ring.keys[ring.activeKeyId]!, prevHash, payload)
      : auditHash(prevHash, payload);
    const result = db
      .prepare(
        `INSERT INTO audit_log
         (at, actor_type, actor_id, actor_label, action, target_type, target_id, environment_id, ip_hash,
          metadata_json, prev_hash, hash, hash_version, key_id, anchor_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local')`,
      )
      .run(
        at,
        actor.type,
        actor.id ?? null,
        actor.label,
        action,
        input.targetType ?? null,
        input.targetId ?? null,
        input.environmentId ?? null,
        actor.ipHash ?? null,
        canonicalJson(metadata),
        prevHash,
        hash,
        hashVersion,
        keyId,
      );
    return Number(result.lastInsertRowid);
  });
  return tx.immediate();
}

export interface AuditVerification {
  ok: boolean;
  checked: number;
  brokenAtId: number | null;
  reason: string | null;
  gaps: number;
  keyed: boolean;
  anchoredHeadId: number | null;
  anchorOk: boolean;
  anchorReason: string | null;
}

interface AnchorHeadRow {
  head_id: number;
  head_hash: string;
  key_id: string;
  external_ref: string | null;
}

function verifyAnchor(db: DB): { anchoredHeadId: number | null; ok: boolean; reason: string | null } {
  const anchor = db
    .prepare(
      `SELECT head_id, head_hash, key_id, external_ref FROM audit_anchors
       WHERE status = 'anchored' ORDER BY sequence DESC LIMIT 1`,
    )
    .get() as AnchorHeadRow | undefined;
  if (!anchor) return { anchoredHeadId: null, ok: true, reason: 'No external anchor recorded' };
  const row = db.prepare('SELECT id, hash FROM audit_log WHERE id = ?').get(anchor.head_id) as
    | { id: number; hash: string }
    | undefined;
  if (!row) {
    return {
      anchoredHeadId: anchor.head_id,
      ok: false,
      reason: 'Anchored audit head is missing; the database may have been rolled back or truncated',
    };
  }
  if (row.hash !== anchor.head_hash) {
    return {
      anchoredHeadId: anchor.head_id,
      ok: false,
      reason: 'Anchored audit head hash does not match the database',
    };
  }
  const current = db.prepare('SELECT MAX(id) AS id FROM audit_log').get() as { id: number | null };
  if ((current.id ?? 0) < anchor.head_id) {
    return {
      anchoredHeadId: anchor.head_id,
      ok: false,
      reason: 'Current audit head is behind the anchored head; tail deletion or rollback detected',
    };
  }
  return { anchoredHeadId: anchor.head_id, ok: true, reason: null };
}

/**
 * Recompute the hash chain from genesis. HMAC-signed entries require the
 * configured audit key for that key ID. Legacy SHA-256 entries remain
 * verifiable so existing databases can migrate without rewriting history.
 */
export function verifyAuditChain(db: DB): AuditVerification {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all() as AuditRow[];
  const ring = keyrings.get(db);
  let prevHash = 'GENESIS';
  let expectedId = rows[0]?.id ?? 1;
  let gaps = 0;
  for (const row of rows) {
    if (row.id !== expectedId) gaps += 1;
    expectedId = row.id + 1;
    let metadata: Record<string, unknown>;
    try {
      metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        checked: 0,
        brokenAtId: row.id,
        reason: 'Audit metadata is not valid JSON',
        gaps,
        keyed: Boolean(ring),
        anchoredHeadId: null,
        anchorOk: false,
        anchorReason: 'Audit chain is invalid',
      };
    }
    const payload = {
      at: row.at,
      actorType: row.actor_type,
      actorId: row.actor_id,
      actorLabel: row.actor_label,
      action: row.action,
      targetType: row.target_type,
      targetId: row.target_id,
      environmentId: row.environment_id,
      metadata,
    };
    let expected: string;
    if (row.hash_version.startsWith('hmac-sha256')) {
      const key = row.key_id && ring ? ring.keys[row.key_id] : undefined;
      if (!key) {
        return {
          ok: false,
          checked: row.id,
          brokenAtId: row.id,
          reason: `Missing audit key "${row.key_id ?? 'unknown'}" for keyed entry`,
          gaps,
          keyed: Boolean(ring),
          anchoredHeadId: null,
          anchorOk: false,
          anchorReason: 'Audit chain is invalid',
        };
      }
      expected = auditHmac(key, prevHash, payload);
    } else {
      expected = auditHash(prevHash, payload);
    }
    if (expected !== row.hash) {
      return {
        ok: false,
        checked: row.id,
        brokenAtId: row.id,
        reason: row.prev_hash !== prevHash ? 'Hash chain link mismatch' : 'Entry hash mismatch',
        gaps,
        keyed: Boolean(ring),
        anchoredHeadId: null,
        anchorOk: false,
        anchorReason: 'Audit chain is invalid',
      };
    }
    if (row.prev_hash !== prevHash) {
      return {
        ok: false,
        checked: row.id,
        brokenAtId: row.id,
        reason: 'Broken previous-hash link',
        gaps,
        keyed: Boolean(ring),
        anchoredHeadId: null,
        anchorOk: false,
        anchorReason: 'Audit chain is invalid',
      };
    }
    prevHash = row.hash;
  }
  const anchor = verifyAnchor(db);
  return {
    ok: anchor.ok,
    checked: rows.length,
    brokenAtId: null,
    reason: anchor.ok ? null : anchor.reason,
    gaps,
    keyed: Boolean(ring),
    anchoredHeadId: anchor.anchoredHeadId,
    anchorOk: anchor.ok,
    anchorReason: anchor.reason,
  };
}
