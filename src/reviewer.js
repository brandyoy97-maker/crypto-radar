/**
 * reviewer.js — 自我复盘引擎 (v3.6)
 *
 * 定期分析推送历史 vs 事后表现，提取结构化教训，注入后续 LLM 分析。
 * 核心思路：让 LLM 当复盘分析师，不是让代码做统计。
 *
 * 调度:
 *   - 每周日 GMT+8 07:00 自动复盘
 *   - `node src/index.js --review` 手动触发
 *
 * 产出: data/lessons.json → 被 event-reasoner.js 注入 prompt
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from './logger.js';
import { adjustWeights } from './directional-scorer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const log = createLogger('reviewer');

const DATA_DIR = resolve(__dirname, '..', 'data');
const PUSH_HISTORY_FILE = resolve(DATA_DIR, 'push-history.json');
const LESSONS_FILE = resolve(DATA_DIR, 'lessons.json');
const SCAN_FILE = resolve(DATA_DIR, 'latest-tier1.json');

// ── 推送历史读取 ────────────────────────────────────────────────────

function loadPushHistory() {
  if (!existsSync(PUSH_HISTORY_FILE)) return [];
  try {
    return JSON.parse(readFileSync(PUSH_HISTORY_FILE, 'utf-8'));
  } catch { return []; }
}

function loadLessons() {
  if (!existsSync(LESSONS_FILE)) return { lessons: [], stats: {}, updatedAt: null };
  try {
    return JSON.parse(readFileSync(LESSONS_FILE, 'utf-8'));
  } catch { return { lessons: [], stats: {}, updatedAt: null }; }
}

function saveLessons(data) {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  data.updatedAt = new Date().toISOString();
  writeFileSync(LESSONS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

// ── 推送案例分类 ────────────────────────────────────────────────────

/**
 * 将推送案例分为: 命中 / 误报 / 方向正确但幅度不够 / 待观察
 * 判定逻辑:
 *   - 推送建议做多 → 24h 涨 > 3% → 命中
 *   - 推送建议做空 → 24h 跌 > 3% → 命中
 *   - 推送后 24h 涨跌 < 1% → 误报（噪音）
 *   - 方向对但幅度 < 3% → 弱命中
 *   - 方向反 → 误判
 *   - 无事后数据 → 跳过
 */
function classifyPush(p) {
  const chg24 = p.postAlert24hChg;
  const chg48 = p.postAlert48hChg;

  if (chg24 === undefined || chg24 === null) return { category: 'pending', label: '待观察' };

  // 从 conclusion 推断方向
  const conclusion = (p.conclusion || '').toLowerCase();
  const title = (p.title || '').toLowerCase();
  const text = conclusion + ' ' + title;

  const isBearish = /空|跌|跌|做空|卖出|风险|警惕|减仓|止盈|离场|bearish|short|sell|risk/i.test(text);
  const isBullish = /多|涨|涨|做多|买入|布局|看多|关注|bullish|long|buy|watch/i.test(text);

  // 没有明确方向建议的，用事后涨跌判断
  if (!isBearish && !isBullish) {
    // 通用预警：只要事后有显著波动就算命中
    if (Math.abs(chg24) >= 5) return { category: 'hit', label: '命中（大幅波动）' };
    if (Math.abs(chg24) >= 3) return { category: 'weak_hit', label: '弱命中' };
    if (Math.abs(chg24) < 1) return { category: 'noise', label: '噪音' };
    return { category: 'neutral', label: '中性' };
  }

  // 有方向建议的
  const expectedDir = isBullish ? 1 : -1;
  const actual24 = chg24 * expectedDir; // 正=方向一致
  const actual48 = (chg48 || 0) * expectedDir;

  if (actual24 >= 5) return { category: 'hit', label: '命中', magnitude: chg24 };
  if (actual24 >= 3) return { category: 'weak_hit', label: '弱命中', magnitude: chg24 };
  if (actual24 >= 0) return { category: 'micro_hit', label: '微命中', magnitude: chg24 };
  if (actual24 >= -3) return { category: 'miss', label: '方向偏', magnitude: chg24 };
  return { category: 'wrong', label: '误判', magnitude: chg24 };
}

// ── 构建复盘 prompt ─────────────────────────────────────────────────

function buildReviewPrompt(pushes, existingLessons) {
  // 按类别分组
  const classified = pushes.map(p => ({
    ...p,
    classification: classifyPush(p),
  })).filter(p => p.classification.category !== 'pending');

  const hits = classified.filter(p => p.classification.category === 'hit');
  const weakHits = classified.filter(p => p.classification.category === 'weak_hit');
  const noise = classified.filter(p => p.classification.category === 'noise');
  const misses = classified.filter(p => ['miss', 'wrong'].includes(p.classification.category));

  // 信号组合有效性统计
  const comboStats = {};
  for (const p of classified) {
    const types = (p.anomalyTypes || []).sort().join('+');
    if (!types) continue;
    if (!comboStats[types]) comboStats[types] = { total: 0, hit: 0, noise: 0 };
    comboStats[types].total++;
    if (['hit', 'weak_hit'].includes(p.classification.category)) comboStats[types].hit++;
    if (p.classification.category === 'noise') comboStats[types].noise++;
  }

  // 按 hit rate 排序
  const sortedCombos = Object.entries(comboStats)
    .filter(([, v]) => v.total >= 2)
    .sort((a, b) => (b[1].hit / b[1].total) - (a[1].hit / a[1].total));

  const comboSection = sortedCombos
    .map(([combo, stats]) => `- ${combo}: ${stats.hit}/${stats.total} 命中 (${(stats.hit / stats.total * 100).toFixed(0)}%)`)
    .join('\n');

  // 命中案例
  const hitCases = hits.slice(0, 5).map(p =>
    `- ${p.symbol}: ${p.title} | 推送后24h ${p.postAlert24hChg > 0 ? '+' : ''}${p.postAlert24hChg?.toFixed(1)}% | 信号: ${(p.anomalyTypes || []).join('+')} | 结论: ${(p.conclusion || '').slice(0, 40)}`
  ).join('\n');

  // 误报案例
  const noiseCases = noise.slice(0, 5).map(p =>
    `- ${p.symbol}: ${p.title} | 推送后24h ${p.postAlert24hChg?.toFixed(1)}% | 信号: ${(p.anomalyTypes || []).join('+')} | 结论: ${(p.conclusion || '').slice(0, 40)}`
  ).join('\n');

  // 误判案例
  const wrongCases = misses.slice(0, 5).map(p =>
    `- ${p.symbol}: ${p.title} | 推送后24h ${p.postAlert24hChg > 0 ? '+' : ''}${p.postAlert24hChg?.toFixed(1)}% (方向反) | 信号: ${(p.anomalyTypes || []).join('+')} | 结论: ${(p.conclusion || '').slice(0, 40)}`
  ).join('\n');

  // 已有教训
  const existingSection = existingLessons.lessons?.length > 0
    ? `\n## 已有教训 (需验证是否仍然成立)\n` + existingLessons.lessons.map(l =>
        `- [${l.confidence}] ${l.rule} (命中率 ${l.hitRate}, 样本 ${l.sampleSize})`
      ).join('\n')
    : '';

  // 统计汇总
  const total = classified.length;
  const hitRate = total > 0 ? ((hits.length + weakHits.length) / total * 100).toFixed(0) : 0;

  const prompt = `你是一个加密货币交易策略的复盘分析师。你的任务是分析过去一段时间的推送记录，提取结构化教训。

## 推送统计 (共 ${total} 次有事后数据的推送)
- 命中: ${hits.length} 次
- 弱命中: ${weakHits.length} 次
- 噪音/误报: ${noise.length} 次
- 方向错误: ${misses.length} 次
- 命中率: ${hitRate}%

## 信号组合有效性
${comboSection || '样本不足'}

## 命中案例
${hitCases || '无'}

## 噪音/误报案例
${noiseCases || '无'}

## 误判案例（方向反了）
${wrongCases || '无'}
${existingSection}

## 你的任务
基于以上数据，输出 3-8 条结构化教训。每条教训必须:
1. 基于具体数据，不是空泛建议
2. 给出可操作的规则（如"当X出现时，Y大概率发生"）
3. 标注 confidence (high/medium/low) 和样本量
4. 如果已有教训被验证/推翻，也要说明

同时，对整体推送策略给一个改进建议（1-2句话）。

## 输出格式 (纯 JSON)
{
  "lessons": [
    {
      "rule": "规则描述",
      "hitRate": 0.75,
      "sampleSize": 8,
      "confidence": "high",
      "action": "具体可操作的改进建议"
    }
  ],
  "overallAssessment": "整体评价和改进方向",
  "strategySuggestion": "1-2句话的策略改进建议"
}`;

  return prompt;
}

// ── LLM 调用 ──────────────────────────────────────────────────────

async function callReviewLLM(prompt, config) {
  const baseUrl = config.baseUrl || 'https://api.deepseek.com/v1';
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: config.model || 'deepseek-v4-pro',
      max_tokens: 16000,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
    }),
    signal: AbortSignal.timeout(300000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Review LLM API error: ${response.status} ${errText.slice(0, 100)}`);
  }

  const result = await response.json();
  const text = result.choices?.[0]?.message?.content || '';
  if (!text) {
    log.warn('复盘 LLM 空响应, finish_reason:', result.choices?.[0]?.finish_reason);
  }

  try {
    // 尝试提取 JSON（可能包裹在 ```json ... ``` 中）
    let jsonStr = text;
    const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
    if (codeBlockMatch) jsonStr = codeBlockMatch[1];
    const jsonMatch = jsonStr.match(/\{[\s\S]*\}/);
    return jsonMatch ? JSON.parse(jsonMatch[0]) : null;
  } catch (e) {
    log.warn('复盘 LLM JSON 解析失败:', e.message?.slice(0, 80));
    log.warn('LLM 原始输出:', text.slice(0, 300));
    return null;
  }
}

// ── 主复盘函数 ─────────────────────────────────────────────────────

/**
 * 执行复盘分析
 * @param {object} config - LLM 配置 (config.claude)
 * @param {object} opts
 * @param {number} [opts.days=7] - 回溯天数
 * @param {boolean} [opts.force=false] - 强制执行（即使样本不足）
 * @returns {Promise<object>} 复盘结果
 */
export async function runReview(config, opts = {}) {
  const { days = 7, force = false } = opts;

  log.info(`═══ 开始自我复盘 (回溯 ${days} 天) ═══`);

  const allPushes = loadPushHistory();
  const existingLessons = loadLessons();

  // 筛选时间范围内的推送
  const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const recentPushes = allPushes.filter(p => p.timestamp > cutoff);

  if (recentPushes.length < 3 && !force) {
    log.info(`复盘跳过: 近 ${days} 天只有 ${recentPushes.length} 次推送，样本不足`);
    return { skipped: true, reason: `样本不足 (${recentPushes.length} < 3)` };
  }

  // 统计有事后数据的比例
  const withOutcome = recentPushes.filter(p => p.postAlert24hChg !== undefined && p.postAlert24hChg !== null);
  log.info(`推送: ${recentPushes.length} 次, 有事后数据: ${withOutcome.length} 次`);

  if (withOutcome.length < 2 && !force) {
    log.info('复盘跳过: 有事后数据的推送不足');
    return { skipped: true, reason: '事后数据不足' };
  }

  // 先补全事后数据缺失的推送的分类统计
  const classified = recentPushes.map(p => classifyPush(p));
  const categoryCounts = {};
  for (const c of classified) {
    categoryCounts[c.category] = (categoryCounts[c.category] || 0) + 1;
  }
  log.info(`分类: ${Object.entries(categoryCounts).map(([k, v]) => `${k}:${v}`).join(', ')}`);

  // 构建 prompt 并调用 LLM
  const prompt = buildReviewPrompt(recentPushes, existingLessons);

  let reviewResult;
  try {
    reviewResult = await callReviewLLM(prompt, config);
  } catch (err) {
    log.error('复盘 LLM 调用失败:', err.message);
    return { error: err.message };
  }

  if (!reviewResult?.lessons) {
    log.warn('复盘 LLM 未返回有效教训');
    return { error: 'LLM 未返回结构化教训' };
  }

  // 合并教训：新教训替换同类的旧教训
  const newLessons = reviewResult.lessons.map(l => ({
    rule: l.rule,
    hitRate: l.hitRate,
    sampleSize: l.sampleSize,
    confidence: l.confidence,
    action: l.action,
    learnedAt: new Date().toISOString(),
    reviewPeriod: `${days}d`,
  }));

  // 去重合并：如果新教训和旧教训描述类似模式，用新教训替换
  const merged = [...newLessons];
  for (const old of (existingLessons.lessons || [])) {
    const isSuperseded = newLessons.some(n =>
      // 简单相似度：关键词重叠超过 50%
      getSimilarity(n.rule, old.rule) > 0.5
    );
    if (!isSuperseded) {
      merged.push(old);
    }
  }

  // 保留最近 20 条教训
  const finalLessons = merged.slice(-20);

  // 统计数据
  const stats = {
    period: `${days}d`,
    totalPushes: recentPushes.length,
    withOutcome: withOutcome.length,
    ...categoryCounts,
    overallHitRate: withOutcome.length > 0
      ? (classified.filter(c => ['hit', 'weak_hit'].includes(c.category)).length / classified.length).toFixed(2)
      : null,
  };

  // 保存
  const result = {
    lessons: finalLessons,
    stats,
    overallAssessment: reviewResult.overallAssessment || '',
    strategySuggestion: reviewResult.strategySuggestion || '',
    updatedAt: new Date().toISOString(),
  };

  saveLessons(result);

  log.info(`复盘完成: ${newLessons.length} 条新教训, ${finalLessons.length} 条总教训`);
  for (const l of newLessons) {
    log.info(`  [${l.confidence}] ${l.rule}`);
  }

  // ── v3.7: 自动调整方向评分因子权重 ──
  try {
    const weightResult = adjustWeights(allPushes);
    if (weightResult) {
      result.weightAdjustment = weightResult;
    }
  } catch (err) {
    log.warn('权重调整失败:', err.message);
  }

  return result;
}

// ── 工具函数 ──────────────────────────────────────────────────────

/**
 * 读取当前教训（供 event-reasoner 使用）
 */
export function getLessons() {
  return loadLessons();
}

/**
 * 简单文本相似度（Jaccard 系数）
 */
function getSimilarity(a, b) {
  if (!a || !b) return 0;
  const wordsA = new Set(a.toLowerCase().split(/\s+/));
  const wordsB = new Set(b.toLowerCase().split(/\s+/));
  const intersection = [...wordsA].filter(w => wordsB.has(w));
  const union = new Set([...wordsA, ...wordsB]);
  return union.size > 0 ? intersection.length / union.size : 0;
}

export default { runReview, getLessons };
