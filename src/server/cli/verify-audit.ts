import 'dotenv/config';
import { loadConfig } from '../config.js';
import { closeDatabase, openDatabase } from '../db/index.js';
import { verifyAuditChain, configureAuditFromConfig } from '../services/audit.js';

const config = loadConfig();
const db = openDatabase(config.dbPath);
configureAuditFromConfig(db, config);
try {
  const result = verifyAuditChain(db);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    console.error(
      `Audit chain verification FAILED at entry ${result.brokenAtId}: ${result.reason}. Investigate database access.`,
    );
    process.exitCode = 2;
  } else {
    console.log(`Audit chain verified: ${result.checked} entries, ${result.gaps} gap(s).`);
  }
} finally {
  closeDatabase(db);
}
