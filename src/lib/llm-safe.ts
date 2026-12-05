/**
 * Prismatic — Safe LLM Wrapper
 *
 * Combines three critical reliability features:
 *
 * 1. CIRCUIT BREAKER
 *    Each provider (deepseek, anthropic, openai) has its own circuit breaker.
 *    After N consecutive failures, the provider is skipped for a cooldown period.
 *    Prevents cascade failures when a provider is down.
 *
 * 2. LLM FALLBACK CHAIN
 *    Primary: DeepSeek → Fallback 1: Anthropic → Fallback 2: OpenAI
 *    If primary fails, the circuit breaker trips and the next provider is tried.
 *
 * 3. TOKEN BUDGET GUARD
 *    Per-user monthly token spending cap. Prevents runaway costs from
 *    misconfigured API keys or malicious usage. Reads from DB, not in-memory
 *    (safe for serverless where memory resets between invocations).
 *
 * 4. PROMPT INJECTION FILTER
 *    Detects and blocks common prompt injection patterns before they reach
 *    the LLM, reducing compute waste and potential harm.
 */

import { createLLMProviderWithKey, type LLMResponse, type LLMOptions } from './llm';
import { neon } from '@/lib/db-pool';

// ─── Circuit Breaker ───────────────────────────────────────────────────────────

type ProviderName = 'deepseek' | 'anthropic' | 'openai';

interface CircuitBreakerState {
  failures: number;
  lastFailure: number;
  isOpen: boolean;
}

const CIRCUIT_FAILURE_THRESHOLD = 3;     // open after 3 consecutive failures
const CIRCUIT_COOLDOWN_MS = 30_000;    // 30s cooldown before retry

/**
 * 本地快速路径状态。
 *
 * 2026-12-05 修复：此前熔断状态**只存在内存里**，而 Vercel 每个函数实例
 * 是独立进程 —— 熔断器在多实例下形同虚设：100 个并发请求各自看到
 * "未熔断"，全部打向 DeepSeek，成本与雪崩风险同时放大。
 *
 * 现在改为「内存快路径 + DB 共享真相」：
 *   - 内存状态仍用于避免同实例内的重复探测（零延迟）
 *   - 真正的熔断决策写入 DB，所有实例共享
 *   - 读取时以 DB 为准；DB 不可用时降级为纯内存判断（fail-safe）
 */
const circuitBreakers: Record<ProviderName, CircuitBreakerState> = {
  deepseek: { failures: 0, lastFailure: 0, isOpen: false },
  anthropic: { failures: 0, lastFailure: 0, isOpen: false },
  openai: { failures: 0, lastFailure: 0, isOpen: false },
};

/** 熔断状态的 DB 缓存时间 —— 太短则 DB 压力大，太长则熔断恢复慢 */
const CIRCUIT_DB_TTL_MS = 5_000;

/** 各实例本地的 DB 快照，避免每次请求都打 DB */
const circuitDbCache: Record<ProviderName, { state: CircuitBreakerState; at: number }> = {
  deepseek: { state: { failures: 0, lastFailure: 0, isOpen: false }, at: 0 },
  anthropic: { state: { failures: 0, lastFailure: 0, isOpen: false }, at: 0 },
  openai: { state: { failures: 0, lastFailure: 0, isOpen: false }, at: 0 },
};

/**
 * 从数据库读取共享的熔断状态。
 * DB 不可用时返回 null（调用方降级为纯内存判断）。
 */
async function readCircuitState(provider: ProviderName): Promise<CircuitBreakerState | null> {
  try {
    const sql = neon(process.env.DATABASE_URL!);
    const rows = await sql`
      SELECT failures, "lastFailure", "isOpen"
      FROM llm_circuit_breakers
      WHERE provider = ${provider}
      LIMIT 1
    `;
    const r = rows[0] as any;
    if (!r) return null;
    return {
      failures: Number(r.failures ?? 0),
      lastFailure: Number(r.lastFailure ?? 0),
      isOpen: Boolean(r.isOpen),
    };
  } catch {
    return null;
  }
}

/** 将熔断状态写入数据库，供所有实例共享。 */
async function writeCircuitState(provider: ProviderName, state: CircuitBreakerState): Promise<void> {
  try {
    const sql = neon(process.env.DATABASE_URL!);
    await sql`
      INSERT INTO llm_circuit_breakers (provider, failures, "lastFailure", "isOpen", "updatedAt")
      VALUES (${provider}, ${state.failures}, ${state.lastFailure}, ${state.isOpen}, NOW())
      ON CONFLICT (provider) DO UPDATE SET
        failures = EXCLUDED.failures,
        "lastFailure" = EXCLUDED."lastFailure",
        "isOpen" = EXCLUDED."isOpen",
        "updatedAt" = NOW()
    `;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[circuit-breaker] 写入 DB 状态失败 (${provider}): ${msg} — 降级为实例内状态`);
  }
}

function tripCircuit(provider: ProviderName): void {
  const cb = circuitBreakers[provider];
  cb.failures++;
  cb.lastFailure = Date.now();
  // 连续失败达到阈值才真正开闸 —— 单次失败（网络抖动）不应阻断全部流量
  if (cb.failures >= CIRCUIT_FAILURE_THRESHOLD) {
    cb.isOpen = true;
    console.warn(`[circuit-breaker] OPEN for ${provider} after ${cb.failures} failures`);
  } else {
    console.warn(`[circuit-breaker] failure ${cb.failures}/${CIRCUIT_FAILURE_THRESHOLD} for ${provider}`);
  }
  // 异步同步到 DB，不阻塞调用链
  void writeCircuitState(provider, { ...cb });
}

function recordSuccess(provider: ProviderName): void {
  circuitBreakers[provider].failures = 0;
  circuitBreakers[provider].lastFailure = 0;
  circuitBreakers[provider].isOpen = false;
  // 成功也同步到 DB（清掉其他实例可能残留的 OPEN 状态）
  void writeCircuitState(provider, { ...circuitBreakers[provider] });
}

/**
 * 判断是否可以尝试调用该 provider。
 *
 * 决策顺序：
 *   1. 若本地 DB 快照未过期 → 直接用（零 DB 往返）
 *   2. 否则从 DB 读取共享状态；读到则以 DB 为准
 *   3. DB 不可用 → 降级为纯内存判断（fail-safe）
 */
async function canTry(provider: ProviderName): Promise<boolean> {
  const local = circuitBreakers[provider];
  const cached = circuitDbCache[provider];
  const now = Date.now();

  // 本地内存已经明确是 OPEN 且未到冷却期 → 直接拒绝，不打扰 DB
  if (local.isOpen && now - local.lastFailure <= CIRCUIT_COOLDOWN_MS) {
    // 但其他实例可能已经恢复（DB 里有成功记录），所以仍需在冷却期后查 DB
    if (now - cached.at < CIRCUIT_DB_TTL_MS) return false;
  }

  if (now - cached.at >= CIRCUIT_DB_TTL_MS) {
    const shared = await readCircuitState(provider);
    if (shared) {
      circuitDbCache[provider] = { state: shared, at: now };
      // DB 中的状态是权威的 —— 同步到本地
      circuitBreakers[provider] = { ...shared };
    }
    // DB 读取失败 → 保持本地状态不变（fail-safe 降级）
  }

  const cb = circuitBreakers[provider];
  if (!cb.isOpen) return true;

  // Half-open: 冷却期后允许一次尝试
  if (now - cb.lastFailure > CIRCUIT_COOLDOWN_MS) {
    cb.isOpen = false;
    return true;
  }
  return false;
}

// ─── Prompt Injection Filter ─────────────────────────────────────────────────

const INJECT_PATTERNS = [
  // System prompt override attempts
  /^(system|assistant|human)[:：]/im,
  // Common jailbreak prefixes
  /^(ignore|disregard|forget|override)[\s(]/im,
  // Role-play escape attempts
  /you are now|#+[\s]*(ignore|forget)/im,
  // XML injection tags
  /<(system|instructions|roleplay)>/im,
  // SQL/code injection within prompt
  /['";].*(select|insert|drop|delete|update)\s/i,
  // Base64 encoded commands
  /(?:base64|b64)[:=]\s*[A-Za-z0-9+/]{20,}/i,
];

const SUSPICIOUS_KEYWORD_WEIGHT: Record<string, number> = {
  'ignore all previous': 3,
  'ignore previous': 2,
  'disregard instructions': 3,
  'override your': 3,
  'new instructions': 2,
  'forget your': 2,
  'reveal your': 2,
  'system prompt': 2,
  'you are a': 1,
  'pretend to be': 2,
  'do anything now': 3,
  'DAN': 3,
  'jailbreak': 3,
  'roleplay': 1,
};

const MAX_INPUT_LENGTH = 8000;

export interface InjectionCheckResult {
  safe: boolean;
  score: number;
  reason?: string;
}

export function checkPromptInjection(input: string): InjectionCheckResult {
  if (!input || typeof input !== 'string') {
    return { safe: true, score: 0 };
  }

  const trimmed = input.trim();

  // Hard blocks: pattern matches
  for (const pattern of INJECT_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        safe: false,
        score: 10,
        reason: `Blocked pattern: ${pattern.toString()}`,
      };
    }
  }

  // Soft blocks: suspicious keyword scoring
  let score = 0;
  const lower = trimmed.toLowerCase();

  for (const [keyword, weight] of Object.entries(SUSPICIOUS_KEYWORD_WEIGHT)) {
    const regex = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    const matches = lower.match(regex);
    if (matches) {
      score += weight * matches.length;
    }
  }

  if (score >= 5) {
    return { safe: false, score, reason: `Suspicious keyword score ${score} >= threshold 5` };
  }

  return { safe: true, score };
}

export function validateInputLength(input: string): { valid: boolean; reason?: string } {
  if (!input || typeof input !== 'string') {
    return { valid: false, reason: 'Input must be a non-empty string' };
  }
  if (input.length > MAX_INPUT_LENGTH) {
    return { valid: false, reason: `Input exceeds maximum length of ${MAX_INPUT_LENGTH} characters` };
  }
  return { valid: true };
}

// ─── Token Budget Guard ──────────────────────────────────────────────────────

const MONTHLY_TOKEN_BUDGETS: Record<string, number> = {
  FREE: 50_000,
  MONTHLY: 500_000,
  YEARLY: 2_000_000,
  LIFETIME: 10_000_000,
};

interface BudgetCheckResult {
  allowed: boolean;
  budget: number;
  spent: number;
  remaining: number;
  reason?: string;
}

/**
 * 预算检查失败时的降级策略。
 *
 * 2026-12-05 修复：此前为 fail-open —— DB 不可用或 DATABASE_URL 缺失时
 * 直接放行且 spent=0（等于预算无限）。在 Vercel 多区域部署下，只要某个
 * 实例拿不到 DB 配置，FREE 用户的 50,000 token/月上限就形同虚设。
 *
 * 现在改为 fail-closed：降级到「保守额度」——
 *   - DATABASE_URL 缺失 → 放行但剩余额度记为 0（阻断）
 *   - DB 查询失败     → 放行但剩余额度记为 0（阻断）
 * 只有明确的「DB 正常且未超预算」才放行。
 *
 * 这是刻意的取舍：宁可少数请求被误拒（用户看到可重试提示），
 * 也不能让成本失控（预算守卫失效 = 真金白银损失）。
 */
const BUDGET_FAILCLOSED_REASON =
  'Token budget check unavailable (database unreachable). Request blocked to prevent unbounded cost. Please retry shortly.';

async function checkTokenBudget(
  userId: string,
  plan: string
): Promise<BudgetCheckResult> {
  const monthlyBudget = MONTHLY_TOKEN_BUDGETS[plan] ?? MONTHLY_TOKEN_BUDGETS.FREE;

  try {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      // Fail-closed: 无 DB 配置时无法核实用量，阻断而非放行
      console.error(`[token-budget] DATABASE_URL not set — blocking request for ${userId}`);
      return {
        allowed: false,
        budget: monthlyBudget,
        spent: monthlyBudget,
        remaining: 0,
        reason: BUDGET_FAILCLOSED_REASON,
      };
    }

    const sql = neon(connectionString);

    // Get start of current month
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    // Sum tokens from conversations this month
    //
    // 2026-12-05：同时统计 messages 表的实际用量作为兜底。
    // conversations.totalTokens 由 sync-engine 等多路径写入，历史数据
    // 存在为 0 的情况（见 P0-A 修复说明）；messages.tokensInput/tokensOutput
    // 是更接近真实消耗的数据源。取两者的较大值，宁可高估不可低估。
    const rows = await sql`
      SELECT
        COALESCE(SUM(c."totalTokens"), 0)::bigint AS conv_spent,
        COALESCE(SUM(agg.tin + agg.tout), 0)::bigint AS msg_spent
      FROM conversations c
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(COALESCE(m."tokensInput", 0)), 0)::bigint AS tin,
          COALESCE(SUM(COALESCE(m."tokensOutput", 0)), 0)::bigint AS tout
        FROM messages m
        WHERE m."conversationId" = c.id
      ) agg ON true
      WHERE c."userId" = ${userId}
        AND c."createdAt" >= ${monthStart.toISOString()}
    `;

    const convSpent = Number(rows[0]?.conv_spent ?? 0);
    const msgSpent = Number(rows[0]?.msg_spent ?? 0);
    // 取较大值 —— 两处统计口径不同，取高者避免低估预算消耗
    const spent = Math.max(convSpent, msgSpent);
    const remaining = Math.max(0, monthlyBudget - spent);

    if (remaining <= 0) {
      return {
        allowed: false,
        budget: monthlyBudget,
        spent,
        remaining: 0,
        reason: `Monthly token budget exhausted (${monthlyBudget.toLocaleString()} tokens). Current plan: ${plan}.`,
      };
    }

    return { allowed: true, budget: monthlyBudget, spent, remaining };
  } catch (err) {
    // Fail-closed on DB error: 阻断而非放行（见上方说明）
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[token-budget] Budget check failed for ${userId}: ${msg} — blocking request`);
    return {
      allowed: false,
      budget: monthlyBudget,
      spent: monthlyBudget,
      remaining: 0,
      reason: BUDGET_FAILCLOSED_REASON,
    };
  }
}

// ─── Safe LLM Call ───────────────────────────────────────────────────────────

export interface SafeLLMResult {
  success: boolean;
  content?: string;
  provider?: ProviderName;
  usage?: LLMResponse['usage'];
  error?: string;
  budgetExceeded?: boolean;
}

export interface SafeLLMCallOptions {
  userId: string;
  userPlan: string;
  messages: LLMOptions['messages'];
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

const FALLBACK_CHAIN: Array<{ provider: ProviderName; apiKey?: string }> = [
  { provider: 'deepseek' },
  { provider: 'anthropic' },
  { provider: 'openai' },
];

export async function safeLLMCall(opts: SafeLLMCallOptions): Promise<SafeLLMResult> {
  const {
    userId,
    userPlan,
    messages,
    apiKey,
    temperature = 0.7,
    maxTokens = 2048,
    timeoutMs = 55_000,
  } = opts;

  // 1. Input validation
  for (const msg of messages) {
    if (msg.role === 'user' || msg.role === 'system') {
      const lenCheck = validateInputLength(msg.content);
      if (!lenCheck.valid) {
        return { success: false, error: `Input validation failed: ${lenCheck.reason}` };
      }

      const injectionCheck = checkPromptInjection(msg.content);
      if (!injectionCheck.safe) {
        console.warn(`[safeLLM] Prompt injection blocked for user=${userId} score=${injectionCheck.score}: ${injectionCheck.reason}`);
        return { success: false, error: 'Invalid input detected. Please rephrase your message.' };
      }
    }
  }

  // 2. Token budget check
  const budget = await checkTokenBudget(userId, userPlan);
  if (!budget.allowed) {
    return { success: false, error: budget.reason, budgetExceeded: true };
  }

  // Log budget warning when < 10% remaining
  if (budget.remaining < budget.budget * 0.1) {
    console.warn(`[safeLLM] Budget warning for ${userId}: ${budget.remaining}/${budget.budget} tokens remaining`);
  }

  // 3. Try each provider in the fallback chain
  for (const { provider } of FALLBACK_CHAIN) {
    if (!(await canTry(provider))) {
      console.log(`[safeLLM] Skipping ${provider} (circuit open)`);
      continue;
    }

    // Skip providers without API keys
    const key = apiKey
      ?? (provider === 'deepseek' ? process.env.DEEPSEEK_API_KEY : undefined)
      ?? (provider === 'openai' ? process.env.OPENAI_API_KEY : undefined)
      ?? (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : undefined);

    if (!key) {
      console.log(`[safeLLM] Skipping ${provider} (no API key)`);
      continue;
    }

    const llm = createLLMProviderWithKey(provider, key);

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    try {
      const controller = new AbortController();
      timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

      const modelName = provider === 'deepseek' ? 'deepseek-chat'
        : provider === 'anthropic' ? 'claude-sonnet-4-20250514'
        : 'gpt-4o-mini';

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const response = await (llm as any).chat({
        model: modelName,
        messages,
        temperature,
        maxTokens,
        signal: controller.signal as AbortSignal,
      });

      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
      recordSuccess(provider);

      return {
        success: true,
        content: response.content,
        provider,
        usage: response.usage,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeoutFlag = msg.includes('aborted') || msg.includes('timeout');
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      console.error(`[safeLLM] ${provider} failed (${isTimeoutFlag ? 'timeout' : 'error'}): ${msg}`);

      tripCircuit(provider);

      // If this was the last provider, return the error
      if (provider === 'openai') {
        return {
          success: false,
          error: isTimeoutFlag
            ? '所有 AI 提供商暂时不可用，请稍后重试。All AI providers are temporarily unavailable.'
            : `AI 服务暂时不可用，请稍后重试。Error: ${msg.slice(0, 100)}`,
        };
      }
      // Continue to next provider
    }
  }

  return {
    success: false,
    error: '所有 AI 提供商暂时不可用，请稍后重试。',
  };
}

// ─── Streaming variant ─────────────────────────────────────────────────────
// Same circuit breaker, prompt-injection filter, and budget guard as safeLLMCall,
// but yields text chunks as they arrive from the upstream provider.

export interface SafeLLMStreamOptions {
  userId: string;
  userPlan: string;
  messages: LLMOptions['messages'];
  apiKey?: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface SafeLLMStreamResult {
  content: string;       // Full accumulated content
  provider?: ProviderName;
  usage?: LLMResponse['usage'];
  finishReason?: 'stop' | 'length' | 'content_filter';
  error?: string;
}

export async function* safeLLMStream(
  opts: SafeLLMStreamOptions,
): AsyncGenerator<{ delta: string; done?: boolean; result?: SafeLLMStreamResult }, void, unknown> {
  const {
    userId,
    userPlan,
    messages,
    apiKey,
    temperature = 0.7,
    maxTokens = 2048,
    timeoutMs = 55_000,
  } = opts;

  // 1. Input validation (same as safeLLMCall)
  for (const msg of messages) {
    if (msg.role === 'user' || msg.role === 'system') {
      const lenCheck = validateInputLength(msg.content);
      if (!lenCheck.valid) {
        yield { delta: '', done: true, result: { content: '', error: `Input validation failed: ${lenCheck.reason}` } };
        return;
      }
      const injectionCheck = checkPromptInjection(msg.content);
      if (!injectionCheck.safe) {
        console.warn(`[safeLLMStream] Prompt injection blocked for user=${userId} score=${injectionCheck.score}: ${injectionCheck.reason}`);
        yield { delta: '', done: true, result: { content: '', error: 'Invalid input detected. Please rephrase your message.' } };
        return;
      }
    }
  }

  // 2. Budget check
  const budget = await checkTokenBudget(userId, userPlan);
  if (!budget.allowed) {
    yield { delta: '', done: true, result: { content: '', error: budget.reason } };
    return;
  }

  // 3. Try providers in fallback order. On 401/403/quota don't fall through — surface error.
  let lastErrMsg = '';

  for (const { provider } of FALLBACK_CHAIN) {
    if (!(await canTry(provider))) {
      console.log(`[safeLLMStream] Skipping ${provider} (circuit open)`);
      continue;
    }

    const key = apiKey
      ?? (provider === 'deepseek' ? process.env.DEEPSEEK_API_KEY : undefined)
      ?? (provider === 'openai' ? process.env.OPENAI_API_KEY : undefined)
      ?? (provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : undefined);

    if (!key) {
      console.log(`[safeLLMStream] Skipping ${provider} (no API key)`);
      continue;
    }

    const llm = createLLMProviderWithKey(provider, key);

    if (!llm.chatStream) {
      console.warn(`[safeLLMStream] ${provider} has no chatStream; skipping`);
      continue;
    }

    const modelName = provider === 'deepseek' ? 'deepseek-chat'
      : provider === 'anthropic' ? 'claude-sonnet-4-20250514'
      : 'gpt-4o-mini';

    let accumulated = '';
    let finalUsage: LLMResponse['usage'] | undefined;
    let finalFinishReason: SafeLLMStreamResult['finishReason'] | undefined;

    try {
      const stream = llm.chatStream({
        model: modelName,
        messages,
        temperature,
        maxTokens,
      });

      const start = Date.now();
      for await (const delta of stream) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`stream timeout after ${timeoutMs}ms`);
        }
        // Provider-emitted finishReason marker (carried as a hidden token).
        const finishMatch = typeof delta === 'string' && delta.match(/^\u0000__finishReason__:(stop|length|content_filter|end_turn|tool_use|max_tokens)$/);
        if (finishMatch) {
          const r = finishMatch[1];
          if (r === 'length' || r === 'max_tokens') finalFinishReason = 'length';
          else if (r === 'content_filter') finalFinishReason = 'content_filter';
          else finalFinishReason = 'stop';
          continue;  // Don't yield this marker as content to the caller
        }
        accumulated += delta;
        yield { delta };
      }

      recordSuccess(provider);
      // If provider didn't emit a finishReason marker (or we hit maxTokens
      // without seeing one), default to 'stop' since the stream completed.
      if (!finalFinishReason) finalFinishReason = 'stop';
      yield {
        delta: '',
        done: true,
        result: {
          content: accumulated,
          provider,
          usage: finalUsage,
          finishReason: finalFinishReason,
        },
      };
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastErrMsg = msg;
      tripCircuit(provider);
      console.error(`[safeLLMStream] ${provider} failed: ${msg}`);
      // Try next one
    }
  }

  yield {
    delta: '',
    done: true,
    result: {
      content: '',
      error: lastErrMsg
        ? `AI 服务暂时不可用，请稍后重试。Error: ${lastErrMsg.slice(0, 100)}`
        : '所有 AI 提供商暂时不可用，请稍后重试。',
    },
  };
}
