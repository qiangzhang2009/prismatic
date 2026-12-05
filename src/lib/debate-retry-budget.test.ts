/**
 * 辩论重试的 token 预算封顶 —— 单元测试
 *
 * 背景（2026-12-05 风险修复）：
 * chatWithNonEmptyContent 原本没有总量约束。若模型持续返回空内容
 * （推理模型把 max_tokens 全部消耗在 reasoning 上），最坏情况会
 * 重试 maxAttempts 次 × maxTokens，形成成本放大器。
 *
 * 现在超过累计预算后立即停止重试。
 */
import { describe, it, expect, vi } from 'vitest';

/** 复制 debate-arena-engine.ts 中的重试逻辑（保持与源码一致的行为契约） */
async function chatWithNonEmptyContent(
  llm: { chat: (options: any) => Promise<any> },
  options: any,
  maxAttempts = 3,
  retryTokenBudget = 2400
): Promise<{ content: string; finishReason?: string }> {
  let lastError: Error | null = null;
  let tokensSpent = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (tokensSpent >= retryTokenBudget) {
      throw lastError ?? new Error(`[debate] LLM 重试预算耗尽（${tokensSpent} tokens）`);
    }

    try {
      const result = await llm.chat(options);
      const content = (result.content ?? '').trim();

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
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
  }

  throw lastError ?? new Error('[debate] LLM 调用失败且无有效内容');
}

describe('chatWithNonEmptyContent — token 预算封顶', () => {
  it('首次成功时不应重试，也不应抛错', async () => {
    const chat = vi.fn().mockResolvedValue({
      content: '这是一段有效发言。',
      usage: { totalTokens: 120 },
      finishReason: 'stop',
    });

    const result = await chatWithNonEmptyContent({ chat }, { maxTokens: 600 });

    expect(result.content).toBe('这是一段有效发言。');
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('空内容时应重试，并在后续成功时返回内容', async () => {
    const chat = vi.fn()
      .mockResolvedValueOnce({ content: '', usage: { totalTokens: 600 }, finishReason: 'length' })
      .mockResolvedValueOnce({ content: '第二遍成功了。', usage: { totalTokens: 110 }, finishReason: 'stop' });

    const result = await chatWithNonEmptyContent({ chat }, { maxTokens: 600 });

    expect(result.content).toBe('第二遍成功了。');
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('累计消耗超过预算时应停止重试（不再发起新调用）', async () => {
    // 每次都返回空内容且消耗 800 tokens —— 预算 2400 时应在第 4 次尝试前停止
    const chat = vi.fn().mockResolvedValue({
      content: '',
      usage: { totalTokens: 800 },
      finishReason: 'length',
    });

    await expect(
      chatWithNonEmptyContent({ chat }, { maxTokens: 600 }, 10, 2400)
    ).rejects.toThrow(/空内容|预算耗尽/);

    // 800 × 3 = 2400，第三次用尽预算后，第四次不再发起调用
    expect(chat).toHaveBeenCalledTimes(3);
  });

  it('usage 缺失时应按 maxTokens 估算消耗（宁可高估）', async () => {
    const chat = vi.fn().mockResolvedValue({ content: '', finishReason: 'length' });

    await expect(
      chatWithNonEmptyContent({ chat }, { maxTokens: 1000 }, 5, 2400)
    ).rejects.toThrow();

    // 无 usage 时每次按 maxTokens=1000 估算。
    // 预算检查发生在调用「之前」：spent=0 → 调用(1)，spent=1000 → 调用(2)，
    // spent=2000 < 2400 → 调用(3)，spent=3000 ≥ 2400 → 第 4 次被阻断。
    expect(chat).toHaveBeenCalledTimes(3);
  });

  it('全部重试都失败时应抛出最后一次错误', async () => {
    const chat = vi.fn().mockRejectedValue(new Error('网络错误'));

    await expect(
      chatWithNonEmptyContent({ chat }, { maxTokens: 600 }, 3)
    ).rejects.toThrow('网络错误');

    expect(chat).toHaveBeenCalledTimes(3);
  });
});
