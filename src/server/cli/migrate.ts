import 'dotenv/config';
import { loadConfig } from '../config.js';
import { closeDatabase, openDatabase, runMigrations } from '../db/index.js';

const config = loadConfig();
const db = openDatabase(config.dbPath);
try {
  const result = runMigrations(db, config.migrationsDir);
  if (result.applied.length === 0) {
    console.log(`Database is up to date (${result.alreadyApplied} migrations applied).`);
  } else {
    console.log(`Applied ${result.applied.length} migration(s):`);
    for (const name of result.applied) console.log(`  - ${name}`);
  }
} finally {
  closeDatabase(db);
}
