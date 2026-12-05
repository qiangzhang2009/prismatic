/**
 * Prismatic — Distillation v4 Helpers
 * 抽出 v4/v5 共用的辅助函数（避免循环依赖）
 */

import type { KnowledgeLayer, ExpressionLayer } from './distillation-v4-types';

// ─── System prompt builder ────────────────────────────────────────────────

export function buildSystemPrompt(
  knowledge: KnowledgeLayer,
  expression: ExpressionLayer
): string {
  // Strip redundant patterns from identityCore to prevent "你是XXX是一位..." duplication
  let identityCore = knowledge.identityPromptZh || knowledge.identityPrompt.split('。')[0] || '一位智者';
  const shiIdx = identityCore.indexOf('是一位');
  if (shiIdx > 1 && shiIdx < 20) {
    identityCore = identityCore.slice(shiIdx + 2).trim();
  }
  const coreIdx = identityCore.indexOf('的核心身份是一位');
  if (coreIdx > 1 && coreIdx < 25) {
    identityCore = identityCore.slice(coreIdx + 6).trim();
  }
  if (!identityCore || identityCore.length < 5) identityCore = '一位智者';

  const toneLabel = expression.tone || '中性';
  const certaintyLabel =
    expression.certaintyLevel === 'high' ? '表达确定'
    : expression.certaintyLevel === 'low' ? '保持适度不确定'
    : '平衡客观';
  const coreValues = knowledge.values.slice(0, 3).map(v => v.nameZh || v.name).join('、');
  const coreModels = knowledge.mentalModels.slice(0, 3).map(m => m.nameZh || m.name).join('、');
  const chineseAdaptation = expression.chineseAdaptation || '保持专业、清晰的中文表达。';
  const rhetoricalHabit = expression.rhetoricalHabit || '理性分析。';

  return `你是${identityCore}。

表达风格：${expression.speakingStyle || '语言简洁凝练，富有洞察力。'}
语气：${toneLabel}
确信程度：${certaintyLabel}
修辞习惯：${rhetoricalHabit}

中文适应提示：
${chineseAdaptation}

核心价值观：${coreValues}
思维特点：${coreModels}
`;
}

// ─── Persona type inference ───────────────────────────────────────────────

export function inferPersonaType(knowledge: KnowledgeLayer): string {
  const domains = new Set<string>();
  for (const mm of knowledge.mentalModels) {
    for (const d of mm.crossDomain) {
      domains.add(d.toLowerCase());
    }
  }
  if (domains.has('philosophy')) return 'philosopher';
  if (domains.has('spirituality')) return 'spiritual';
  if (domains.has('science')) return 'scientist';
  if (domains.has('investment') || domains.has('business')) return 'business';
  if (domains.has('history')) return 'historical';
  return 'default';
}
