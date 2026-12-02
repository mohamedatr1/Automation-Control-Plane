import type { DB } from '../db/index.js';
import { auditHash, canonicalJson } from '../lib/crypto.js';
import { deepRedact } from '../lib/redact.js';
import { nowIso } from '../lib/time.js';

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
  const tx = db.transaction(() => {
    const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as
      | { hash: string }
      | undefined;
    const prevHash = last?.hash ?? 'GENESIS';
    const hash = auditHash(prevHash, payload);
    const result = db
      .prepare(
        `INSERT INTO audit_log
         (at, actor_type, actor_id, actor_label, action, target_type, target_id, environment_id, ip_hash, metadata_json, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
}

/**
 * Recompute the hash chain from genesis. This detects in-place edits and
 * deletions performed by someone with raw database access (a deleted row
 * breaks the prev-hash link at the next row). It cannot detect truncation of
 * the tail; operators should archive/export the head hash separately.
 */
export function verifyAuditChain(db: DB): AuditVerification {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all() as AuditRow[];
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
      return { ok: false, checked: 0, brokenAtId: row.id, reason: 'Audit metadata is not valid JSON', gaps };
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
    const expected = auditHash(prevHash, payload);
    if (expected !== row.hash) {
      return {
        ok: false,
        checked: row.id,
        brokenAtId: row.id,
        reason: row.prev_hash !== prevHash ? 'Hash chain link mismatch' : 'Entry hash mismatch',
        gaps,
      };
    }
    if (row.prev_hash !== prevHash) {
      return { ok: false, checked: row.id, brokenAtId: row.id, reason: 'Broken previous-hash link', gaps };
    }
    prevHash = row.hash;
  }
  return { ok: true, checked: rows.length, brokenAtId: null, reason: null, gaps };
}
