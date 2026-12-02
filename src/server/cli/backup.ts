import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../config.js';
import { backupDatabase, closeDatabase, openDatabase } from '../db/index.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.dbPath);
  try {
    const file = await backupDatabase(db, config.backupDir, 'manual');
    const stat = fs.statSync(file);
    const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const counts = {
      users: (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c,
      workflows: (db.prepare('SELECT COUNT(*) AS c FROM workflows').get() as { c: number }).c,
      executions: (db.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number }).c,
      auditEntries: (db.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }).c,
    };
    const manifest = {
      createdAt: new Date().toISOString(),
      sourceDatabase: config.dbPath,
      backupFile: path.basename(file),
      sizeBytes: stat.size,
      sha256,
      integrity: 'ok',
      migrations: db.prepare('SELECT name, applied_at FROM schema_migrations ORDER BY id').all(),
      counts,
      encryptionKeyId: config.activeKeyId,
      note: 'Credentials in this backup are encrypted with APP_ENCRYPTION_KEY(S). Store the key separately from the backup.',
    };
    const manifestPath = `${file}.manifest.json`;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    console.log(`Backup created: ${file}`);
    console.log(`Manifest:       ${manifestPath}`);
    console.log(`SHA-256:        ${sha256}`);
    console.log(`Rows:           ${JSON.stringify(counts)}`);
  } finally {
    closeDatabase(db);
  }
}

main().catch((err) => {
  console.error('Backup failed:', err);
  process.exit(1);
});
