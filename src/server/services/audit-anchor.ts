import { fetch } from 'undici';
import type { AppContext } from '../context.js';
import { canonicalJson, hmacSha256Hex } from '../lib/crypto.js';
import { AppError, errorMessage } from '../lib/errors.js';
import { guardedAgent, resolveAndValidateHost, validateUrlSyntax } from '../lib/egress.js';
import { newId } from '../lib/ids.js';
import { responseExcerpt, sanitizeErrorMessage } from '../lib/redact.js';
import { nowIso } from '../lib/time.js';

export interface AuditAnchorRow {
  id: string;
  organization_id: string;
  sequence: number;
  head_id: number;
  head_hash: string;
  key_id: string;
  payload_json: string;
  status: 'pending' | 'anchored' | 'failed';
  attempts: number;
  external_ref: string | null;
  last_error: string | null;
  created_at: string;
  anchored_at: string | null;
}

export interface AnchorResult {
  created: boolean;
  status: AuditAnchorRow['status'] | 'not_configured' | 'up_to_date';
  anchorId: string | null;
  sequence: number | null;
  externalRef: string | null;
  detail: string;
}

export function latestAnchor(ctx: AppContext): AuditAnchorRow | undefined {
  return ctx.db
    .prepare('SELECT * FROM audit_anchors WHERE organization_id = ? ORDER BY sequence DESC LIMIT 1')
    .get(ctx.config.organizationId) as AuditAnchorRow | undefined;
}

export function auditAnchorStatus(ctx: AppContext): {
  configured: boolean;
  organizationId: string;
  latest: AuditAnchorRow | null;
  counts: Record<string, number>;
} {
  const latest = latestAnchor(ctx) ?? null;
  const rows = ctx.db
    .prepare('SELECT status, COUNT(*) AS c FROM audit_anchors WHERE organization_id = ? GROUP BY status')
    .all(ctx.config.organizationId) as Array<{ status: string; c: number }>;
  const counts: Record<string, number> = { pending: 0, anchored: 0, failed: 0 };
  for (const row of rows) counts[row.status] = row.c;
  return {
    configured: Boolean(ctx.config.auditAnchor.url),
    organizationId: ctx.config.organizationId,
    latest,
    counts,
  };
}

async function deliverAnchor(
  ctx: AppContext,
  anchor: AuditAnchorRow,
  payload: string,
): Promise<{ ok: boolean; externalRef: string | null; detail: string }> {
  const url = ctx.config.auditAnchor.url;
  const secret = ctx.config.auditAnchor.secret;
  if (!url || !secret) {
    return { ok: false, externalRef: null, detail: 'No external anchor sink configured' };
  }
  const validated = validateUrlSyntax(
    url,
    {
      allowInsecureHttp: ctx.config.allowInsecureHttp,
      allowPrivateNetwork: ctx.config.allowPrivateNetwork,
      allowlist: ctx.config.egressAllowlist,
    },
    'Audit anchor URL',
  );
  if (!ctx.config.allowPrivateNetwork) {
    await resolveAndValidateHost(validated.url.hostname, false);
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = hmacSha256Hex(secret, `${timestamp}.${payload}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.config.auditAnchor.timeoutMs);
  try {
    const res = await fetch(validated.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'automation-control-plane/1.0',
        'x-acp-anchor-timestamp': timestamp,
        'x-acp-anchor-key-id': ctx.config.auditAnchor.keyId,
        'x-acp-anchor-signature': `sha256=${signature}`,
      },
      body: payload,
      redirect: 'manual',
      signal: controller.signal,
      dispatcher: guardedAgent({
        allowPrivateNetwork: ctx.config.allowPrivateNetwork,
        allowSelfSignedTls: false,
        connectTimeoutMs: ctx.config.auditAnchor.timeoutMs,
      }),
    });
    const text = await res.text();
    if (res.status >= 200 && res.status < 300) {
      let ref: string | null = res.headers.get('x-anchor-id');
      try {
        const body = JSON.parse(text) as { id?: unknown; ref?: unknown };
        if (!ref && typeof body.id === 'string') ref = body.id;
        if (!ref && typeof body.ref === 'string') ref = body.ref;
      } catch {
        /* non-JSON acknowledgement is acceptable */
      }
      return {
        ok: true,
        externalRef: ref ?? `http-${res.status}`,
        detail: `Anchor accepted with HTTP ${res.status}`,
      };
    }
    return {
      ok: false,
      externalRef: null,
      detail: `Anchor sink returned ${res.status}: ${responseExcerpt(text, 300)}`,
    };
  } catch (err) {
    return {
      ok: false,
      externalRef: null,
      detail: sanitizeErrorMessage(errorMessage(err), 500) ?? 'Anchor delivery failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create an anchor for the current audit head and attempt delivery. A pending
 * or failed anchor for the same head is retried instead of creating a second
 * anchor, so retries do not produce duplicate heads.
 */
export async function anchorAuditHead(ctx: AppContext): Promise<AnchorResult> {
  const head = ctx.db.prepare('SELECT id, hash, key_id FROM audit_log ORDER BY id DESC LIMIT 1').get() as
    | { id: number; hash: string; key_id: string | null }
    | undefined;
  if (!head) {
    return { created: false, status: 'up_to_date', anchorId: null, sequence: null, externalRef: null, detail: 'No audit entries' };
  }
  const previous = latestAnchor(ctx);
  let anchor: AuditAnchorRow;
  let created = false;
  if (
    previous &&
    previous.head_id === head.id &&
    previous.head_hash === head.hash &&
    previous.status !== 'anchored'
  ) {
    anchor = previous;
  } else if (previous && previous.head_id === head.id && previous.head_hash === head.hash && previous.status === 'anchored') {
    return {
      created: false,
      status: 'up_to_date',
      anchorId: previous.id,
      sequence: previous.sequence,
      externalRef: previous.external_ref,
      detail: 'Audit head is already anchored',
    };
  } else {
    const sequence = (previous?.sequence ?? 0) + 1;
    const payload = canonicalJson({
      organizationId: ctx.config.organizationId,
      sequence,
      headId: head.id,
      headHash: head.hash,
      keyId: head.key_id ?? ctx.config.activeAuditKeyId,
      anchoredAt: nowIso(),
    });
    const id = newId('anc');
    ctx.db
      .prepare(
        `INSERT INTO audit_anchors
         (id, organization_id, sequence, head_id, head_hash, key_id, payload_json, status, attempts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
      )
      .run(
        id,
        ctx.config.organizationId,
        sequence,
        head.id,
        head.hash,
        head.key_id ?? ctx.config.activeAuditKeyId,
        payload,
        nowIso(),
      );
    anchor = ctx.db.prepare('SELECT * FROM audit_anchors WHERE id = ?').get(id) as AuditAnchorRow;
    created = true;
  }

  if (!ctx.config.auditAnchor.url) {
    return {
      created,
      status: 'not_configured',
      anchorId: anchor.id,
      sequence: anchor.sequence,
      externalRef: null,
      detail: 'No AUDIT_ANCHOR_URL configured; anchor is pending external delivery',
    };
  }

  const delivery = await deliverAnchor(ctx, anchor, anchor.payload_json);
  const now = nowIso();
  ctx.db
    .prepare(
      `UPDATE audit_anchors SET status = ?, attempts = attempts + 1, external_ref = ?,
       last_error = ?, anchored_at = ? WHERE id = ?`,
    )
    .run(
      delivery.ok ? 'anchored' : 'failed',
      delivery.externalRef,
      delivery.ok ? null : delivery.detail.slice(0, 1000),
      delivery.ok ? now : null,
      anchor.id,
    );
  return {
    created,
    status: delivery.ok ? 'anchored' : 'failed',
    anchorId: anchor.id,
    sequence: anchor.sequence,
    externalRef: delivery.externalRef,
    detail: delivery.detail,
  };
}

export function assertAnchorConfigured(ctx: AppContext): void {
  if (!ctx.config.auditAnchor.url) {
    throw new AppError(
      'CONFLICT',
      'No external audit anchor sink is configured. Set AUDIT_ANCHOR_URL and AUDIT_ANCHOR_SECRET.',
      503,
    );
  }
}
