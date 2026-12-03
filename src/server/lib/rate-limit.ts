interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * In-process fixed-window limiter. Deliberately simple: this is a
 * single-process console. Documented limitation: a multi-process deployment
 * must move this to a shared store.
 */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  tryConsume(key: string, now = Date.now()): { allowed: boolean; retryAfterSeconds: number; remaining: number } {
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      this.gc(now);
      return { allowed: true, retryAfterSeconds: 0, remaining: this.limit - 1 };
    }
    if (existing.count >= this.limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        remaining: 0,
      };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0, remaining: this.limit - existing.count };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  private gc(now: number): void {
    if (this.buckets.size < this.maxKeys) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    // Under a key-spray, every bucket can still be live. Evict the oldest
    // entries to keep memory bounded; a shared limiter is required for strict
    // multi-process guarantees.
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) break;
      this.buckets.delete(oldest.value);
    }
  }
}
