import { describe, expect, it } from 'vitest';
import { classifyFailure } from '../../src/server/domain/failure';

describe('failure classification', () => {
  it('classifies credential and authorization failures first', () => {
    expect(
      classifyFailure({
        message: 'Request failed with status code 401 Unauthorized',
        nodeType: 'n8n-nodes-base.httpRequest',
        httpCode: 401,
      }),
    ).toBe('credential_auth');
    expect(classifyFailure({ message: 'invalid API key for Shopify' })).toBe('credential_auth');
  });

  it('classifies rate limits distinctly from generic HTTP errors', () => {
    expect(classifyFailure({ message: '429 Too Many Requests', httpCode: 429 })).toBe('rate_limit');
    expect(classifyFailure({ message: 'Request failed with status code 429' })).toBe('rate_limit');
  });

  it('recognises network and timeout errors', () => {
    expect(classifyFailure({ message: 'ETIMEDOUT: warehouse did not respond' })).toBe('timeout');
    expect(classifyFailure({ message: 'connect ECONNREFUSED 10.0.0.4:443' })).toBe('network');
    expect(classifyFailure({ message: 'getaddrinfo ENOTFOUND api.example.com' })).toBe('network');
  });

  it('classifies validation, not-found and expression errors', () => {
    expect(classifyFailure({ message: 'Validation failed: invoice address missing', httpCode: 422 })).toBe(
      'validation',
    );
    expect(classifyFailure({ message: '404 not found' })).toBe('not_found');
    expect(classifyFailure({ message: 'Cannot read properties of undefined (reading "orders")' })).toBe(
      'expression',
    );
  });

  it('classifies provider 5xx and generic HTTP status', () => {
    expect(classifyFailure({ message: 'The service responded with status code 503', httpCode: 503 })).toBe(
      'provider_error',
    );
    expect(
      classifyFailure({
        message: 'Request failed with status code 418',
        nodeType: 'n8n-nodes-base.httpRequest',
        httpCode: 418,
      }),
    ).toBe('http_status');
  });

  it('classifies database errors and respects priority over generic status', () => {
    expect(
      classifyFailure({
        message: 'SQLITE_CONSTRAINT: UNIQUE constraint failed',
        nodeType: 'n8n-nodes-base.postgres',
      }),
    ).toBe('database');
  });

  it('classifies canceled executions and leaves empty evidence unknown', () => {
    expect(classifyFailure({ message: null, status: 'canceled' })).toBe('canceled');
    expect(classifyFailure({ message: null })).toBe('unknown');
    expect(classifyFailure({ message: 'something strange happened' })).toBe('unknown');
  });

  it('is deterministic for the same signals', () => {
    const signals = { message: 'ETIMEDOUT while calling ERP', nodeType: 'n8n-nodes-base.httpRequest' };
    expect(classifyFailure(signals)).toBe(classifyFailure(signals));
  });
});
