import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .preprocess((v) => {
      if (v === undefined || v === '') return def;
      if (typeof v === 'boolean') return v;
      const s = String(v).toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(s)) return true;
      if (['0', 'false', 'no', 'off'].includes(s)) return false;
      return v;
    }, z.boolean())
    .default(def);

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int(4000, 1, 65535),
  HOST: z.string().default('127.0.0.1'),
  APP_ORIGIN: z.string().url().default('http://localhost:4000'),
  COOKIE_SECURE: bool(false),
  TRUST_PROXY: bool(false),
  DATABASE_PATH: z.string().default('./data/acp.db'),
  BACKUP_DIR: z.string().default('./backups'),
  ARCHIVE_DIR: z.string().default('./archives'),
  MIGRATE_ON_START: bool(true),
  BACKUP_BEFORE_MIGRATE: bool(true),
  APP_ENCRYPTION_KEY: z.string().optional(),
  APP_ENCRYPTION_KEY_ID: z.string().default('k1'),
  APP_ENCRYPTION_KEYS: z.string().optional(),
  SESSION_TTL_HOURS: int(12, 1, 24 * 30),
  API_TOKEN_DEFAULT_DAYS: int(30, 1, 3650),
  API_TOKEN_MAX_DAYS: int(365, 1, 3650),
  LOGIN_MAX_DELAY_SECONDS: int(60, 1, 300),
  LOGIN_IP_LIMIT: int(20, 1, 1000),
  LOGIN_EMAIL_LIMIT: int(10, 1, 1000),
  SETUP_TOKEN: z.string().optional(),
  TRUST_PROXY_HOPS: int(0, 0, 10),
  TRUST_PROXY_ADDRESSES: z.string().default(''),
  ORGANIZATION_ID: z.string().min(1).max(120).default('default'),
  AUDIT_HMAC_KEY: z.string().optional(),
  AUDIT_HMAC_KEY_ID: z.string().min(1).max(64).default('audit-v1'),
  AUDIT_HMAC_KEYS: z.string().optional(),
  AUDIT_ANCHOR_URL: z.string().url().optional(),
  AUDIT_ANCHOR_SECRET: z.string().min(16).max(500).optional(),
  AUDIT_ANCHOR_KEY_ID: z.string().min(1).max(64).default('anchor-v1'),
  AUDIT_ANCHOR_TIMEOUT_MS: int(10000, 1000, 120000),
  ALLOW_INSECURE_HTTP: bool(false),
  ALLOW_PRIVATE_NETWORK: bool(false),
  EGRESS_ALLOWLIST: z.string().default(''),
  SYNC_INTERVAL_SECONDS: int(120, 15, 86400),
  SYNC_OVERLAP_MINUTES: int(15, 0, 1440),
  SYNC_EXECUTION_LOOKBACK_DAYS: int(30, 1, 3650),
  SYNC_PAGE_LIMIT: int(100, 1, 250),
  SYNC_MAX_EXECUTION_PAGES: int(100, 1, 1000),
  SYNC_MAX_WORKFLOW_PAGES: int(200, 1, 1000),
  PROVIDER_TIMEOUT_MS: int(15000, 1000, 120000),
  PROVIDER_MIN_REQUEST_INTERVAL_MS: int(120, 0, 10000),
  SYNC_ERROR_DETAIL_LIMIT: int(20, 0, 200),
  WORKER_ENABLED: bool(true),
  WORKER_CONCURRENCY: int(4, 1, 32),
  JOB_LEASE_SECONDS: int(60, 10, 3600),
  JOB_MAX_ATTEMPTS: int(5, 1, 20),
  ALERT_EVAL_INTERVAL_SECONDS: int(60, 15, 3600),
  RECONCILE_INTERVAL_SECONDS: int(120, 30, 3600),
  STORE_EXECUTION_DATA: bool(false),
  EXECUTION_DATA_MAX_BYTES: int(16384, 1024, 1024 * 1024),
  EXECUTION_RETENTION_DAYS: int(90, 1, 3650),
  AUDIT_RETENTION_DAYS: int(365, 30, 3650),
  NOTIFICATION_RETENTION_DAYS: int(90, 1, 3650),
  ARCHIVE_BEFORE_DELETE: bool(true),
  DEFAULT_STUCK_EXECUTION_MINUTES: int(30, 1, 1440),
  DEFAULT_CONSECUTIVE_FAILURES: int(3, 1, 50),
  DEFAULT_FAILURE_RATE_PERCENT: int(25, 1, 100),
  DEFAULT_ALERT_COOLDOWN_MINUTES: int(30, 1, 1440),
  N8N_REVEAL_EXECUTION_DATA: bool(false),
  DEMO_MODE: bool(false),
  MIGRATIONS_DIR: z.string().optional(),
  STATIC_DIR: z.string().optional(),
});

export type AppConfig = {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  port: number;
  host: string;
  appOrigin: string;
  cookieSecure: boolean;
  trustProxy: boolean;
  dbPath: string;
  backupDir: string;
  archiveDir: string;
  migrateOnStart: boolean;
  backupBeforeMigrate: boolean;
  encryptionKeys: Record<string, Buffer>;
  activeKeyId: string;
  sessionTtlHours: number;
  token: {
    defaultDays: number;
    maxDays: number;
  };
  login: {
    maxDelaySeconds: number;
    ipLimit: number;
    emailLimit: number;
  };
  setupToken: string | null;
  trustProxyHops: number;
  trustProxyAddresses: string[];
  organizationId: string;
  auditKeys: Record<string, Buffer>;
  activeAuditKeyId: string;
  auditAnchor: {
    url: string | null;
    secret: string | null;
    keyId: string;
    timeoutMs: number;
  };
  allowInsecureHttp: boolean;
  allowPrivateNetwork: boolean;
  egressAllowlist: string[];
  sync: {
    intervalSeconds: number;
    overlapMinutes: number;
    lookbackDays: number;
    pageLimit: number;
    maxExecutionPages: number;
    maxWorkflowPages: number;
    timeoutMs: number;
    minRequestIntervalMs: number;
    errorDetailLimit: number;
  };
  worker: {
    enabled: boolean;
    concurrency: number;
    leaseSeconds: number;
    maxAttempts: number;
    alertEvalIntervalSeconds: number;
    reconcileIntervalSeconds: number;
  };
  data: {
    storeExecutionData: boolean;
    maxExecutionDataBytes: number;
    executionRetentionDays: number;
    auditRetentionDays: number;
    notificationRetentionDays: number;
    archiveBeforeDelete: boolean;
  };
  alerts: {
    stuckMinutes: number;
    consecutiveFailures: number;
    failureRatePercent: number;
    cooldownMinutes: number;
  };
  n8n: {
    /**
     * Opt-in: ask n8n to reveal execution data when its policy-redacted
     * response omits the error object. Requires the execution:reveal scope.
     * Default false because the revealed payload may contain sensitive data.
     */
    revealExecutionData: boolean;
  };
  demoMode: boolean;
  migrationsDir: string;
  staticDir: string;
};

function decodeKey(value: string, label: string): Buffer {
  let buf: Buffer;
  try {
    buf = Buffer.from(value, 'base64');
  } catch {
    throw new Error(`${label} is not valid base64`);
  }
  if (buf.length !== 32) throw new Error(`${label} must decode to exactly 32 bytes (got ${buf.length})`);
  return buf;
}

/**
 * Developer convenience: generate a local key file once. Production refuses to
 * start without an explicit key so that credentials are never encrypted with a
 * forgotten throwaway secret.
 */
function developmentKey(dbDir: string): { id: string; key: Buffer } {
  const keyPath = path.join(dbDir, '.dev-encryption-key');
  try {
    const existing = fs.readFileSync(keyPath, 'utf8').trim();
    if (existing) return { id: 'dev', key: decodeKey(existing, 'development key') };
  } catch {
    /* create below */
  }
  fs.mkdirSync(dbDir, { recursive: true });
  const raw = randomBytes(32);
  fs.writeFileSync(keyPath, raw.toString('base64'), { mode: 0o600 });
  // eslint-disable-next-line no-console
  console.warn(
    `[config] APP_ENCRYPTION_KEY not set; generated a local development key at ${keyPath}. ` +
      'Set APP_ENCRYPTION_KEY before running in production.',
  );
  return { id: 'dev', key: raw };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  const isProduction = e.NODE_ENV === 'production';
  const dbPath = path.resolve(e.DATABASE_PATH);
  const dbDir = path.dirname(dbPath);

  const encryptionKeys: Record<string, Buffer> = {};
  if (e.APP_ENCRYPTION_KEYS && e.APP_ENCRYPTION_KEYS.trim()) {
    let raw: Record<string, string>;
    try {
      raw = JSON.parse(e.APP_ENCRYPTION_KEYS) as Record<string, string>;
    } catch {
      throw new Error('APP_ENCRYPTION_KEYS must be a JSON object of keyId -> base64 key');
    }
    for (const [id, value] of Object.entries(raw)) {
      encryptionKeys[id] = decodeKey(value, `APP_ENCRYPTION_KEYS.${id}`);
    }
  }
  if (e.APP_ENCRYPTION_KEY) {
    encryptionKeys[e.APP_ENCRYPTION_KEY_ID] = decodeKey(e.APP_ENCRYPTION_KEY, 'APP_ENCRYPTION_KEY');
  }
  let activeKeyId = e.APP_ENCRYPTION_KEY_ID;
  if (Object.keys(encryptionKeys).length === 0) {
    if (isProduction) {
      throw new Error(
        'APP_ENCRYPTION_KEY is required in production. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"',
      );
    }
    const dev = developmentKey(dbDir);
    encryptionKeys[dev.id] = dev.key;
    activeKeyId = dev.id;
  }
  if (!encryptionKeys[activeKeyId]) {
    throw new Error(`APP_ENCRYPTION_KEY_ID "${activeKeyId}" does not exist in APP_ENCRYPTION_KEYS`);
  }

  // Audit HMAC keys are separate from SQLite. Dedicated keys are preferred;
  // otherwise derive a distinct audit key from each configured encryption key
  // so the existing key ring can verify old audit rows during rotation.
  const auditKeys: Record<string, Buffer> = {};
  if (e.AUDIT_HMAC_KEYS && e.AUDIT_HMAC_KEYS.trim()) {
    let raw: Record<string, string>;
    try {
      raw = JSON.parse(e.AUDIT_HMAC_KEYS) as Record<string, string>;
    } catch {
      throw new Error('AUDIT_HMAC_KEYS must be a JSON object of keyId -> base64 key');
    }
    for (const [id, value] of Object.entries(raw)) {
      const key = Buffer.from(value, 'base64');
      if (key.length !== 32) throw new Error(`AUDIT_HMAC_KEYS.${id} must decode to 32 bytes`);
      auditKeys[id] = key;
    }
  }
  if (e.AUDIT_HMAC_KEY) {
    const key = Buffer.from(e.AUDIT_HMAC_KEY, 'base64');
    if (key.length !== 32) throw new Error('AUDIT_HMAC_KEY must decode to 32 bytes');
    auditKeys[e.AUDIT_HMAC_KEY_ID] = key;
  }
  if (Object.keys(auditKeys).length === 0) {
    for (const [id, key] of Object.entries(encryptionKeys)) {
      auditKeys[id] = createHash('sha256').update(`audit-hmac-v1:${id}:`).update(key).digest();
    }
  }
  const activeAuditKeyId = auditKeys[e.AUDIT_HMAC_KEY_ID]
    ? e.AUDIT_HMAC_KEY_ID
    : Object.keys(auditKeys)[0]!;
  if (e.API_TOKEN_DEFAULT_DAYS > e.API_TOKEN_MAX_DAYS) {
    throw new Error('API_TOKEN_DEFAULT_DAYS must not exceed API_TOKEN_MAX_DAYS');
  }
  if (e.AUDIT_ANCHOR_URL && !e.AUDIT_ANCHOR_SECRET) {
    throw new Error('AUDIT_ANCHOR_SECRET is required when AUDIT_ANCHOR_URL is configured');
  }
  if (e.COOKIE_SECURE && !e.APP_ORIGIN.startsWith('https://')) {
    throw new Error('COOKIE_SECURE=true requires an https:// APP_ORIGIN');
  }
  if (isProduction && !e.COOKIE_SECURE) {
    throw new Error('COOKIE_SECURE must be true in production');
  }
  if (isProduction && e.ALLOW_INSECURE_HTTP) {
    throw new Error('ALLOW_INSECURE_HTTP must be false in production');
  }

  const root = process.cwd();
  return {
    nodeEnv: e.NODE_ENV,
    isProduction,
    port: e.PORT,
    host: e.HOST,
    appOrigin: e.APP_ORIGIN.replace(/\/$/, ''),
    cookieSecure: e.COOKIE_SECURE,
    trustProxy: e.TRUST_PROXY,
    dbPath,
    backupDir: path.resolve(e.BACKUP_DIR),
    archiveDir: path.resolve(e.ARCHIVE_DIR),
    migrateOnStart: e.MIGRATE_ON_START,
    backupBeforeMigrate: e.BACKUP_BEFORE_MIGRATE,
    encryptionKeys,
    activeKeyId,
    sessionTtlHours: e.SESSION_TTL_HOURS,
    token: {
      defaultDays: e.API_TOKEN_DEFAULT_DAYS,
      maxDays: e.API_TOKEN_MAX_DAYS,
    },
    login: {
      maxDelaySeconds: e.LOGIN_MAX_DELAY_SECONDS,
      ipLimit: e.LOGIN_IP_LIMIT,
      emailLimit: e.LOGIN_EMAIL_LIMIT,
    },
    setupToken: e.SETUP_TOKEN?.trim() || null,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    trustProxyAddresses: e.TRUST_PROXY_ADDRESSES.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    organizationId: e.ORGANIZATION_ID,
    auditKeys,
    activeAuditKeyId,
    auditAnchor: {
      url: e.AUDIT_ANCHOR_URL ?? null,
      secret: e.AUDIT_ANCHOR_SECRET ?? null,
      keyId: e.AUDIT_ANCHOR_KEY_ID,
      timeoutMs: e.AUDIT_ANCHOR_TIMEOUT_MS,
    },
    allowInsecureHttp: e.ALLOW_INSECURE_HTTP,
    allowPrivateNetwork: e.ALLOW_PRIVATE_NETWORK,
    egressAllowlist: e.EGRESS_ALLOWLIST.split(',').map((s) => s.trim()).filter(Boolean),
    sync: {
      intervalSeconds: e.SYNC_INTERVAL_SECONDS,
      overlapMinutes: e.SYNC_OVERLAP_MINUTES,
      lookbackDays: e.SYNC_EXECUTION_LOOKBACK_DAYS,
      pageLimit: e.SYNC_PAGE_LIMIT,
      maxExecutionPages: e.SYNC_MAX_EXECUTION_PAGES,
      maxWorkflowPages: e.SYNC_MAX_WORKFLOW_PAGES,
      timeoutMs: e.PROVIDER_TIMEOUT_MS,
      minRequestIntervalMs: e.PROVIDER_MIN_REQUEST_INTERVAL_MS,
      errorDetailLimit: e.SYNC_ERROR_DETAIL_LIMIT,
    },
    worker: {
      enabled: e.WORKER_ENABLED,
      concurrency: e.WORKER_CONCURRENCY,
      leaseSeconds: e.JOB_LEASE_SECONDS,
      maxAttempts: e.JOB_MAX_ATTEMPTS,
      alertEvalIntervalSeconds: e.ALERT_EVAL_INTERVAL_SECONDS,
      reconcileIntervalSeconds: e.RECONCILE_INTERVAL_SECONDS,
    },
    data: {
      storeExecutionData: e.STORE_EXECUTION_DATA,
      maxExecutionDataBytes: e.EXECUTION_DATA_MAX_BYTES,
      executionRetentionDays: e.EXECUTION_RETENTION_DAYS,
      auditRetentionDays: e.AUDIT_RETENTION_DAYS,
      notificationRetentionDays: e.NOTIFICATION_RETENTION_DAYS,
      archiveBeforeDelete: e.ARCHIVE_BEFORE_DELETE,
    },
    alerts: {
      stuckMinutes: e.DEFAULT_STUCK_EXECUTION_MINUTES,
      consecutiveFailures: e.DEFAULT_CONSECUTIVE_FAILURES,
      failureRatePercent: e.DEFAULT_FAILURE_RATE_PERCENT,
      cooldownMinutes: e.DEFAULT_ALERT_COOLDOWN_MINUTES,
    },
    n8n: {
      revealExecutionData: e.N8N_REVEAL_EXECUTION_DATA,
    },
    demoMode: e.DEMO_MODE,
    migrationsDir: path.resolve(e.MIGRATIONS_DIR ?? path.join(root, 'migrations')),
    staticDir: path.resolve(e.STATIC_DIR ?? path.join(root, 'dist', 'web')),
  };
}
