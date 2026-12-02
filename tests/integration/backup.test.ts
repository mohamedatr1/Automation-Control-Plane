import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { createHarness, type TestHarness } from '../helpers/harness';
import { backupDatabase, closeDatabase, openDatabase } from '../../src/server/db/index';
import { ingestWorkflowPage } from '../../src/server/services/ingest';
import { recordAudit } from '../../src/server/services/audit';

let h: TestHarness;
beforeEach(() => {
  h = createHarness();
});
afterEach(() => h.cleanup());

describe('database backup and restore', () => {
  it('creates an integrity-checked backup containing committed rows', async () => {
    ingestWorkflowPage(h.ctx, h.connection, [
      {
        id: 'wf-backup',
        name: 'Backup Workflow',
        active: true,
        archived: false,
        createdAt: null,
        updatedAt: null,
        versionId: null,
        nodes: [{ id: '1', name: 'Trigger', type: 'n8n-nodes-base.webhook', disabled: false }],
        connections: {},
        tags: [],
      },
    ]);
    recordAudit(h.ctx.db, { type: 'system', id: null, label: 'test', ipHash: null }, 'backup.test', {});
    const file = await backupDatabase(h.ctx.db, h.ctx.config.backupDir, 'test');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).size).toBeGreaterThan(0);

    const copy = new Database(file, { readonly: true });
    try {
      expect(copy.pragma('integrity_check', { simple: true })).toBe('ok');
      const workflows = copy.prepare('SELECT COUNT(*) AS c FROM workflows').get() as { c: number };
      const audit = copy.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number };
      expect(workflows.c).toBe(1);
      expect(audit.c).toBe(1);
      expect(copy.prepare("SELECT name FROM sqlite_master WHERE name = 'schema_migrations'").get()).toBeTruthy();
    } finally {
      copy.close();
    }
  });

  it('can restore a backup into a fresh database file', async () => {
    ingestWorkflowPage(h.ctx, h.connection, [
      {
        id: 'wf-restore',
        name: 'Restore Workflow',
        active: true,
        archived: false,
        createdAt: null,
        updatedAt: null,
        versionId: null,
        nodes: [],
        connections: {},
        tags: [],
      },
    ]);
    const file = await backupDatabase(h.ctx.db, h.ctx.config.backupDir, 'restore');
    const restoredPath = `${file}.restored`;
    fs.copyFileSync(file, restoredPath);
    const restored = openDatabase(restoredPath);
    try {
      expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
      const row = restored.prepare('SELECT provider_workflow_id FROM workflows').get() as {
        provider_workflow_id: string;
      };
      expect(row.provider_workflow_id).toBe('wf-restore');
      // Encrypted credentials remain decryptable only with the original key;
      // the restore path itself must not rewrite them.
      const connection = restored.prepare('SELECT secret_ciphertext FROM connections').get() as {
        secret_ciphertext: string;
      };
      expect(connection.secret_ciphertext).toContain('"v":1');
    } finally {
      closeDatabase(restored);
      fs.rmSync(restoredPath, { force: true });
      fs.rmSync(`${restoredPath}-wal`, { force: true });
      fs.rmSync(`${restoredPath}-shm`, { force: true });
    }
  });
});
