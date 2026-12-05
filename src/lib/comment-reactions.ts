/**
 * Prismatic — Comment reaction normalisation
 *
 * The `comments.reactions` column has historically been written in three
 * different shapes:
 *
 *   1. An array of `{ emoji, visitorId, addedAt }` entries  (current format)
 *   2. An object mapping emoji -> count                   (legacy format)
 *   3. A JSON *string* containing either of the above     (written by code
 *      that called `JSON.stringify()` before storing)
 *
 * Reading only the array shape silently drops every reaction stored in the
 * other two formats, so comments appear to have zero reactions.
 *
 * This module provides one normaliser used by every read path.
 */

export interface ReactionEntry {
  emoji: string;
  visitorId?: string;
  addedAt?: string;
}

/**
 * Convert any stored `reactions` value into a flat array of reaction entries.
 *
 * Never throws: malformed values yield an empty array.
 */
export function normalizeReactions(raw: unknown): ReactionEntry[] {
  if (raw === null || raw === undefined) return [];

  let value: unknown = raw;

  // Shape 3: a JSON-encoded string.
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }

  // Shape 1: array of entries.
  if (Array.isArray(value)) {
    const out: ReactionEntry[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.emoji === 'string' && entry.emoji.length > 0) {
        out.push({
          emoji: entry.emoji,
          visitorId: typeof entry.visitorId === 'string' ? entry.visitorId : undefined,
          addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : undefined,
        });
      }
    }
    return out;
  }

  // Shape 2: object mapping emoji -> count.
  if (typeof value === 'object') {
    const out: ReactionEntry[] = [];
    for (const [emoji, count] of Object.entries(value as Record<string, unknown>)) {
      const n = Number(count);
      if (!Number.isFinite(n) || n <= 0) continue;
      for (let i = 0; i < n; i++) {
        out.push({ emoji });
      }
    }
    return out;
  }

  return [];
}

/**
 * Build the emoji -> count map and the current visitor's reaction.
 *
 * @param raw       the stored `reactions` value
 * @param visitorId the current visitor's id, used to detect their own reaction
 */
export function summarizeReactions(
  raw: unknown,
  visitorId?: string | null
): { counts: Record<string, number>; userReaction: string | null; total: number } {
  const counts: Record<string, number> = {};
  let userReaction: string | null = null;

  for (const entry of normalizeReactions(raw)) {
    counts[entry.emoji] = (counts[entry.emoji] || 0) + 1;
    if (visitorId && entry.visitorId && entry.visitorId === visitorId) {
      userReaction = entry.emoji;
    }
  }

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return { counts, userReaction, total };
}
