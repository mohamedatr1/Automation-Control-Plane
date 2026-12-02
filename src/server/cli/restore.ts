import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { loadConfig } from '../config.js';
import { backupDatabase, closeDatabase, openDatabase, runMigrations } from '../db/index.js';

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const sourceArg = process.argv[2];
  if (!sourceArg) {
    console.error('Usage: npm run restore -- <path-to-backup.db>');
    process.exit(1);
  }
  const source = path.resolve(sourceArg);
  if (!fs.existsSync(source)) {
    console.error(`Backup file not found: ${source}`);
    process.exit(1);
  }
  if (path.resolve(source) === path.resolve(config.dbPath)) {
    console.error('Source and destination are the same file.');
    process.exit(1);
  }

  const lockFile = path.join(process.cwd(), 'data', 'acp.pid');
  if (fs.existsSync(lockFile)) {
    const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
    if (pid && processAlive(pid)) {
      console.error(`The control plane appears to be running (pid ${pid}). Stop it before restoring.`);
      process.exit(1);
    }
  }

  const check = new Database(source, { readonly: true });
  try {
    const integrity = check.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`Backup integrity check failed: ${String(integrity)}`);
    const tables = check
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
      .get();
    if (!tables) throw new Error('Backup does not contain schema_migrations; refusing to restore.');
    const migrations = check.prepare('SELECT name FROM schema_migrations ORDER BY id').all() as Array<{
      name: string;
    }>;
    console.log(`Verified backup: ${source}`);
    console.log(`Migrations in backup: ${migrations.map((m) => m.name).join(', ') || '(none)'}`);
  } finally {
    check.close();
  }

  const currentExists = fs.existsSync(config.dbPath);
  if (currentExists) {
    const current = openDatabase(config.dbPath);
    try {
      const safety = await backupDatabase(current, config.backupDir, 'pre-restore');
      console.log(`Current database backed up to: ${safety}`);
    } finally {
      closeDatabase(current);
    }
  }

  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  fs.copyFileSync(source, config.dbPath);
  for (const suffix of ['-wal', '-shm']) {
    fs.rmSync(`${config.dbPath}${suffix}`, { force: true });
  }

  const restored = openDatabase(config.dbPath);
  try {
    const integrity = restored.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') throw new Error(`Restored database integrity check failed: ${String(integrity)}`);
    const result = runMigrations(restored, config.migrationsDir);
    if (result.applied.length > 0) {
      console.log(`Applied ${result.applied.length} newer migration(s) after restore.`);
    }
    const counts = {
      users: (restored.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c,
      workflows: (restored.prepare('SELECT COUNT(*) AS c FROM workflows').get() as { c: number }).c,
      executions: (restored.prepare('SELECT COUNT(*) AS c FROM executions').get() as { c: number }).c,
      audit: (restored.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }).c,
    };
    console.log(`Restore complete. Rows: ${JSON.stringify(counts)}`);
    console.log(
      'Make sure APP_ENCRYPTION_KEY (and rotation keys) from the backup period are configured, or provider credentials cannot be decrypted.',
    );
  } finally {
    closeDatabase(restored);
  }
}

main().catch((err) => {
  console.error('Restore failed:', err);
  process.exit(1);
});
