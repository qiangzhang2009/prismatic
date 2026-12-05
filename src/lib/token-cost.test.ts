/**
 * Token 成本计算与 token 预算追踪器的单元测试
 *
 * 覆盖 2026-12-05 风险修复引入的逻辑：
 *   - estimateTokenCost：定价表正确性
 *   - estimateTokensFromText：字符数估算
 *   - 全局 token 预算追踪器：累加与非法值处理
 */
import { describe, it, expect, beforeEach } from 'vitest';

describe('token-cost', () => {
  it('deepseek-v4-flash 的输入成本应低于输出成本', async () => {
    const { estimateTokenCost } = await import('./token-cost');
    const res = estimateTokenCost('deepseek-v4-flash', 1_000_000, 1_000_000);
    expect(res.tokensInput).toBe(1_000_000);
    expect(res.tokensOutput).toBe(1_000_000);
    // 定价表单位是「每千 token」：Input ¥0.30/1M → 0.0003/1k，Output ¥2.00/1M → 0.002/1k
    // 1M token = 1000 个 1k 单位 → 1000 × 0.0003 + 1000 × 0.002 = ¥2.30
    expect(res.cost).toBeCloseTo(2.3, 6);
  });

  it('deepseek-v4-pro 的输出成本应为 flash 的 3 倍', async () => {
    const { estimateTokenCost } = await import('./token-cost');
    const pro = estimateTokenCost('deepseek-v4-pro', 0, 1_000_000);
    const flash = estimateTokenCost('deepseek-v4-flash', 0, 1_000_000);
    expect(pro.cost).toBeCloseTo(flash.cost * 3, 6);
  });

  it('未知模型应回退到保守单价（不低估成本）', async () => {
    const { estimateTokenCost } = await import('./token-cost');
    const res = estimateTokenCost('some-unknown-model', 1000, 1000);
    // 回退单价 ¥0.01/1k → 1000 token = 1 个 1k 单位 → ¥0.01 each
    expect(res.cost).toBeCloseTo(0.02, 6);
  });

  it('零 token 时成本为 0', async () => {
    const { estimateTokenCost } = await import('./token-cost');
    expect(estimateTokenCost('deepseek-v4-flash', 0, 0).cost).toBe(0);
  });

  it('estimateTokensFromText 应按字符数估算且非负', async () => {
    const { estimateTokensFromText } = await import('./token-cost');
    expect(estimateTokensFromText('')).toBe(0);
    expect(estimateTokensFromText('abc')).toBe(1);
    expect(estimateTokensFromText('a'.repeat(300))).toBe(100);
  });
});

describe('llm 全局 token 预算追踪器', () => {
  beforeEach(async () => {
    const { resetTokenBudget } = await import('./llm');
    resetTokenBudget();
  });

  it('未设置 LLM_TOKEN_BUDGET 时不限制调用', async () => {
    const { assertTokenBudget, recordTokenUsage, getTokenBudgetStatus } = await import('./llm');
    recordTokenUsage(999_999_999);
    expect(() => assertTokenBudget()).not.toThrow();
    const status = getTokenBudgetStatus();
    expect(status.budget).toBe(0);
    expect(status.exceeded).toBe(false);
  });

  it('recordTokenUsage 应累加消耗量', async () => {
    const { recordTokenUsage, getTokenBudgetStatus } = await import('./llm');
    recordTokenUsage(100);
    recordTokenUsage(250);
    expect(getTokenBudgetStatus().spent).toBe(350);
  });

  it('忽略非法或非正的 token 数', async () => {
    const { recordTokenUsage, getTokenBudgetStatus } = await import('./llm');
    recordTokenUsage(0);
    recordTokenUsage(-50);
    recordTokenUsage(NaN);
    recordTokenUsage(Infinity);
    expect(getTokenBudgetStatus().spent).toBe(0);
  });
});
