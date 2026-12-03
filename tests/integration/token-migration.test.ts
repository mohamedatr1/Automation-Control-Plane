import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

describe('token lifecycle migration', () => {
  it('gives legacy non-expiring tokens a bounded transition expiry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-migration-'));
    const db = new Database(path.join(dir, 'legacy.db'));
    try {
      db.exec(fs.readFileSync('migrations/001_init.sql', 'utf8'));
      const createdAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
      db.prepare(
        `INSERT INTO users (id, email, name, password_hash, is_admin, is_active, created_at, updated_at)
         VALUES ('usr_1', 'legacy@example.com', 'Legacy', 'hash', 0, 1, ?, ?)`,
      ).run(createdAt, createdAt);
      db.prepare(
        `INSERT INTO api_tokens (id, user_id, name, token_hash, read_only, created_at)
         VALUES ('tok_legacy', 'usr_1', 'Legacy integration', 'hash', 0, ?)`,
      ).run(createdAt);

      db.exec(fs.readFileSync('migrations/002_token_lifecycle.sql', 'utf8'));
      db.exec(fs.readFileSync('migrations/004_legacy_token_transition.sql', 'utf8'));
      const row = db.prepare('SELECT expires_at, legacy, scopes_json FROM api_tokens WHERE id = ?').get(
        'tok_legacy',
      ) as { expires_at: string; legacy: number; scopes_json: string };
      expect(row.legacy).toBe(1);
      expect(row.expires_at).not.toBeNull();
      const expiry = Date.parse(row.expires_at);
      expect(expiry - Date.now()).toBeGreaterThan(89 * 86_400_000);
      expect(expiry - Date.now()).toBeLessThan(91 * 86_400_000);
      expect(row.scopes_json).toBe('[]');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
