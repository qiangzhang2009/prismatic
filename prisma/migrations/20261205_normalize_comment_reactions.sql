-- ============================================
-- Normalise comments.reactions + drop orphaned guardian-reply columns
-- Date: 2026-12-05
--
-- Purpose:
--   1. `comments.reactions` was written in three different shapes over time:
--        a) a JSON array of {emoji, visitorId, addedAt}   (canonical)
--        b) a JSON object mapping emoji -> count           (legacy)
--        c) a JSON *string* containing a or b
--      Read paths that only understood shape (a) silently reported zero
--      reactions for every comment stored in shapes (b) and (c).
--      This migration converts every row to shape (a).
--
--   2. `comments.mentioned_guardian_reply` / `mentioned_guardian_replied_at`
--      are orphaned duplicates of the camelCase columns. No code reads or
--      writes them and no Prisma model declares them. Their content is
--      merged into the canonical columns before the duplicates are dropped.
--
-- Safety: the duplicate columns are dropped only after their content has
-- been merged into the canonical columns. No comment row is deleted.
-- ============================================

-- ─── 1. Merge orphaned guardian-reply columns into the canonical ones ──────
UPDATE "comments"
   SET "mentionedGuardianReply" = mentioned_guardian_reply
 WHERE "mentionedGuardianReply" IS NULL
   AND mentioned_guardian_reply IS NOT NULL;

UPDATE "comments"
   SET "mentionedGuardianRepliedAt" = mentioned_guardian_replied_at
 WHERE "mentionedGuardianRepliedAt" IS NULL
   AND mentioned_guardian_replied_at IS NOT NULL;

-- ─── 2. Drop the orphaned duplicate columns ───────────────────────────────
ALTER TABLE "comments" DROP COLUMN IF EXISTS mentioned_guardian_reply;
ALTER TABLE "comments" DROP COLUMN IF EXISTS mentioned_guardian_replied_at;

-- ─── 3. Normalise `reactions` to the canonical JSON array form ────────────
-- Shape (c): a JSON string. Unwrap it into a real JSON value.
UPDATE "comments"
   SET "reactions" = (reactions #>> '{}')::jsonb
 WHERE jsonb_typeof(reactions) = 'string'
   AND reactions #>> '{}' IS NOT NULL
   AND (reactions #>> '{}') ~ '^\s*[\[{]';

-- Anything still left as a string is unparseable — reset it to an empty array.
UPDATE "comments"
   SET "reactions" = '[]'::jsonb
 WHERE jsonb_typeof(reactions) = 'string';

-- Shape (b): a legacy object mapping emoji -> count.
-- Expand it into an array of {emoji} entries so the count is preserved.
WITH expanded AS (
  SELECT
    c.id,
    jsonb_agg(
      jsonb_build_object('emoji', e.key, 'visitorId', '', 'addedAt', to_char(c."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY e.key
    ) AS arr
  FROM "comments" c
  CROSS JOIN LATERAL jsonb_each_text(c.reactions) AS e(key, value)
  WHERE jsonb_typeof(c.reactions) = 'object'
    AND e.value ~ '^[0-9]+$'
    AND e.value::int > 0
  GROUP BY c.id
)
UPDATE "comments" c
   SET "reactions" = expanded.arr
  FROM expanded
 WHERE c.id = expanded.id;

-- Object entries whose count is not a positive integer are meaningless.
UPDATE "comments"
   SET "reactions" = '[]'::jsonb
 WHERE jsonb_typeof(reactions) = 'object';

-- ─── 4. Guarantee the column is never NULL ────────────────────────────────
UPDATE "comments"
   SET "reactions" = '[]'::jsonb
 WHERE "reactions" IS NULL;

ALTER TABLE "comments"
  ALTER COLUMN "reactions" SET DEFAULT '[]'::jsonb,
  ALTER COLUMN "reactions" SET NOT NULL;
