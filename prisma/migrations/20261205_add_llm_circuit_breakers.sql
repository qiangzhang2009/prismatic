-- ============================================
-- Add llm_circuit_breakers table (cross-instance circuit breaker state)
-- Date: 2026-12-05
--
-- Purpose:
--   The LLM circuit breaker in src/lib/llm-safe.ts previously kept state in a
--   module-level variable. On Vercel every function instance is a separate
--   process, so the breaker was effectively per-instance: N concurrent
--   requests each saw "circuit closed" and all hit the provider, defeating
--   the purpose of the breaker and amplifying cost during an outage.
--
--   This table holds the shared truth. The code keeps a short-lived local
--   cache (5s) in front of it to avoid a DB round-trip on every request.
--
-- Safety: purely additive. Creates one new table, no existing data touched.
-- ============================================

CREATE TABLE IF NOT EXISTS "llm_circuit_breakers" (
  "provider"    TEXT PRIMARY KEY,
  "failures"    INTEGER NOT NULL DEFAULT 0,
  "lastFailure" BIGINT  NOT NULL DEFAULT 0,
  "isOpen"      BOOLEAN NOT NULL DEFAULT FALSE,
  "updatedAt"   TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Seed the three providers we support so the first request doesn't need an upsert
INSERT INTO "llm_circuit_breakers" ("provider", "failures", "lastFailure", "isOpen", "updatedAt")
VALUES
  ('deepseek',  0, 0, FALSE, NOW()),
  ('anthropic', 0, 0, FALSE, NOW()),
  ('openai',    0, 0, FALSE, NOW())
ON CONFLICT ("provider") DO NOTHING;
