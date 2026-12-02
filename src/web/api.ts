import type { ApiErrorBody } from '../shared/types';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(status: number, body: ApiErrorBody | null) {
    super(body?.error.message ?? `Request failed with status ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error.code ?? 'UNKNOWN';
    this.details = body?.error.details;
    this.requestId = body?.error.requestId;
  }
}

let csrfToken = '';
export function setCsrfToken(token: string): void {
  csrfToken = token;
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  retryCsrf?: boolean;
  headers?: Record<string, string>;
}

export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
  });
  if (res.status === 204) return undefined as T;
  const contentType = res.headers.get('content-type') ?? '';
  let body: unknown = null;
  if (contentType.includes('application/json')) {
    try {
      body = await res.json();
    } catch {
      body = null;
    }
  } else {
    const text = await res.text();
    body = text ? { error: { code: 'BAD_RESPONSE', message: text.slice(0, 500) } } : null;
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/login')) {
      window.dispatchEvent(new CustomEvent('acp:unauthorized'));
    }
    if (
      res.status === 403 &&
      !options.retryCsrf &&
      JSON.stringify(body).includes('CSRF')
    ) {
      const me = await fetch('/api/auth/me', { credentials: 'same-origin' });
      if (me.ok) {
        const data = (await me.json()) as { csrfToken?: string };
        if (data.csrfToken) {
          setCsrfToken(data.csrfToken);
          return api<T>(path, { ...options, retryCsrf: true });
        }
      }
    }
    throw new ApiError(res.status, body as ApiErrorBody | null);
  }
  return body as T;
}

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const details = err.details;
    if (Array.isArray(details) && details.length > 0) {
      return `${err.message}: ${details
        .map((d) => (typeof d === 'object' && d && 'message' in d ? String((d as { message: unknown }).message) : String(d)))
        .slice(0, 3)
        .join(', ')}`;
    }
    return err.message;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

export function downloadUrl(path: string): string {
  return `/api${path}`;
}
