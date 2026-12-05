-- ============================================
-- Add usageSource discriminator to messages
-- Date: 2026-12-05
--
-- Purpose:
--   管理后台的 Token 成本看板需要区分 token 数值的来源：
--     'api'       — 来自 DeepSeek/OpenAI/Anthropic API 返回的真实 usage
--     'estimated' — 服务端按字符数估算（客户端同步路径拿不到真实 usage）
--     'none'      — 无任何用量数据
--
--   两者混在一起看会导致误判：估算值按 chars/3 计算，系统性偏高，
--   管理员无法知道某个数字是真实账单还是推算。
--
--   注意：与已有的 `source` 字段语义正交 ——
--   `source` 追踪数据来源渠道（web/api/cron），
--   `usageSource` 追踪 token 数值的测量方式（api/estimated/none）。
--
-- Safety: purely additive. No column is dropped, no rows are deleted.
-- ============================================

-- ─── 1. Add column (idempotent) ───────────────────────────────────────────
ALTER TABLE "messages"
  ADD COLUMN IF NOT EXISTS "usageSource" TEXT;

-- ─── 2. Backfill existing rows by evidence ───────────────────────────────
-- 判断依据（按可靠性排序）：
--   a. messages 上有非零 tokensInput 或 tokensOutput → 真实 API usage
--   b. apiCost 非零 → 真实 API usage（由 estimateTokenCost 对真实 usage 计算）
--   c. 两者皆为 0/NULL → 无用量数据
--
-- 排除 '[message-counted]' 占位消息（那是计数用的哨兵行）。
DO $$
BEGIN
  UPDATE "messages"
     SET "usageSource" = 'api'
   WHERE "usageSource" IS NULL
     AND content != '[message-counted]'
     AND (
       COALESCE("tokensInput", 0) > 0
       OR COALESCE("tokensOutput", 0) > 0
       OR COALESCE("apiCost", 0) > 0
     );

  UPDATE "messages"
     SET "usageSource" = 'none'
   WHERE "usageSource" IS NULL
     AND content != '[message-counted]'
     AND COALESCE("tokensInput", 0) = 0
     AND COALESCE("tokensOutput", 0) = 0
     AND COALESCE("apiCost", 0) = 0;

  -- 占位哨兵行：无用量含义
  UPDATE "messages"
     SET "usageSource" = 'none'
   WHERE "usageSource" IS NULL
     AND content = '[message-counted]';
END $$;

-- ─── 3. Index for dashboard aggregation ───────────────────────────────────
-- 看板按 usageSource 分组统计 token 与成本
CREATE INDEX IF NOT EXISTS "messages_usageSource_createdAt_idx"
  ON "messages" ("usageSource", "createdAt");

-- ─── 4. Sanity check constraint (optional, non-blocking) ─────────────────
-- 不加 CHECK 约束 —— 未来若引入新的测量方式（如 'provider-reported'），
-- 不应因为旧约束而写入失败。取值由应用层保证。
