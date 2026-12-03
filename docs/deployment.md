# Deployment guide

This product is a self-hosted Node.js service. Docker is optional and not required. The reference deployment is a single Linux host with Node.js 24, a local disk for SQLite, systemd and a TLS reverse proxy.

## Requirements

- Node.js **24+** and npm 11+
- 1 CPU / 1 GB RAM minimum for a modest estate; 2 vCPU / 2 GB is comfortable
- Local SSD for `DATABASE_PATH` (do not put SQLite on NFS/SMB)
- A TLS terminator (Caddy, nginx, Traefik, or a load balancer)
- Outbound HTTPS to each n8n instance and notification endpoint
- `APP_ENCRYPTION_KEY` stored in a secret manager or root-readable environment file

## 1. Install

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin acp
sudo -u acp -H bash
git clone <repository-url> /opt/automation-control-plane
cd /opt/automation-control-plane
npm ci
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
# Put the value in APP_ENCRYPTION_KEY in .env
npm run build
npm run migrate
```

Node dev dependencies are intentionally kept: the operational CLI (`migrate`, `backup`, `restore`, `verify:audit`, `seed:demo`) runs through `tsx`. If you prune dev dependencies, invoke equivalent built tooling or keep a separate operations environment.

Run the service as the `acp` user. Ensure `data/`, `backups/` and `archives/` are writable by that user and not world-readable.

## 2. Production environment

Minimum production `.env`:

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=4000
APP_ORIGIN=https://control.example.com
COOKIE_SECURE=true
DATABASE_PATH=/var/lib/acp/acp.db
BACKUP_DIR=/var/lib/acp/backups
ARCHIVE_DIR=/var/lib/acp/archives
MIGRATE_ON_START=false
APP_ENCRYPTION_KEY=<32-byte-base64>
APP_ENCRYPTION_KEY_ID=k1
AUDIT_HMAC_KEY=<separate-32-byte-base64>
AUDIT_HMAC_KEY_ID=audit-v1
# Optional external anchor sink (independent append-only destination)
AUDIT_ANCHOR_URL=https://anchor.example.com/audit-heads
AUDIT_ANCHOR_SECRET=<32+-char-hmac-secret>
AUDIT_ANCHOR_KEY_ID=anchor-v1
API_TOKEN_DEFAULT_DAYS=30
API_TOKEN_MAX_DAYS=365
SETUP_TOKEN=<long-random-one-time-token>
TRUST_PROXY=true
TRUST_PROXY_HOPS=1
TRUST_PROXY_ADDRESSES=127.0.0.1
ALLOW_PRIVATE_NETWORK=true       # only if n8n is on a private network
ALLOW_INSECURE_HTTP=false
```

`SETUP_TOKEN` is mandatory in production. Remove it or rotate it after setup; setup is closed permanently once the first user exists.

`AUDIT_HMAC_KEY` must live outside SQLite and be backed up separately. If it is omitted, a domain-separated key is derived from the encryption key ring; a dedicated key is preferred. Configure `AUDIT_ANCHOR_URL`/`AUDIT_ANCHOR_SECRET` to enable external anchoring; without it, anchors remain pending and external tamper resistance is not verified.

API tokens have mandatory expiry and require the current password to create or rotate. Legacy non-expiring tokens are migrated with a 90-day transition expiry measured from the upgrade and flagged in the console/admin API; rotate them before the deadline.

If n8n is public SaaS, keep `ALLOW_PRIVATE_NETWORK=false`. If n8n is self-hosted inside your network, set it to `true` and restrict who can create connections (managers only). Document this exception in your security file.

## 3. systemd unit

```ini
[Unit]
Description=Automation Control Plane
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=acp
Group=acp
WorkingDirectory=/opt/automation-control-plane
EnvironmentFile=/opt/automation-control-plane/.env
ExecStart=/usr/bin/node dist/server/index.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=30
KillSignal=SIGTERM
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/acp /opt/automation-control-plane/data
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now automation-control-plane
curl -fsS http://127.0.0.1:4000/api/health
```

The process writes `data/acp.pid` relative to the working directory and refuses to start if another live process owns the same working directory. Do not run two writers against one SQLite file. Two independent instances with different databases must use separate working directories (or set `ACP_ALLOW_MULTI_PROCESS=true` only when you understand the implication).

## 4. TLS reverse proxy

Caddy example:

```caddyfile
control.example.com {
  encode gzip
  reverse_proxy 127.0.0.1:4000 {
    header_up X-Forwarded-For {remote_host}
    header_up X-Forwarded-Proto {scheme}
  }
  header {
    Strict-Transport-Security "max-age=31536000; includeSubDomains"
  }
}
```

nginx example:

```nginx
server {
  listen 443 ssl http2;
  server_name control.example.com;
  client_max_body_size 1m;

  location / {
    proxy_pass http://127.0.0.1:4000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Set `TRUST_PROXY=true` only when the proxy is trusted and directly reachable. Set `TRUST_PROXY_HOPS` to the exact number of trusted proxies and `TRUST_PROXY_ADDRESSES` to the proxy's exact IP (loopback is allowed automatically), and make the proxy overwrite `X-Forwarded-For` (do not append client-supplied values). Set `APP_ORIGIN` to the external HTTPS origin; otherwise CSRF origin checks reject browser mutations.

## 5. First-run setup

1. Open `https://control.example.com`.
2. Enter the `SETUP_TOKEN` value when prompted.
3. Create the administrator, team and first environment.
4. Connect n8n (manager role required) and run **Test** + **Sync now**.
5. Create users under **Settings → Users**, assign environment roles, and configure approval policy.
6. Add a Slack or generic webhook channel and send a test.
7. Remove/rotate `SETUP_TOKEN` from the environment after setup.

## 6. Upgrade procedure

```bash
sudo systemctl stop automation-control-plane
cd /opt/automation-control-plane
sudo -u acp npm run backup
sudo -u acp git fetch --all && sudo -u acp git checkout <tag>
sudo -u acp npm ci
sudo -u acp npm run build
sudo -u acp npm run migrate       # fails on modified/unknown applied migrations
sudo systemctl start automation-control-plane
curl -fsS http://127.0.0.1:4000/api/health
```

Migrations are immutable. If an applied migration checksum changed, startup fails rather than silently corrupting the schema. A database from a newer release is refused (downgrade guard).

`npm start` runs the bundled server. `MIGRATE_ON_START=false` is recommended so migrations are an explicit deploy step; if you enable it, the configured pre-migration backup is taken and verified first.

## 7. Backups

Schedule the backup command and monitor its exit code:

```cron
15 2 * * * cd /opt/automation-control-plane && sudo -u acp /usr/bin/npm run backup >> /var/log/acp-backup.log 2>&1
```

Store backups encrypted at rest, separately from `APP_ENCRYPTION_KEY`. A backup without the key cannot decrypt provider credentials. See [backup-restore.md](backup-restore.md).

## 8. Scaling and the SQLite decision

SQLite was selected because:

- the product is a self-hosted control plane, not a high-QPS transaction system;
- it removes database operations from small-team deployments;
- WAL provides safe concurrent readers, real transactions and integrity constraints;
- 20k executions / 200 workflows benchmark at sub-50ms list/health queries and ~450ms for a 30-day report in the included performance test;
- 50k executions / 50 workflows soak at ~53ms list, ~55ms health, ~389ms report, ~137MB RSS, ~37MB SQLite;
- backups are a single verified file, and restore is auditable.

Limits:

- one writer process; do not run horizontal replicas against a shared file;
- very large estates (millions of executions, many concurrent syncs) should migrate to PostgreSQL. The repository isolates SQL behind services and migrations; the migration is substantial but not architecturally blocking;
- in-process rate limiting and login lockout coordination do not span processes.

To run the API and worker separately today, set `WORKER_ENABLED=false` on the web node and run a second process with the same database and `WORKER_ENABLED=true` only if both are on the same host and the lock file limitation is understood. That split is **not** recommended for production; run one process.

## 9. Health and monitoring

- `GET /api/health` — public, minimal: DB check, worker heartbeat, version.
- `GET /api/v1/system/status` — admin: DB size/integrity, queue counts, dead jobs, sync history, deployment posture.
- Dead-letter jobs appear in the UI and system status. Alerts on sync failure surface credential/network drift.
- Structured JSON logs go to stdout. Redaction covers credentials and cookies. Do not add request-body logging.

## 10. Retention and disk

- `EXECUTION_RETENTION_DAYS` (default 90) — old executions are archived to JSONL if enabled, then deleted in batches.
- Notification history defaults to 90 days.
- Audit history is never deleted by the retention job.
- Plan disk for the execution volume; SQLite does not shrink automatically. `VACUUM` requires stopping writes and is an operator decision.
