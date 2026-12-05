/**
 * Prismatic Chat API
 * Node.js Runtime (60s timeout)
 *
 * Eight modes:
 *   solo       — single agent + conversation history
 *   prism      — parallel perspectives + synthesis (2 LLM calls)
 *   roundtable — FULL multi-turn dialogue in ONE LLM call
 *   mission    — FULL task plan + contributions + output in ONE LLM call
 *   epoch      — two-sided adversarial debate ("关公战秦琼")
 *   council    — advisory board with cross-evaluation + consensus
 *   oracle     — future diagnosis and prediction
 *   fiction    — collaborative storytelling with distinct voices
 */

import { NextRequest, NextResponse } from 'next/server';
import { nanoid } from 'nanoid';
import { createLLMProviderWithKey, type LLMResponse } from '@/lib/llm';
import { getPersonasByIds } from '@/lib/personas';
import { PERSONA_CONFIDENCE } from '@/lib/confidence';
import { authenticateRequest } from '@/lib/user-management';
import { prisma } from '@/lib/prisma';
import { trackEvent, trackEvents, incrementSessionMessages, trackChatStart, trackChatEnd } from '@/lib/analytics';
import { buildConversationId } from '@/lib/sync-engine';
import type { Mode } from '@/lib/types';
import { getPool } from '@/lib/db-pool';
import { safeLLMCall, type SafeLLMResult } from '@/lib/llm-safe';
import { checkUserPoints, deductPoints } from '@/lib/points-service';
import { resolveBillingMode } from '@/lib/billing/engine';

export const runtime = 'nodejs';

export function getModelName(llmType: 'deepseek' | 'openai' | 'anthropic'): string {
  switch (llmType) {
    case 'openai': return 'gpt-4o';
    case 'anthropic': return 'claude-sonnet-4-20250514';
    default: return 'deepseek-v4-flash';
  }
}

/**
 * Creates LLM provider using user's API key (mode A) or platform key (mode B).
 */
function makeLLM(type: 'deepseek' | 'openai' | 'anthropic', key?: string) {
  return createLLMProviderWithKey(type, key);
}

// ─── Persistence ────────────────────────────────────────────────────────────────

function getDbPool() {
  return getPool();
}

/**
 * 持久化对话和消息记录到数据库。
 * 使用 raw SQL + 事务保证原子性，避免 Prisma nested write 在 skipDuplicates 时的兼容性问题。
 * 包括统计信息的更新（消息数、token、成本）。
 *
 * 关键设计：
 * - 事务包装：conversation 和 messages 作为原子单元
 * - tags 字段使用 text[] 类型
 * - metadata 使用有效 JSON（null 而不是 JSON.stringify(undefined)）
 */
export async function persistConversation(
  userId: string,
  conversationId: string,
  mode: string,
  type: string,
  participantIds: string[],
  messages: any[],
  totalTokens?: number,
  totalCost?: number,
  skipDailyCount?: boolean,
) {
  const totalTokensNum = totalTokens || 0;
  const totalCostNum = totalCost ? parseFloat(String(totalCost)) : 0;

  // ── Validate inputs ────────────────────────────────────────────────────────
  if (!conversationId || typeof conversationId !== 'string') {
    console.error('[persistConversation] FATAL: invalid conversationId', { conversationId, userId });
    return null;
  }
  if (!userId || typeof userId !== 'string') {
    console.error('[persistConversation] FATAL: invalid userId', { userId, conversationId });
    return null;
  }
  if (!Array.isArray(messages)) {
    console.error('[persistConversation] FATAL: messages is not an array', { conversationId });
    return null;
  }

  console.log(`[persistConversation] START conversation=${conversationId} mode=${mode} messages=${messages.length} tokens=${totalTokensNum} cost=${totalCostNum}`);

  const pool = getDbPool();
  const client = await pool.connect();

  try {
    // Use a transaction so conversation + messages are atomic
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Note: DB column order is: id, userId, title, mode, participants, archived, tags,
      // messageCount, totalTokens, totalCost, personaIds, createdAt, updatedAt
      // title is skipped (NULL), so we insert NULL at position 5 to keep params aligned.
      // PostgreSQL text[] columns need ARRAY[...]::text[] syntax, NOT JSON.
      // E.g. "{'steve-jobs','einstein'}" — the surrounding braces are part of the syntax.
      // ── Conversation ownership guard ─────────────────────────────────────────────
      // Prevent cross-user contamination: if an existing conversation belongs to
      // a DIFFERENT user, generate a new conversationId for this user instead
      // of overwriting the other user's conversation record.
      const existingConv = await client.query(
        `SELECT "userId" FROM conversations WHERE id = $1 LIMIT 1`,
        [conversationId]
      );
      const existingOwner = existingConv.rows[0]?.userId;
      const actualConvId = (existingOwner && existingOwner !== userId)
        ? nanoid()  // hijacked conversationId — create a new one for this user
        : conversationId;

      if (actualConvId !== conversationId) {
        console.warn(`[persistConversation] conversationId=${conversationId} owned by ${existingOwner}, creating new id=${actualConvId} for userId=${userId}`);
      }

      const participantArray = participantIds.length > 0
        ? '{' + participantIds.map(p => '"' + p.replace(/"/g, '\\"') + '"').join(',') + '}'
        : '{}';
      // ── Upsert conversation: guarantee record exists + set messageCount from DB (authoritative) ──
      // Query real count FIRST (before messages are inserted this round), so ON CONFLICT
      // uses the previous state. Then re-query after insert to get the true final count.
      const preInsertCount = await pool.query(
        `SELECT COUNT(*) as cnt FROM messages WHERE "conversationId" = $1`,
        [actualConvId]
      );
      const preCount = parseInt(preInsertCount.rows[0]?.cnt ?? '0', 10);

      // Pre-query existing message IDs so we can accurately count real inserts
      // (PostgreSQL ON CONFLICT DO NOTHING returns rowCount=0 for conflicts, but we need
      // to know which IDs were truly new vs. skipped — we use a Set for O(1) lookups)
      const preIdsResult = await pool.query(
        `SELECT id FROM messages WHERE "conversationId" = $1`,
        [actualConvId]
      );
      const preInsertMsgIds = new Set(preIdsResult.rows.map((r: any) => r.id));
      // Ensure the conversation record exists (upsert).
      // messageCount: 0 for new conversations (will be updated to real count after insert).
      // For existing conversations, keep their current messageCount — it will be corrected
      // after the batch insert by the UPDATE below that sets it to realMsgCount.
      await client.query(`
        INSERT INTO conversations (id, "userId", title, type, mode, participants, archived, tags,
                               "messageCount", "totalTokens", "totalCost", "personaIds", "createdAt", "updatedAt")
        VALUES ($1, $2, NULL, $3, $4, $5::text[], false, '{}'::text[],
                0, $6, $7, $5::text[], NOW(), NOW())
        ON CONFLICT (id) DO UPDATE SET
          "userId" = conversations."userId",
          mode = EXCLUDED.mode,
          participants = EXCLUDED.participants,
          "personaIds" = EXCLUDED."personaIds",
          "totalTokens" = EXCLUDED."totalTokens",
          "totalCost" = EXCLUDED."totalCost",
          "updatedAt" = NOW()
      `, [actualConvId, userId, type, mode, participantArray, totalTokensNum, totalCostNum]);
      console.log(`[persistConversation] STEP_upsert_ok conversation=${actualConvId} messages_param=${messages.length}`);

      // ── Insert messages in a single batch ──────────────────────────────────────
      // Collect all valid messages and insert them in ONE query to avoid the overhead
      // of N separate round-trips to the database. Each message is pre-processed before
      // the batch so the SQL is simple and fast.
      const validMessages: {
        id: string; role: string; content: string;
        personaId: string | null; modelUsed: string | null;
        tokensInput: number | null; tokensOutput: number | null;
        apiCost: number | null; metadata: string | null; ts: Date;
      }[] = [];

      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;

        const msgId = msg.id || nanoid();
        const resolvedPersonaId = msg.personaId || msg.speakerId || msg.assignedTo || null;
        const role = msg.role === 'agent' ? 'assistant'
          : msg.role === 'user' || msg.role === 'assistant' ? msg.role
          : String(msg.role ?? 'user');
        const tsRaw = msg.timestamp;
        const ts = tsRaw instanceof Date ? tsRaw
          : (tsRaw ? new Date(tsRaw as string | number) : new Date());
        if (isNaN(ts.getTime())) continue; // Skip invalid timestamps

        // Build metadata: inject skipDailyCount flag so getDailyMessageCount can filter it out.
        // Handles both object metadata (normal case) and pre-stringified metadata (TCM passes strings).
        let metadataValue: string | null = null;
        if (msg.metadata) {
          if (typeof msg.metadata === 'object') {
            const meta = { ...msg.metadata as Record<string, unknown> };
            if (skipDailyCount) meta.skipDailyCount = true;
            metadataValue = JSON.stringify(meta);
          } else if (typeof msg.metadata === 'string') {
            // Pre-stringified JSON (TCM case) — parse, inject flag, re-stringify
            try {
              const meta = JSON.parse(msg.metadata);
              if (skipDailyCount) meta.skipDailyCount = true;
              metadataValue = JSON.stringify(meta);
            } catch {
              // Invalid JSON: set minimal metadata with skip flag
              if (skipDailyCount) metadataValue = JSON.stringify({ skipDailyCount: true });
            }
          }
        } else if (skipDailyCount) {
          metadataValue = JSON.stringify({ skipDailyCount: true });
        }

        validMessages.push({
          id: msgId,
          role,
          content: typeof msg.content === 'string' ? msg.content : '',
          personaId: resolvedPersonaId,
          modelUsed: msg.modelUsed || null,
          tokensInput: msg._usage?.promptTokens ?? msg.tokensInput ?? null,
          tokensOutput: msg._usage?.completionTokens ?? msg.tokensOutput ?? null,
          apiCost: msg.apiCost ? parseFloat(String(msg.apiCost)) : null,
          metadata: metadataValue,
          ts,
        });
      }

      let totalInserted = 0;
      let totalSkipped = 0;

      if (validMessages.length > 0) {
        // Build a single INSERT with multiple VALUES rows.
        // Only include columns we actually set; all other columns (tokensUsed, latencyMs,
        // confidence, round, consensus, source) have DB-side defaults and will be filled
        // automatically.
        const rows: string[] = [];
        const params: any[] = [];
        let paramIdx = 1;

        for (const msg of validMessages) {
          // 12 columns: id, conversationId, userId, role, content, personaId, modelUsed,
          //             tokensInput, tokensOutput, apiCost, metadata, createdAt
          rows.push(`($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++})`);
          params.push(
            msg.id, actualConvId, userId, msg.role, msg.content,
            msg.personaId, msg.modelUsed, msg.tokensInput, msg.tokensOutput,
            msg.apiCost, msg.metadata, msg.ts
          );
        }

        const batchInsert = `
          INSERT INTO messages (id, "conversationId", "userId", role, content,
                               "personaId", "modelUsed", "tokensInput", "tokensOutput",
                               "apiCost", metadata, "createdAt")
          VALUES ${rows.join(', ')}
          ON CONFLICT (id) DO NOTHING
        `;

        await client.query(batchInsert, params);
        // DO NOTHING: rowCount is 0 on conflict, so rowCount == validMessages.length means all-new.
        // But the most reliable approach is to count actual new rows by checking which IDs were new.
        // Since we already pre-compute existing IDs above (preInsertMsgIds), count how many of
        // validMessages have IDs not in preInsertMsgIds — that's the real insertion count.
        totalInserted = validMessages.filter(m => !preInsertMsgIds.has(m.id)).length;
        totalSkipped = validMessages.length - totalInserted;
      }

      console.log(`[persistConversation] STEP_done conversation=${actualConvId} messages=${messages.length} inserted=${totalInserted} skipped=${totalSkipped}`);

      // ── Sync messageCount from messages table (authoritative count, not local counter) ──
      const msgCountResult = await client.query(
        `SELECT COUNT(*) as cnt FROM messages WHERE "conversationId" = $1`,
        [actualConvId]
      );
      const realMsgCount = parseInt(msgCountResult.rows[0]?.cnt ?? '0', 10);

      // ── Set updatedAt to last message timestamp (fixes admin list ordering) ──
      const lastTs = validMessages.length > 0
        ? new Date(Math.max(...validMessages.map(m => m.ts.getTime())))
        : new Date();
      await client.query(
        `UPDATE conversations SET "updatedAt" = $1, "messageCount" = $2 WHERE id = $3`,
        [lastTs, realMsgCount, actualConvId]
      );

      await client.query('COMMIT');
      client.release();
      return { id: actualConvId, inserted: totalInserted, skipped: totalSkipped };
    } catch (innerErr) {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
      throw innerErr;
    }
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    const errStack = error instanceof Error ? error.stack?.split('\n').slice(0, 3).join(' | ') : '';
    const hint = errMsg.includes('permission') ? ' → DB permission issue'
      : errMsg.includes('relation') && errMsg.includes('does not exist') ? ' → Table does not exist — run migration'
      : errMsg.includes('connection') || errMsg.includes('timeout') ? ' → DB connection issue'
      : errMsg.includes('unique') || errMsg.includes('duplicate') ? ' → Unique constraint violation'
      : errMsg.includes('invalid input syntax for type json') ? ' → metadata field has invalid JSON'
      : '';
    console.error(`[persistConversation] STEP_FATAL error=${errMsg} hint=${hint} stack=${errStack} messages=${messages.length}`);
    client.release();
    return null;
  }
}

/**
 * 计算单个 LLM 调用的 token 使用和成本。
 *
 * 2026-05-16 修正：
 * - deepseek-v4-flash Input=0.27 CNY/1M → 实际应为 ¥1.00/1M（无缓存）
 *   因 Prompt Cache 平均命中率约 70%，综合 input 成本约 ¥0.30/1M，取 0.00030
 * - deepseek-chat (v3) Input=0.27 CNY/1M，Output=0.27 CNY/1M
 * - 旧代码 0.00027 仅是估算的 27%，导致页面显示的 API 成本严重偏低
 *   （实际成本约为显示值的 3.7 倍）
 */
export function estimateTokenCost(model: string, inputTokens: number, outputTokens: number): { tokensInput: number; tokensOutput: number; cost: number } {
  // DeepSeek 官方定价（2026年）: Input ¥1.00/1M, Output ¥2.00/1M
  // https://api-docs.deepseek.com/quick_start/pricing
  // Flash 模型含 Prompt Cache，综合实测 input 成本约 ¥0.30/1M
  const inputCostPer1k: Record<string, number> = {
    'deepseek-v4-flash': 0.00030,  // ¥0.30/1M，综合了缓存命中率的实测值
    'deepseek-v4-pro': 0.00100,     // ¥1.00/1M（无缓存）
    'deepseek-chat': 0.00027,       // V3: ¥0.27/1M（含缓存优惠）
    'gpt-4o': 0.03000,
    'claude-sonnet-4-20250514': 0.03000,
  };
  const outputCostPer1k: Record<string, number> = {
    'deepseek-v4-flash': 0.00200,   // ¥2.00/1M
    'deepseek-v4-pro': 0.00600,     // ¥6.00/1M
    'deepseek-chat': 0.00027,       // V3: ¥0.27/1M
    'gpt-4o': 0.06000,
    'claude-sonnet-4-20250514': 0.15000,
  };

  const inputRate = inputCostPer1k[model] || 0.01;
  const outputRate = outputCostPer1k[model] || 0.01;

  const inputCost = (inputTokens / 1000) * inputRate;
  const outputCost = (outputTokens / 1000) * outputRate;

  return {
    tokensInput: inputTokens,
    tokensOutput: outputTokens,
    cost: inputCost + outputCost,
  };
}

async function llmChat(
  _llm: { chat: (opts: any) => Promise<LLMResponse> },
  _model: string,
  messages: any[],
  options: { temperature?: number; maxTokens: number }
): Promise<LLMResponse> {
  // The billing provider is determined earlier; we use safeLLMCall for
  // circuit-breaker + budget-guard + injection protection.
  // Billing mode (A or B) determines the API key; userId determines budget scope.
  // We pass the billing-determined userId and plan through a closure.
  void _llm;
  void _model;

  // Resolve userId from the outer POST scope via a closure.
  // The actual call is made in handleMode with resolved billing context.
  throw new Error('llmChat is deprecated — use safeLLMCall() instead');
}

function safeLLM(
  userId: string,
  userPlan: string,
  providerType: 'deepseek' | 'openai' | 'anthropic',
  apiKey: string | undefined,
  messages: any[],
  options: { temperature?: number; maxTokens: number }
): Promise<SafeLLMResult> {
  return safeLLMCall({
    userId,
    userPlan,
    messages,
    apiKey,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
  });
}

/**
 * Resolves personas from the database (for slugs not in hardcoded PERSONA_LIST).
 * Falls back to empty array if DB is unavailable.
 */
async function resolvePersonasFromDB(ids: string[]): Promise<any[]> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return [];

  const { getPersonasByIds } = await import('@/lib/personas');
  const { getPool } = await import('@/lib/db-pool');
  const hardcoded = getPersonasByIds(ids);
  const foundIds = new Set(hardcoded.map(p => p.id));
  const dbIds = ids.filter(id => !foundIds.has(id));
  if (dbIds.length === 0) return [];

  const pool = getPool();
  try {
    const placeholders = dbIds.map((_, i) => `$${i + 1}`).join(', ');
    const result = await pool.query(
      `SELECT slug, name, "nameZh", nameen, domain, "taglineZh", "briefZh",
              "accentColor", "gradientFrom", "gradientTo",
              "systemPromptTemplate", "identityPrompt",
              strengths, blindspots, "mentalModels", "decisionHeuristics",
              "expressionDNA", "values", "tensions", "honestBoundaries"
       FROM distilled_personas
       WHERE slug IN (${placeholders}) AND "isActive" = true`,
      dbIds
    );

    const parseJson = (raw: unknown): any => {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch { return raw; }
      }
      return raw;
    };

    const dbPersonas: any[] = result.rows.map(row => ({
      id: row.slug,
      slug: row.slug,
      name: row.name || row.nameen || '',
      nameZh: row.nameZh || row.name || '',
      domain: row.domain ?? [],
      accentColor: row.accentColor || '#4d96ff',
      gradientFrom: row.gradientFrom || '#4d96ff',
      gradientTo: row.gradientTo || '#c77dff',
      tagline: row.tagline || '',
      taglineZh: row.taglineZh || '',
      brief: row.brief || '',
      briefZh: row.briefZh || '',
      systemPromptTemplate: parseJson(row.systemPromptTemplate) ?? '',
      identityPrompt: parseJson(row.identityPrompt) ?? '',
      strengths: parseJson(row.strengths) ?? [],
      blindspots: parseJson(row.blindspots) ?? [],
      mentalModels: parseJson(row.mentalModels) ?? [],
      decisionHeuristics: parseJson(row.decisionHeuristics) ?? [],
      expressionDNA: parseJson(row.expressionDNA) ?? {},
      values: parseJson(row.values) ?? [],
      tensions: parseJson(row.tensions) ?? [],
      honestBoundaries: parseJson(row.honestBoundaries) ?? [],
    }));

    return dbPersonas;
  } catch (err) {
    console.error('[resolvePersonasFromDB]', err);
    return [];
  }
}

function getPersonaConfidence(personaId: string): number {
  const c = PERSONA_CONFIDENCE[personaId];
  return c ? c.overall / 100 : 0.5; // 0-1 scale
}

// ─── Solo: Deep Dive ────────────────────────────────────────────────────────

async function handleSolo(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  message: string,
  history: any[] = []
) {
  const persona = personas[0];

  const edna = persona.expressionDNA || {};

  // Build voice profile: pull actual extracted DNA fields from the persona, not
  // abstract boilerplate from systemPromptTemplate (which said "语气：中性" for
  // every persona and is the source of the "AI 味").
  const sigWords = Array.isArray(persona?.signatureWords)
    ? persona.signatureWords.map((w: any) => w.wordZh || w.word).filter(Boolean).join('、')
    : '';
  const verbalMarkers = Array.isArray(edna?.verbalMarkers) ? edna.verbalMarkers : [];
  const forbidden = Array.isArray(edna?.forbiddenWords) ? edna.forbiddenWords : [];
  const toneLabel = edna?.tone && edna.tone !== 'formal' ? edna.tone : '';
  const certaintyLabel = edna?.certaintyLevel || '';
  const speakingStyle = edna?.speakingStyle || '';
  const chineseAdaptation = edna?.chineseAdaptation || '';
  const rhythm = edna?.rhythm || '';
  const sentenceStyle = Array.isArray(edna?.sentenceStyle) ? edna.sentenceStyle : [];
  const humorStyle = edna?.humorStyle || '';
  const quotePatterns = Array.isArray(edna?.quotePatterns) ? edna.quotePatterns : [];

  const voiceProfileLines: string[] = [];
  if (speakingStyle) voiceProfileLines.push(`【说话风格】${speakingStyle}`);
  if (rhythm) voiceProfileLines.push(`【节奏】${rhythm}`);
  if (toneLabel) voiceProfileLines.push(`【语调】${toneLabel}`);
  if (certaintyLabel) voiceProfileLines.push(`【确信度】${certaintyLabel}`);
  if (humorStyle) voiceProfileLines.push(`【幽默】${humorStyle}`);
  if (sentenceStyle.length) voiceProfileLines.push(`【句式习惯】${sentenceStyle.join('；')}`);
  if (quotePatterns.length) voiceProfileLines.push(`【引用习惯】${quotePatterns.join('；')}`);
  if (verbalMarkers.length) voiceProfileLines.push(`【口头禅/常用短语（必须自然穿插）】${verbalMarkers.join('、')}`);
  if (sigWords) voiceProfileLines.push(`【标志词（适当嵌入表达）】${sigWords}`);
  if (forbidden.length) voiceProfileLines.push(`【禁用词（不要使用）】${forbidden.join('、')}`);
  if (chineseAdaptation) voiceProfileLines.push(`【中文表达策略】${chineseAdaptation}`);
  voiceProfileLines.push(`【指令】上面的口头禅/标志词要在合适场景自然出现1-2次，而不是每句都用；用第一人称"我"；像真人一样说话，不要"作为..."或"从XX角度看..."的 AI 腔。`);

  const systemPrompt = `${persona.systemPromptTemplate}
Identity: ${persona.identityPrompt}
Strengths: ${persona.strengths.map((s: string | { text: string; textZh?: string; description?: string; descriptionZh?: string }) => typeof s === 'string' ? s : (s.textZh || s.text || s.description || '')).join(', ')}

${voiceProfileLines.join('\n')}`;

  const msgs: any[] = [{ role: 'system', content: systemPrompt }];

  for (const h of history.slice(-8)) {
    msgs.push({ role: 'user', content: h.content });
    if (h.response) msgs.push({ role: 'assistant', content: h.response });
  }

  msgs.push({ role: 'user', content: message });

  const result = await safeLLM(userId, userPlan, provider, apiKey, msgs, { temperature: 0.7, maxTokens: 500 });
  if (!result.success) {
    throw new Error(result.error || 'LLM call failed');
  }

  return [{
    id: nanoid(),
    personaId: persona.id,
    role: 'agent',
    content: result.content || '',
    confidence: getPersonaConfidence(persona.id),
    timestamp: new Date().toISOString(),
    _usage: result.usage,
  }];
}

// ─── Prism: Multi-Perspective ────────────────────────────────────────────────
// Step 1: All personas answer in parallel
// Step 2: Synthesis

async function handlePrism(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  question: string
) {

  // Step 1: Parallel perspective answers
  const perspectiveResults = await Promise.allSettled(
    personas.map(async (persona) => {
      const edna = persona.expressionDNA || {};
      const sigWords = Array.isArray(persona?.signatureWords)
        ? persona.signatureWords.map((w: any) => w.wordZh || w.word).filter(Boolean).join('、')
        : '';
      const verbalMarkers = Array.isArray(edna?.verbalMarkers) ? edna.verbalMarkers : [];
      const forbidden = Array.isArray(edna?.forbiddenWords) ? edna.forbiddenWords : [];
      const speakingStyle = edna?.speakingStyle || '';
      const chineseAdaptation = edna?.chineseAdaptation || '';
      const voiceLines: string[] = [];
      if (speakingStyle) voiceLines.push(`【说话风格】${speakingStyle}`);
      if (verbalMarkers.length) voiceLines.push(`【口头禅】${verbalMarkers.join('、')}`);
      if (sigWords) voiceLines.push(`【标志词】${sigWords}`);
      if (forbidden.length) voiceLines.push(`【禁用词】${forbidden.join('、')}`);
      if (chineseAdaptation) voiceLines.push(`【中文策略】${chineseAdaptation}`);
      voiceLines.push('用第一人称"我"，150字以内，自然穿插口头禅/标志词，像真人说话。');

      const prompt = `${persona.systemPromptTemplate}
Identity: ${persona.identityPrompt}

${voiceLines.join('\n')}

问题：「${question}」

用你的视角和思维方式回答这个问题。`;
      const result = await safeLLM(userId, userPlan, provider, apiKey,
        [{ role: 'system', content: prompt }, { role: 'user', content: question }],
        { temperature: 0.7, maxTokens: 250 }
      );
      if (!result.success) throw new Error(result.error);
      return {
        personaId: persona.id,
        nameZh: persona.nameZh,
        response: result.content || '',
        _usage: result.usage,
      };
    })
  );

  const perspectives = perspectiveResults
    .filter(r => r.status === 'fulfilled')
    .map(r => (r as PromiseFulfilledResult<any>).value);

  if (perspectives.length === 0) return { messages: [], synthesis: null };

  // Step 2: Synthesis
  const perspectiveTexts = perspectives
    .map(p => `[${p.nameZh}]: ${p.response}`)
    .join('\n\n');

  const synthesisResult = await safeLLM(userId, userPlan, provider, apiKey, [
    { role: 'system', content: '你是认知综合者。分析多个专家视角，给出共识、分歧和整合洞察，中文回复。' },
    { role: 'user', content: `问题：「${question}」\n\n各视角回答：\n${perspectiveTexts}\n\n请提取：1) 共识 2) 分歧 3) 整合洞察（各40字以内）` },
  ], { temperature: 0.4, maxTokens: 300 });

  if (!synthesisResult.success) {
    return {
      messages: perspectives.map(p => ({
        id: nanoid(),
        personaId: p.personaId,
        role: 'agent',
        content: p.response,
        confidence: getPersonaConfidence(p.personaId),
        timestamp: new Date().toISOString(),
        _usage: p._usage,
      })),
      synthesis: null,
    };
  }

  const messages = perspectives.map(p => ({
    id: nanoid(),
    personaId: p.personaId,
    role: 'agent',
    content: p.response,
    confidence: getPersonaConfidence(p.personaId),
    timestamp: new Date().toISOString(),
    _usage: p._usage,
  }));

  return {
    messages,
    synthesis: {
      id: nanoid(),
      content: synthesisResult.content || '',
      timestamp: new Date().toISOString(),
      _usage: synthesisResult.usage,
    },
  };
}

// ─── Roundtable: Full Multi-Turn Dialogue in ONE Call ───────────────────────
// The LLM generates the complete dialogue (openings + reactions + convergence)
// as a structured response in a single LLM call. Much faster and more reliable.

async function handleRoundtable(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  topic: string
) {

  // Roundtable requires at least 2 personas — a single "debate" has no
  // collision points to surface, and silently faking one with placeholder text
  // produced misleading "各方观点已呈现。" messages.
  const speakers = personas.slice(0, 5);
  if (speakers.length < 2) {
    throw new Error('圆桌模式需要至少 2 位思想家。请在 picker 中多选几位。');
  }

  // Build a mapping of persona IDs to names for reliable speaker matching
  const speakerMap = Object.fromEntries(speakers.map((p) => [p.nameZh, p.id]));

  // Minimal persona descriptions to keep input token count low
  const speakerList = speakers.map((p, i) =>
    `${i + 1}. ${p.nameZh}（${p.strengths.slice(0, 2).map((s: any) => typeof s === 'string' ? s : (s.textZh || s.text || s.description || '')).join('、')}）`
  ).join('\n');

  // Keep the prompt simple and natural. Over-specifying the format (e.g.
  // "must output exactly N lines") has been observed to cause DeepSeek to
  // return an empty string — likely a safety/policy filter response.
  const names = speakers.map((p) => p.nameZh).join('、');
  const systemPrompt = `你是一名圆桌主持人。下面列了几位思想家，请你引导他们围绕用户给出的"话题"展开对话。

要求：
- **每一位人物都必须发言，且各发言 2 轮**（即 ${names} 每人各有 2 行发言）
- 每人每次发言不超过 60 字，用中文回复
- 总共输出 ${speakers.length * 2 + 1} 行（${speakers.length} 人 × 2 轮 + 1 行总结）

格式：
- 发言行：**人物名**: 发言内容
- 最后一行：**总结**: 一句话指出各方的盲点与碰撞点（不超过 50 字）

严格约束：
- 人物名必须与题目给出的人物名完全一致（不要加别名、不要改字）
- 第一轮按题目列出的人物顺序各说一句；第二轮同样按顺序各说一句
- 不要遗漏任何人物，不要输出额外说明、标题或前后缀`;

  const userPrompt = `话题：${topic}
人物：${speakerList}

现在请按要求输出对话。`;

  console.log('[Roundtable] userPrompt:', userPrompt.slice(0, 300));
  // Retry once on empty content. DeepSeek's `deepseek-v4-flash` is a
  // reasoning model that consumes most of `max_tokens` on `<think>` and
  // returns content="" with HTTP 200 when truncated. We now default to
  // `deepseek-chat` (non-reasoning, faster, cheaper) — this retry is
  // defensive only.
  let result = await safeLLM(userId, userPlan, provider, apiKey,
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    { temperature: 0.7, maxTokens: 1500 }
  );
  if (result.success && !(result.content || '').trim()) {
    console.warn('[Roundtable] First attempt returned empty content; retrying with temperature=0.9');
    await new Promise((r) => setTimeout(r, 1500));
    result = await safeLLM(userId, userPlan, provider, apiKey,
      [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
      { temperature: 0.9, maxTokens: 1500 }
    );
  }
  if (!result.success) {
    throw new Error(result.error || 'LLM call failed');
  }

  const rawContent = (result.content || '').trim();
  console.log('[Roundtable] provider used:', result.provider, '| content length:', rawContent.length, '| usage:', JSON.stringify(result.usage));
  if (!rawContent) {
    // Include enough diagnostic detail for the user to triage without
    // needing to open server logs.
    throw new Error(
      'Roundtable 解析失败：LLM 返回空内容（已重试一次仍为空）。' +
      '这通常是 DeepSeek 推理模型被 max_tokens 截断导致。' +
      '请刷新页面或在控制台查看 [Roundtable] 日志。'
    );
  }

  // Strategy 1: Try markdown speaker pattern (primary)
  const speakerRegex = /^\*\*(.+?)\*\*[:：]\s*(.+)$/gm;
  const markdownMatches: { speakerName: string; content: string }[] = [];
  let match;
  while ((match = speakerRegex.exec(rawContent)) !== null) {
    markdownMatches.push({ speakerName: match[1].trim(), content: match[2].trim() });
  }

  let turns: any[] = [];
  let convergence = '';

  // Summary speakers are recognised by name OR by being the last line of the
  // dialogue block (the system prompt asks for that structure explicitly).
  const SUMMARY_KEYWORDS = /总结|盲点|碰撞|共识|启示|结论|核心/;

  // Resolve a speaker name from the LLM response to a persona id.
  // Handles exact match, partial matches (e.g. "乔布斯" → "史蒂夫·乔布斯"),
  // and strings containing surrounding whitespace.
  // Fallback: if no match, use positional assignment (best-effort).
  //
  // Declared at function scope because it is used by the markdown strategy,
  // the JSON fallback strategy, and the missing-speaker retry path.
  const resolveSpeakerId = (name: string, idx: number): string => {
    const clean = name.replace(/[\s*]/g, '');
    if (speakerMap[name]) return speakerMap[name];
    // Partial: one contains the other
    for (const sp of speakers) {
      if (clean.includes(sp.nameZh) || sp.nameZh.includes(clean)) return sp.id;
    }
    return speakers[idx % speakers.length]?.id ?? 'unknown';
  };

  if (markdownMatches.length > 0) {
    // Try to find the summary line by:
    //   (a) speaker name matches summary keywords, OR
    //   (b) it's the last markdown match (the prompt puts the summary last).
    // Priority: keyword match first (more reliable), then position-based.
    const byKeyword = markdownMatches.find((m) =>
      SUMMARY_KEYWORDS.test(m.speakerName),
    );
    const byPosition = markdownMatches[markdownMatches.length - 1];
    const summaryMatch =
      byKeyword && byKeyword !== byPosition ? byKeyword : byPosition;

    const dialogueMatches = markdownMatches.filter((m) => m !== summaryMatch);

    turns = dialogueMatches.map((m, i) => ({
      round: Math.floor(i / speakers.length),
      speakerId: resolveSpeakerId(m.speakerName, i),
      speakerName: m.speakerName,
      content: m.content,
      timestamp: new Date().toISOString(),
    }));

    // Only treat the summary as valid if its speaker name matches summary
    // keywords OR its content contains summary-like phrasing.
    const isRealSummary =
      SUMMARY_KEYWORDS.test(summaryMatch.speakerName) ||
      /盲点|碰撞|共识|启示|结论|核心/.test(summaryMatch.content);
    convergence = isRealSummary ? summaryMatch.content : '';
  } else {
    // Strategy 2: Try JSON (fallback)
    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        turns = (parsed.turns ?? []).map((t: any, i: number) => ({
          round: t.round ?? Math.floor(i / speakers.length),
          speakerId: t.speakerId ?? resolveSpeakerId(t.speakerName ?? '', i),
          speakerName: t.speakerName ?? '',
          content: t.content ?? '',
          timestamp: new Date().toISOString(),
        }));
        convergence = parsed.convergence ?? '';
      } catch {
        // JSON parse failed — treat as plain text, but only use it as
        // convergence if it looks like summary content (not a long dialogue).
        const cleaned = rawContent.replace(/[{}]/g, '').trim();
        convergence = cleaned.length <= 200 ? cleaned : '';
      }
    } else {
      // Strategy 3: No structured match. Try to use raw content only if
      // it's short enough to plausibly be a summary.
      convergence = rawContent.length <= 200 ? rawContent : '';
    }
  }

  if (turns.length === 0) {
    throw new Error('Roundtable 解析失败：未能从 LLM 返回中提取任何发言。');
  }
  if (!convergence) {
    throw new Error('Roundtable 解析失败：未能从 LLM 返回中提取总结。');
  }

  // Completeness check: ensure every persona has spoken at least once.
  // If some personas are missing (LLM occasionally drops names), retry once
  // with an explicit "补充缺失" instruction appended to the user prompt.
  const spokenNames = new Set(turns.map((t) => t.speakerName));
  const missing = speakers.filter((p) => !spokenNames.has(p.nameZh));
  if (missing.length > 0 && missing.length < speakers.length) {
    console.warn('[Roundtable] Missing speakers:', missing.map((p) => p.nameZh).join(','), '— retrying');
    const missingNames = missing.map((p) => p.nameZh).join('、');
    const retryUserPrompt = `${userPrompt}\n\n上一版遗漏了以下人物，本次请确保他们必须发言 2 轮：${missingNames}`;
    const retry = await safeLLM(userId, userPlan, provider, apiKey,
      [{ role: 'system', content: systemPrompt }, { role: 'user', content: retryUserPrompt }],
      { temperature: 0.85, maxTokens: 1500 }
    );
    if (retry.success && retry.content?.trim()) {
      const retryRaw = retry.content.trim();
      const retryMatches: { speakerName: string; content: string }[] = [];
      let rm;
      while ((rm = speakerRegex.exec(retryRaw)) !== null) {
        retryMatches.push({ speakerName: rm[1].trim(), content: rm[2].trim() });
      }
      if (retryMatches.length > 0) {
        const byKeyword2 = retryMatches.find((m) => SUMMARY_KEYWORDS.test(m.speakerName));
        const byPosition2 = retryMatches[retryMatches.length - 1];
        const summary2 = byKeyword2 && byKeyword2 !== byPosition2 ? byKeyword2 : byPosition2;
        const dialogue2 = retryMatches.filter((m) => m !== summary2);
        const retrySpoken = new Set(dialogue2.map((m) => m.speakerName));
        const stillMissing = missing.filter((p) => !retrySpoken.has(p.nameZh));
        if (stillMissing.length < missing.length) {
          // Merge: keep only retry turns for the missing speakers, in proper order
          const retryTurns = dialogue2.map((m, i) => ({
            round: Math.floor(i / speakers.length),
            speakerId: resolveSpeakerId(m.speakerName, i),
            speakerName: m.speakerName,
            content: m.content,
            timestamp: new Date().toISOString(),
          }));
          // Rebuild turns preserving order: interleave by round
          const allByName = [...turns, ...retryTurns];
          const seen = new Set<string>();
          const deduped: any[] = [];
          // Keep the first occurrence per (speaker, round) to avoid duplicates
          for (const t of allByName) {
            const key = `${t.speakerName}@${t.round}`;
            if (!seen.has(key)) { seen.add(key); deduped.push(t); }
          }
          turns = deduped;
          console.log('[Roundtable] After retry: turns=', turns.length, 'speakers=', new Set(turns.map(t => t.speakerName)).size);
        }
      }
    }
  }

  return {
    turns,
    convergence: {
      id: nanoid(),
      content: convergence,
      timestamp: new Date().toISOString(),
    },
  };
}

// ─── Mission: Complete Task Plan + Results + Output in ONE Call ──────────────
// All three steps (decompose, execute, integrate) combined into a single prompt
// for maximum speed and reliability.

async function handleMission(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  mission: string
) {

  // Limit to 4 personas
  const participants = personas.slice(0, 4);

  const personaList = participants.map((p, i) =>
    `${i + 1}. 【${p.nameZh}】${p.identityPrompt}（擅长：${p.strengths.slice(0, 2).map((s: any) => typeof s === 'string' ? s : (s.textZh || s.text || s.description || '')).join('、')}）`
  ).join('\n');

  const systemPrompt = `你是任务协作专家，将复杂任务分解并由多个专家角色协作完成，最终整合为完整输出。

输出格式（markdown）：
📋 任务分解
• **方面1**: 子任务描述 → 负责人：人物名
• **方面2**: 子任务描述 → 负责人：人物名

**【人物名1】方面1**（100字以内，用第一人称）:
贡献内容...

**【人物名2】方面2**（100字以内，用第一人称）:
贡献内容...

✨ 最终整合（200字以内，结构清晰、可直接使用）`;

  const userPrompt = `任务：${mission}

可用专家：
${personaList}

请分解任务、让各专家完成分工、并整合出最终完整成果。`;

  const result = await safeLLM(userId, userPlan, provider, apiKey,
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    { temperature: 0.5, maxTokens: 800 }
  );
  if (!result.success) {
    throw new Error(result.error || 'LLM call failed');
  }

  const rawContent = (result.content || '').trim();
  const _missionUsage = result.usage;

  // Build persona name → id map for matching
  const personaNameMap: Record<string, string> = {};
  for (const p of participants) {
    personaNameMap[p.nameZh] = p.id;
  }

  // Strategy 1: Try markdown structured output
  let taskPlan: any[] = [];
  let results: any[] = [];
  let output = '';

  // Extract task plan section
  const planMatch = rawContent.match(/📋\s*任务分解\n([\s\S]*?)(?=\n\*\*【|\n✨|$)/i);
  if (planMatch) {
    const planLines = planMatch[1].split('\n').filter(l => l.trim());
    for (const line of planLines) {
      const m = line.match(/^\s*•\s+\*\*(.+?)\*\*[:：]\s*(.+?)\s*(?:→|->)\s*负责人[：:]\s*(.+?)\s*$/);
      if (m) {
        taskPlan.push({
          description: m[2].trim(),
          aspect: m[1].trim(),
          assignedTo: personaNameMap[m[3].trim()] ?? participants[0]?.id ?? 'unknown',
          status: 'done',
        });
      } else {
        const simpleM = line.match(/^\s*•\s+\*\*(.+?)\*\*[:：]\s*(.+)$/);
        if (simpleM) {
          taskPlan.push({
            description: simpleM[2].trim(),
            aspect: simpleM[1].trim(),
            assignedTo: participants[0]?.id ?? 'unknown',
            status: 'done',
          });
        }
      }
    }
  }

  // Extract individual contributions
  const contribRegex = /\*\*【(.+?)】(.+?)\*\*\s*\((?:.*?)\)?\s*\n([\s\S]*?)(?=\n(?:✨|\*\*【|\n|$))/g;
  let contribMatch;
  while ((contribMatch = contribRegex.exec(rawContent)) !== null) {
    const personaName = contribMatch[1].trim();
    const aspect = contribMatch[2].trim().replace(/[【】]/g, '');
    const resultText = contribMatch[3].trim();
    results.push({
      personaId: personaNameMap[personaName] ?? participants[0]?.id ?? 'unknown',
      personaName,
      aspect,
      result: resultText.slice(0, 300),
    });
  }

  // Extract final output
  const outputMatch = rawContent.match(/(?:✨|最终整合)[^\n]*\n([\s\S]*)$/i);
  if (outputMatch) {
    output = outputMatch[1].trim();
  } else {
    // Fallback: use everything after the last contribution
    const lastContribIndex = rawContent.lastIndexOf('**【');
    if (lastContribIndex > 0) {
      output = rawContent.slice(lastContribIndex).replace(/\*\*【[\s\S]+?\*\*\s*\([\s\S]+?\)\n/, '').trim();
    } else {
      output = rawContent;
    }
  }

  // Fallback: if parsing produced nothing meaningful, use the raw content
  if (taskPlan.length === 0 && results.length === 0) {
    output = rawContent;
    taskPlan = participants.map((p, i) => ({
      description: `${p.nameZh}从自己的专业视角分析了任务`,
      aspect: p.domain?.[0] ?? '综合分析',
      assignedTo: p.id,
      status: 'done',
    }));
  }

  return {
    taskPlan,
    results,
    output: {
      id: nanoid(),
      content: output || rawContent,
      timestamp: new Date().toISOString(),
    },
    _usage: _missionUsage,
  };
}

// ─── Epoch Clash: Two-Sided Adversarial Debate ──────────────────────────────
// "关公战秦琼" — exactly 2 personas, PRO vs CON, structured debate

async function handleEpoch(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  topic: string
) {

  if (personas.length < 2) {
    return { turns: [], verdict: { winner: null, reasoning: '需要至少2位人物才能进行关公战秦琼', consensus: '' } };
  }

  const [pro, con] = personas;
  const speakerMap: Record<string, string> = {
    [pro.nameZh]: pro.id,
    [con.nameZh]: con.id,
  };

  const systemPrompt = `你是辩论裁判，主持两位思想家就一个话题展开正反方对决。

规则：
- **正方**（${pro.nameZh}）：${pro.identityPrompt}
- **反方**（${con.nameZh}）：${con.identityPrompt}
- 每人发言不超过80字，语言风格必须与人物一致
- 共3轮：第1轮各陈述观点 → 第2轮互相反驳 → 第3轮各做最终陈述
- 最后裁判给出：胜负判断、核心分歧、评分

格式（markdown）：
**【正方 · ${pro.nameZh} · 开场】**: 内容
**【反方 · ${con.nameZh} · 开场】**: 内容
**【正方 · 反驳】**: 内容
**【反方 · 反驳】**: 内容
**【正方 · 最终陈词】**: 内容
**【反方 · 最终陈词】**: 内容
---
**【裁判判决】**: 正方X分 vs 反方Y分 | 核心分歧 | 关键胜点`;

  const userPrompt = `辩题：${topic}

请主持完整辩论。`;

  const result = await safeLLM(userId, userPlan, provider, apiKey,
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    { temperature: 0.7, maxTokens: 700 }
  );
  if (!result.success) {
    throw new Error(result.error || 'LLM call failed');
  }

  const rawContent = (result.content || '').trim();
  const _epochUsage = result.usage;

  // Parse turns: "**【...】**: 内容" pattern
  const turnRegex = /^\*\*【(.+?)】(?:\s*(.+?))?\*\*[:：]\s*(.+)$/gm;
  const turns: any[] = [];
  let winner = '';
  let reasoning = '';

  let match;
  while ((match = turnRegex.exec(rawContent)) !== null) {
    const label = match[1].trim();
    const speakerName = label.includes('正方') ? pro.nameZh
      : label.includes('反方') ? con.nameZh
      : '';
    const round = label.includes('开场') ? 0
      : label.includes('反驳') ? 1
      : label.includes('最终') ? 2
      : -1;

    if (label.includes('裁判') || label.includes('判决')) {
      // Parse verdict line
      const verdictContent = match[3].trim();
      const scoreMatch = verdictContent.match(/正方\s*(\d+)\s*分\s*vs?\s*反方\s*(\d+)\s*分/);
      if (scoreMatch) {
        winner = parseInt(scoreMatch[1]) > parseInt(scoreMatch[2]) ? pro.nameZh
          : parseInt(scoreMatch[1]) < parseInt(scoreMatch[2]) ? con.nameZh
          : '平局';
      }
      reasoning = verdictContent;
    } else {
      turns.push({
        round,
        speakerId: speakerMap[speakerName] ?? (label.includes('正方') ? pro.id : con.id),
        speakerName: label,
        content: match[3].trim(),
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Fallback if parsing fails
  if (turns.length === 0) {
    const lines = rawContent.split('\n').filter(l => l.trim() && !l.includes('---'));
    for (let i = 0; i < lines.length; i++) {
      turns.push({
        round: Math.floor(i / 2),
        speakerId: i % 2 === 0 ? pro.id : con.id,
        speakerName: i % 2 === 0 ? `${pro.nameZh}` : `${con.nameZh}`,
        content: lines[i].replace(/^\*\*/, '').replace(/\*\*$/, '').trim(),
        timestamp: new Date().toISOString(),
      });
    }
  }

  return {
    turns,
    verdict: {
      winner: winner || null,
      reasoning: reasoning || '辩论已完成',
      consensus: winner ? `${winner}方在本轮辩论中更具说服力` : '本轮辩论以平局收场',
    },
    _usage: _epochUsage,
  };
}

// ─── Council: Advisory Board ────────────────────────────────────────────────
// 2-4 personas give expert advice, cross-evaluate, then reach consensus

async function handleCouncil(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  question: string
) {
  const speakers = personas.slice(0, 4);

  const speakerList = speakers.map((p, i) =>
    `${i + 1}. 【${p.nameZh}】${p.identityPrompt}（专长：${p.strengths.slice(0, 2).map((s: any) => typeof s === 'string' ? s : (s.textZh || s.text || s.description || '')).join('、')}）`
  ).join('\n');

  const systemPrompt = `你是顾问团主席，主持多位顾问就用户的问题给出专业建议。

格式（markdown）：
**【${speakers.map(p => p.nameZh).join('、')}】**
---
${speakers.map(p => `### ${p.nameZh}的建议（100字以内，用第一人称）`).join('\n')}
内容...
---
### 交叉点评（50字/每人，选最有价值的建议做点评）
**${speakers[0].nameZh}点评**: 内容
**${speakers[1].nameZh}点评**: 内容
${speakers.length > 2 ? `**${speakers[2].nameZh}点评**: 内容` : ''}
---
### 最终共识（200字以内，可直接执行的行动方案）
1. ...2. ...3. ...`;

  const userPrompt = `用户问题：${question}

可用顾问：${speakerList}

请让各顾问给出专业建议，互相点评，并最终形成共识行动方案。`;

  const result = await safeLLM(userId, userPlan, provider, apiKey,
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    { temperature: 0.5, maxTokens: 700 }
  );
  if (!result.success) {
    throw new Error(result.error || 'LLM call failed');
  }

  const rawContent = (result.content || '').trim();
  const _councilUsage = result.usage;
  const personaNameMap: Record<string, string> = {};
  for (const p of speakers) personaNameMap[p.nameZh] = p.id;

  // Extract individual advice blocks
  const adviceSectionRegex = /(?:###|【)(建议|Advice)(?:\s*（[^）]+）)?\s*\n([\s\S]*?)(?=\n(?:---|\n###|\n\*\*【))/gi;
  const adviceEntries: any[] = [];
  let match;
  while ((match = adviceSectionRegex.exec(rawContent)) !== null) {
    const text = match[2].trim().slice(0, 300);
    if (text) {
      adviceEntries.push({
        personaId: speakers[adviceEntries.length]?.id ?? speakers[0].id,
        personaName: speakers[adviceEntries.length]?.nameZh ?? speakers[0].nameZh,
        advice: text,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Fallback: split by speaker names
  if (adviceEntries.length === 0) {
    for (const p of speakers) {
      const blockMatch = rawContent.match(new RegExp(`${p.nameZh}[^\\n]*\\n([\\s\\S]{10,400}?)(?=\\n(?:---)?\\s*\\n|\\n\\s*\\*{2}|$)`, 'i'));
      adviceEntries.push({
        personaId: p.id,
        personaName: p.nameZh,
        advice: blockMatch ? blockMatch[1].trim().slice(0, 300) : `从${p.nameZh}的角度给出了专业建议。`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Extract consensus
  const consensusMatch = rawContent.match(/(?:最终共识|共识行动方案)[^\n]*\n([\s\S]{50,500}?)$/i);
  const consensus = consensusMatch ? consensusMatch[1].trim() : rawContent.slice(-300);

  return {
    advice: adviceEntries,
    consensus: {
      id: nanoid(),
      content: consensus,
      timestamp: new Date().toISOString(),
    },
  };
}

// ─── Oracle: Future Diagnosis ───────────────────────────────────────────────
// 1-2 personas look at current situation and predict the future

async function handleOracle(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  question: string
) {
  const speaker = personas[0];

  const systemPrompt = `你是预言家，以${speaker.nameZh}的视角，用未来视角审视现在。

核心原则：
- 不是给你建议，而是告诉你未来会发生什么，以及为什么
- 用3-5年后的眼光回看现在
- 先诊断现状中的关键变量，再预测变化轨迹，最后给出置信度和判断依据
- 说话风格与${speaker.nameZh}一致，有观点、有判断、不含糊

格式（markdown）：
## 🔮 现状诊断（60字）
关键变量：... | 当前状态：...

## 📈 预测（3条，每条50字以内）
1. **变化A**：预测内容（含时间范围）
2. **变化B**：预测内容（含时间范围）
3. **变化C**：预测内容（含时间范围）

## ⚖️ 置信度与依据
置信度：XX% | 主要依据：...

## 💡 关键判断（80字以内，一句话）
`;

  const userPrompt = `请以预言家的视角，分析这个问题：${question}`;
  const result = await safeLLM(userId, userPlan, provider, apiKey,
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    { temperature: 0.8, maxTokens: 600 }
  );
  if (!result.success) {
    throw new Error(result.error || 'LLM call failed');
  }

  return {
    diagnosis: { id: nanoid(), personaId: speaker.id, personaName: speaker.nameZh,
      content: (result.content || '').trim(), timestamp: new Date().toISOString() },
    predictions: null, // embedded in content
    source: speaker.nameZh,
  };
}

// ─── Fiction: Collaborative Storytelling ────────────────────────────────────
// 2-3 personas co-create a story, each speaking in their own voice

async function handleFiction(
  { userId, userPlan, provider, apiKey }: { userId: string; userPlan: string; provider: 'deepseek' | 'openai' | 'anthropic'; apiKey?: string },
  personas: any[],
  premise: string
) {
  const speakers = personas.slice(0, 3);

  const systemPrompt = `你是故事主持人，让${speakers.map(p => `${p.nameZh}（${p.identityPrompt}）`).join('、')}共同演绎一个故事。

规则：
- 每人保持自己的人物语言风格和行为逻辑
- 用 markdown 格式，格式：**【人物名】**：（动作和对话）
- 共6-8段，推进情节，不拖沓
- 结局开放或有意味

格式：
**【${speakers[0].nameZh}】**：（内容）
**【${speakers[1].nameZh}】**：（内容）
...
`;

  const userPrompt = `故事背景/前提：${premise}`;
  const result = await safeLLM(userId, userPlan, provider, apiKey,
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
    { temperature: 0.9, maxTokens: 800 }
  );
  if (!result.success) {
    throw new Error(result.error || 'LLM call failed');
  }

  const rawContent = (result.content || '').trim();

  // Parse turns
  const turnRegex = /^\*\*【(.+?)】\*\*[:：]\s*([\s\S]*?)(?=\n(?:\*\*【|$))/gm;
  const speakerMap: Record<string, string> = {};
  for (const p of speakers) speakerMap[p.nameZh] = p.id;

  const turns: any[] = [];
  let match;
  while ((match = turnRegex.exec(rawContent)) !== null) {
    const speakerName = match[1].trim();
    turns.push({
      speakerId: speakerMap[speakerName] ?? speakers[0].id,
      speakerName,
      content: match[2].trim(),
      timestamp: new Date().toISOString(),
    });
  }

  // Fallback: just return raw content
  if (turns.length === 0) {
    turns.push({
      speakerId: speakers[0].id,
      speakerName: '旁白',
      content: rawContent.slice(0, 500),
      timestamp: new Date().toISOString(),
    });
  }

  return {
    turns,
    meta: { speakerCount: speakers.length, premise },
  };
}

export async function POST(request: NextRequest) {
  try {
    // Auth check: require login
    const userId = await authenticateRequest(request);
    if (!userId) {
      return NextResponse.json({ error: '请先登录后再使用对话功能' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const { mode, participantIds, message, conversationId, history, conversationType } = body as {
      mode: Mode;
      participantIds: string[];
      message: string;
      conversationId?: string;
      history?: any[];
      conversationType?: 'CHAT' | 'MISSION' | 'DEBATE' | 'GUARDIAN';
    };
    const type = conversationType || 'CHAT';

    if (!message?.trim() || !participantIds?.length) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

    // Resolve from both hardcoded list and DB
    const hardcoded = getPersonasByIds(participantIds);
    const dbPersonas = await resolvePersonasFromDB(participantIds);
    const foundIds = new Set([...hardcoded, ...dbPersonas].map(p => p.id));
    const personas = [...hardcoded, ...dbPersonas].filter(p => foundIds.has(p.id));
    if (!personas.length) {
      return NextResponse.json({ error: 'No valid personas' }, { status: 400 });
    }

    // ── Points check (new unified system) ────────────────────────────────────────
    // 使用纯积分系统：检查积分，扣除积分
    const { checkUserPoints, deductPoints } = await import('@/lib/points-service');
    const { resolveBillingMode } = await import('@/lib/billing/engine');
    const pointsCheck = await checkUserPoints(userId);
    if (!pointsCheck.allowed) {
      console.error(`[Chat 429] userId=${userId} points=${pointsCheck.totalPoints} reason=${pointsCheck.reason}`);
      return NextResponse.json({
        error: `积分不足：${pointsCheck.reason}`,
        code: 'POINTS_EXHAUSTED',
        totalPoints: pointsCheck.totalPoints,
        dailyPoints: pointsCheck.dailyPoints,
        paidPoints: pointsCheck.paidPoints,
      }, { status: 429 });
    }

    // Billing mode resolution (for LLM API key selection)
    const billing = await resolveBillingMode(userId);

    // Create LLM context: userId + plan enable safeLLM (circuit-breaker, budget guard, injection filter)
    const llmApiKey = billing.apiKey || billing.platformApiKey;
    const llmContext = { userId, userPlan: 'FREE', provider: billing.provider, apiKey: llmApiKey };

    // Deterministic conversation ID: same user + same personas = same conversation.
    // This replaces the previous random nanoid() approach and prevents cross-user
    // contamination (two users with the same personas get different conversationIds).
    const convId = buildConversationId(userId, participantIds);
    let data: any;

    switch (mode) {
      case 'solo':
        data = { conversationId: convId, messages: await handleSolo(llmContext, personas, message, history) };
        break;
      case 'prism': {
        const result = await handlePrism(llmContext, personas, message);
        data = { conversationId: convId, ...result };
        break;
      }
      case 'roundtable':
        data = { conversationId: convId, debate: await handleRoundtable(llmContext, personas, message) };
        break;
      case 'mission':
        data = { conversationId: convId, mission: await handleMission(llmContext, personas, message) };
        break;
      case 'epoch':
        data = { conversationId: convId, debate: await handleEpoch(llmContext, personas, message) };
        break;
      case 'council':
        data = { conversationId: convId, ...(await handleCouncil(llmContext, personas, message)) };
        break;
      case 'oracle':
        data = { conversationId: convId, ...(await handleOracle(llmContext, personas, message)) };
        break;
      case 'fiction':
        data = { conversationId: convId, ...(await handleFiction(llmContext, personas, message)) };
        break;
      default:
        return NextResponse.json({ error: 'Unknown mode' }, { status: 400 });
    }

    // ── Post-conversation ─────────────────────────────────────────────────────
    // Extract all messages (including user message and AI responses).
    // For Solo mode, include the conversation history from the frontend so the
    // DB row always has the complete message list (avoids duplicate rows).
    // history now contains full message history from frontend (all modes, not just solo)
    // Each entry has: id, role, content, personaId, timestamp
    const historyMessages = (body as any).history?.map((h: any) => ({
      id: h.id || `hist-${nanoid()}`,
      role: h.role === 'agent' ? 'assistant' : (h.role === 'user' || h.role === 'assistant' ? h.role : 'user'),
      content: h.content || '',
      personaId: h.personaId || null,
      timestamp: h.timestamp ? new Date(h.timestamp) : new Date(),
    })) || [];

    // ── Build allMessages: collect every response from every mode ──────────────
    // Solo: data.messages (array of agent responses)
    // Prism: data.messages (array of agent responses)
    // Roundtable/Epoch: data.debate.turns (array of dialogue turns)
    // Mission: data.mission.taskPlan + data.mission.results (task plan + individual contributions)
    // Council: data.advice (advisory responses)
    // Oracle: data.advice (predictions)
    // Oracle diagnosis response — must be added to agentResponses so it gets persisted
    // Oracle: data.advice (predictions)
    // Fiction: data.turns (story turns)
    const agentResponses: any[] = [];

    if (data.diagnosis) {
      agentResponses.push({
        ...data.diagnosis,
        role: 'agent',
        timestamp: data.diagnosis.timestamp || new Date().toISOString(),
      });
    }

    // Solo / Prism responses — ensure role is always set
    if (Array.isArray(data.messages)) {
      for (const msg of data.messages) {
        agentResponses.push({ ...msg, role: msg.role || 'agent' });
      }
    }

    // Roundtable / Epoch dialogue turns — turns don't have role, default to 'agent'
    if (Array.isArray(data.debate?.turns)) {
      for (const turn of data.debate.turns) {
        agentResponses.push({ ...turn, role: 'agent' });
      }
    }

    // Mission task plan entries
    if (Array.isArray(data.mission?.taskPlan)) {
      for (const t of data.mission.taskPlan) {
        agentResponses.push({
          id: nanoid(),
          role: 'agent',
          content: t.description,
          personaId: t.assignedTo,
          timestamp: new Date().toISOString(),
        });
      }
    }

    // Mission individual contributions
    if (Array.isArray(data.mission?.results)) {
      for (const r of data.mission.results) {
        agentResponses.push({
          id: nanoid(),
          role: 'agent',
          content: r.result,
          personaId: r.personaId,
          timestamp: new Date().toISOString(),
        });
      }
    }

    // Mission integrated output (as a system summary, not an agent persona)
    if (data.mission?.output?.content) {
      // Don't add to agentResponses — the synthesis message is a system message
      // already handled by the frontend as a system role message
    }

    // Council advisory responses
    if (Array.isArray(data.advice)) {
      agentResponses.push(...data.advice.map((a: any) => ({
        id: a.id || nanoid(),
        role: 'agent',
        content: a.advice,
        personaId: a.personaId,
        timestamp: a.timestamp || new Date().toISOString(),
      })));
    }

    // Tag each message with the current mode so we can show which mode
    // produced which messages in the admin conversation viewer.
    // Metadata is stored as JSON in the messages.metadata column.
    const allMessages = [
      ...historyMessages.map((m: any) => ({
        ...m,
        metadata: JSON.stringify({ ...(typeof m.metadata === 'object' ? m.metadata : {}), mode }),
      })),
      { id: nanoid(), role: 'user', content: message, timestamp: new Date(), metadata: JSON.stringify({ mode }) },
      ...agentResponses.map((m: any) => ({
        ...m,
        metadata: JSON.stringify({ ...(typeof m.metadata === 'object' ? m.metadata : {}), mode }),
      })),
    ].filter(Boolean);
    console.log(`[Chat API] allMessages count=${allMessages.length} history=${historyMessages.length} userMsg=1 agent=${agentResponses.length} mode=${mode}`);

    // Use real token counts from API responses where available
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCost = 0;
    for (const msg of allMessages) {
      if (msg._usage) {
        totalInputTokens += msg._usage.promptTokens ?? 0;
        totalOutputTokens += msg._usage.completionTokens ?? 0;
      } else {
        const chars = msg.content?.length || 0;
        const estimated = Math.ceil(chars / 4);
        if (msg.role === 'user') {
          totalInputTokens += estimated;
        } else {
          totalOutputTokens += estimated;
        }
      }
    }
    const { cost } = estimateTokenCost(getModelName(billing.provider), totalInputTokens, totalOutputTokens);
    totalCost = cost;

    // Persist conversation and messages
    console.log(`[Chat API] ABOUT_TO_CALL persistConversation userId=${userId} convId=${convId} mode=${mode} messages=${allMessages.length}`);
    const persistResult = await persistConversation(
      userId,
      convId,
      mode,
      type,
      participantIds,
      allMessages,
      totalInputTokens + totalOutputTokens,
      cost
    );
    console.log(`[Chat API] persistConversation RETURNED result=${JSON.stringify(persistResult)}`);
    if (!persistResult) {
      console.warn(`[Chat API] persistConversation returned null for conv=${convId}, mode=${mode}, messages=${allMessages.length} — data NOT saved to DB`);
      return NextResponse.json(
        { error: '抱歉，发生了错误，消息未能保存。请稍后重试。' },
        { status: 500 }
      );
    }

    // Tokens and cost are already set by the upsert in persistConversation

    // ── Analytics Tracking ─────────────────────────────────────────────────────
    // Track chat start event
    try {
      await trackChatStart(participantIds[0], personas[0]?.nameZh || '', userId);
    } catch (err) {
      console.error('[Analytics] trackChatStart failed:', err);
    }

    // Track chat end event
    try {
      await trackChatEnd(convId, {
        mode,
        messageCount: allMessages.length,
        tokens: totalInputTokens + totalOutputTokens,
        cost,
      }, userId);
    } catch (err) {
      console.error('[Analytics] trackChatEnd failed:', err);
    }

    // Track individual messages as events
    try {
      const messageEvents = allMessages.map(msg => ({
        userId,
        sessionId: undefined,
        eventType: 'chat_message',
        eventName: 'chat_message',
        properties: { messageId: msg.id, contentLength: msg.content?.length || 0 },
        personaId: msg.personaId,
        conversationId: convId,
      }));
      await trackEvents(messageEvents);
    } catch (err) {
      console.error('[Analytics] track chat messages failed:', err);
    }

    // Record message usage for admin stats (legacy)
    try {
      await incrementSessionMessages(convId);
    } catch (err) {
      console.error('[Chat API] Failed to record message:', err);
    }

    // ── Deduct points (new unified system) ─────────────────────────────────────
    // 使用纯积分系统：优先扣每日积分，不足则扣充值积分
    let pointsAfter = pointsCheck.totalPoints;
    let pointsDeducted = false;
    let dailyPointsAfter = pointsCheck.dailyPoints;
    let paidPointsAfter = pointsCheck.paidPoints;

    try {
      const deductResult = await deductPoints(userId, 1, {
        description: '对话消耗',
        conversationId: convId,
      });
      if (deductResult.success) {
        pointsAfter = deductResult.remainingPoints;
        dailyPointsAfter = deductResult.dailyPointsRemaining;
        paidPointsAfter = deductResult.paidPointsRemaining;
        pointsDeducted = true;
        console.log(`[chat] deductPoints success: remaining=${pointsAfter}, daily=${dailyPointsAfter}, paid=${paidPointsAfter}`);
      }
    } catch (err) {
      console.error('[Chat API] Failed to deduct points:', err);
    }

    return NextResponse.json({
      ...data,
      pointsRemaining: pointsAfter,
      dailyPointsRemaining: dailyPointsAfter,
      paidPointsRemaining: paidPointsAfter,
      pointsDeducted,
      totalPoints: pointsAfter,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[Chat API] Error:', message);
    // Surface user-actionable errors (e.g. "roundtable needs ≥2 personas",
    // "Roundtable 解析失败") with their original message and 400 status, so
    // the frontend can show a meaningful response instead of a generic 500.
    const isClientFacing = /圆桌模式需要至少|Roundtable 解析失败/.test(message);
    return NextResponse.json(
      { error: isClientFacing ? message : '请求失败，请稍后重试。' },
      { status: isClientFacing ? 400 : 500 },
    );
  }
}
