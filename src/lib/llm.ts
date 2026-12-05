/**
 * Prismatic LLM Provider Abstraction
 * Supports OpenAI, Anthropic, DeepSeek and local models
 */

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMResponse {
  content: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  finishReason?: 'stop' | 'length' | 'content_filter';
}

export interface LLMOptions {
  model?: string;
  messages: LLMMessage[];
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stream?: boolean;
  /**
   * DeepSeek 混合推理开关。'disabled' 会让 API 跳过 reasoning，
   * 使 max_tokens 全部用于正文 content，避免 reasoning 吃满预算导致 content 为空。
   */
  thinking?: 'enabled' | 'disabled';
}

export interface LLMProvider {
  chat(options: LLMOptions): Promise<LLMResponse>;
  chatStream?(options: LLMOptions): AsyncGenerator<string, void, unknown>;
}

// ─── Global Token Budget Tracker ──────────────────────────────────────────────

/**
 * 全进程 token 预算追踪器。
 *
 * 背景（2026-12-05 风险修复）：批量蒸馏（scripts/batch-distill-all.ts）
 * 会对每个 persona 触发数十次 LLM 调用，每个 persona 内部又有
 * 重试（MAX_RETRIES=3）。一旦语料规模或并发调大，消耗会成倍放大，
 * 且没有任何硬性上限 —— 只能等 DeepSeek 账户余额告警。
 *
 * 现在提供进程级预算：设置上限后，超预算的调用会被直接拒绝，
 * 让批处理提前停下（而不是烧完预算后才发现）。
 *
 * 通过环境变量配置：
 *   LLM_TOKEN_BUDGET=2000000   # 本次进程的 token 上限（不设则不限制）
 *
 * 仅对离线批处理脚本有意义；线上 serverless 每次调用是新进程，
 * 天然受 llm-safe 的 per-user 月度预算守卫约束。
 */
const GLOBAL_TOKEN_BUDGET = (() => {
  const raw = process.env.LLM_TOKEN_BUDGET;
  if (!raw) return 0; // 0 = 不限制
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
})();

let globalTokensSpent = 0;

export interface TokenBudgetStatus {
  spent: number;
  budget: number;
  remaining: number;
  exceeded: boolean;
}

export function getTokenBudgetStatus(): TokenBudgetStatus {
  const budget = GLOBAL_TOKEN_BUDGET;
  const spent = globalTokensSpent;
  return {
    spent,
    budget,
    remaining: budget > 0 ? Math.max(0, budget - spent) : Infinity,
    exceeded: budget > 0 && spent >= budget,
  };
}

export function resetTokenBudget(): void {
  globalTokensSpent = 0;
}

/** 累计 token 用量（供 provider 在每次调用后上报）。 */
export function recordTokenUsage(tokens: number): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  globalTokensSpent += tokens;
}

/**
 * 检查预算是否已耗尽。耗尽时抛出可识别的错误。
 * 在发起请求**之前**调用，避免浪费一次请求。
 */
export function assertTokenBudget(): void {
  if (GLOBAL_TOKEN_BUDGET <= 0) return;
  if (globalTokensSpent >= GLOBAL_TOKEN_BUDGET) {
    const err = new Error(
      `[llm-budget] token 预算耗尽：已消耗 ${globalTokensSpent} / 上限 ${GLOBAL_TOKEN_BUDGET}，拒绝新的 LLM 调用`
    );
    (err as any).tokenBudgetExceeded = true;
    throw err;
  }
}


// ─── OpenAI Provider ──────────────────────────────────────────────────────

export class OpenAIProvider implements LLMProvider {
  private apiKey: string;
  private baseURL: string;

  constructor(apiKey?: string, baseURL: string = 'https://api.openai.com/v1') {
    this.apiKey = apiKey ?? process.env.OPENAI_API_KEY ?? '';
    this.baseURL = baseURL;
  }

  async chat(options: LLMOptions): Promise<LLMResponse> {
    // 预算检查（放在请求前，避免浪费一次调用）
    assertTokenBudget();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);

    try {
      const response = await fetch(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model ?? 'gpt-4o',
          messages: options.messages,
          temperature: options.temperature ?? 0.7,
          max_tokens: options.maxTokens ?? 2048,
          top_p: options.topP,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`OpenAI API error: ${response.status} - ${error}`);
      }

      const data = await response.json();

      // 计入全局 token 预算
      recordTokenUsage(data.usage?.total_tokens ?? 0);

      return {
        content: data.choices[0]?.message?.content ?? '',
        usage: data.usage
          ? {
              promptTokens: data.usage.prompt_tokens,
              completionTokens: data.usage.completion_tokens,
              totalTokens: data.usage.total_tokens,
            }
          : undefined,
        finishReason: data.choices[0]?.finish_reason,
      };
    } catch (err) {
      clearTimeout(timeout);
      if ((err as Error).name === 'AbortError') {
        throw new Error('OpenAI API request timed out after 6 seconds');
      }
      throw err;
    }
  }

  async *chatStream(options: LLMOptions): AsyncGenerator<string, void, unknown> {
    const response = await fetch(`${this.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: options.model ?? 'gpt-4o',
        messages: options.messages,
        temperature: options.temperature ?? 0.7,
        max_tokens: options.maxTokens ?? 2048,
        stream: true,
      }),
    });

    if (!response.ok || !response.body) {
      throw new Error(`OpenAI API error: ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value);
      const lines = chunk.split('\n');

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (data === '[DONE]') return;

          try {
            const parsed = JSON.parse(data);
            const content = parsed.choices?.[0]?.delta?.content;
            if (content) yield content;
          } catch {}
        }
      }
    }
  }
}

// ─── Anthropic Provider ───────────────────────────────────────────────────

export class AnthropicProvider implements LLMProvider {
  private apiKey: string;
  private baseURL: string;

  constructor(apiKey?: string, baseURL: string = 'https://api.anthropic.com/v1') {
    this.apiKey = apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
    this.baseURL = baseURL;
  }

  async chat(options: LLMOptions): Promise<LLMResponse> {
    // 预算检查（放在请求前，避免浪费一次调用）
    assertTokenBudget();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);

    try {
      // Convert messages to Anthropic format
      const systemMessage = options.messages.find(m => m.role === 'system')?.content ?? '';
      const userMessages = options.messages.filter(m => m.role !== 'system');

      const response = await fetch(`${this.baseURL}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: options.model ?? 'claude-sonnet-4-20250514',
          system: systemMessage,
          messages: userMessages.map(m => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content,
          })),
          temperature: options.temperature ?? 0.7,
          max_tokens: options.maxTokens ?? 2048,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`Anthropic API error: ${response.status} - ${error}`);
      }

      const data = await response.json();

      // 计入全局 token 预算
      recordTokenUsage((data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0));

      return {
        content: data.content?.[0]?.text ?? '',
        usage: {
          promptTokens: data.usage?.input_tokens ?? 0,
          completionTokens: data.usage?.output_tokens ?? 0,
          totalTokens: (data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0),
        },
        finishReason: data.stop_reason,
      };
    } catch (err) {
      clearTimeout(timeout);
      if ((err as Error).name === 'AbortError') {
        throw new Error('Anthropic API request timed out after 6 seconds');
      }
      throw err;
    }
  }

  async *chatStream(options: LLMOptions): AsyncGenerator<string, void, unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);

    const systemMessage = options.messages.find(m => m.role === 'system')?.content ?? '';
    const userMessages = options.messages.filter(m => m.role !== 'system');

    let response: Response;
    try {
      response = await fetch(`${this.baseURL}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: options.model ?? 'claude-sonnet-4-20250514',
          system: systemMessage,
          messages: userMessages.map(m => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: m.content,
          })),
          temperature: options.temperature ?? 0.7,
          max_tokens: options.maxTokens ?? 2048,
          stream: true,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      if ((err as Error).name === 'AbortError') {
        throw new Error('Anthropic API stream timed out after 60 seconds');
      }
      throw err;
    }

    if (!response.ok || !response.body) {
      clearTimeout(timeout);
      throw new Error(`Anthropic API error: ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const textEncoder = new TextEncoder();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const parsed = JSON.parse(data);
            if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
              yield parsed.delta.text ?? '';
            } else if (parsed.type === 'message_delta' && parsed.delta?.stop_reason) {
              // Anthropic's "stop_reason" arrives in message_delta at the end.
              yield `\u0000__finishReason__:${parsed.delta.stop_reason}`;
            }
          } catch {}
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ─── DeepSeek Provider ────────────────────────────────────────────────────

export class DeepSeekProvider implements LLMProvider {
  private apiKey: string;
  private baseURL: string;

  constructor(apiKey?: string, baseURL: string = 'https://api.deepseek.com') {
    this.apiKey = apiKey ?? process.env.DEEPSEEK_API_KEY ?? '';
    this.baseURL = baseURL;
  }

  async chat(options: LLMOptions): Promise<LLMResponse> {
    // 预算检查（放在请求前，避免浪费一次调用）
    assertTokenBudget();

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);

    try {
      const response = await fetch(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model ?? 'deepseek-chat',
          messages: options.messages,
          temperature: options.temperature ?? 0.7,
          max_tokens: options.maxTokens ?? 2048,
          top_p: options.topP,
          // 关键：DeepSeek 混合推理模式下 reasoning 与 content 共享 max_tokens 预算。
          // 若不关闭推理，reasoning 会吃满预算导致 content 返回空字符串。
          // 默认关闭，除非调用方显式要求 'enabled'。
          ...(options.thinking === 'enabled'
            ? {}
            : { thinking: { type: 'disabled' } }),
        }),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!response.ok) {
        const error = await response.text();
        console.error('[DeepSeekProvider] API error:', response.status, error);
        throw new Error(`DeepSeek API error: ${response.status} - ${error}`);
      }

      const data = await response.json();

      const content = data.choices[0]?.message?.content ?? '';
      const finishReason = data.choices[0]?.finish_reason;

      // 空正文 = 模型输出被推理预算吃光。对可重试的错误直接抛出，
      // 避免上层把空字符串当作有效内容持久化（历史上导致大量空辩论发言）。
      if (!content.trim()) {
        const err = new Error(
          `[DeepSeekProvider] 返回空内容 (finish_reason=${finishReason ?? 'unknown'}, ` +
          `completion_tokens=${data.usage?.completion_tokens ?? 'n/a'})`
        );
        (err as any).retryable = true;
        // 空内容同样消耗了 token（推理被截断），计入预算
        recordTokenUsage(data.usage?.total_tokens ?? 0);
        throw err;
      }

      // 计入全局 token 预算
      recordTokenUsage(data.usage?.total_tokens ?? 0);

      return {
        content,
        usage: data.usage
          ? {
              promptTokens: data.usage.prompt_tokens,
              completionTokens: data.usage.completion_tokens,
              totalTokens: data.usage.total_tokens,
            }
          : undefined,
        finishReason,
      };
    } catch (err) {
      clearTimeout(timeout);
      if ((err as Error).name === 'AbortError') {
        throw new Error('DeepSeek API request timed out after 6 seconds');
      }
      throw err;
    }
  }

  async *chatStream(options: LLMOptions): AsyncGenerator<string, void, unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);

    let response: Response;
    try {
      response = await fetch(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model ?? 'deepseek-chat',
          messages: options.messages,
          temperature: options.temperature ?? 0.7,
          max_tokens: options.maxTokens ?? 2048,
          stream: true,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      if ((err as Error).name === 'AbortError') {
        throw new Error('DeepSeek API stream timed out after 60 seconds');
      }
      throw err;
    }

    if (!response.ok || !response.body) {
      clearTimeout(timeout);
      throw new Error(`DeepSeek API error: ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value);
        const lines = chunk.split('\n');

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const data = line.slice(6);
            if (data === '[DONE]') return;

            try {
              const parsed = JSON.parse(data);
              const choice = parsed.choices?.[0];
              const content = choice?.delta?.content;
              const finishReason = choice?.finish_reason;
              if (content) yield content;
              // Emit finishReason on the LAST chunk so the consumer can
              // detect "length" (truncated) vs "stop" (natural end). The
              // consumer is responsible for not appending this to the user-
              // visible text.
              if (finishReason) {
                yield `\u0000__finishReason__:${finishReason}`;
              }
            } catch {}
          }
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────

export function createLLMProvider(type: 'openai' | 'anthropic' | 'deepseek' = 'deepseek'): LLMProvider {
  return createLLMProviderWithKey(type, undefined);
}

/**
 * Factory that creates an LLM provider with an optional user-provided API key.
 * Falls back to server-side env var when apiKey is not provided.
 */
export function createLLMProviderWithKey(
  type: 'openai' | 'anthropic' | 'deepseek',
  apiKey?: string
): LLMProvider {
  switch (type) {
    case 'deepseek':
      return new DeepSeekProvider(apiKey);
    case 'anthropic':
      return new AnthropicProvider(apiKey);
    case 'openai':
    default:
      return new OpenAIProvider(apiKey);
  }
}

// ─── Singleton export (for backward compatibility) ──────────────────────────

function getLLMType(): 'deepseek' | 'openai' | 'anthropic' {
  const p = process.env.LLM_PROVIDER;
  if (p === 'openai') return 'openai';
  if (p === 'anthropic') return 'anthropic';
  return 'deepseek';
}

export function getLLMProvider(): LLMProvider {
  return createLLMProvider(getLLMType());
}

export function setLLMProvider(_provider: LLMProvider) {
  // No-op: we now use createLLMProviderWithKey per-request
  void _provider;
}
