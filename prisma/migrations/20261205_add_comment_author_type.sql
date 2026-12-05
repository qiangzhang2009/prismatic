-- ============================================
-- Add authorType discriminator to comments
-- Date: 2026-12-05
--
-- Purpose:
--   The community comment feed mixes two kinds of rows in one table:
--     1. Real visitor posts (registered user or anonymous random nickname)
--     2. Auto-generated guardian discussion posts (persona-authored)
--   With no discriminator, `ORDER BY createdAt DESC` puts the auto-generated
--   guardian posts on page 1 and pushes every real visitor comment to a
--   later page, making the community look dead.
--
-- Safety: purely additive. No column is dropped, no rows are deleted.
-- ============================================

-- ─── 1. Add column (idempotent) ───────────────────────────────────────────
ALTER TABLE "comments"
  ADD COLUMN IF NOT EXISTS "authorType" TEXT NOT NULL DEFAULT 'user';

-- ─── 2. Index for the feed query (authorType, status, newest first) ────────
CREATE INDEX IF NOT EXISTS "comments_authorType_status_createdAt_idx"
  ON "comments" ("authorType", "status", "createdAt");

-- ─── 3. Backfill legacy guardian rows ─────────────────────────────────────
-- Guardian posts are written by the autonomous discussion engine, which never
-- sets `userId` or `ipHash`, and always uses a scheduled persona's display name
-- as the nickname.
--
-- We match against the explicit set of guardian personas rather than joining a
-- persona table: the `personas` / `distilled_personas` tables are populated by
-- the seed pipeline and can drift from the display names the guardian engine
-- actually writes (e.g. a name character differs between DB and code), which
-- would silently misclassify rows.
DO $$
DECLARE
  guardian_names TEXT[] := ARRAY[
    '庄子', '老子', '孔子', '苏格拉底', '马可·奥勒留',
    '理查德·费曼', '史蒂夫·乔布斯', '查理·芒格', '沃伦·巴菲特',
    '埃隆·马斯克', '纳西姆·塔勒布', '纳瓦尔·拉维坎特'
  ];
BEGIN
  UPDATE "comments"
     SET "authorType" = 'guardian'
   WHERE "authorType" = 'user'
     AND "userId" IS NULL
     AND "ipHash" IS NULL
     AND "nickname" = ANY(guardian_names);
END $$;
