import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';

export type DB = Database.Database;

export interface MigrationRecord {
  id: string;
  name: string;
  checksum: string;
  applied_at: string;
}

export function openDatabase(filename: string): DB {
  if (filename !== ':memory:') {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
  }
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  db.pragma('wal_autocheckpoint = 1000');
  return db;
}

export function closeDatabase(db: DB): void {
  if (db.open) {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      /* best effort */
    }
    db.close();
  }
}

function checksum(sql: string): string {
  return createHash('sha256').update(sql).digest('hex');
}

export function listMigrations(dir: string): Array<{ name: string; sql: string; checksum: string }> {
  if (!fs.existsSync(dir)) throw new Error(`Migrations directory not found: ${dir}`);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => {
      const sql = fs.readFileSync(path.join(dir, name), 'utf8');
      return { name, sql, checksum: checksum(sql) };
    });
}

/** Apply pending migrations atomically, with checksum and downgrade guards. */
export function runMigrations(db: DB, dir: string): { applied: string[]; alreadyApplied: number } {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const migrations = listMigrations(dir);
  const appliedRows = db
    .prepare('SELECT id, name, checksum, applied_at FROM schema_migrations ORDER BY id')
    .all() as MigrationRecord[];
  const appliedByName = new Map(appliedRows.map((r) => [r.name, r]));

  for (const row of appliedRows) {
    const file = migrations.find((m) => m.name === row.name);
    if (!file) {
      throw new Error(
        `Database contains migration "${row.name}" which is missing from ${dir}. ` +
          'Refusing to start against a schema from a newer release.',
      );
    }
    if (file.checksum !== row.checksum) {
      throw new Error(
        `Applied migration "${row.name}" has been modified (checksum mismatch). ` +
          'Migrations are immutable; add a new migration instead.',
      );
    }
  }

  const applied: string[] = [];
  for (const m of migrations) {
    if (appliedByName.has(m.name)) continue;
    const id = m.name.replace(/\.sql$/, '');
    const tx = db.transaction(() => {
      db.exec(m.sql);
      db.prepare(
        'INSERT INTO schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
      ).run(id, m.name, m.checksum, new Date().toISOString());
    });
    tx();
    applied.push(m.name);
  }
  return { applied, alreadyApplied: appliedRows.length };
}

export async function backupDatabase(db: DB, backupDir: string, label = 'manual'): Promise<string> {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeLabel = label.replace(/[^a-z0-9_-]/gi, '-');
  const target = path.join(backupDir, `acp-${stamp}-${safeLabel}.db`);
  await db.backup(target);
  // Integrity-check the produced copy, not just the live database.
  const copy = new Database(target, { readonly: true });
  try {
    const row = copy.pragma('integrity_check', { simple: true });
    if (row !== 'ok') throw new Error(`Backup integrity check failed: ${String(row)}`);
  } finally {
    copy.close();
  }
  return target;
}

export function dbStats(db: DB): {
  pageCount: number;
  sizeBytes: number;
  walSizeBytes: number;
  integrity: string;
} {
  const pageCount = db.pragma('page_count', { simple: true }) as number;
  const pageSize = db.pragma('page_size', { simple: true }) as number;
  const integrity = db.pragma('quick_check', { simple: true }) as string;
  let walSize = 0;
  try {
    const file = db.name;
    if (file && file !== ':memory:') {
      const wal = `${file}-wal`;
      if (fs.existsSync(wal)) walSize = fs.statSync(wal).size;
    }
  } catch {
    /* ignore */
  }
  return { pageCount, sizeBytes: pageCount * pageSize, walSizeBytes: walSize, integrity };
}
