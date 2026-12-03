import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { backupDatabase, closeDatabase, openDatabase, runMigrations, listMigrations } from './db/index.js';
import { createLogger } from './lib/logger.js';
import { closeEgressAgents } from './lib/egress.js';
import { buildServer } from './api/server.js';
import { Worker, startWorkerAudit } from './worker.js';

const LOCK_FILE = path.join(process.cwd(), 'data', 'acp.pid');

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config);
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  if (process.env.ACP_ALLOW_MULTI_PROCESS !== 'true' && fs.existsSync(LOCK_FILE)) {
    const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        throw new Error(
          `Another control plane process appears to be running (pid ${pid}). ` +
            'Use one process per SQLite database, or set ACP_ALLOW_MULTI_PROCESS=true only if you know the implications.',
        );
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Another control plane')) throw err;
        // stale lock
      }
    }
  }
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  fs.writeFileSync(LOCK_FILE, String(process.pid));

  const db = openDatabase(config.dbPath);
  const ctx = { db, config, log };
  const { configureAuditFromConfig } = await import('./services/audit.js');
  configureAuditFromConfig(db, config);

  const pending = fs.existsSync(config.migrationsDir) ? listMigrations(config.migrationsDir) : [];
  const appliedCount = (() => {
    try {
      return (db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get() as { c: number }).c;
    } catch {
      return 0;
    }
  })();
  if (config.migrateOnStart) {
    if (appliedCount > 0 && pending.length > appliedCount && config.backupBeforeMigrate) {
      try {
        const file = await backupDatabase(db, config.backupDir, 'pre-migrate');
        log.info({ file }, 'database backup created before migration');
      } catch (err) {
        log.error({ err }, 'pre-migration backup failed; refusing to migrate');
        throw err;
      }
    }
    const result = runMigrations(db, config.migrationsDir);
    if (result.applied.length > 0) log.info({ applied: result.applied }, 'database migrations applied');
  } else {
    log.warn('MIGRATE_ON_START=false; database migrations were not applied at boot');
  }

  if (config.allowPrivateNetwork) {
    log.warn(
      'ALLOW_PRIVATE_NETWORK=true: provider and webhook URLs may target private networks. Keep the console on a trusted network.',
    );
  }
  if (config.allowInsecureHttp) {
    log.warn('ALLOW_INSECURE_HTTP=true: plaintext provider/webhook URLs are permitted (development only).');
  }

  const app = await buildServer(ctx);
  const worker = new Worker(ctx);
  if (config.worker.enabled) {
    await worker.start();
    startWorkerAudit(ctx);
  }
  try {
    await app.listen({ port: config.port, host: config.host });
    log.info(
      { port: config.port, host: config.host, db: config.dbPath, worker: config.worker.enabled },
      'Automation Control Plane listening',
    );
  } catch (err) {
    log.error({ err }, 'failed to start HTTP server');
    await worker.stop();
    closeDatabase(db);
    throw err;
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    const force = setTimeout(() => {
      log.error('graceful shutdown timed out');
      process.exit(1);
    }, 15_000);
    force.unref();
    try {
      await worker.stop();
      await app.close();
      await closeEgressAgents();
      closeDatabase(db);
      fs.rmSync(LOCK_FILE, { force: true });
      clearTimeout(force);
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled promise rejection'));
  process.on('uncaughtException', (err) => log.error({ err }, 'uncaught exception'));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('Fatal startup error:', err);
  process.exit(1);
});
