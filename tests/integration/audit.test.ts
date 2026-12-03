import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type TestHarness } from '../helpers/harness';
import { configureAuditKeys, recordAudit, verifyAuditChain } from '../../src/server/services/audit';

let h: TestHarness;
beforeEach(() => {
  h = createHarness();
});
afterEach(() => h.cleanup());

describe('audit integrity', () => {
  it('chains entries and verifies a valid chain', () => {
    const actor = { type: 'user' as const, id: h.admin.id, label: h.admin.name, ipHash: null };
    recordAudit(h.ctx.db, actor, 'test.one', { targetType: 'test', targetId: '1', metadata: { a: 1 } });
    recordAudit(h.ctx.db, actor, 'test.two', { targetType: 'test', targetId: '2', metadata: { b: 2 } });
    const verification = verifyAuditChain(h.ctx.db);
    expect(verification.ok).toBe(true);
    expect(verification.checked).toBe(2);
    expect(verification.gaps).toBe(0);
  });

  it('prevents updates and deletes through normal SQL', () => {
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.one', {});
    expect(() => h.ctx.db.prepare("UPDATE audit_log SET action = 'tampered'").run()).toThrow(
      /append-only/i,
    );
    expect(() => h.ctx.db.prepare('DELETE FROM audit_log').run()).toThrow(/append-only/i);
  });

  it('detects a tampered entry after the protection trigger is bypassed by a privileged actor', () => {
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.one', {});
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.two', {});
    h.ctx.db.exec('DROP TRIGGER audit_log_no_update');
    h.ctx.db.prepare("UPDATE audit_log SET actor_label = 'Mallory' WHERE id = 1").run();
    const verification = verifyAuditChain(h.ctx.db);
    expect(verification.ok).toBe(false);
    expect(verification.brokenAtId).toBe(1);
    expect(verification.reason).toMatch(/hash mismatch/i);
  });

  it('detects a deleted entry as a broken link', () => {
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.one', {});
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.two', {});
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'test.three', {});
    h.ctx.db.exec('DROP TRIGGER audit_log_no_delete');
    h.ctx.db.prepare('DELETE FROM audit_log WHERE id = 2').run();
    const verification = verifyAuditChain(h.ctx.db);
    expect(verification.ok).toBe(false);
    expect(verification.brokenAtId).toBe(3);
  });

  it('records redacted metadata rather than secrets', () => {
    recordAudit(h.ctx.db, { type: 'user', id: h.admin.id, label: h.admin.name, ipHash: null }, 'test.secret', {
      metadata: {
        apiKey: 'super-secret',
        nested: { authorization: 'Bearer abcdefghijklmnop', keep: 'visible' },
      },
    });
    const row = h.ctx.db.prepare('SELECT metadata_json FROM audit_log ORDER BY id DESC LIMIT 1').get() as {
      metadata_json: string;
    };
    expect(row.metadata_json).toContain('[REDACTED]');
    expect(row.metadata_json).not.toContain('super-secret');
    expect(row.metadata_json).not.toContain('abcdefghijklmnop');
    expect(row.metadata_json).toContain('visible');
  });

  it('uses HMAC keys and supports key rotation', () => {
    const oldKey = Buffer.alloc(32, 1);
    const newKey = Buffer.alloc(32, 2);
    configureAuditKeys(h.ctx.db, { keys: { old: oldKey }, activeKeyId: 'old' });
    const actor = { type: 'system' as const, id: null, label: 'test', ipHash: null };
    recordAudit(h.ctx.db, actor, 'test.old_key', {});
    configureAuditKeys(h.ctx.db, { keys: { old: oldKey, new: newKey }, activeKeyId: 'new' });
    recordAudit(h.ctx.db, actor, 'test.new_key', {});
    const versions = h.ctx.db
      .prepare('SELECT hash_version, key_id FROM audit_log ORDER BY id')
      .all() as Array<{ hash_version: string; key_id: string }>;
    expect(versions.map((v) => v.key_id)).toEqual(['old', 'new']);
    expect(versions.every((v) => v.hash_version === 'hmac-sha256:v1')).toBe(true);
    expect(verifyAuditChain(h.ctx.db).ok).toBe(true);

    configureAuditKeys(h.ctx.db, { keys: { new: newKey }, activeKeyId: 'new' });
    const missingKey = verifyAuditChain(h.ctx.db);
    expect(missingKey.ok).toBe(false);
    expect(missingKey.reason).toMatch(/Missing audit key/);
  });

  it('detects tail truncation against an anchored head', () => {
    const actor = { type: 'system' as const, id: null, label: 'test', ipHash: null };
    recordAudit(h.ctx.db, actor, 'test.one', {});
    recordAudit(h.ctx.db, actor, 'test.two', {});
    const head = h.ctx.db.prepare('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1').get() as {
      id: number;
      hash: string;
    };
    h.ctx.db
      .prepare(
        `INSERT INTO audit_anchors
         (id, organization_id, sequence, head_id, head_hash, key_id, payload_json, status, attempts, created_at, anchored_at)
         VALUES ('anc_test', 'default', 1, ?, ?, 'test', '{}', 'anchored', 1, ?, ?)`,
      )
      .run(head.id, head.hash, new Date().toISOString(), new Date().toISOString());
    h.ctx.db.exec('DROP TRIGGER audit_log_no_delete');
    h.ctx.db.prepare('DELETE FROM audit_log WHERE id = ?').run(head.id);
    const verification = verifyAuditChain(h.ctx.db);
    expect(verification.ok).toBe(false);
    expect(verification.anchorOk).toBe(false);
    expect(verification.reason).toMatch(/Anchored audit head/);
  });
});
