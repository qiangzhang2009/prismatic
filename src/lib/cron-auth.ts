/**
 * Prismatic — Cron endpoint authentication
 *
 * ── The problem this fixes ──────────────────────────────────────────���─────────
 * The cron routes each rolled their own auth check, and they disagreed:
 *
 *   - `guardian-discussions` / `daily-debate` checked `VERCEL_CRON_SECRET`
 *   - `capacity-check` / `daily-reset` checked `CRON_SECRET`
 *
 * Vercel only ever had `CRON_SECRET` configured. So the two routes reading
 * `VERCEL_CRON_SECRET` resolved it to `undefined`, and their guard was
 * written as `if (validCronSecret && ...)`. An `undefined` secret made the
 * guard short-circuit to "allow" — meaning **any unauthenticated visitor
 * could trigger a cron**, burning LLM tokens and writing rows to the
 * production database.
 *
 * This module centralises the check so the failure mode is fail-closed:
 * if no secret is configured, the request is rejected rather than allowed.
 */

/** The accepted secret header names, in priority order. */
const SECRET_HEADERS = [
  'authorization',      // `Bearer <secret>`
  'x-cron-secret',
  'x-vercel-cron-secret',
] as const;

/**
 * Read the configured cron secret.
 *
 * `CRON_SECRET` is the canonical name (it is what Vercel has configured);
 * `VERCEL_CRON_SECRET` is accepted as a legacy alias so both spellings work.
 */
function getCronSecret(): string | undefined {
  return process.env.CRON_SECRET || process.env.VERCEL_CRON_SECRET || undefined;
}

/**
 * Check whether a request is authorized to run a cron job.
 *
 * @param req The incoming request.
 * @returns `true` when authorized.
 *
 * Accepted credentials:
 *   - `Authorization: Bearer <CRON_SECRET>`
 *   - `x-cron-secret: <CRON_SECRET>`
 *   - `x-vercel-cron-secret: <CRON_SECRET>`
 *   - `x-vercel-cron: 1` — Vercel's own scheduler marker. Vercel strips
 *     user-supplied `x-vercel-*` headers on incoming requests, so this
 *     cannot be forged from the public internet.
 */
export function isCronAuthorized(req: Request): boolean {
  // Vercel's internal scheduler marker — not forgeable by visitors.
  if (req.headers.get('x-vercel-cron') === '1') return true;

  const secret = getCronSecret();
  if (!secret) {
    // Fail closed: no secret configured means no one is authorized.
    console.error(
      '[cron-auth] CRON_SECRET is not configured — rejecting cron request. ' +
        'Set CRON_SECRET in the deployment environment.',
    );
    return false;
  }

  for (const header of SECRET_HEADERS) {
    const value = req.headers.get(header);
    if (!value) continue;
    if (header === 'authorization') {
      // `Authorization` must use the Bearer scheme — a bare secret in the
      // header is not a valid credential.
      const match = /^Bearer\s+(.+)$/i.exec(value.trim());
      if (match && match[1] === secret) return true;
    } else if (value === secret) {
      return true;
    }
  }

  return false;
}

/**
 * Build the 401 response for an unauthorized cron request.
 */
export function cronUnauthorizedResponse() {
  return new Response(
    JSON.stringify({ error: 'Unauthorized', detail: 'Missing or invalid cron secret' }),
    { status: 401, headers: { 'Content-Type': 'application/json' } },
  );
}
