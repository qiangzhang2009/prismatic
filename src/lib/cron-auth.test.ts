import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { isCronAuthorized } from './cron-auth';

/**
 * Cron auth must be **fail-closed**: when no secret is configured, nobody is
 * authorized. The original per-route checks read `VERCEL_CRON_SECRET` while
 * only `CRON_SECRET` was configured on Vercel, so the guard short-circuited
 * to "allow" — leaving the AI-generating cron endpoints callable by anyone.
 */
describe('isCronAuthorized', () => {
  const originalSecret = process.env.CRON_SECRET;
  const originalLegacy = process.env.VERCEL_CRON_SECRET;

  beforeEach(() => {
    process.env.CRON_SECRET = 's3cret-value';
    delete process.env.VERCEL_CRON_SECRET;
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
    if (originalLegacy === undefined) delete process.env.VERCEL_CRON_SECRET;
    else process.env.VERCEL_CRON_SECRET = originalLegacy;
  });

  const req = (headers: Record<string, string>) =>
    new Request('https://example.com/api/cron/x', { headers });

  it('accepts a correct Bearer token', () => {
    expect(isCronAuthorized(req({ authorization: 'Bearer s3cret-value' }))).toBe(true);
  });

  it('accepts a correct x-cron-secret header', () => {
    expect(isCronAuthorized(req({ 'x-cron-secret': 's3cret-value' }))).toBe(true);
  });

  it('accepts a correct x-vercel-cron-secret header', () => {
    expect(isCronAuthorized(req({ 'x-vercel-cron-secret': 's3cret-value' }))).toBe(true);
  });

  it('accepts Vercel\'s own scheduler marker', () => {
    // Vercel strips inbound user-supplied x-vercel-* headers, so this
    // cannot be forged from the public internet.
    expect(isCronAuthorized(req({ 'x-vercel-cron': '1' }))).toBe(true);
  });

  it('rejects a wrong secret', () => {
    expect(isCronAuthorized(req({ authorization: 'Bearer wrong' }))).toBe(false);
    expect(isCronAuthorized(req({ 'x-cron-secret': 'wrong' }))).toBe(false);
  });

  it('rejects a request with no credentials', () => {
    expect(isCronAuthorized(req({}))).toBe(false);
  });

  it('rejects a missing Bearer prefix', () => {
    expect(isCronAuthorized(req({ authorization: 's3cret-value' }))).toBe(false);
  });

  it('rejects when no secret is configured at all (fail closed)', () => {
    // This is the regression that left the cron endpoints public.
    delete process.env.CRON_SECRET;
    expect(isCronAuthorized(req({ authorization: 'Bearer anything' }))).toBe(false);
    expect(isCronAuthorized(req({ 'x-cron-secret': 'anything' }))).toBe(false);
  });

  it('still allows the Vercel scheduler when no secret is configured', () => {
    delete process.env.CRON_SECRET;
    expect(isCronAuthorized(req({ 'x-vercel-cron': '1' }))).toBe(true);
  });

  it('falls back to the legacy VERCEL_CRON_SECRET name', () => {
    delete process.env.CRON_SECRET;
    process.env.VERCEL_CRON_SECRET = 'legacy-value';
    expect(isCronAuthorized(req({ authorization: 'Bearer legacy-value' }))).toBe(true);
  });

  it('is case-insensitive on the Bearer scheme', () => {
    expect(isCronAuthorized(req({ authorization: 'bearer s3cret-value' }))).toBe(true);
    expect(isCronAuthorized(req({ authorization: 'BEARER s3cret-value' }))).toBe(true);
  });
});
