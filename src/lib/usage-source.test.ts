/**
 * Token 用量来源标记 —— 单元测试
 *
 * 覆盖 2026-12-05 引入的 usageSource 判定逻辑：
 *   - 常量与标签
 *   - isUsageSource / normalizeUsageSource 的容错行为
 */
import { describe, it, expect } from 'vitest';
import {
  USAGE_SOURCE_API,
  USAGE_SOURCE_ESTIMATED,
  USAGE_SOURCE_NONE,
  USAGE_SOURCE_LABELS,
  isUsageSource,
  normalizeUsageSource,
  type UsageSource,
} from './usage-source';

describe('usage-source', () => {
  it('三个来源常量取值正确且互不相同', () => {
    expect(USAGE_SOURCE_API).toBe('api');
    expect(USAGE_SOURCE_ESTIMATED).toBe('estimated');
    expect(USAGE_SOURCE_NONE).toBe('none');

    const all = new Set([USAGE_SOURCE_API, USAGE_SOURCE_ESTIMATED, USAGE_SOURCE_NONE]);
    expect(all.size).toBe(3);
  });

  it('每个来源都有中文标签', () => {
    expect(USAGE_SOURCE_LABELS[USAGE_SOURCE_API]).toBe('真实用量');
    expect(USAGE_SOURCE_LABELS[USAGE_SOURCE_ESTIMATED]).toBe('估算值');
    expect(USAGE_SOURCE_LABELS[USAGE_SOURCE_NONE]).toBe('无用量数据');
  });

  it('isUsageSource 只接受三个合法取值', () => {
    expect(isUsageSource('api')).toBe(true);
    expect(isUsageSource('estimated')).toBe(true);
    expect(isUsageSource('none')).toBe(true);

    expect(isUsageSource('provider-reported')).toBe(false);
    expect(isUsageSource('')).toBe(false);
    expect(isUsageSource(null)).toBe(false);
    expect(isUsageSource(undefined)).toBe(false);
    expect(isUsageSource(123)).toBe(false);
    expect(isUsageSource({})).toBe(false);
  });

  it('normalizeUsageSource 将非法值归一化为 none', () => {
    expect(normalizeUsageSource('api')).toBe('api');
    expect(normalizeUsageSource('estimated')).toBe('estimated');
    expect(normalizeUsageSource('none')).toBe('none');

    // 非法/缺失值 → none（避免污染统计口径）
    expect(normalizeUsageSource('weird')).toBe('none');
    expect(normalizeUsageSource(null)).toBe('none');
    expect(normalizeUsageSource(undefined)).toBe('none');
    expect(normalizeUsageSource(42)).toBe('none');
  });

  it('normalizeUsageSource 的返回类型是 UsageSource', () => {
    const result: UsageSource = normalizeUsageSource('api');
    expect(result).toBe('api');
  });
});
