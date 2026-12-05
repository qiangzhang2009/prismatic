/**
 * Prismatic — Debate Arena Engine
 * 智辩场辩论引擎
 *
 * 设计原则：
 * - 每天自动选取安全话题
 * - 三位值班人物进行多轮辩论
 * - 辩论内容持久化存储
 * - 实时围观计数
 * - 完全合规：无政治/暴力/色情话题
 */

import { neon, NeonQueryFunction } from '@/lib/db-pool';
import { getTodayGuardians } from '@/lib/guardian';
import { getPersonasByIds } from '@/lib/personas';
import { createLLMProvider } from '@/lib/llm';
import {
  DEBATE_SAFE_TOPICS,
  DEBATE_BANNED_KEYWORDS,
  DEBATE_TCM_INTERNATIONAL_TOPICS,
  isTCMInternationalPeriod,
  DAILY_LIMITS,
} from '@/lib/constants';
import { toLocalDateString } from '@/lib/db-timestamp';

/** Create a fresh Neon handle per call to avoid stale pool connections in Vercel serverless. */
function getSql(): NeonQueryFunction<false, false> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL not set');
  // eslint-disable-next-line
  return neon(connectionString) as NeonQueryFunction<false, false>;
}

/** Executes a sql query, returning [] if the table doesn't exist yet. */
async function safeQuery<T>(fn: (s: NeonQueryFunction<false, false>) => Promise<T>): Promise<T> {
  try {
    return await fn(getSql());
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('does not exist') || (msg.includes('relation') && msg.includes('does not exist'))) {
      return [] as unknown as T;
    }
    throw err;
  }
}

/** Checks if a table exists. Returns false on any database error. */
async function tableExists(tableName: string): Promise<boolean> {
  try {
    const sql = getSql();
    await sql`SELECT 1 FROM ${sql.unsafe(tableName)} LIMIT 1`;
    return true;
  } catch {
    return false;
  }
}

/** Ensures a required table exists, throwing a clear error if not. */
async function requireTable(tableName: string): Promise<void> {
  const exists = await tableExists(tableName);
  if (!exists) {
    throw new Error(`Required table "${tableName}" does not exist`);
  }
}

/** Executes a sql mutation (INSERT/UPDATE), swallowing all errors silently. */
async function safeQueryVoid(fn: (s: NeonQueryFunction<false, false>) => Promise<unknown>): Promise<void> {
  try {
    await fn(getSql());
  } catch {
    // silently swallow all errors
  }
}

function getLLMType(): 'deepseek' | 'openai' | 'anthropic' {
  const p = process.env.LLM_PROVIDER;
  if (p === 'openai') return 'openai';
  if (p === 'anthropic') return 'anthropic';
  return 'deepseek';
}

function getModelName(): string {
  const p = process.env.LLM_PROVIDER;
  if (p === 'openai') return 'gpt-4o';
  if (p === 'anthropic') return 'claude-sonnet-4-20250514';
  return 'deepseek-v4-flash';
}

// ─── Content Safety ─────────────────────────────────────────────────────────────

function isTopicSafe(topic: string): boolean {
  const lower = topic.toLowerCase();
  for (const keyword of DEBATE_BANNED_KEYWORDS) {
    if (lower.includes(keyword.toLowerCase())) {
      return false;
    }
  }
  return true;
}

// ─── Custom Debate Config ───────────────────────────────────────────────────────

interface CustomDebateConfig {
  topics: string[];
  startDate: Date;
  endDate: Date;
}

let cachedConfig: { config: CustomDebateConfig | null; fetchedAt: number } = {
  config: null,
  fetchedAt: 0,
};

async function getCustomDebateConfig(): Promise<CustomDebateConfig | null> {
  // Cache for 1 minute to avoid excessive DB calls
  if (cachedConfig.config && Date.now() - cachedConfig.fetchedAt < 60_000) {
    return cachedConfig.config;
  }

  try {
    const sql = getSql();
    const rows = await safeQuery((s) => s`
      SELECT * FROM prismatic_debate_config
      ORDER BY id DESC LIMIT 1
    `);

    if (!Array.isArray(rows) || rows.length === 0) {
      cachedConfig = { config: null, fetchedAt: Date.now() };
      return null;
    }

    const row = rows[0] as any;
    const topics = typeof row.topics === 'string' ? JSON.parse(row.topics) : row.topics || [];
    const startDate = new Date(row.start_date);
    const endDate = new Date(row.end_date);
    const now = new Date();

    // Check if within date range
    if (now >= startDate && now <= endDate && topics.length > 0) {
      cachedConfig = { config: { topics, startDate, endDate }, fetchedAt: Date.now() };
      return cachedConfig.config;
    }

    cachedConfig = { config: null, fetchedAt: Date.now() };
    return null;
  } catch {
    return null;
  }
}

async function pickDailyTopic(): Promise<string> {
  // 优先级 1: 自定义临时计划（管理员设置）
  const customConfig = await getCustomDebateConfig();
  if (customConfig) {
    const dayOfWeek = new Date().getDay();
    const dayIndex = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const topic = customConfig.topics[dayIndex % customConfig.topics.length];
    if (topic) return topic;
  }

  // 优先级 2: 中医出海临时主题
  if (isTCMInternationalPeriod()) {
    const dayOfWeek = new Date().getDay();
    const dayIndex = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    return DEBATE_TCM_INTERNATIONAL_TOPICS[dayIndex % DEBATE_TCM_INTERNATIONAL_TOPICS.length] ?? DEBATE_TCM_INTERNATIONAL_TOPICS[0];
  }

  // 正常选题逻辑
  const dayOfYear = Math.floor(
    (Date.now() - new Date(new Date().getFullYear(), 0, 0).getTime()) / (1000 * 60 * 60 * 24)
  );
  const safeTopics = DEBATE_SAFE_TOPICS.filter(isTopicSafe);
  return safeTopics[dayOfYear % safeTopics.length] ?? 'AI 会取代大部分人类工作吗？';
}

// ─── Debate Turn Types ─────────────────────────────────────────────────────────

export interface DebateTurn {
  debateId: number;
  round: number;
  speakerId: string;
  speakerName: string;
  content: string;
  tone: 'opening' | 'provocative' | 'supportive' | 'questioning' | 'synthesizing';
  reactionToId?: number;
  createdAt: string;
}

export interface DebateRecord {
  id: number;
  date: string;
  topic: string;
  topicSource: string;
  status: 'scheduled' | 'running' | 'completed';
  participantIds: string[];
  roundCount: number;
  viewCount: number;
  liveViewers: number;
  startedAt: string | null;
  completedAt: string | null;
  turns: DebateTurn[];
}

// ─── Database Operations ────────────────────────────────────────────────────────

export async function createDebate(
  topic: string,
  participantIds: string[],
  topicSource: 'auto' | 'manual' | 'user_suggested' = 'auto'
): Promise<number> {
  const today = toLocalDateString();
  const sql = getSql();

  // Use safeQuery to handle missing table gracefully
  const existing = await safeQuery((s) => s`
    SELECT id FROM prismatic_forum_debates WHERE date = ${today} LIMIT 1
  `);
  if (Array.isArray(existing) && existing.length > 0) {
    return (existing[0] as any).id;
  }

  const rows = await safeQuery((s) => s`
    INSERT INTO prismatic_forum_debates (date, topic, topic_source, status, participant_ids, round_count)
    VALUES (${today}, ${topic}, ${topicSource}, ${'scheduled'}, ${participantIds}, ${3})
    RETURNING id
  `);
  return (Array.isArray(rows) ? rows : [])[0]?.id ?? 0;
}

export async function updateDebateStatus(
  debateId: number,
  status: 'scheduled' | 'running' | 'completed'
): Promise<void> {
  const now = new Date().toISOString();
  const sql = getSql();

  if (status === 'running') {
    await safeQueryVoid((s) => s`UPDATE prismatic_forum_debates SET status = ${status}, started_at = ${now} WHERE id = ${debateId}`);
  } else if (status === 'completed') {
    await safeQueryVoid((s) => s`UPDATE prismatic_forum_debates SET status = ${status}, completed_at = ${now} WHERE id = ${debateId}`);
  } else {
    await safeQueryVoid((s) => s`UPDATE prismatic_forum_debates SET status = ${status} WHERE id = ${debateId}`);
  }
}

export async function recordDebateTurn(
  debateId: number,
  round: number,
  speakerId: string,
  content: string,
  tone: string,
  reactionToId?: number
): Promise<number> {
  // ── 硬上限：一条辩论最多 12 个 turn ────────────────────────────────────────
  //
  // 正常辩论 = 6 turns（3 轮 × 2 人 + 开场 + 总结）。设定 12 作为安全上限，
  // 即使上游的幂等守卫被绕过（例如并发竞态），也不会让一条辩论无限膨胀。
  //
  // 实测事故：重复触发导致 48 turns、跨 4.3 小时、重复消耗数十次 LLM 调用。
  const MAX_TURNS_PER_DEBATE = 12;
  const existing = await safeQuery((s) => s`
    SELECT count(*)::int AS n FROM prismatic_forum_debate_turns WHERE debate_id = ${debateId}
  `);
  const currentCount = Array.isArray(existing) && existing.length > 0
    ? Number((existing[0] as any).n ?? 0)
    : 0;

  if (currentCount >= MAX_TURNS_PER_DEBATE) {
    console.error(
      `[Debate Arena] Turn cap reached for debate #${debateId} (${currentCount}/${MAX_TURNS_PER_DEBATE}) — refusing to append more.`,
    );
    return 0;
  }

  // ── 空正文守卫 ─────────────────────────────────────────────────────────────
  // 空发言会让页面渲染出「只有角色名、没有正文」的空白卡片（历史线上事故）。
  // 在写入层拦截，确保任何路径都无法把空内容落库。
  const trimmedContent = (content ?? '').trim();
  if (!trimmedContent) {
    console.error(
      `[Debate Arena] Refusing to persist empty turn content for debate #${debateId} (speaker=${speakerId}, round=${round}).`,
    );
    return 0;
  }

  const rows = await safeQuery((s) => s`
    INSERT INTO prismatic_forum_debate_turns (debate_id, round, speaker_id, content, tone, reaction_to_id)
    VALUES (${debateId}, ${round}, ${speakerId}, ${trimmedContent}, ${tone}, ${reactionToId ?? null})
    RETURNING id
  `);
  return (Array.isArray(rows) ? rows : [])[0]?.id ?? 0;
}

export async function getDebateByDate(date?: string): Promise<DebateRecord | null> {
  const targetDate = date ?? toLocalDateString();

  try {
    const rows = await safeQuery((sql) => sql`
      SELECT * FROM prismatic_forum_debates
      WHERE date = ${targetDate}
      LIMIT 1
    `);

    if (!Array.isArray(rows) || rows.length === 0) return null;

  const row = rows[0] as any;

  // Ensure all date fields are serialized as ISO strings (Neon returns Date objects)
  const toStr = (v: unknown): string =>
    v instanceof Date ? v.toISOString() : v != null ? String(v) : '';

  const turnRows = await safeQuery((sql) => sql`
    SELECT * FROM prismatic_forum_debate_turns
    WHERE debate_id = ${row.id}
    ORDER BY round ASC, id ASC
  `);

  const turns: DebateTurn[] = (turnRows as any[]).map((t) => ({
    debateId: row.id,
    round: t.round,
    speakerId: t.speaker_id,
    speakerName: '',
    content: t.content,
    tone: t.tone,
    reactionToId: t.reaction_to_id ?? undefined,
    createdAt: toStr(t.created_at),
  }));

  // Resolve speakerName via persona lookup
  const speakerIds = [...new Set(turnRows.map((t: any) => t.speaker_id))];
  const personas = getPersonasByIds(speakerIds);
  const personaNameMap = new Map(personas.map((p) => [p.id, p.nameZh]));
  for (const turn of turns) {
    turn.speakerName = personaNameMap.get(turn.speakerId) ?? turn.speakerId;
  }

  return JSON.parse(JSON.stringify({
    id: row.id,
    date: toStr(row.date),
    topic: row.topic,
    topicSource: row.topic_source,
    status: row.status,
    participantIds: row.participant_ids ?? [],
    roundCount: row.round_count,
    viewCount: row.view_count,
    liveViewers: row.live_viewers ?? 0,
    startedAt: toStr(row.started_at) || null,
    completedAt: toStr(row.completed_at) || null,
    turns,
  }));
  } catch (err) {
    console.warn('[DebateArena] getDebateByDate failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

export async function getDebateById(debateId: number): Promise<DebateRecord | null> {
  const rows = await safeQuery((sql) => sql`SELECT * FROM prismatic_forum_debates WHERE id = ${debateId}`);
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const row = rows[0] as any;
  const toStr = (v: unknown): string =>
    v instanceof Date ? v.toISOString() : v != null ? String(v) : '';

  const turnRows = await safeQuery((sql) => sql`
    SELECT * FROM prismatic_forum_debate_turns
    WHERE debate_id = ${row.id}
    ORDER BY round ASC, id ASC
  `);

  const personas = getPersonasByIds([...new Set((turnRows as any[]).map((t) => t.speaker_id))]);
  const personaMap = new Map(personas.map((p) => [p.id, p.nameZh]));

  const turns: DebateTurn[] = (turnRows as any[]).map((t) => ({
    debateId: row.id,
    round: t.round,
    speakerId: t.speaker_id,
    speakerName: personaMap.get(t.speaker_id) ?? t.speaker_id,
    content: t.content,
    tone: t.tone,
    reactionToId: t.reaction_to_id ?? undefined,
    createdAt: toStr(t.created_at),
  }));

  return JSON.parse(JSON.stringify({
    id: row.id,
    date: toStr(row.date),
    topic: row.topic,
    topicSource: row.topic_source,
    status: row.status,
    participantIds: row.participant_ids ?? [],
    roundCount: row.round_count,
    viewCount: row.view_count,
    liveViewers: row.live_viewers ?? 0,
    startedAt: toStr(row.started_at) || null,
    completedAt: toStr(row.completed_at) || null,
    turns,
  }));
}

export async function getRecentDebates(limit: number = 7): Promise<DebateRecord[]> {
  const rows = await safeQuery((sql) => sql`
    SELECT * FROM prismatic_forum_debates
    ORDER BY date DESC
    LIMIT ${limit}
  `);
  if (!Array.isArray(rows)) return [];

  const debates: DebateRecord[] = [];
  for (const row of rows as any[]) {
    const debate = await getDebateById(row.id);
    if (debate) debates.push(debate);
  }
  return debates;
}

export async function incrementDebateView(
  debateId: number,
  userId?: string,
  ipHash?: string
): Promise<void> {
  const sql = getSql();

  // Record the view
  await safeQueryVoid((s) => s`
    INSERT INTO prismatic_forum_debate_views (debate_id, user_id, ip_hash)
    VALUES (${debateId}, ${userId ?? null}, ${ipHash ?? null})
  `);

  // Increment total view count
  await safeQueryVoid((s) => s`UPDATE prismatic_forum_debates SET view_count = view_count + 1 WHERE id = ${debateId}`);
}

export async function updateLiveViewers(debateId: number, count: number): Promise<void> {
  await safeQueryVoid((s) => s`UPDATE prismatic_forum_debates SET live_viewers = ${count} WHERE id = ${debateId}`);
}

export async function castVote(
  debateId: number,
  userId: string,
  personaId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const sql = getSql();
    await sql`
      INSERT INTO prismatic_forum_debate_votes (debate_id, user_id, persona_id)
      VALUES (${debateId}, ${userId}, ${personaId})
      ON CONFLICT (debate_id, user_id)
      DO UPDATE SET persona_id = ${personaId}, created_at = NOW()
    `;
    return { success: true };
  } catch (e: unknown) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function getDebateVotes(debateId: number): Promise<Record<string, number>> {
  const rows = await safeQuery((sql) => sql`
    SELECT persona_id, COUNT(*) as count
    FROM prismatic_forum_debate_votes
    WHERE debate_id = ${debateId}
    GROUP BY persona_id
  `);
  if (!Array.isArray(rows)) return {};
  const result: Record<string, number> = {};
  for (const row of rows as any[]) {
    result[row.persona_id] = Number(row.count);
  }
  return result;
}

export async function submitTopicSuggestion(
  topic: string,
  suggestedBy?: string
): Promise<{ success: boolean; id?: number }> {
  if (!isTopicSafe(topic)) {
    return { success: false };
  }
  const rows = await safeQuery((s) => s`
    INSERT INTO prismatic_forum_topic_suggestions (topic, suggested_by)
    VALUES (${topic}, ${suggestedBy ?? null})
    RETURNING id
  `);
  const insertedId = Array.isArray(rows) && rows.length > 0 ? (rows[0] as any).id : undefined;
  return { success: true, id: insertedId };
}

// ─── LLM Debate Generation ─────────────────────────────────────────────────────

/**
 * 调用 LLM 并保证返回非空正文。
 *
 * 背景：DeepSeek 混合推理模式下 reasoning 与 content 共享 max_tokens 预算，
 * reasoning 吃满预算时 content 会返回空字符串。历史上这导致大量辩论发言
 * 被持久化为空内容，页面上呈现为「只有角色名、没有正文」的空白卡片。
 *
 * 策略：空内容 → 指数退避重试 → 仍失败则抛出，绝不把空串当作有效发言写入。
 */
/**
 * 重试时累计消耗的 token 上限。
 *
 * 背景（2026-12-05 风险修复）：原本空内容重试没有总量约束。若模型持续
 * 返回空内容（例如推理模型把 max_tokens 全部消耗在 reasoning 上），最坏
 * 情况会重试 maxAttempts 次 × maxTokens —— 例如 3 × 600 = 1800 token
 * 全部无效消耗。
 *
 * 现在加上累计预算封顶：一旦本次调用链累计消耗超过预算，直接停止重试
 * 并抛出错误，避免「空内容 → 重试 → 再空内容」形成成本放大器。
 */
const RETRY_TOKEN_BUDGET = 2400;

async function chatWithNonEmptyContent(
  llm: ReturnType<typeof createLLMProvider>,
  options: Parameters<ReturnType<typeof createLLMProvider>['chat']>[0],
  maxAttempts = 3
): Promise<{ content: string; finishReason?: string }> {
  let lastError: Error | null = null;
  let tokensSpent = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // 预算封顶检查：已超预算就不再消耗，直接失败
    if (tokensSpent >= RETRY_TOKEN_BUDGET) {
      console.error(
        `[debate] 重试预算耗尽（已消耗 ${tokensSpent} tokens / 上限 ${RETRY_TOKEN_BUDGET}），放弃剩余 ${maxAttempts - attempt + 1} 次尝试`
      );
      throw lastError ?? new Error(`[debate] LLM 重试预算耗尽（${tokensSpent} tokens）`);
    }

    try {
      const result = await llm.chat(options);
      const content = (result.content ?? '').trim();

      // 累计本次调用的真实消耗（usage 缺失时按 maxTokens 估算，宁可高估）
      const used = result.usage
        ? (result.usage.totalTokens ?? (result.usage.promptTokens ?? 0) + (result.usage.completionTokens ?? 0))
        : (options.maxTokens ?? 0);
      tokensSpent += used;

      if (content) {
        return { content: result.content, finishReason: result.finishReason };
      }

      lastError = new Error(
        `[debate] LLM 返回空内容 (attempt ${attempt}/${maxAttempts}, finish_reason=${result.finishReason ?? 'unknown'}, tokens=${tokensSpent})`
      );
      console.warn(lastError.message);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(
        `[debate] LLM 调用失败 (attempt ${attempt}/${maxAttempts}, tokens=${tokensSpent}):`,
        lastError.message
      );
    }

    if (attempt < maxAttempts) {
      // 退避 800ms / 1600ms，让服务端推理状态恢复
      await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
  }

  throw lastError ?? new Error('[debate] LLM 调用失败且无有效内容');
}

async function generateRound(
  llm: ReturnType<typeof createLLMProvider>,
  model: string,
  round: number,
  speakers: any[],
  topic: string,
  priorTurns: Array<{ speakerId: string; speakerName: string; content: string; tone: string }>,
  isOpening: boolean
): Promise<Array<{ speakerId: string; speakerName: string; content: string; tone: string }>> {
  if (isOpening) {
    const speakerList = speakers
      .map((p) => `【${p.nameZh}】${p.identityPrompt}（擅长：${(p.strengths ?? []).slice(0, 2).map((s: any) => typeof s === 'string' ? s : (s.textZh || s.text || s.description || '')).join('、')}）`)
      .join('\n');

    const result = await chatWithNonEmptyContent(llm, {
      model,
      messages: [
        {
          role: 'system',
          content: `【辩论场规则】
这是一场思想交锋，不是顾问研讨会。三位思想家必须对【话题】形成鲜明对立立场。
每位思想家必须：
1. 明确表态：支持、反对还是条件性同意
2. 提出最有力的论据（事实、数据、历史案例、哲学推理）
3. 预判对手的反驳并提前反驳

【话题】${topic}

请以各自风格发表开场陈述，每人一句话（100字以内），格式：
**【人物名】**: 发言内容

三人都发言后，另起一行写【立场分配】：给每人一个立场标签（支持/质疑/中立），便于观众理解。`,
        },
        { role: 'user', content: '请生成开场陈述。' },
      ],
      temperature: 0.8,
      maxTokens: 600,
    });

    const content = result.content.trim();
    const speakerRegex = /^\*\*(.+?)\*\*[:：]\s*(.+)$/gm;
    const turns: Array<{ speakerId: string; speakerName: string; content: string; tone: string }> = [];
    let match;

    while ((match = speakerRegex.exec(content)) !== null) {
      const name = match[1].trim();
      const text = match[2].trim();
      // 跳过空正文（历史 bug：模型只输出角色名，正则的 .+ 匹配不到内容）
      if (!text) continue;
      const speaker = speakers.find(
        (p) => p.nameZh.includes(name) || name.includes(p.nameZh)
      ) ?? speakers[turns.length % speakers.length];

      turns.push({
        speakerId: speaker.id,
        speakerName: speaker.nameZh,
        content: text,
        tone: 'opening',
      });
    }

    // Fallback: 解析失败时按行切分，把整段正文按说话人分配。
    // 关键：绝不能写入空内容——空发言会让页面出现「只有名字没有正文」的卡片。
    if (turns.length === 0) {
      const body = content
        .replace(/【立场分配】[:：]?[\s\S]*$/, '')
        .trim();

      if (body) {
        const chunks = body
          .split(/\n{2,}/)
          .map((c) => c.trim())
          .filter(Boolean);

        if (chunks.length >= speakers.length) {
          // 按顺序一一对应每位说话人
          speakers.forEach((speaker, i) => {
            turns.push({
              speakerId: speaker.id,
              speakerName: speaker.nameZh,
              content: chunks[i].slice(0, 300),
              tone: 'opening',
            });
          });
        } else {
          // 段落数不足：整体作为首人发言，其余给出明确占位说明而非空白
          speakers.forEach((speaker, i) => {
            turns.push({
              speakerId: speaker.id,
              speakerName: speaker.nameZh,
              content:
                i === 0
                  ? body.slice(0, 300)
                  : `（${speaker.nameZh} 的开场陈述未能从模型输出中正确解析，请查看上一位发言人的完整论述。）`,
              tone: 'opening',
            });
          });
        }
      } else {
        throw new Error('[debate] 开场陈述解析后无任何有效正文');
      }
    }

    return turns;
  }

  // Round 2+: Response rounds — adversarial debate format
  const priorText = priorTurns
    .map((t) => `[${t.speakerName}]: ${t.content}`)
    .join('\n\n');

  const lastSpeakerId = priorTurns[priorTurns.length - 1]?.speakerId;
  const nextSpeaker = speakers.find((p) => p.id !== lastSpeakerId) ?? speakers[0];
  const prevSpeaker = speakers.find((p) => p.id === priorTurns[priorTurns.length - 1]?.speakerId);

  const toneOptions = ['provocative', 'questioning', 'supportive', 'synthesizing'];
  const tone = toneOptions[round % toneOptions.length];

  // Tone-specific instructions
  const toneInstructions: Record<string, string> = {
    provocative: '必须挑战或直接反驳上一位发言者的核心观点。指出其论据的漏洞或前提错误。用反问制造压迫感。',
    questioning: '针对上一位发言者的论据提出最尖锐的追问。暴露其论证中未被说明的假设。',
    supportive: '选择一个与上一位发言者对立的观点，为其辩护。但也要承认其部分合理性，然后深化自己的立场。',
    synthesizing: '综合分析各方观点，找出它们的根本分歧所在。提炼出这场辩论真正的核心矛盾。',
  };

  const prompt = `【话题】${topic}

【辩论规则】这不是顾问讨论，而是真正的思想交锋。
1. 你必须对【${prevSpeaker?.nameZh ?? '上一位'}】的核心观点形成挑战
2. 用事实、逻辑或历史案例支撑你的反驳
3. 第一人称直接表达，不要说"我认为"，直接说你的观点

【${prevSpeaker?.nameZh ?? '上一位'}】刚才说：
${priorTurns[priorTurns.length - 1]?.content ?? '(无)'}

【${nextSpeaker.nameZh}】的立场：${toneInstructions[tone]}

要求：80-120字以内，第一人称，要让对手感到压力。`;

  const result = await chatWithNonEmptyContent(llm, {
    model,
    messages: [
      {
        role: 'system',
        content: `${nextSpeaker.systemPromptTemplate}\n\n你是【${nextSpeaker.nameZh}】。${nextSpeaker.identityPrompt}`,
      },
      { role: 'user', content: prompt },
    ],
    temperature: 0.75,
    maxTokens: 300,
  });

  return [
    {
      speakerId: nextSpeaker.id,
      speakerName: nextSpeaker.nameZh,
      content: result.content.trim().slice(0, 300),
      tone,
    },
  ];
}

async function generateClosingStatement(
  llm: ReturnType<typeof createLLMProvider>,
  model: string,
  speakers: any[],
  topic: string,
  allTurns: Array<{ speakerId: string; speakerName: string; content: string; tone: string }>
): Promise<{ speakerId: string; speakerName: string; content: string; tone: string }> {
  const debateHistory = allTurns
    .map((t) => `[${t.speakerName}]: ${t.content}`)
    .join('\n\n');

  const moderatorResult = await chatWithNonEmptyContent(llm, {
    model,
    messages: [
      {
        role: 'system',
        content: '你是辩论裁判大师。请对今天的辩论进行专业收尾。评判一场辩论质量的核心标准是：是否产生了真正的新洞见，而非重复常识。',
      },
      {
        role: 'user',
        content: `【话题】${topic}

辩论全程：
${debateHistory}

请写一段80字以内的总结：
- 分析各方最有力的论点和最弱的论点
- 指出这场辩论产生的真正洞见（不是重复常识，而是有新意的东西）
- 不要宣布谁"赢了"，而是指出辩论揭示的深层矛盾

格式：**【裁判总结】**: 总结内容`,
      },
    ],
    temperature: 0.5,
    maxTokens: 400,
  });

  const closingContent = moderatorResult.content.trim();

  return {
    speakerId: 'moderator',
    speakerName: '辩论主持人',
    content: closingContent,
    tone: 'synthesizing',
  };
}

// ─── Main Engine Entry ─────────────────────────────────────────────────────────

/**
 * 运行每日辩论（主入口）
 * 每天调用一次，由外部定时器触发（如 Vercel Cron 或 API route）
 */
export async function runDailyDebate(
  manualTopic?: string,
  customParticipantIds?: string[]
): Promise<{ success: boolean; debateId?: number; topic?: string; error?: string }> {
  try {
    // ── 幂等守卫：当日辩论已完成则直接返回，绝不重跑 ──────────────────────────
    //
    // 背景：`createDebate()` 在当日已有辩论时会**复用同一行 id**（而不是新建），
    // 但 `runDailyDebate` 仍会从头再跑一遍完整流程 —— 于是把 6 个新 turn
    // 追加到同一条辩论上，并重复消耗约 7 次真实 LLM 调用。
    //
    // 实测：正常辩论 = 6 turns / 15 秒；被重复触发后 = 48 turns / 跨 4.3 小时，
    // 且其中 42 个 turn 是「迟到的」（每次 Vercel 10s 超时被 kill 后重跑）。
    //
    // 任何未授权或重复的触发都会放大这个损失，所以必须在入口处拦截。
    const today = toLocalDateString();
    const existingToday = await safeQuery((s) => s`
      SELECT id, status, topic FROM prismatic_forum_debates WHERE date = ${today} LIMIT 1
    `);
    if (Array.isArray(existingToday) && existingToday.length > 0) {
      const row = existingToday[0] as any;

      if (row.status === 'completed') {
        console.log(
          `[Debate Arena] Today's debate #${row.id} already completed — skipping re-run.`,
        );
        return { success: true, debateId: row.id, topic: row.topic };
      }

      if (row.status === 'running') {
        // ── 僵尸 running 状态的恢复 ────────────────────────────────────────────
        //
        // 函数可能在生成途中被平台杀掉（超时/冷启动被中断），留下一个永远
        // 停在 'running' 的辩论。这种僵尸状态必须能被恢复，否则当天就再也不会
        // 产出完整辩论了。
        //
        // 判定：running 超过 STALE_RUNNING_MS（默认 10 分钟）即视为僵尸。
        // 正常生成只需 15-19 秒，10 分钟远大于此，不会误伤正常执行。
        const STALE_RUNNING_MS = 10 * 60 * 1000;
        const startedAt = new Date(row.created_at ?? row.createdAt ?? 0).getTime();
        const ageMs = Date.now() - startedAt;

        if (ageMs > STALE_RUNNING_MS) {
          console.warn(
            `[Debate Arena] Debate #${row.id} stuck in 'running' for ${Math.round(ageMs / 1000)}s ` +
              `— treating as stale, restarting it.`,
          );
          // 重置状态，让下面的正常流程接管（并由 recordDebateTurn 的上限兜底）
          await updateDebateStatus(row.id, 'scheduled');
        } else {
          console.log(
            `[Debate Arena] Today's debate #${row.id} is running (${Math.round(ageMs / 1000)}s ago) — skipping re-run.`,
          );
          return { success: true, debateId: row.id, topic: row.topic };
        }
      }
      // status === 'scheduled' → 允许继续（这是正常的首次执行路径）
    }

    // 获取自定义配置
    const customConfig = await getCustomDebateConfig();

    // 决定参与者：优先使用自定义的，否则使用今日值班
    let personaIds: string[];
    if (customParticipantIds && customParticipantIds.length > 0) {
      personaIds = customParticipantIds.slice(0, 5);
    } else if (customConfig) {
      // 如果有自定义配置中的参与者，使用它
      personaIds = []; // 默认使用值班人物
    } else {
      const guardians = await getTodayGuardians();
      if (guardians.length === 0) {
        return { success: false, error: '今日没有值班人物' };
      }
      personaIds = guardians.map((g) => g.personaId);
    }

    const topic = manualTopic ?? await pickDailyTopic();
    if (!isTopicSafe(topic)) {
      return { success: false, error: '话题未通过安全审核' };
    }

    // 获取人物数据
    const personas = personaIds.length > 0 ? getPersonasByIds(personaIds) : getPersonasByIds((await getTodayGuardians()).map(g => g.personaId));

    // 决定轮次
    const roundCount = customConfig ? 3 : 3; // 后续可以从config读取

    const debateId = await createDebate(topic, personaIds.length > 0 ? personaIds : personas.map(p => p.id));
    await updateDebateStatus(debateId, 'running');

    const llm = createLLMProvider(getLLMType());
    const model = getModelName();

    // Round 1: Opening statements
    const openingTurns = await generateRound(llm, model, 1, personas, topic, [], true);
    for (const turn of openingTurns) {
      await recordDebateTurn(debateId, 1, turn.speakerId, turn.content, turn.tone);
    }

    // Rounds 2-3 (or custom round count): Exchanges
    const allTurns = [...openingTurns];
    const debateRounds = roundCount || 3;
    for (let round = 2; round <= debateRounds; round++) {
      const roundTurns = await generateRound(
        llm,
        model,
        round,
        personas,
        topic,
        allTurns,
        false
      );
      for (const turn of roundTurns) {
        await recordDebateTurn(debateId, round, turn.speakerId, turn.content, turn.tone);
      }
      allTurns.push(...roundTurns);
    }

    // Closing: Moderator summary
    const closing = await generateClosingStatement(llm, model, personas, topic, allTurns);
    await recordDebateTurn(debateId, debateRounds + 1, closing.speakerId, closing.content, closing.tone);

    await updateDebateStatus(debateId, 'completed');

    console.log(`[Debate Arena] Daily debate completed: #${debateId} — ${topic}`);
    return { success: true, debateId, topic };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Debate Arena] Error running daily debate:', message);
    return { success: false, error: message };
  }
}

/**
 * 启动已创建的辩论（scheduled → running）
 * 由管理员手动触发，用于控制辩论节奏
 */
export async function startScheduledDebate(
  debateId: number
): Promise<{ success: boolean; error?: string }> {
  const rows = await safeQuery((sql) => sql`SELECT * FROM prismatic_forum_debates WHERE id = ${debateId}`) as any[];
  if (!Array.isArray(rows) || rows.length === 0) {
    return { success: false, error: '辩论不存在' };
  }

  const debate = rows[0] as any;
  if (debate.status !== 'scheduled') {
    return { success: false, error: `辩论状态为 "${debate.status}"，无法启动` };
  }

  const personaIds: string[] = debate.participant_ids ?? [];
  if (personaIds.length === 0) {
    return { success: false, error: '辩论没有参与者' };
  }

  try {
    await updateDebateStatus(debateId, 'running');

    const personas = getPersonasByIds(personaIds);
    const llm = createLLMProvider(getLLMType());
    const model = getModelName();
    const topic = debate.topic;

    // Round 1: Opening statements
    const openingTurns = await generateRound(llm, model, 1, personas, topic, [], true);
    for (const turn of openingTurns) {
      await recordDebateTurn(debateId, 1, turn.speakerId, turn.content, turn.tone);
    }

    // Rounds 2-3: Exchanges
    const allTurns = [...openingTurns];
    for (let round = 2; round <= 3; round++) {
      const roundTurns = await generateRound(
        llm,
        model,
        round,
        personas,
        topic,
        allTurns,
        false
      );
      for (const turn of roundTurns) {
        await recordDebateTurn(debateId, round, turn.speakerId, turn.content, turn.tone);
      }
      allTurns.push(...roundTurns);
    }

    // Closing: Moderator summary
    const closing = await generateClosingStatement(llm, model, personas, topic, allTurns);
    await recordDebateTurn(debateId, 4, closing.speakerId, closing.content, closing.tone);

    await updateDebateStatus(debateId, 'completed');

    console.log(`[Debate Arena] Admin started scheduled debate #${debateId}: ${topic}`);
    return { success: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Debate Arena] Error starting scheduled debate:', message);
    // Revert to scheduled status on failure
    await updateDebateStatus(debateId, 'scheduled');
    return { success: false, error: message };
  }
}

/**
 * 快速预览：为今天的辩论生成摘要（不保存，用于预览）
 */
export async function previewTodaysDebate(): Promise<{
  topic: string;
  guardians: Array<{ personaId: string; personaNameZh: string }>;
  estimatedTurns: number;
  estimatedStartTime: string;
  highlights: string[];
  conflicts: string[];
}> {
  let guardians: Array<{ personaId: string; personaNameZh: string }> = [];
  try {
    const raw = await getTodayGuardians();
    guardians = raw.map(g => ({ personaId: g.personaId, personaNameZh: g.personaNameZh }));
  } catch (err) {
    console.warn('[DebateArena] previewTodaysDebate — getTodayGuardians failed:', err instanceof Error ? err.message : String(err));
  }

  const topic = await pickDailyTopic();

  // 基于话题生成亮点和矛盾点
  const highlights = generateDebateHighlights(topic, guardians.map(g => g.personaNameZh));
  const conflicts = generateDebateConflicts(topic, guardians.map(g => g.personaNameZh));

  // 估算开始时间（每天固定时间或随机）
  const now = new Date();
  const hour = now.getHours();
  let estimatedStartTime: string;
  if (hour < 12) {
    estimatedStartTime = '今日 14:00';
  } else if (hour < 18) {
    estimatedStartTime = '今日 20:00';
  } else if (hour < 21) {
    estimatedStartTime = '今日 21:00';
  } else {
    estimatedStartTime = '即将开始';
  }

  return {
    topic,
    guardians: guardians.map((g) => ({
      personaId: g.personaId,
      personaNameZh: g.personaNameZh,
    })),
    estimatedTurns: guardians.length * 3 + 1,
    estimatedStartTime,
    highlights,
    conflicts,
  };
}

/** 基于话题和人物生成辩论亮点标签 */
function generateDebateHighlights(
  topic: string,
  guardianNames: string[]
): string[] {
  const lower = topic.toLowerCase();
  const highlights: string[] = [];

  if (lower.includes('ai') || lower.includes('人工智能') || lower.includes('chatgpt') || lower.includes('llm')) {
    highlights.push('🤖 AI 技术前沿');
  }
  if (lower.includes('工作') || lower.includes('就业') || lower.includes('职业')) {
    highlights.push('💼 未来就业格局');
  }
  if (lower.includes('教育') || lower.includes('学习') || lower.includes('学校')) {
    highlights.push('📚 教育变革方向');
  }
  if (lower.includes('投资') || lower.includes('理财') || lower.includes('股票') || lower.includes('比特币') || lower.includes('crypto')) {
    highlights.push('📈 投资智慧碰撞');
  }
  if (lower.includes('创业') || lower.includes('创新') || lower.includes('商业')) {
    highlights.push('🚀 创业思维交锋');
  }
  if (lower.includes('哲学') || lower.includes('人生') || lower.includes('意义') || lower.includes('幸福')) {
    highlights.push('🧠 人生智慧对话');
  }
  if (lower.includes('科技') || lower.includes('未来') || lower.includes('人类')) {
    highlights.push('🔮 科技与人类命运');
  }
  if (lower.includes('经济') || lower.includes('中美') || lower.includes('全球') || lower.includes('贸易')) {
    highlights.push('🌍 世界格局洞察');
  }

  if (highlights.length === 0) {
    highlights.push('💡 多元视角碰撞');
  }

  // 加入人物特色
  if (guardianNames.length >= 2) {
    highlights.push(`👥 ${guardianNames.slice(0, 2).join(' × ')}`);
  }

  return highlights.slice(0, 4);
}

/** 基于话题生成矛盾冲突标签 */
function generateDebateConflicts(
  topic: string,
  guardianNames: string[]
): string[] {
  const lower = topic.toLowerCase();
  const conflicts: string[] = [];

  if (lower.includes('ai') || lower.includes('人工智能')) {
    conflicts.push('乐观派 vs 悲观派：技术进步是福祉还是威胁？');
    conflicts.push('短期冲击 vs 长期红利：谁在为转型买单？');
  }
  if (lower.includes('工作') || lower.includes('就业')) {
    conflicts.push('效率优先 vs 公平优先：社会该如何应对？');
  }
  if (lower.includes('投资') || lower.includes('理财') || lower.includes('比特币')) {
    conflicts.push('价值投资 vs 趋势投机：谁才是真正的智慧？');
    conflicts.push('风险爱好者 vs 风险厌恶者：财富的本质是什么？');
  }
  if (lower.includes('创业')) {
    conflicts.push('精益创业 vs 宏大愿景：哪种路径更可能成功？');
  }
  if (lower.includes('教育') || lower.includes('学习')) {
    conflicts.push('传统教育 vs AI 自学：什么能力真正不可替代？');
  }
  if (lower.includes('哲学') || lower.includes('人生') || lower.includes('意义')) {
    conflicts.push('存在主义 vs 斯多葛主义：如何面对不确定的世界？');
  }

  if (conflicts.length === 0) {
    conflicts.push('理想主义 vs 现实主义：谁更能洞察本质？');
    conflicts.push('长期主义 vs 短期主义：哪个策略更明智？');
  }

  return conflicts.slice(0, 3);
}
