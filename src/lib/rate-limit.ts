/**
 * Prismatic — In-memory rate limiter
 *
 * A fixed-window limiter keyed by an arbitrary identifier (usually an IP).
 *
 * Why a shared helper:
 *  - Multiple routes need identical behaviour.
 *  - The naive implementation (a plain `Map` that is only ever written to)
 *    leaks memory on a long-running server: one entry accumulates per unique
 *    key, forever. This helper prunes expired entries on every check.
 *
 * Limitations (acceptable for this use case):
 *  - State is per-process, so a serverless deployment limits per instance.
 *  - Not a substitute for a shared store (e.g. Redis) when precise global
 *    limits are required.
 */

interface RateLimitRecord {
  count: number;
  resetAt: number;
}

export interface RateLimiterOptions {
  /** Max requests allowed within the window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /**
   * Max number of tracked keys. When exceeded, the oldest expired entries are
   * pruned first; if none are expired, the map is reset. This bounds memory
   * even under a flood of unique keys.
   */
  maxEntries?: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, RateLimitRecord>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;

  constructor({ limit, windowMs, maxEntries = 10_000 }: RateLimiterOptions) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
  }

  /**
   * Register a hit for `key`.
   *
   * @returns `true` when the request is allowed, `false` when the limit is hit.
   */
  check(key: string): boolean {
    const now = Date.now();
    this.prune(now);

    const record = this.buckets.get(key);
    if (!record || now > record.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      // The insert can push the map one entry past the cap.
      this.enforceMaxEntries();
      return true;
    }

    if (record.count >= this.limit) return false;

    record.count++;
    return true;
  }

  /** Remaining requests allowed for `key` in the current window. */
  remaining(key: string): number {
    const now = Date.now();
    const record = this.buckets.get(key);
    if (!record || now > record.resetAt) return this.limit;
    return Math.max(0, this.limit - record.count);
  }

  /** Unix-ms timestamp at which `key`'s window resets. */
  resetAt(key: string): number {
    return this.buckets.get(key)?.resetAt ?? Date.now() + this.windowMs;
  }

  /** Drop all tracked state. */
  reset(): void {
    this.buckets.clear();
  }

  /** Number of currently tracked keys. Exposed for tests and diagnostics. */
  get size(): number {
    return this.buckets.size;
  }

  /**
   * Remove expired entries, and enforce the hard cap on map size.
   */
  private prune(now: number): void {
    for (const [key, record] of this.buckets) {
      if (now > record.resetAt) this.buckets.delete(key);
    }

    this.enforceMaxEntries();
  }

  /**
   * Drop the oldest entries until the map is within the hard cap.
   *
   * This keeps memory bounded even when every request comes from a unique key
   * and no window has expired yet.
   */
  private enforceMaxEntries(): void {
    if (this.buckets.size <= this.maxEntries) return;

    const excess = this.buckets.size - this.maxEntries;
    let removed = 0;
    for (const key of this.buckets.keys()) {
      if (removed >= excess) break;
      this.buckets.delete(key);
      removed++;
    }
  }
}

/**
 * Resolve the client IP from proxy headers.
 *
 * Priority order: most reliable first.
 *  1. Cloudflare
 *  2. Akamai / True-Client-IP
 *  3. X-Forwarded-For (first entry is the original client)
 *  4. X-Real-IP (Nginx)
 *  5. X-Cluster-Client-IP (older proxies)
 *  6. Forwarded (newer standard)
 */
export function getClientIP(headers: Headers): string {
  const cfIP = headers.get('cf-connecting-ip');
  if (cfIP && cfIP !== 'unknown') return cfIP;

  const trueClientIP = headers.get('true-client-ip');
  if (trueClientIP && trueClientIP !== 'unknown') return trueClientIP;

  const xForwardedFor = headers.get('x-forwarded-for');
  if (xForwardedFor) {
    // X-Forwarded-For is a chain: the left-most entry is the original client.
    // Some proxies prepend an internal address, so scan for the first entry
    // that is actually a usable public IP.
    for (const candidate of xForwardedFor.split(',')) {
      const ip = candidate.trim().split(':')[0];
      if (ip && ip !== 'unknown' && ip !== '127.0.0.1' && ip !== '::1' && ip !== 'localhost') {
        return ip;
      }
    }
  }

  const xRealIP = headers.get('x-real-ip');
  if (xRealIP && xRealIP !== 'unknown') return xRealIP.split(':')[0];

  const clusterIP = headers.get('x-cluster-client-ip');
  if (clusterIP && clusterIP !== 'unknown') return clusterIP.split(':')[0];

  const forwarded = headers.get('forwarded');
  if (forwarded) {
    const match = forwarded.match(/for=([^;]+)/);
    if (match && match[1]) return match[1].replace(/[\[\]"]/g, '').split(':')[0];
  }

  return 'unknown';
}
