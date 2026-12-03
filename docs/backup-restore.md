# Backup and restore

SQLite with WAL is backed up through the driver's online backup API. The backup command verifies the integrity of the produced copy, not just the live database.

## Create a backup

```bash
npm run backup
```

Outputs:

- `backups/acp-<timestamp>-manual.db`
- `backups/acp-<timestamp>-manual.db.manifest.json`

The manifest records:

- source path, size, SHA-256 of the backup file;
- SQLite integrity result (`ok`);
- applied migrations;
- row counts for users/workflows/executions/audit;
- active encryption key ID and a warning that credentials need the key.

Example:

```json
{
  "createdAt": "2026-12-02T12:00:00.000Z",
  "backupFile": "acp-2026-12-02T12-00-00-000Z-manual.db",
  "sizeBytes": 4829184,
  "sha256": "…",
  "integrity": "ok",
  "migrations": [{ "name": "001_init.sql", "applied_at": "…" }],
  "counts": { "users": 4, "workflows": 82, "executions": 19344, "auditEntries": 2180 },
  "encryptionKeyId": "k1"
}
```

Backups can run while the service is running. They are point-in-time and transactionally consistent.

## Protect backups

- Encrypt backups at rest and restrict access.
- Store `APP_ENCRYPTION_KEY` **separately** from backups. Without it, provider credentials cannot be decrypted after restore.
- Store `AUDIT_HMAC_KEY` (and any rotation keys in `AUDIT_HMAC_KEYS`) separately as well. A restored database with a different/missing audit key fails keyed-chain verification instead of silently passing.
- External audit anchors live outside the backup; after restore, verify the restored head against the anchor sink if one is configured.
- Keep the previous backup before an upgrade (`pre-migrate`) and before a restore (`pre-restore`).
- Test a restore quarterly, not only when you need it.

## Restore

Stop the service first. The command refuses if `data/acp.pid` points to a live process.

```bash
sudo systemctl stop automation-control-plane
cd /opt/automation-control-plane
sudo -u acp npm run restore -- ./backups/acp-2026-12-02T12-00-00-000Z-manual.db
sudo systemctl start automation-control-plane
```

The restore command:

1. verifies the source file's SQLite integrity and presence of `schema_migrations`;
2. backs up the current database to `BACKUP_DIR` with a `pre-restore` label;
3. replaces the database and removes stale `-wal`/`-shm` files;
4. re-opens the restored database, runs an integrity check and applies any newer migrations;
5. prints row counts and a reminder about the encryption key.

It does not restore external archives from `ARCHIVE_DIR`. Retention archives are JSONL evidence exports, not part of the live database.

## Verification

```bash
npm run verify:audit
```

Expected: `ok: true`, entries checked, zero gaps. If the chain is broken, preserve the database for investigation before restarting writes.

`GET /api/v1/system/status` shows database size, WAL size and integrity. Backups are not exposed through the API; they are an operator action.

## Restore drill (safe, non-production)

```bash
cp data/acp.db /tmp/acp-drill.db
# run backup against the copy or use an existing backup
DATABASE_PATH=/tmp/acp-drill.db npm run backup
# inspect the backup with sqlite3 or the restore command into a throwaway path
```

The automated test `tests/integration/backup.test.ts` performs this drill in CI on every run:

- creates a database with workflows and audit rows;
- calls `backupDatabase`, checks integrity and committed rows in the copy;
- copies the backup to a new path, opens it, verifies integrity and unchanged ciphertext envelopes.

## Retention vs backups

Retention deletes old executions by policy (`EXECUTION_RETENTION_DAYS`). Backups retain whatever existed when they were taken. If execution history is required for years, archive backups accordingly or enable `ARCHIVE_BEFORE_DELETE` and ship JSONL archives to durable storage.

Audit history is never deleted by retention. Incident events are never deleted by application code.

## RPO and RTO

This release does not implement continuous replication. A daily backup gives an RPO of up to 24 hours. For tighter RPO, schedule the backup more frequently; the online backup API is safe while the service runs. RTO is roughly the time to stop the service, copy the file and restart. Document and rehearse your own targets.
