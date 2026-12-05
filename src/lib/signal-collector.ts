/**
 * Prismatic — Signal Collector
 * Phase v5.0 — Reverse-KL focus prompt 的数据支撑层
 *
 * 目的：在调用 LLM 抽取前，先统计语料中"高频论点 / 高频特征词"
 * 把 Top-K 高频信号注入到 system prompt 的 user message 段，让 LLM 知道
 * "在抽取时优先考虑语料中真正高频出现的内容"——避免 LLM 凭先验编造。
 *
 * 设计：纯函数，无副作用，无外部依赖。
 */

import { CJK_RANGES } from './distillation-l1-intelligence';

// ─── Types ────────────────────────────────────────────────────────────────

export interface CorpusSignals {
  /** Top N 高频词（按出现频次排序），适用于 zh / en / de / 等 */
  topTerms: Array<{ term: string; count: number; ratio: number }>;
  /** Top N 高频 bigrams / 2-gram 组合（中文 2 字词） */
  topBigrams: Array<{ term: string; count: number; ratio: number }>;
  /** Top N 反复出现的短语模板（"X 是 Y" / "X must Y" 等） */
  topPhrases: Array<{ phrase: string; count: number }>;
  /** 语料总词数（用于 ratio 计算） */
  totalTokens: number;
  /** 唯一词数（用于 diversity 报告） */
  uniqueTokens: number;
  /** 语料主题关键词（高频但非停用词） */
  themeKeywords: string[];
  /** 语料 chunk 数（按段落分） */
  chunkCount: number;
}

// ─── Stop words (各语言最小集合) ──────────────────────────────────────────

const ZH_STOPWORDS = new Set([
  '的', '了', '是', '在', '我', '有', '和', '就', '不', '人', '都', '一', '一个',
  '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没', '有', '看', '好',
  '自己', '这', '那', '他', '她', '它', '们', '这个', '那个', '什么', '怎么',
  '为什么', '如果', '因为', '所以', '但是', '虽然', '而且', '或者', '还是',
  '可以', '能够', '应该', '必须', '需要', '可能', '已经', '正在', '将',
  '非常', '特别', '比较', '更加', '最', '太', '更', '还', '又', '再', '才',
  '与', '而', '为', '之', '于', '以', '其', '所', '则', '即', '非', '此',
  '那', '哪', '些', '么', '们', '吧', '呢', '啊', '哦', '嗯', '哈',
]);

const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should',
  'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from', 'as',
  'this', 'that', 'these', 'those', 'i', 'me', 'my', 'we', 'our',
  'you', 'your', 'he', 'him', 'his', 'she', 'her', 'it', 'its', 'they', 'them',
  'what', 'which', 'who', 'whom', 'when', 'where', 'why', 'how',
  'and', 'but', 'or', 'if', 'then', 'so', 'not', 'no', 'all', 'any',
  'about', 'into', 'over', 'after', 'before', 'between', 'under', 'again',
  'than', 'too', 'very', 'just', 'can', 'may', 'might', 'must', 'shall',
  'said', 'say', 'says', 'one', 'two', 'three', 'like', 'also', 'get',
]);

const DE_STOPWORDS = new Set([
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einer', 'eines', 'einem',
  'und', 'oder', 'aber', 'wenn', 'weil', 'dass', 'ist', 'sind', 'war', 'hat', 'haben',
  'wird', 'werden', 'wurde', 'wurden', 'kann', 'können', 'muss', 'müssen', 'soll', 'sollen',
  'nicht', 'kein', 'keine', 'auch', 'noch', 'nur', 'sehr', 'mehr', 'viel', 'viele',
  'ich', 'du', 'er', 'sie', 'es', 'wir', 'ihr', 'sie', 'mich', 'dich', 'sich', 'uns',
  'auf', 'aus', 'bei', 'mit', 'nach', 'von', 'vor', 'zu', 'durch', 'für', 'gegen', 'ohne',
  'was', 'wer', 'wie', 'wo', 'wann', 'warum', 'wieso', 'weshalb',
]);

// ─── Tokenizers ───────────────────────────────────────────────────────────

function tokenizeZH(text: string): string[] {
  // Chinese: 2-4 character sliding window
  const out: string[] = [];
  for (let i = 0; i < text.length - 1; i++) {
    if (CJK_RANGES.test(text[i]) && CJK_RANGES.test(text[i + 1])) {
      const two = text.slice(i, i + 2);
      if (!ZH_STOPWORDS.has(two[0]) && !ZH_STOPWORDS.has(two[1]) && two[0] !== two[1]) {
        out.push(two);
      }
    }
  }
  return out;
}

function tokenizeENorDE(text: string, stop: Set<string>): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'-]/gu, ' ')
    .split(/\s+/)
    .filter(t => t.length > 2 && !stop.has(t));
}

function tokenizePhrase(text: string, lang: 'zh' | 'en' | 'de'): string[] {
  // 提取 3-gram 短语（中文3字、英文3词）
  if (lang === 'zh') {
    const out: string[] = [];
    for (let i = 0; i < text.length - 2; i++) {
      if (CJK_RANGES.test(text[i]) && CJK_RANGES.test(text[i + 1]) && CJK_RANGES.test(text[i + 2])) {
        out.push(text.slice(i, i + 3));
      }
    }
    return out;
  }
  return text
    .toLowerCase()
    .split(/[.!?。！？\n]+/)
    .flatMap(sent => {
      const words = sent.split(/\s+/).filter(t => t.length > 2 && !EN_STOPWORDS.has(t));
      const phrases: string[] = [];
      for (let i = 0; i < words.length - 2; i++) {
        phrases.push(words.slice(i, i + 3).join(' '));
      }
      return phrases;
    });
}

// ─── Frequency analysis ───────────────────────────────────────────────────

function topN<T>(items: T[], n: number, key: (t: T) => number): T[] {
  return [...items].sort((a, b) => key(b) - key(a)).slice(0, n);
}

function countFreq(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) {
    m.set(t, (m.get(t) ?? 0) + 1);
  }
  return m;
}

// ─── Main entry ───────────────────────────────────────────────────────────

export function detectCorpusLang(text: string): 'zh' | 'en' | 'de' {
  if (text.length === 0) return 'en';
  const cjk = (text.match(CJK_RANGES) ?? []).length;
  const cjkRatio = cjk / text.length;
  if (cjkRatio > 0.05) return 'zh';
  const deChars = (text.match(/[äöüßÄÖÜ]/g) ?? []).length;
  if (deChars / text.length > 0.002) return 'de';
  return 'en';
}

/**
 * 提取语料的信号分布。
 * @param text 完整或采样的语料文本
 * @param opts.topN 各类信号保留前 N 个（默认 30）
 */
export function collectCorpusSignals(
  text: string,
  opts: { topN?: number } = {}
): CorpusSignals {
  const topNCount = opts.topN ?? 30;
  const lang = detectCorpusLang(text);
  const stop = lang === 'de' ? DE_STOPWORDS : lang === 'zh' ? ZH_STOPWORDS : EN_STOPWORDS;

  // Tokenize
  const tokens = lang === 'zh'
    ? tokenizeZH(text)
    : tokenizeENorDE(text, stop);

  const phrases = tokenizePhrase(text, lang);

  // Frequencies
  const termFreq = countFreq(tokens);
  const bigramFreq = countFreq(phrases);

  // Top terms
  const totalTokens = tokens.length;
  const termEntries = [...termFreq.entries()]
    .filter(([_, c]) => c >= 2)  // 至少出现 2 次
    .map(([term, count]) => ({
      term,
      count,
      ratio: totalTokens > 0 ? count / totalTokens : 0,
    }));
  const topTerms = topN(termEntries, topNCount, t => t.count);

  // Top bigrams (3-grams for non-zh)
  const bigramEntries = [...bigramFreq.entries()]
    .filter(([_, c]) => c >= 2)
    .map(([term, count]) => ({ term, count, ratio: totalTokens > 0 ? count / totalTokens : 0 }));
  const topBigrams = topN(bigramEntries, Math.min(topNCount, 20), t => t.count);

  // Phrases (kept as 3-gram forms)
  const phraseCounts = countFreq(phrases);
  const phraseEntries = [...phraseCounts.entries()]
    .filter(([_, c]) => c >= 2)
    .map(([phrase, count]) => ({ phrase, count }));
  const topPhrases = topN(phraseEntries, 15, t => t.count);

  // Theme keywords: 高频 + 不是停用词 + 长度 >= 2
  const themeKeywords = topTerms
    .filter(t => t.term.length >= 2)
    .slice(0, 12)
    .map(t => t.term);

  // Chunks (按段落分)
  const chunks = text.split(/\n\s*\n+/).filter(c => c.trim().length > 50);
  const chunkCount = chunks.length;

  return {
    topTerms,
    topBigrams,
    topPhrases,
    totalTokens,
    uniqueTokens: termFreq.size,
    themeKeywords,
    chunkCount,
  };
}

// ─── Prompt Injector ──────────────────────────────────────────────────────

/**
 * 把信号统计结果格式化为可注入到 LLM prompt 的"focus 指令"。
 * 注入到 user message 末尾，让 LLM 知道优先关注哪些高频论点。
 */
export function buildFocusInstruction(
  signals: CorpusSignals,
  lang: 'zh' | 'en' | 'de' = 'zh'
): string {
  if (signals.totalTokens === 0) return '';

  const labelMap = {
    zh: {
      terms: '高频术语',
      phrases: '高频短语',
      instruction:
        '在以上高频信号中出现的概念更可能是该人物真实关心的主题；请优先抽取这些主题相关的论点和措辞。',
    },
    en: {
      terms: 'High-frequency terms',
      phrases: 'High-frequency phrases',
      instruction:
        'Concepts that appear in the high-frequency signals above are more likely core to this persona. Prioritize them when extracting.',
    },
    de: {
      terms: 'Häufige Begriffe',
      phrases: 'Häufige Phrasen',
      instruction:
        'Konzepte, die in den obigen Hochfrequenz-Signalen erscheinen, sind wahrscheinlich zentral für diese Persona. Bevorzugen Sie diese.',
    },
  } as const;

  const labels = labelMap[lang];
  const topTermsStr = signals.topTerms
    .slice(0, 15)
    .map(t => `${t.term}(${t.count})`)
    .join(', ');
  const topPhrasesStr = signals.topPhrases
    .slice(0, 8)
    .map(p => `${p.phrase}(${p.count})`)
    .join(', ');

  return `\n\n【Focus Hint / 聚焦提示】\n${labels.instruction}\n${labels.terms}: ${topTermsStr}\n${labels.phrases}: ${topPhrasesStr}\n`;
}
