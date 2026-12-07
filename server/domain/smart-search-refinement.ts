import { sanitizeSearchGuidance, sanitizeSearchSuggestion, type SmartSearchAiRanking } from './smart-search-ai.js';
import { tagKey } from './tags.js';

export interface SmartSearchEmptyGuidance {
  advice: string;
  suggestedQueries: string[];
  suggestedTags: string[];
}

const WORDS = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const FILLER = new Set(['的', '了', '并', '且', '以及', '请', '帮', '我', '把', '将', '一下', '一个', '一份', '可以', '能够', '应用', '工具', '助手']);
const ACTION = /^(整理|汇总|生成|转换|提取|分析|对比|归档|翻译|撰写|编写|绘制|统计|检查|校对|拆解|制作|查找|申领|报销)/u;
const DETAILS = /\b\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?|(?:\d{4}年)?\d{1,2}月(?:\d{1,2}[日号])?|\d{4}年|\b(?:v\d+(?:\.\d+)*|\d+(?:\.\d+)+)\b|[A-Za-z0-9_-]*\.(?:docx?|xlsx?|pptx?|pdf|csv|json|md|txt|zip)\b/giu;

function taskWords(text: string): string[] {
  return [...WORDS.segment(text)]
    .filter(({ segment, isWordLike }) => isWordLike && /\p{L}/u.test(segment) && !FILLER.has(segment))
    .map(({ segment }) => segment);
}

function joinWords(words: string[]): string {
  return words.filter(Boolean).join(' ').replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, '');
}

function queryOptions(query: string, options: string[]): string[] {
  const seen = new Set([tagKey(query)]);
  const suggestions: string[] = [];
  for (const option of options) {
    const text = sanitizeSearchSuggestion(option);
    if (!text || seen.has(tagKey(text))) continue;
    suggestions.push(text);
    seen.add(tagKey(text));
    if (suggestions.length === 3) break;
  }
  return suggestions;
}

function parseClause(clause: string): { action: string; words: string[]; topic: string; phrase: string } {
  const task = clause.replace(/^(?:(?:请|帮我|我想|我需要|能不能|把|将|的)\s*)+/u, '');
  const action = task.match(ACTION)?.[0] ?? '';
  const words = taskWords(task.slice(action.length));
  const topic = joinWords(words.slice(0, 4));
  return { action, words, topic, phrase: joinWords([action, topic]) };
}

export function buildSmartSearchRefinement(
  query: string,
  visibleTags: string[],
  model?: Pick<SmartSearchAiRanking, 'advice' | 'suggestions'>,
): SmartSearchEmptyGuidance {
  const text = sanitizeSearchGuidance(query.normalize('NFKC').replace(/\s+/gu, ' '), 500) ?? '';
  const withoutDetails = text.replace(DETAILS, ' ');
  const clauses = withoutDetails.split(/[，,。；;！!？?]|(?:并且|同时|必须|仅限|最好|补充:)|(?<=\s)并/u)
    .map(clause => clause.trim()).filter(Boolean);
  const firstClause = clauses[0] ?? '';
  const primary = parseClause(firstClause);
  const secondary = clauses[1] ? parseClause(clauses[1]) : undefined;
  const { action, words, topic } = primary;
  const short = text.replace(/[^\p{L}]/gu, '').length < 2;
  const tagTerms = short ? taskWords(text) : [action, ...words].filter(word => word.length >= 2);
  const termKeys = [...new Set(tagTerms.map(tagKey))];
  const suggestedTags = visibleTags
    .filter(tag => tag.length <= 32 && sanitizeSearchGuidance(tag, 32) === tag)
    .map(tag => {
      const key = tagKey(tag);
      return { tag, score: termKeys.filter(term => key.includes(term)).length };
    })
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, 3)
    .map(({ tag }) => tag);

  const suggestedTagKeys = new Set(suggestedTags.map(tagKey));
  const modelQueries = text ? (model?.suggestions ?? []).filter(option => {
    const cleaned = sanitizeSearchSuggestion(option);
    if (!cleaned) return false;
    const key = tagKey(cleaned);
    const optionWords = taskWords(key);
    return suggestedTagKeys.has(key) || termKeys.some(term =>
      /\p{Script=Han}/u.test(term) ? key.includes(term) : optionWords.includes(term));
  }) : [];
  const fallbackQueries = [
    primary.phrase,
    topic,
    secondary?.phrase ?? '',
    ...suggestedTags.map(tag => action && !tagKey(tag).includes(tagKey(action)) ? joinWords([action, tag]) : tag),
  ];
  let advice = '目录中的应用可能用不同的词描述这项能力。试试只保留一个动作和一个对象，或用常见同义词重试。';
  if (!text) advice = '试试直接写出要完成的工作，补上一个具体动作和要处理的对象。';
  else if (withoutDetails !== text) advice = '试试先去掉具体日期、文件名或版本号，保留要做的动作和要处理的对象。';
  else if (short || (!action && !topic)) advice = '这个描述还缺少具体关键词。补上要做的动作和处理对象，例如“生成统计图”。';
  else if (text.length > 30 || firstClause !== withoutDetails.trim()) advice = '试试先去掉限定条件，把最重要的一个动作和对象作为关键词，找到候选后再确认细节。';

  return {
    advice,
    suggestedQueries: queryOptions(query, [...modelQueries, ...fallbackQueries]),
    suggestedTags,
  };
}
