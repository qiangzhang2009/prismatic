import { describe, it, expect } from 'vitest';
import { normalizeReactions, summarizeReactions } from './comment-reactions';

describe('normalizeReactions', () => {
  it('handles the canonical array format', () => {
    const raw = [
      { emoji: '👍', visitorId: 'v1', addedAt: '2026-01-01T00:00:00.000Z' },
      { emoji: '👍', visitorId: 'v2' },
      { emoji: '❤️', visitorId: 'v3' },
    ];
    expect(normalizeReactions(raw)).toHaveLength(3);
  });

  it('handles the legacy object format', () => {
    const raw = { '👍': 5, '❤️': 2 };
    const normalized = normalizeReactions(raw);
    expect(normalized).toHaveLength(7);
    expect(normalized.filter(r => r.emoji === '👍')).toHaveLength(5);
  });

  it('handles a JSON-encoded string', () => {
    const raw = JSON.stringify([{ emoji: '🔥', visitorId: 'v1' }]);
    expect(normalizeReactions(raw)).toHaveLength(1);
  });

  it('handles a JSON-encoded object string', () => {
    const raw = JSON.stringify({ '👍': 3 });
    expect(normalizeReactions(raw)).toHaveLength(3);
  });

  it('returns an empty array for malformed strings instead of throwing', () => {
    expect(normalizeReactions('{not json')).toEqual([]);
    expect(normalizeReactions('"just a string"')).toEqual([]);
  });

  it('returns an empty array for null / undefined', () => {
    expect(normalizeReactions(null)).toEqual([]);
    expect(normalizeReactions(undefined)).toEqual([]);
  });

  it('drops malformed array entries', () => {
    const raw = [null, 'nope', { noEmoji: true }, { emoji: '👍' }];
    const normalized = normalizeReactions(raw);
    expect(normalized).toHaveLength(1);
    expect(normalized[0].emoji).toBe('👍');
  });

  it('ignores non-numeric counts in the object format', () => {
    const raw = { '👍': 'abc', '❤️': 2 };
    expect(normalizeReactions(raw)).toHaveLength(2);
  });
});

describe('summarizeReactions', () => {
  it('counts each emoji', () => {
    const raw = [
      { emoji: '👍', visitorId: 'v1' },
      { emoji: '👍', visitorId: 'v2' },
      { emoji: '❤️', visitorId: 'v3' },
    ];
    const { counts, total } = summarizeReactions(raw, 'v1');
    expect(counts['👍']).toBe(2);
    expect(counts['❤️']).toBe(1);
    expect(total).toBe(3);
  });

  it('detects the current visitor reaction', () => {
    const raw = [
      { emoji: '👍', visitorId: 'v1' },
      { emoji: '🔥', visitorId: 'v2' },
    ];
    expect(summarizeReactions(raw, 'v2').userReaction).toBe('🔥');
    expect(summarizeReactions(raw, 'v9').userReaction).toBeNull();
  });

  it('recovers counts from the legacy object format', () => {
    const { counts, total } = summarizeReactions({ '👍': 5 }, null);
    expect(counts['👍']).toBe(5);
    expect(total).toBe(5);
  });

  it('recovers counts from a JSON-encoded string', () => {
    const { counts, total } = summarizeReactions(JSON.stringify({ '👍': 5 }), null);
    expect(counts['👍']).toBe(5);
    expect(total).toBe(5);
  });
});
