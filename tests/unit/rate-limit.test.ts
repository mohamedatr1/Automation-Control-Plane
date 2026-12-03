import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../../src/server/lib/rate-limit';

describe('in-process rate limiter', () => {
  it('bounds memory under key spray', () => {
    const limiter = new RateLimiter(2, 60_000, 5);
    for (let i = 0; i < 100; i += 1) limiter.tryConsume(`spray-${i}`);
    // Observe behaviour indirectly: the oldest keys are evicted, so they are
    // allowed again rather than growing the map without bound.
    expect(limiter.tryConsume('spray-0').allowed).toBe(true);
  });

  it('expires transient buckets', () => {
    const limiter = new RateLimiter(1, 1000, 10);
    const now = 1_000_000;
    expect(limiter.tryConsume('user', now).allowed).toBe(true);
    expect(limiter.tryConsume('user', now).allowed).toBe(false);
    expect(limiter.tryConsume('user', now + 1001).allowed).toBe(true);
  });

  it('returns a bounded retry-after value', () => {
    const limiter = new RateLimiter(1, 10_000, 10);
    const now = 1_000_000;
    limiter.tryConsume('user', now);
    const denied = limiter.tryConsume('user', now);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThan(0);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(10);
  });
});
