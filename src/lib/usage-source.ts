/**
 * Token 用量来源标记 —— 共享常量与类型
 *
 * 背景（2026-12-05）：管理后台的 Token 成本看板需要区分 token 数值的来源。
 * 混在一起看会导致误判 —— 估算值按 chars/3 计算，系统性偏高，
 * 管理员无法知道某个数字是真实账单还是推算。
 *
 * 注意与 `messages.source` 的语义区别（两者正交）：
 *   - `source`      追踪数据来源渠道：web | api | cron
 *   - `usageSource` 追踪 token 数值的测量方式：api | estimated | none
 */

/** 来自 LLM API 返回的真实 usage */
export const USAGE_SOURCE_API = 'api';

/** 服务端按字符数估算（客户端同步路径拿不到真实 usage） */
export const USAGE_SOURCE_ESTIMATED = 'estimated';

/** 无任何用量数据 */
export const USAGE_SOURCE_NONE = 'none';

export type UsageSource =
  | typeof USAGE_SOURCE_API
  | typeof USAGE_SOURCE_ESTIMATED
  | typeof USAGE_SOURCE_NONE;

/** 中文标签 —— 用于后台展示 */
export const USAGE_SOURCE_LABELS: Record<UsageSource, string> = {
  [USAGE_SOURCE_API]: '真实用量',
  [USAGE_SOURCE_ESTIMATED]: '估算值',
  [USAGE_SOURCE_NONE]: '无用量数据',
};

/**
 * 判断一个值是否为合法的 usageSource。
 * 数据库列没有 CHECK 约束（便于未来扩展），因此读路径需要容错。
 */
export function isUsageSource(value: unknown): value is UsageSource {
  return (
    value === USAGE_SOURCE_API ||
    value === USAGE_SOURCE_ESTIMATED ||
    value === USAGE_SOURCE_NONE
  );
}

/**
 * 归一化读到的 usageSource，非法值一律视为 'none'。
 * 避免历史数据或未来扩展的值污染统计口径。
 */
export function normalizeUsageSource(value: unknown): UsageSource {
  return isUsageSource(value) ? value : USAGE_SOURCE_NONE;
}
