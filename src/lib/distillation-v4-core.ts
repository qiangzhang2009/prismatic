/**
 * Prismatic — Distillation v4 Core
 * 抽出 v4 uni-route 的纯逻辑，供 v4 和 v5 共用
 *
 * 这是 v4 distillation pipeline 的核心 extract 函数，专注于：
 * - corpus sampling
 * - knowledge + expression extraction
 * - score calculation
 *
 * 不包含：
 * - 多轮 iteration loop（v5 才有 on-policy critique loop）
 * - versioning（入口 distillPersona 负责）
 *
 * v5 在这之上加：
 * 1. signal-collector 注入 focus hint
 * 2. on-policy critique（用抽出的 persona 回答典型问题，让教师评判"像不像"）
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  type DistillationConfig,
  type SupportedLanguage,
  type KnowledgeLayer,
  type ExpressionLayer,
} from './distillation-v4-types';
import { readCorpusFiles } from './corpus-reader';
import {
  analyzeCorpus,
  buildCorpusSample,
  getFileByLanguage,
  type CorpusFile,
} from './distillation-l1-intelligence';
import { decideRoute } from './distillation-l2-routing';
import { extractKnowledge } from './distillation-l3-knowledge';
import { extractExpression } from './distillation-l4-expression';
import { calculateDistillationScore } from './distillation-metrics';
import { collectCorpusSignals, type CorpusSignals } from './signal-collector';
import { getLLMProvider, type LLMProvider } from './llm';
import type { Persona, DistillationScore } from './types';

// ─── Core Extract ────────────────────────────────────────────────────────

export interface CoreExtractOptions {
  personaId: string;
  corpusDir: string;
  config: DistillationConfig;
  /** 是否收集 corpus signals 注入 focus prompt（v5 用） */
  enableSignalFocus?: boolean;
  /** onProgress 回调 */
  onProgress?: (stage: string, progress: number) => void;
  /** 注入的 LLM provider（可选） */
  llm?: LLMProvider;
}

export interface CoreExtractResult {
  knowledge: KnowledgeLayer;
  expression: ExpressionLayer;
  routeDecision: ReturnType<typeof decideRoute>;
  report: import('./distillation-v4-types').CorpusHealthReport;
  score: DistillationScore;
  signals: CorpusSignals | null;
}

export async function coreExtract(
  options: CoreExtractOptions
): Promise<CoreExtractResult> {
  const { personaId, corpusDir, config, enableSignalFocus = false, onProgress, llm: injectedLlm } = options;
  const llm: LLMProvider = injectedLlm ?? getLLMProvider();

  onProgress?.('intelligence', 0);
  const report = await analyzeCorpus(personaId, corpusDir);
  onProgress?.('intelligence', 100);

  const routeDecision = decideRoute(personaId, report, config.outputLanguage);

  // Read corpus files (recursive into subdirectories like texts/2023/...)
  const corpusFiles = readCorpusFiles(corpusDir);

  const primaryFiles = getFileByLanguage(corpusFiles, routeDecision.primaryLanguage);
  const primarySample = buildCorpusSample(primaryFiles, 80000);

  // v5: collect signals for focus prompt
  let signals: CorpusSignals | null = null;
  if (enableSignalFocus) {
    onProgress?.('signal_collect', 0);
    signals = collectCorpusSignals(primarySample, { topN: 30 });
    onProgress?.('signal_collect', 100);
    console.log(
      `[v4-core] signals: ${signals.totalTokens} tokens, ${signals.uniqueTokens} unique, ${signals.topPhrases.length} top phrases`
    );
  }

  onProgress?.('knowledge', 0);
  const knowledge = await extractKnowledge({
    corpusSample: primarySample,
    personaId,
    primaryLanguage: routeDecision.primaryLanguage,
    outputLanguage: config.outputLanguage,
    llm,
    signals: signals ?? undefined,
  });
  onProgress?.('knowledge', 100);

  onProgress?.('expression', 0);
  const expression = await extractExpression({
    corpusSample: primarySample,
    personaId,
    targetLanguage: config.outputLanguage,
    sourceLanguage: routeDecision.primaryLanguage,
    llm,
    signals: signals ?? undefined,
  });
  onProgress?.('expression', 100);

  onProgress?.('scoring', 0);
  const score = calculateCoreScore(knowledge, expression, personaId);
  onProgress?.('scoring', 100);

  return { knowledge, expression, routeDecision, report, score, signals };
}

// ─── Score helper ────────────────────────────────────────────────────────

function calculateCoreScore(
  knowledge: KnowledgeLayer,
  expression: ExpressionLayer,
  personaId: string
): DistillationScore {
  const mockPersona: Partial<Persona> = {
    id: personaId,
    slug: personaId,
    name: personaId,
    nameZh: personaId,
    nameEn: personaId,
    domain: [],
    tagline: knowledge.values[0]?.name ?? '',
    taglineZh: knowledge.values[0]?.nameZh ?? '',
    brief: knowledge.identityPrompt.slice(0, 200),
    briefZh: knowledge.identityPromptZh.slice(0, 200),
    mentalModels: knowledge.mentalModels.map((m, i) => ({
      id: m.id || `mm-${i}`,
      name: m.name,
      nameZh: m.nameZh,
      oneLiner: m.oneLiner,
      evidence: m.evidence.map(e => ({ quote: e.quote, source: e.source, year: e.year })),
      crossDomain: m.crossDomain,
      application: m.application,
      limitation: m.limitation,
    })),
    decisionHeuristics: knowledge.decisionHeuristics.map((h, i) => ({
      id: h.id || `dh-${i}`,
      name: h.name,
      nameZh: h.nameZh,
      description: h.description,
      application: h.application,
      example: h.example,
    })),
    expressionDNA: {
      sentenceStyle: expression.sentenceStyle,
      vocabulary: expression.vocabulary,
      forbiddenWords: expression.forbiddenWords,
      rhythm: expression.rhythm,
      humorStyle: '',
      certaintyLevel: expression.certaintyLevel,
      rhetoricalHabit: expression.rhetoricalHabit,
      quotePatterns: expression.quotePatterns,
      chineseAdaptation: expression.chineseAdaptation,
    },
    values: knowledge.values.map(v => ({
      name: v.name,
      nameZh: v.nameZh,
      priority: v.priority,
      description: v.description,
    })),
    tensions: knowledge.tensions.map(t => ({
      dimension: t.dimension,
      tensionZh: t.tensionZh,
      description: t.description,
      descriptionZh: t.descriptionZh,
    })),
    antiPatterns: knowledge.antiPatterns,
    honestBoundaries: knowledge.honestBoundaries.map(hb => ({
      text: hb.text,
      textZh: hb.textZh,
    })),
    strengths: knowledge.strengths,
    blindspots: knowledge.blindspots,
    sources: knowledge.sources,
    researchDate: new Date().toISOString().split('T')[0],
    version: 'v5',
    researchDimensions: [],
    systemPromptTemplate: '',
    identityPrompt: knowledge.identityPrompt,
  } as unknown as Persona;

  return calculateDistillationScore(mockPersona as unknown as Persona);
}
