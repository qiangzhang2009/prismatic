/**
 * Prismatic — Database Timestamp Handling
 *
 * ── The problem ───────────────────────────────────────────────────────────────
 * The `comments.createdAt` column is `timestamp(3) without time zone` (naive).
 * Postgres renders `now()` / `CURRENT_TIMESTAMP` in the *session* timezone, so
 * the stored value is **local wall-clock** — e.g. `2026-12-05 01:52:21.807`
 * for an instant that is really `2026-12-04T17:52:21.807Z` (Asia/Shanghai).
 *
 * The two data-access layers disagree about how to read that column:
 *
 * - **`pg` / `@neondatabase/serverless` (raw SQL)** parse the naive value with
 *   the *session* timezone and hand back a correct UTC `Date`
 *   (`2026-12-04T17:52:21.807Z`). **Nothing to fix.**
 * - **Prisma** reads the naive value and re-labels it as UTC, producing a
 *   `Date` whose UTC fields still hold the local wall-clock
 *   (`2026-12-05T01:52:21.807Z` — eight hours early). **Wrong.**
 *
 * A comment posted on Dec 5 local therefore renders as Dec 4 when read
 * through Prisma, which shifts both the "latest" ordering and the
 * `?date=YYYY-MM-DD` filter onto the wrong calendar day.
 *
 * ── The fix ──────────────────────────────────────────────────────────────────
 * Use {@link formatDbTimestamp} for **Prisma** values (it re-anchors the
 * shifted instant to the local timezone) and read raw-SQL timestamps
 * directly — they are already correct.
 */

/**
 * The timezone the application stores and displays timestamps in.
 *
 * The Postgres session timezone and the Node process timezone both default to
 * the host's local zone (Asia/Shanghai for this deployment), so naive DB
 * values are local wall-clock.
 */
export const APP_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Format an instant as its **local** calendar day (`YYYY-MM-DD`).
 *
 * `toISOString().slice(0, 10)` returns the *UTC* day. Between local midnight
 * and 08:00 in Asia/Shanghai that is the **previous** day, which silently
 * shifts every "today" query — guardian duty rows, schedules, daily stats —
 * onto the wrong date.
 *
 * @param value The instant to format. Defaults to now.
 */
export function toLocalDateString(value: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
  );
}

const NAIVE_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,6}))?$/;

/**
 * Build a `Date` from local wall-clock components.
 */
function fromLocalParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number
): Date | null {
  const d = new Date(year, month - 1, day, hour, minute, second, millisecond);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Parse a **naive** database timestamp string (no timezone suffix) as local
 * wall-clock.
 *
 * @returns `null` when the string is not a naive timestamp.
 */
function parseNaiveAsLocal(value: string): Date | null {
  const match = NAIVE_TIMESTAMP_RE.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second, fraction] = match;
  return fromLocalParts(
    Number(year),
    Number(month),
    Number(day),
    Number(hour),
    Number(minute),
    second ? Number(second) : 0,
    fraction ? Number(fraction.padEnd(3, '0').slice(0, 3)) : 0
  );
}

/**
 * Re-anchor a timestamp that **Prisma** already shifted, by reading its UTC
 * field components as local wall-clock.
 *
 * Prisma returns a `Date` whose UTC fields contain the naive local value, so
 * `getUTC*()` yields the intended local components.
 *
 * @param value The `Date` Prisma produced.
 */
export function parsePrismaTimestamp(value: Date): Date | null {
  if (Number.isNaN(value.getTime())) return null;
  return fromLocalParts(
    value.getUTCFullYear(),
    value.getUTCMonth() + 1,
    value.getUTCDate(),
    value.getUTCHours(),
    value.getUTCMinutes(),
    value.getUTCSeconds(),
    value.getUTCMilliseconds()
  );
}

/**
 * Convert a **Prisma** timestamp into an ISO-8601 UTC string.
 *
 * Accepts a `Date` (the usual case) or a naive string.
 *
 * @param value Raw value from Prisma.
 * @param fallback Returned when the value is missing or unparsable. Pass
 *   `null` to get `null` back instead of the current time.
 */
export function formatDbTimestamp(
  value: Date | string | null | undefined,
  fallback: Date | null = new Date()
): string | null {
  if (value === null || value === undefined || value === '') {
    return fallback ? fallback.toISOString() : null;
  }

  if (value instanceof Date) {
    const anchored = parsePrismaTimestamp(value);
    if (anchored) return anchored.toISOString();
    return fallback ? fallback.toISOString() : null;
  }

  // A naive string carries no timezone — read it as local wall-clock.
  const naive = parseNaiveAsLocal(value);
  if (naive) return naive.toISOString();

  // Offset-aware ISO string ("...Z" / "...+08:00") — already unambiguous.
  const parsed = new Date(value);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();

  return fallback ? fallback.toISOString() : null;
}

/**
 * Build the naive `YYYY-MM-DD HH:MM:SS.mmm` string Postgres stores for a
 * local wall-clock timestamp. Used when writing rows with raw SQL so the
 * value matches what `CURRENT_TIMESTAMP` would have produced.
 *
 * @param value The instant to write.
 */
export function toNaiveDbTimestamp(value: Date = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return (
    `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ` +
    `${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}.` +
    `${pad(value.getMilliseconds(), 3)}`
  );
}
