import { describe, it, expect, vi, afterEach } from 'vitest';
import { RateLimiter, getClientIP } from './rate-limit';

describe('RateLimiter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows requests up to the limit and blocks beyond it', () => {
    const rl = new RateLimiter({ limit: 3, windowMs: 60_000 });

    expect(rl.check('ip-1')).toBe(true);
    expect(rl.check('ip-1')).toBe(true);
    expect(rl.check('ip-1')).toBe(true);
    expect(rl.check('ip-1')).toBe(false);
  });

  it('tracks each key independently', () => {
    const rl = new RateLimiter({ limit: 1, windowMs: 60_000 });

    expect(rl.check('ip-1')).toBe(true);
    expect(rl.check('ip-1')).toBe(false);
    expect(rl.check('ip-2')).toBe(true);
  });

  it('resets the window once it expires', () => {
    vi.useFakeTimers();
    const rl = new RateLimiter({ limit: 1, windowMs: 1000 });

    expect(rl.check('ip-1')).toBe(true);
    expect(rl.check('ip-1')).toBe(false);

    vi.advanceTimersByTime(1001);

    expect(rl.check('ip-1')).toBe(true);
  });

  it('reports remaining allowance and reset time', () => {
    vi.useFakeTimers();
    const rl = new RateLimiter({ limit: 3, windowMs: 60_000 });

    expect(rl.remaining('ip-1')).toBe(3);
    rl.check('ip-1');
    expect(rl.remaining('ip-1')).toBe(2);

    const now = Date.now();
    expect(rl.resetAt('ip-1')).toBeGreaterThan(now);
  });

  it('prunes expired entries so the map does not grow without bound', () => {
    vi.useFakeTimers();
    const rl = new RateLimiter({ limit: 5, windowMs: 1000, maxEntries: 10 });

    for (let i = 0; i < 5; i++) rl.check(`ip-${i}`);
    expect(rl.size).toBe(5);

    vi.advanceTimersByTime(1001);
    rl.check('ip-new'); // triggers pruning of the expired entries

    expect(rl.size).toBe(1);
  });

  it('enforces maxEntries even when nothing has expired', () => {
    vi.useFakeTimers();
    const rl = new RateLimiter({ limit: 5, windowMs: 10 * 60_000, maxEntries: 10 });

    for (let i = 0; i < 40; i++) rl.check(`ip-${i}`);

    expect(rl.size).toBeLessThanOrEqual(10);
  });

  it('reset() clears all state', () => {
    const rl = new RateLimiter({ limit: 1, windowMs: 60_000 });

    rl.check('ip-1');
    expect(rl.check('ip-1')).toBe(false);

    rl.reset();
    expect(rl.check('ip-1')).toBe(true);
  });
});

describe('getClientIP', () => {
  function headers(entries: Record<string, string>): Headers {
    return new Headers(entries);
  }

  it('prefers cf-connecting-ip', () => {
    const h = headers({
      'cf-connecting-ip': '1.1.1.1',
      'x-forwarded-for': '2.2.2.2',
    });
    expect(getClientIP(h)).toBe('1.1.1.1');
  });

  it('falls back to the first x-forwarded-for entry', () => {
    const h = headers({ 'x-forwarded-for': '3.3.3.3, 4.4.4.4' });
    expect(getClientIP(h)).toBe('3.3.3.3');
  });

  it('ignores unknown and loopback placeholders', () => {
    const h = headers({ 'x-forwarded-for': '127.0.0.1, 5.5.5.5' });
    expect(getClientIP(h)).toBe('5.5.5.5');
  });

  it('reads the Forwarded header', () => {
    const h = headers({ forwarded: 'for=6.6.6.6;proto=http' });
    expect(getClientIP(h)).toBe('6.6.6.6');
  });

  it('returns "unknown" when no header is present', () => {
    expect(getClientIP(headers({}))).toBe('unknown');
  });
});
