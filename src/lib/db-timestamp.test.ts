import { describe, it, expect } from 'vitest';
import {
  formatDbTimestamp,
  parsePrismaTimestamp,
  toNaiveDbTimestamp,
  toLocalDateString,
} from './db-timestamp';

/**
 * The assertions below are deliberately **timezone-independent**.
 *
 * `createdAt` is a naive `timestamp without time zone` that Postgres writes in
 * the *session* timezone. The helper re-anchors Prisma's already-shifted
 * `Date` back to the host's local timezone, so the expected UTC instant
 * depends on the machine's timezone (CI runners are UTC, this Mac is
 * Asia/Shanghai). Hard-coding a UTC string would make the suite fail on any
 * host that is not UTC+8.
 *
 * Instead we compare the *local wall-clock* the helper recovers against the
 * original naive value — that is the property the fix actually guarantees.
 */

/** The local wall-clock components of an instant. */
function localParts(d: Date) {
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
    millisecond: d.getMilliseconds(),
  };
}

/** The local wall-clock components of a UTC instant, as a comparable string. */
function localWallClock(d: Date): string {
  const p = localParts(d);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${p.year}-${pad(p.month)}-${pad(p.day)} ` +
    `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}.${String(p.millisecond).padStart(3, '0')}`
  );
}

describe('formatDbTimestamp (Prisma access path)', () => {
  it('re-anchors a Date that Prisma shifted into UTC fields', () => {
    // Prisma reads the naive column value "2026-12-05 01:52:21.807" and
    // re-labels it as UTC, so the Date's UTC fields hold the local
    // wall-clock. The helper must recover that wall-clock.
    const shifted = new Date('2026-12-05T01:52:21.807Z');
    const recovered = parsePrismaTimestamp(shifted)!;
    expect(localWallClock(recovered)).toBe('2026-12-05 01:52:21.807');
  });

  it('recovers the local calendar day for a near-midnight write', () => {
    // "2026-12-05 00:30:00" local must stay on Dec 5 locally, whatever the
    // host timezone is.
    const shifted = new Date('2026-12-05T00:30:00.000Z');
    const recovered = parsePrismaTimestamp(shifted)!;
    expect(localParts(recovered).day).toBe(5);
    expect(localParts(recovered).hour).toBe(0);
  });

  it('produces the same local wall-clock as the naive source string', () => {
    const naive = '2026-12-05 01:52:21.807';
    const viaString = formatDbTimestamp(naive)!;
    const viaDate = formatDbTimestamp(new Date('2026-12-05T01:52:21.807Z'))!;
    expect(viaDate).toBe(viaString);
    expect(localWallClock(new Date(viaDate))).toBe(naive);
  });

  it('parses a naive timestamp string as local wall-clock', () => {
    expect(localWallClock(new Date(formatDbTimestamp('2026-12-05 01:52:21.807')!)))
      .toBe('2026-12-05 01:52:21.807');
    expect(localWallClock(new Date(formatDbTimestamp('2026-12-05 01:52:21')!)))
      .toBe('2026-12-05 01:52:21.000');
    expect(localWallClock(new Date(formatDbTimestamp('2026-12-05T01:52:21.807')!)))
      .toBe('2026-12-05 01:52:21.807');
  });

  it('leaves an offset-aware ISO string untouched', () => {
    expect(formatDbTimestamp('2026-12-04T17:52:21.807Z')!).toBe('2026-12-04T17:52:21.807Z');
    expect(formatDbTimestamp('2026-12-05T01:52:21.807+08:00')!).toBe('2026-12-04T17:52:21.807Z');
  });

  it('returns the fallback for a missing value', () => {
    const fallback = new Date('2020-01-01T00:00:00.000Z');
    expect(formatDbTimestamp(null, fallback)).toBe('2020-01-01T00:00:00.000Z');
    expect(formatDbTimestamp(undefined, fallback)).toBe('2020-01-01T00:00:00.000Z');
    expect(formatDbTimestamp('', fallback)).toBe('2020-01-01T00:00:00.000Z');
  });

  it('returns null when the fallback is null', () => {
    expect(formatDbTimestamp(null, null)).toBeNull();
    expect(formatDbTimestamp('not-a-date', null)).toBeNull();
  });
});

describe('parsePrismaTimestamp', () => {
  it('reads the local wall-clock out of the UTC fields', () => {
    const shifted = new Date('2026-12-05T01:52:21.807Z');
    const anchored = parsePrismaTimestamp(shifted)!;
    expect(localParts(anchored).year).toBe(2026);
    expect(localParts(anchored).month).toBe(12);
    expect(localParts(anchored).day).toBe(5);
    expect(localParts(anchored).hour).toBe(1);
    expect(localParts(anchored).minute).toBe(52);
    expect(localParts(anchored).second).toBe(21);
  });

  it('returns null for an invalid Date', () => {
    expect(parsePrismaTimestamp(new Date('nonsense'))).toBeNull();
  });
});

describe('toNaiveDbTimestamp', () => {
  it('formats an instant as a local wall-clock Postgres timestamp', () => {
    const naive = toNaiveDbTimestamp(new Date(2026, 11, 5, 1, 52, 21, 807));
    expect(naive).toBe('2026-12-05 01:52:21.807');
  });

  it('round-trips: naive -> UTC -> naive preserves the local day', () => {
    const naive = '2026-12-05 01:52:21.807';
    const iso = formatDbTimestamp(naive)!;
    const recovered = toNaiveDbTimestamp(new Date(iso));
    expect(recovered).toBe(naive);
  });
});

describe('toLocalDateString', () => {
  it('returns the local calendar day, not the UTC one', () => {
    // Built from local components so the expectation is timezone-independent.
    const local = new Date(2026, 11, 5, 9, 30, 0);
    expect(toLocalDateString(local)).toBe('2026-12-05');
  });

  it('keeps the day for an instant shortly after local midnight', () => {
    // The bug this guards: `toISOString().slice(0, 10)` returns the *UTC*
    // day, which is the previous day between local midnight and 08:00 in
    // Asia/Shanghai — shifting every "today" query onto the wrong date.
    //
    // The assertion is timezone-independent: the helper must always agree
    // with the local calendar day, and on a host ahead of UTC the UTC
    // shortcut must visibly disagree.
    const justAfterMidnight = new Date(2026, 11, 5, 0, 30, 0);
    expect(toLocalDateString(justAfterMidnight)).toBe('2026-12-05');

    // Only meaningful in timezones ahead of UTC (UTC offset < 0).
    const offsetMinutes = -justAfterMidnight.getTimezoneOffset();
    if (offsetMinutes > 0) {
      expect(justAfterMidnight.toISOString().slice(0, 10)).not.toBe(
        toLocalDateString(justAfterMidnight),
      );
    }
  });

  it('handles month and year boundaries', () => {
    expect(toLocalDateString(new Date(2026, 0, 1, 12, 0, 0))).toBe('2026-01-01');
    expect(toLocalDateString(new Date(2026, 11, 31, 23, 59, 0))).toBe('2026-12-31');
  });

  it('zero-pads month and day', () => {
    expect(toLocalDateString(new Date(2026, 8, 7, 10, 0, 0))).toBe('2026-09-07');
  });
});
