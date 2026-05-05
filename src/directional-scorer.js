/**
 * directional-scorer.js — 方向评分引擎 (v3.7)
 *
 * 多因子加权计算方向评分 (-100 ~ +100)
 * 因子权重通过复盘自动调整，不断提高预测准确率
 *
 * 因子:
 *   fr_direction      — FR 方向 & 幅度 (空头付费=偏多)
 *   oi_price_divergence — OI-价格背离 (逼空燃料检测)
 *   sm_consensus      — 聪明钱共识方向
 *   news_sentiment    — 新闻密度 & 情绪加速
 *   market_sentiment  — 市场散户多空比 (逆向)
 *   volume_profile    — 成交量 + 价格方向
 *   token_risk_modifier — Rug 风险衰减器 (不改方向，降置信度)
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from './logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const log = createLogger('scorer');

const DATA_DIR = resolve(__dirname, '..', 'data');
const WEIGHTS_FILE = resolve(DATA_DIR, 'scoring-weights.json');

const DEFAULT_WEIGHTS = {
  fr_direction: 20,
  oi_price_divergence: 15,
  oi_mc_ratio: 10,
  sm_consensus: 20,
  news_sentiment: 10,
  market_sentiment: 10,
  volume_profile: 10,
  token_risk_modifier: true,
};

function loadWeights() {
  if (!existsSync(WEIGHTS_FILE)) return { ...DEFAULT_WEIGHTS };
  try {
    const saved = JSON.parse(readFileSync(WEIGHTS_FILE, 'utf-8'));
    return { ...DEFAULT_WEIGHTS, ...(saved.weights || {}) };
  } catch {
    return { ...DEFAULT_WEIGHTS };
  }
}

function saveWeights(weights, history) {
  const data = {
    weights: { ...DEFAULT_WEIGHTS, ...weights },
    baseWeights: { ...DEFAULT_WEIGHTS },
    adjustmentHistory: history || [],
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(WEIGHTS_FILE, JSON.stringify(data, null, 2), 'utf-8');
}

// ── 核心评分函数 ──────────────────────────────────────────────────

/**
 * 计算方向评分
 * @param {object} ctx
 * @param {number} ctx.fr - 当前资金费率 (小数, 如 0.0005)
 * @param {number} ctx.priceChange24h - 24h 涨跌幅 (%)
 * @param {number} ctx.oiChange24h - 24h OI 变化 (%)
 * @param {object} [ctx.smConsensus] - 聪明钱共识
 * @param {object} [ctx.newsDensity] - 新闻密度数据
 * @param {object} [ctx.sentiment] - 市场情绪
 * @param {boolean} [ctx.volumeSurge] - 是否放量
 * @param {object} [ctx.tokenRisk] - 代币安全风险
 * @returns {{ score, label, conviction, breakdown, squeezeFuel }}
 */
export function computeDirectionalScore(ctx) {
  const weights = loadWeights();
  let rawScore = 0;
  const breakdown = {};
  let totalWeight = 0;

  // ── 因子 1: FR 方向 ──
  // FR < 0 → 空头付费 → 偏多; FR > 0 → 多头付费 → 偏空
  const fr = ctx.fr ?? 0;
  const frPct = fr * 100; // 转百分比方便阈值
  let frRaw = 0;
  if (frPct < -0.01) {
    frRaw = Math.min(Math.abs(frPct) / 0.05, 1) * 25;
  } else if (frPct > 0.01) {
    frRaw = -Math.min(frPct / 0.05, 1) * 25;
  }
  breakdown.fr_direction = {
    contribution: +(frRaw * (weights.fr_direction / 25)).toFixed(1),
    weight: weights.fr_direction,
    signal: frPct < -0.01 ? `空头付费${frPct.toFixed(3)}%` : frPct > 0.01 ? `多头付费${frPct.toFixed(3)}%` : 'FR中性',
  };
  rawScore += breakdown.fr_direction.contribution;
  totalWeight += weights.fr_direction;

  // ── 因子 2: OI-价格背离 (逼空燃料) ──
  const oiChg = ctx.oiChange24h ?? 0;
  const priceChg = ctx.priceChange24h ?? 0;
  let oiPriceRaw = 0;
  let squeezeDetected = false;
  let squeezeStrength = 'none';

  if (oiChg > 5 && priceChg > -2 && priceChg < 3) {
    // OI 显著上升 + 价格横盘/微动 = 空头被套 = 逼空燃料
    oiPriceRaw = Math.min(oiChg / 20, 1) * 25;
    squeezeDetected = true;
    squeezeStrength = oiChg > 15 ? 'strong' : oiChg > 8 ? 'moderate' : 'weak';
  } else if (oiChg > 5 && priceChg >= 3) {
    // OI 升 + 价格升 = 趋势确认
    oiPriceRaw = Math.min(oiChg / 20, 1) * 15;
  } else if (oiChg > 5 && priceChg < -3) {
    // OI 升 + 价格跌 = 空头主导
    oiPriceRaw = -Math.min(oiChg / 20, 1) * 20;
  } else if (oiChg < -5 && priceChg > 0) {
    // OI 降 + 价格升 = 空头回补 (燃料消耗)
    oiPriceRaw = -Math.min(Math.abs(oiChg) / 20, 1) * 10;
  }
  breakdown.oi_price_divergence = {
    contribution: +(oiPriceRaw * (weights.oi_price_divergence / 25)).toFixed(1),
    weight: weights.oi_price_divergence,
    signal: squeezeDetected ? `逼空燃料(${squeezeStrength}, OI${oiChg > 0 ? '+' : ''}${oiChg.toFixed(0)}%)` : `OI变化${oiChg.toFixed(0)}%`,
  };
  rawScore += breakdown.oi_price_divergence.contribution;
  totalWeight += weights.oi_price_divergence;

  // ── 因子 3: 聪明钱共识 ──
  const sm = ctx.smConsensus;
  if (sm?.weightedLongRatio != null) {
    const wl = sm.weightedLongRatio;
    let smRaw = 0;
    if (wl >= 60) {
      smRaw = Math.min((wl - 50) / 30, 1) * 25;
    } else if (wl <= 40) {
      smRaw = -Math.min((50 - wl) / 30, 1) * 25;
    }
    breakdown.sm_consensus = {
      contribution: +(smRaw * (weights.sm_consensus / 25)).toFixed(1),
      weight: weights.sm_consensus,
      signal: `SM加权多头${wl.toFixed(0)}%`,
    };
    rawScore += breakdown.sm_consensus.contribution;
    totalWeight += weights.sm_consensus;
  } else {
    breakdown.sm_consensus = { contribution: 0, weight: weights.sm_consensus, signal: '无SM数据' };
  }

  // ── 因子 4: 新闻情绪 ──
  const nd = ctx.newsDensity;
  if (nd?.sentimentAcceleration != null) {
    const accel = nd.sentimentAcceleration;
    const density = nd.density || 0;
    let newsRaw = (accel / 100) * 25;
    if (density >= 3) newsRaw *= 1.5;
    newsRaw = Math.max(-25, Math.min(25, newsRaw));
    breakdown.news_sentiment = {
      contribution: +(newsRaw * (weights.news_sentiment / 25)).toFixed(1),
      weight: weights.news_sentiment,
      signal: `新闻情绪加速${accel > 0 ? '+' : ''}${accel.toFixed(0)}%`,
    };
    rawScore += breakdown.news_sentiment.contribution;
    totalWeight += weights.news_sentiment;
  } else {
    breakdown.news_sentiment = { contribution: 0, weight: weights.news_sentiment, signal: '无新闻数据' };
  }

  // ── 因子 5: 散户多空比 (逆向指标) ──
  const sent = ctx.sentiment;
  const lsRatio = sent?.longShortRatio ?? sent?.lsRatio;
  if (lsRatio != null) {
    // 高多空比 = 散户偏多 = 逆向偏空 (拥挤交易)
    let sentRaw = 0;
    if (lsRatio > 1.5) {
      sentRaw = -Math.min((lsRatio - 1) / 1.5, 1) * 25;
    } else if (lsRatio < 0.7) {
      sentRaw = Math.min((1 - lsRatio) / 0.5, 1) * 25;
    }
    breakdown.market_sentiment = {
      contribution: +(sentRaw * (weights.market_sentiment / 25)).toFixed(1),
      weight: weights.market_sentiment,
      signal: `散户多空比${lsRatio.toFixed(2)}`,
    };
    rawScore += breakdown.market_sentiment.contribution;
    totalWeight += weights.market_sentiment;
  } else {
    breakdown.market_sentiment = { contribution: 0, weight: weights.market_sentiment, signal: '无情绪数据' };
  }

  // ── 因子 6: 成交量方向 ──
  if (ctx.volumeSurge) {
    const volRaw = priceChg > 0 ? 15 : -15;
    breakdown.volume_profile = {
      contribution: +(volRaw * (weights.volume_profile / 25)).toFixed(1),
      weight: weights.volume_profile,
      signal: priceChg > 0 ? '放量上涨' : '放量下跌',
    };
    rawScore += breakdown.volume_profile.contribution;
    totalWeight += weights.volume_profile;
  } else {
    breakdown.volume_profile = { contribution: 0, weight: weights.volume_profile, signal: '量能正常' };
  }

  // ── 因子 7: OI/MC 比率（操纵结构信号）──
  const oiMcRatio = ctx.oiMcRatio;
  if (oiMcRatio != null && oiMcRatio > 0) {
    // OI/MC > 1 = 衍生品主导定价，波动会被放大
    // 高比率 → 更极端的走势（方向由其他因子决定，这里只放大置信度）
    // 同时作为操纵警报：比率越高，操纵概率越大
    let oiMcRaw = 0;
    if (oiMcRatio >= 1.5) {
      oiMcRaw = 20;  // 极端，大幅放大方向信号
    } else if (oiMcRatio >= 1.0) {
      oiMcRaw = 12;  // 显著
    } else if (oiMcRatio >= 0.6) {
      oiMcRaw = 5;   // 适度
    }
    // 方向跟随价格方向
    oiMcRaw = oiMcRaw * (priceChg >= 0 ? 1 : -1);
    breakdown.oi_mc_ratio = {
      contribution: +(oiMcRaw * (weights.oi_mc_ratio / 20)).toFixed(1),
      weight: weights.oi_mc_ratio,
      signal: `OI/MC=${oiMcRatio.toFixed(2)}x${oiMcRatio >= 1 ? '(衍生品主导)' : ''}`,
    };
    rawScore += breakdown.oi_mc_ratio.contribution;
    totalWeight += weights.oi_mc_ratio;
  } else {
    breakdown.oi_mc_ratio = { contribution: 0, weight: weights.oi_mc_ratio, signal: '无OI/MC数据' };
  }

  // ── 归一化到 -100..+100 ──
  const maxPossible = totalWeight > 0 ? totalWeight : 95;
  const normalized = Math.max(-100, Math.min(100, (rawScore / maxPossible) * 100));

  // ── Token 风险衰减 ──
  let riskModifier = 1;
  if (ctx.tokenRisk?.rugRiskScore && weights.token_risk_modifier) {
    riskModifier = Math.max(0.3, (100 - ctx.tokenRisk.rugRiskScore) / 100);
  }

  const score = Math.round(normalized * riskModifier);

  // ── 标签 & 置信度 ──
  const abs = Math.abs(score);
  let label, conviction;
  if (abs < 15) { label = '中性'; conviction = 'none'; }
  else if (abs < 40) { label = score > 0 ? '略偏多' : '略偏空'; conviction = 'low'; }
  else if (abs < 70) { label = score > 0 ? '偏多' : '偏空'; conviction = 'medium'; }
  else { label = score > 0 ? '强烈偏多' : '强烈偏空'; conviction = 'high'; }

  log.info(`方向评分: ${score > 0 ? '+' : ''}${score} (${label}) | 逼空燃料: ${squeezeDetected ? squeezeStrength : '无'}`);

  return {
    score,
    label,
    conviction,
    breakdown,
    squeezeFuel: { detected: squeezeDetected, strength: squeezeStrength },
    riskModifier: riskModifier < 1 ? +riskModifier.toFixed(2) : null,
    weights: { ...weights },
    computedAt: new Date().toISOString(),
  };
}

// ── 权重自动调整（复盘引擎调用）──────────────────────────────────

/**
 * 基于推送历史调整因子权重
 * 逻辑: 分析每个因子贡献方向与实际涨跌方向的一致性，调整权重
 * @param {Array} pushHistory - 含 directionalScore.breakdown 的推送历史
 * @returns {object|null} 调整结果
 */
export function adjustWeights(pushHistory) {
  const currentWeights = loadWeights();

  // 筛选有评分和事后数据的推送
  const usable = pushHistory.filter(p =>
    p.directionalScore?.breakdown &&
    p.postAlert24hChg !== undefined && p.postAlert24hChg !== null
  );

  if (usable.length < 5) {
    log.info(`权重调整跳过: 有效样本 ${usable.length} < 5`);
    return null;
  }

  const factorNames = Object.keys(DEFAULT_WEIGHTS).filter(k => k !== 'token_risk_modifier');
  const adjustments = {};

  for (const factor of factorNames) {
    const factorPushes = usable.filter(p =>
      p.directionalScore.breakdown[factor]?.contribution !== 0
    );
    if (factorPushes.length < 3) continue;

    let correct = 0;
    let total = 0;
    for (const p of factorPushes) {
      const contrib = p.directionalScore.breakdown[factor].contribution;
      const outcome = p.postAlert24hChg;
      // 因子说偏多(+)且实际涨 → 正确; 因子说偏空(-)且实际跌 → 正确
      if ((contrib > 0 && outcome > 0) || (contrib < 0 && outcome < 0)) correct++;
      total++;
    }

    const accuracy = total > 0 ? correct / total : 0.5;
    const base = DEFAULT_WEIGHTS[factor];
    // 准确率越高权重越大: base * (0.5 + accuracy)
    const newWeight = Math.round(Math.max(5, Math.min(40, base * (0.5 + accuracy))));

    adjustments[factor] = {
      oldWeight: currentWeights[factor] || base,
      newWeight,
      accuracy: +accuracy.toFixed(2),
      samples: total,
    };
  }

  if (Object.keys(adjustments).length === 0) return null;

  // 应用调整
  const newWeights = { ...currentWeights };
  for (const [factor, adj] of Object.entries(adjustments)) {
    newWeights[factor] = adj.newWeight;
  }

  // 保存历史
  const historyEntry = {
    date: new Date().toISOString(),
    samples: usable.length,
    adjustments: Object.fromEntries(
      Object.entries(adjustments).map(([k, v]) => [k, `${v.oldWeight}→${v.newWeight} (acc:${v.accuracy})`])
    ),
  };

  const existing = existsSync(WEIGHTS_FILE)
    ? JSON.parse(readFileSync(WEIGHTS_FILE, 'utf-8'))
    : { adjustmentHistory: [] };

  saveWeights(newWeights, [...(existing.adjustmentHistory || []).slice(-9), historyEntry]);

  log.info(`权重调整完成 (${usable.length} 样本):`);
  for (const [factor, adj] of Object.entries(adjustments)) {
    const dir = adj.newWeight > adj.oldWeight ? '↑' : adj.newWeight < adj.oldWeight ? '↓' : '→';
    log.info(`  ${factor}: ${adj.oldWeight} → ${adj.newWeight} (准确率${adj.accuracy}, ${adj.samples}样本) ${dir}`);
  }

  return { newWeights, adjustments, samples: usable.length };
}

export function getWeights() {
  return loadWeights();
}

export default { computeDirectionalScore, adjustWeights, getWeights };
