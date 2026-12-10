import { createHmac, randomBytes } from 'node:crypto';

const MAX_BUCKETS = 100_000;

/**
 * Fixed-window request counting per client, without keeping client addresses. Each window has a fresh random salt;
 * a client is counted under HMAC(salt, address) cut to 8 bytes, and the whole table and its salt are dropped when the
 * window ends. Nothing ties a bucket to an address once the window is over, and nothing is written to disk.
 */
export class RateLimiter {
  private salt = randomBytes(32);
  private counts = new Map<string, number>();
  private windowStart: number;

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {
    this.windowStart = now();
  }

  /** Counts one request; returns the seconds to wait when the client is over its limit, otherwise 0. */
  take(client: string): number {
    const now = this.now();
    if (now - this.windowStart >= this.windowMs) {
      this.salt = randomBytes(32);
      this.counts = new Map();
      this.windowStart = now;
    }
    const bucket = createHmac('sha256', this.salt).update(client).digest('base64url').slice(0, 11);
    const seen = this.counts.get(bucket);
    // A flood of distinct sources cannot grow the table without bound; new ones wait for the next window.
    if (seen === undefined && this.counts.size >= MAX_BUCKETS) return this.retryAfter(now);
    const count = (seen ?? 0) + 1;
    this.counts.set(bucket, count);
    return count <= this.limit ? 0 : this.retryAfter(now);
  }

  private retryAfter(now: number): number {
    return Math.max(1, Math.ceil((this.windowStart + this.windowMs - now) / 1000));
  }

  /** Buckets in the current window; for tests and the health view, never their keys. */
  get size(): number {
    return this.counts.size;
  }
}
