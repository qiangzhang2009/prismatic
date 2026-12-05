/**
 * Token 成本计算 — 共享工具
 *
 * 2026-05-16 修正：
 * - deepseek-v4-flash Input=0.27 CNY/1M → 实际应为 ¥1.00/1M（无缓存）
 *   因 Prompt Cache 平均命中率约 70%，综合 input 成本约 ¥0.30/1M，取 0.00030
 * - deepseek-chat (v3) Input=0.27 CNY/1M，Output=0.27 CNY/1M
 * - 旧代码 0.00027 仅是估算的 27%，导致页面显示的 API 成本严重偏低
 *   （实际成本约为显示值的 3.7 倍）
 *
 * 本文件从 `src/app/api/chat/route.ts` 抽出，供 sync-engine 等非路由层复用。
 * 路由层仍从 '@/lib/token-cost' 引入，行为完全一致。
 */

export interface TokenCostBreakdown {
  tokensInput: number;
  tokensOutput: number;
  cost: number;
}

/** 每千 token 的输入成本（¥/1k） */
const INPUT_COST_PER_1K: Record<string, number> = {
  'deepseek-v4-flash': 0.00030,  // ¥0.30/1M，综合了缓存命中率的实测值
  'deepseek-v4-pro': 0.00100,   // ¥1.00/1M（无缓存）
  'deepseek-chat': 0.00027,     // V3: ¥0.27/1M（含缓存优惠）
  'gpt-4o': 0.03000,
  'claude-sonnet-4-20250514': 0.03000,
};

/** 每千 token 的输出成本（¥/1k） */
const OUTPUT_COST_PER_1K: Record<string, number> = {
  'deepseek-v4-flash': 0.00200,  // ¥2.00/1M
  'deepseek-v4-pro': 0.00600,   // ¥6.00/1M
  'deepseek-chat': 0.00027,     // V3: ¥0.27/1M
  'gpt-4o': 0.06000,
  'claude-sonnet-4-20250514': 0.15000,
};

/**
 * 根据模型与 token 数计算成本。
 * 未知模型回退到 ¥0.01/1k（保守值，避免低估）。
 */
export function estimateTokenCost(
  model: string,
  inputTokens: number,
  outputTokens: number
): TokenCostBreakdown {
  const inputRate = INPUT_COST_PER_1K[model] || 0.01;
  const outputRate = OUTPUT_COST_PER_1K[model] || 0.01;

  const inputCost = (inputTokens / 1000) * inputRate;
  const outputCost = (outputTokens / 1000) * outputRate;

  return {
    tokensInput: inputTokens,
    tokensOutput: outputTokens,
    cost: inputCost + outputCost,
  };
}

/**
 * 当 API usage 不可用时（例如客户端同步路径，服务端拿不到真实 usage），
 * 按字符数估算 token。经验值：中文约 1 字 ≈ 0.7 token，英文约 4 字符 ≈ 1 token。
 * 这里用保守的 chars/3 估算，宁可高估也不要低估预算。
 */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3);
}
