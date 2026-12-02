import { fetch, type Dispatcher } from 'undici';
import { AppError } from './errors.js';
import { responseExcerpt, safeJsonParse, truncateUtf8 } from './redact.js';

export interface HttpResult<T = unknown> {
  status: number;
  headers: Record<string, string>;
  body: T | null;
  text: string;
  durationMs: number;
}

export interface JsonHttpOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  minIntervalMs?: number;
  maxResponseBytes?: number;
  dispatcher: Dispatcher;
  maxAttempts?: number;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function headerValue(headers: Headers, name: string): string | undefined {
  const value = headers.get(name);
  return value === null ? undefined : value;
}

/**
 * Small JSON HTTP client with:
 *  - per-client minimum request spacing
 *  - bounded retries for idempotent requests only
 *  - Retry-After awareness
 *  - response-size caps
 *  - no redirect following (prevents SSRF pivot via redirect)
 */
export class JsonHttpClient {
  private lastRequestAt = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: JsonHttpOptions) {}

  private async waitTurn(): Promise<void> {
    const min = this.options.minIntervalMs ?? 0;
    if (min <= 0) return;
    const run = this.chain.then(async () => {
      const now = Date.now();
      const wait = this.lastRequestAt + min - now;
      if (wait > 0) await sleep(wait);
      this.lastRequestAt = Date.now();
    });
    this.chain = run.catch(() => undefined);
    await run;
  }

  urlFor(path: string, query?: Record<string, string | number | boolean | undefined>): URL {
    const base = this.options.baseUrl.endsWith('/') ? this.options.baseUrl : `${this.options.baseUrl}/`;
    const url = new URL(path.replace(/^\/+/, ''), base);
    const baseUrl = new URL(base);
    if (url.origin !== baseUrl.origin) {
      throw new AppError('EGRESS_BLOCKED', 'Request URL escaped the configured provider origin', 400);
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url;
  }

  async request<T = unknown>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: {
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      idempotent?: boolean;
      attempts?: number;
      timeoutMs?: number;
    } = {},
  ): Promise<HttpResult<T>> {
    const idempotent = options.idempotent ?? method === 'GET';
    const maxAttempts = idempotent ? Math.max(1, options.attempts ?? this.options.maxAttempts ?? 3) : 1;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let retryAfterMs = 0;
      await this.waitTurn();
      const started = Date.now();
      const url = this.urlFor(path, options.query);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? this.options.timeoutMs);
      try {
        const res = await fetch(url, {
          method,
          headers: {
            accept: 'application/json',
            ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...this.options.headers,
          },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          redirect: 'manual',
          signal: controller.signal,
          dispatcher: this.options.dispatcher,
        });
        const text = await this.readCapped(res);
        const durationMs = Date.now() - started;
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const result: HttpResult<T> = {
          status: res.status,
          headers,
          body: (text ? safeJsonParse(text) : null) as T | null,
          text,
          durationMs,
        };

        if (res.status === 401) {
          throw new AppError('PROVIDER_AUTH_FAILED', 'n8n rejected the API key (401)', 502, {
            details: { status: res.status, body: responseExcerpt(text, 300) },
          });
        }
        if (res.status === 429) {
          const retryAfter = Number(headers['retry-after'] ?? NaN);
          retryAfterMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : 1000 * attempt;
          lastError = new AppError('PROVIDER_RATE_LIMITED', 'n8n rate limit exceeded (429)', 429, {
            retryable: true,
          });
          if (attempt < maxAttempts) {
            await sleep(Math.min(30_000, retryAfterMs));
            continue;
          }
          throw lastError;
        }
        if (res.status >= 500) {
          lastError = new AppError(
            'PROVIDER_UNAVAILABLE',
            `n8n returned ${res.status}`,
            502,
            { retryable: true, details: { body: responseExcerpt(text, 300) } },
          );
          if (attempt < maxAttempts) {
            await sleep(Math.min(10_000, 500 * 2 ** (attempt - 1)));
            continue;
          }
          throw lastError;
        }
        if (res.status >= 300 && res.status < 400) {
          throw new AppError(
            'PROVIDER_INVALID_RESPONSE',
            `Provider responded with a redirect (${res.status}); redirects are not followed`,
            502,
          );
        }
        return result;
      } catch (err) {
        const aborted = err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
        if (err instanceof AppError) {
          if (err.code === 'PROVIDER_AUTH_FAILED') throw err;
          if (err.code === 'PROVIDER_RATE_LIMITED' || err.code === 'PROVIDER_UNAVAILABLE') {
            if (attempt >= maxAttempts) throw err;
            continue;
          }
          throw err;
        }
        if (aborted) {
          lastError = new AppError(
            'PROVIDER_TIMEOUT',
            `Provider request timed out after ${options.timeoutMs ?? this.options.timeoutMs}ms`,
            504,
            { retryable: true },
          );
        } else {
          lastError = new AppError(
            'PROVIDER_UNAVAILABLE',
            `Could not reach the provider: ${err instanceof Error ? err.message : String(err)}`,
            502,
            { retryable: true, cause: err },
          );
        }
        if (attempt < maxAttempts) {
          await sleep(Math.min(10_000, 500 * 2 ** (attempt - 1)));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError instanceof AppError
      ? lastError
      : new AppError('PROVIDER_UNAVAILABLE', 'Provider request failed', 502);
  }

  private async readCapped(res: Awaited<ReturnType<typeof fetch>>): Promise<string> {
    const limit = this.options.maxResponseBytes ?? 2 * 1024 * 1024;
    const declared = Number(headerValue(res.headers, 'content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > limit) {
      await res.body?.cancel();
      throw new AppError('PROVIDER_INVALID_RESPONSE', `Provider response exceeded ${limit} bytes`, 502);
    }
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel();
          throw new AppError('PROVIDER_INVALID_RESPONSE', `Provider response exceeded ${limit} bytes`, 502);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    const { text } = truncateUtf8(merged.toString('utf8'), limit);
    return text;
  }
}
