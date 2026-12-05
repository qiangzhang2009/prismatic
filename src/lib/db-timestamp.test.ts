import { describe, it, expect } from 'vitest';
import {
  formatDbTimestamp,
  parsePrismaTimestamp,
  toNaiveDbTimestamp,
} from './db-timestamp';

describe('formatDbTimestamp (Prisma access path)', () => {
  it('re-anchors a Date that Prisma shifted into UTC fields', () => {
    // Prisma reads the naive column value "2026-12-05 01:52:21.807" and
    // re-labels it as UTC, so the Date's UTC fields hold the local
    // wall-clock. The real instant is 2026-12-04T17:52:21.807Z.
    const shifted = new Date('2026-12-05T01:52:21.807Z');
    const iso = formatDbTimestamp(shifted)!;
    expect(iso).toBe('2026-12-04T17:52:21.807Z');
  });

  it('recovers the local calendar day for a near-midnight write', () => {
    // "2026-12-05 00:30:00" local (UTC+8) is 2026-12-04T16:30:00Z.
    const shifted = new Date('2026-12-05T00:30:00.000Z');
    expect(formatDbTimestamp(shifted)!).toBe('2026-12-04T16:30:00.000Z');
  });

  it('parses a naive timestamp string as local wall-clock', () => {
    expect(formatDbTimestamp('2026-12-05 01:52:21.807')!).toBe('2026-12-04T17:52:21.807Z');
    expect(formatDbTimestamp('2026-12-05 01:52:21')!).toBe('2026-12-04T17:52:21.000Z');
    expect(formatDbTimestamp('2026-12-05T01:52:21.807')!).toBe('2026-12-04T17:52:21.807Z');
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
    expect(anchored.getFullYear()).toBe(2026);
    expect(anchored.getMonth()).toBe(11);
    expect(anchored.getDate()).toBe(5);
    expect(anchored.getHours()).toBe(1);
    expect(anchored.getMinutes()).toBe(52);
    expect(anchored.getSeconds()).toBe(21);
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
    // The UTC instant is on Dec 4, but the local wall-clock is still Dec 5.
    expect(iso.slice(0, 10)).toBe('2026-12-04');
    const recovered = toNaiveDbTimestamp(new Date(iso));
    expect(recovered).toBe(naive);
  });
});
