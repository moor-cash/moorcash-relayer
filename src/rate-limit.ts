import { createHmac, randomBytes } from 'node:crypto';
import { isIPv6 } from 'node:net';

const MAX_BUCKETS = 100_000;
/** Characters of a bucket's name that clients share once the table is full: two of them make 4,096 counters. */
const SHARED_CHARS = 2;
const IPV6_GROUPS = 8;
const NETWORK_GROUPS = 4;

/**
 * Who a request counts for. An ordinary IPv6 connection has 2^64 addresses to itself, so all of its /64 is one client;
 * an IPv4 address written as IPv6 is that IPv4 address.
 */
export function clientNetwork(client: string): string {
  const [address = ''] = client.split('%');
  if (!isIPv6(address)) return client;
  // The one spelling every address has: short, in lower case, without an IPv4 part.
  const text = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [, high, low] = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(text) ?? [];
  if (high && low) {
    const [a, b] = [parseInt(high, 16), parseInt(low, 16)];
    return [a >> 8, a & 255, b >> 8, b & 255].join('.');
  }
  const [before, after] = text.split('::').map((part) => part.split(':').filter(Boolean));
  const gap = after ? IPV6_GROUPS - before!.length - after.length : 0;
  const groups = [...before!, ...Array<string>(gap).fill('0'), ...(after ?? [])];
  return `${groups.slice(0, NETWORK_GROUPS).join(':')}::/64`;
}

/**
 * Fixed-window request counting per client (an IPv4 address or an IPv6 /64), without keeping client addresses. Each window has a fresh random salt;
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
    const network = clientNetwork(client);
    let bucket = createHmac('sha256', this.salt).update(network).digest('base64url').slice(0, 11);
    // A flood of distinct sources cannot grow the table without bound, and must not shut out everybody who comes later:
    // new ones share a few thousand counters until the next window.
    if (!this.counts.has(bucket) && this.counts.size >= MAX_BUCKETS) {
      bucket = bucket.slice(0, SHARED_CHARS);
    }
    const count = (this.counts.get(bucket) ?? 0) + 1;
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
