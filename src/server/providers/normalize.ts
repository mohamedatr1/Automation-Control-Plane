import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { canonicalJson, sha256Hex } from '../lib/crypto.js';
import { deepRedact } from '../lib/redact.js';
import type { ProviderNode, ProviderWorkflow } from './types.js';

const idSchema = z.union([z.string(), z.number()]).transform((v) => String(v));

const nodeSchema = z
  .object({
    id: z.string().optional().nullable(),
    name: z.string(),
    type: z.string(),
    disabled: z.boolean().optional(),
  })
  .passthrough();

const tagSchema = z.union([
  z.string(),
  z.object({ name: z.string() }).passthrough().transform((t) => t.name),
]);

const timestampSchema = z
  .string()
  .refine((v) => Number.isFinite(Date.parse(v)), 'timestamp must be a valid ISO date');

export const n8nWorkflowSchema = z
  .object({
    id: idSchema,
    name: z.string(),
    active: z.boolean().optional(),
    activeVersionId: z.string().nullable().optional(),
    isArchived: z.boolean().optional(),
    createdAt: timestampSchema.nullable().optional(),
    updatedAt: timestampSchema.nullable().optional(),
    versionId: z.string().nullable().optional(),
    nodes: z.array(nodeSchema).optional(),
    connections: z.unknown().optional(),
    tags: z.array(tagSchema).optional(),
  })
  .passthrough();

export const n8nExecutionSchema = z
  .object({
    id: idSchema,
    workflowId: idSchema.optional(),
    status: z.string().optional(),
    finished: z.boolean().optional(),
    mode: z.string().nullable().optional(),
    startedAt: timestampSchema.nullable().optional(),
    stoppedAt: timestampSchema.nullable().optional(),
    waitTill: timestampSchema.nullable().optional(),
    retryOf: z.union([z.string(), z.number()]).nullable().optional(),
    retrySuccessId: z.union([z.string(), z.number()]).nullable().optional(),
    data: z.unknown().optional(),
  })
  .passthrough();

export function parseWorkflow(raw: unknown): ProviderWorkflow {
  const parsed = n8nWorkflowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError('PROVIDER_INVALID_RESPONSE', 'n8n returned a workflow in an unexpected shape', 502, {
      details: parsed.error.issues.slice(0, 5),
    });
  }
  const w = parsed.data;
  const nodes: ProviderNode[] = (w.nodes ?? []).map((n) => ({
    id: n.id ?? null,
    name: n.name,
    type: n.type,
    disabled: n.disabled === true,
  }));
  return {
    id: w.id,
    name: w.name,
    active: w.active === true || (w.activeVersionId != null && w.activeVersionId !== ''),
    archived: w.isArchived === true,
    createdAt: w.createdAt ?? null,
    updatedAt: w.updatedAt ?? null,
    versionId: w.versionId ?? null,
    nodes,
    connections: w.connections ?? null,
    tags: w.tags ?? [],
  };
}

export function parseExecution(raw: unknown) {
  const parsed = n8nExecutionSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError('PROVIDER_INVALID_RESPONSE', 'n8n returned an execution in an unexpected shape', 502, {
      details: parsed.error.issues.slice(0, 5),
    });
  }
  const e = parsed.data;
  const rawStatus = (e.status ?? '').toLowerCase();
  const status = normalizeExecutionStatus(rawStatus, e.finished);
  return {
    id: e.id,
    workflowId: e.workflowId ?? '',
    status,
    rawStatus: rawStatus || 'unknown',
    finished:
      status === 'success' || status === 'error' || status === 'crashed' || status === 'canceled',
    mode: e.mode ?? null,
    startedAt: e.startedAt ?? null,
    stoppedAt: e.stoppedAt ?? null,
    waitTill: e.waitTill ?? null,
    retryOf: e.retryOf == null ? null : String(e.retryOf),
    retrySuccessId: e.retrySuccessId == null ? null : String(e.retrySuccessId),
    error: extractExecutionError(e.data),
    data: e.data ?? null,
  };
}

export function normalizeExecutionStatus(
  raw: string,
  finished?: boolean,
): import('./types.js').ProviderExecutionStatus {
  switch (raw) {
    case 'success':
    case 'error':
    case 'crashed':
    case 'running':
    case 'waiting':
    case 'canceled':
    case 'new':
      return raw;
    case 'unknown':
    case '':
      // Older n8n versions expose only `finished`. Never guess success.
      return finished === true ? 'success' : 'unknown';
    default:
      return 'unknown';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function pickNumber(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && /^\d{3}$/.test(v)) return Number(v);
  }
  return null;
}

/**
 * n8n nests errors differently across versions. Search the documented
 * resultData.error path first, then fall back to shallow defensive probes.
 * Provider error text is untrusted and is sanitized before storage.
 */
export function extractExecutionError(data: unknown): import('./types.js').ProviderExecutionError | null {
  const root = asRecord(data);
  if (!root) return null;
  const resultData = asRecord(root.resultData) ?? asRecord(root.result_data);
  const error = asRecord(resultData?.error) ?? asRecord(root.error);
  if (!error) {
    // Some versions store a plain string.
    const text = pickString(root.error, resultData?.error);
    if (!text) return null;
    const lastNode = resultData?.lastNodeExecuted;
    return {
      message: text,
      nodeName: pickString(typeof lastNode === 'string' ? lastNode : null),
      nodeType: null,
      description: null,
      httpCode: null,
    };
  }
  // n8n redaction replaces the error object with an empty placeholder. Do not
  // turn "redacted" into a fabricated generic error; treat it as missing so the
  // caller can decide whether revealing data is permitted.
  if (Object.keys(error).length === 0) return null;
  const node = asRecord(error.node);
  const lastNode = resultData?.lastNodeExecuted;
  const message =
    pickString(error.message, error.description, error.errorMessage, root.errorMessage) ??
    'Provider execution failed without an error message';
  return {
    message,
    nodeName: pickString(node?.name, typeof lastNode === 'string' ? lastNode : null),
    nodeType: pickString(node?.type),
    description: pickString(error.description, error.context),
    httpCode: pickNumber(error.httpCode, error.statusCode, error.code),
  };
}

export interface WorkflowSnapshot {
  checksum: string;
  nodeCount: number;
  triggerTypes: string[];
  providerTags: string[];
  nodes: Array<{ name: string; type: string; disabled: boolean }>;
  name: string;
  active: boolean;
  archived: boolean;
}

export function buildWorkflowSnapshot(wf: ProviderWorkflow): WorkflowSnapshot {
  const nodes = wf.nodes.map((n) => ({ name: n.name, type: n.type, disabled: n.disabled }));
  const triggerTypes = [...new Set(wf.nodes.filter(isTriggerNode).map((n) => readableType(n.type)))].sort();
  const checksum = sha256Hex(
    canonicalJson({
      name: wf.name,
      active: wf.active,
      archived: wf.archived,
      nodes,
      connections: wf.connections ?? null,
    }),
  );
  return {
    checksum,
    nodeCount: nodes.length,
    triggerTypes,
    providerTags: [...wf.tags].sort(),
    nodes,
    name: wf.name,
    active: wf.active,
    archived: wf.archived,
  };
}

export function isTriggerNode(node: ProviderNode): boolean {
  const type = node.type.toLowerCase();
  return type.includes('trigger') || type.includes('.webhook') || type.includes('schedule');
}

export function readableType(type: string): string {
  return type
    .replace(/^@?n8n-nodes-(base|langchain)\./, '')
    .replace(/\.trigger$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2');
}

export function snapshotForStorage(wf: ProviderWorkflow, snapshot: WorkflowSnapshot): string {
  return JSON.stringify(
    deepRedact({
      name: snapshot.name,
      active: snapshot.active,
      archived: snapshot.archived,
      nodeCount: snapshot.nodeCount,
      triggerTypes: snapshot.triggerTypes,
      providerTags: snapshot.providerTags,
      nodes: snapshot.nodes,
      providerVersionId: wf.versionId,
      providerUpdatedAt: wf.updatedAt,
    }),
  );
}

export function diffSnapshots(
  previous: { name: string; active: boolean; nodes: Array<{ name: string; type: string; disabled: boolean }> } | null,
  next: WorkflowSnapshot,
): string[] {
  if (!previous) return ['Workflow first observed'];
  const changes: string[] = [];
  if (previous.name !== next.name) changes.push(`Name changed to "${next.name}"`);
  if (previous.active !== next.active) changes.push(next.active ? 'Workflow activated' : 'Workflow deactivated');
  const prevByKey = new Map(previous.nodes.map((n) => [`${n.name}:${n.type}`, n]));
  const nextByKey = new Map(next.nodes.map((n) => [`${n.name}:${n.type}`, n]));
  const added = [...nextByKey.keys()].filter((k) => !prevByKey.has(k));
  const removed = [...prevByKey.keys()].filter((k) => !nextByKey.has(k));
  if (added.length) changes.push(`Added node${added.length > 1 ? 's' : ''}: ${added.slice(0, 5).join(', ')}`);
  if (removed.length) changes.push(`Removed node${removed.length > 1 ? 's' : ''}: ${removed.slice(0, 5).join(', ')}`);
  const disabledChanged = next.nodes.filter((n) => {
    const prev = prevByKey.get(`${n.name}:${n.type}`);
    return prev && prev.disabled !== n.disabled;
  });
  if (disabledChanged.length) {
    changes.push(
      `Node state changed: ${disabledChanged.slice(0, 5).map((n) => n.name).join(', ')}`,
    );
  }
  return changes;
}
