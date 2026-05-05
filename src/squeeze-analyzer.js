/**
 * squeeze-analyzer.js — 衍生品逼空前兆分析模块
 *
 * 基于 SCORING_FRAMEWORK.md 模块 C，分析四个维度：
 * 1. 资金费率 (Funding Rate) — 0~10 分
 * 2. 持仓量 (Open Interest) — 0~8 分
 * 3. 多空比 (Long/Short Ratio) — 0~8 分
 * 4. 爆仓数据 (Liquidation) — 0~7 分
 *
 * 最高 33 分，归一化到 30 分制。
 * Squeeze Score ≥ 20 → 高概率逼空前兆
 * Squeeze Score ≥ 25 → 极高概率，独立 S 级信号
 */

import { createLogger } from './logger.js';

const log = createLogger('squeeze');

// ── 资金费率评分 ─────────────────────────────────────────────────────

/**
 * 分析资金费率，返回 0~10 分
 * 评分逻辑:
 *   < -0.10%/8h → +10（极端负值，逼空风险极高）
 *   -0.05% ~ -0.10% → +7（显著负值）
 *   -0.03% ~ -0.05% → +5（空头偏重）
 *   -0.01% ~ -0.03% → +3（轻微负值）
 *   -0.01% ~ +0.01% → 0（中性）
 *   +0.01% ~ +0.05% → +2（多头略多）
 *   +0.05% ~ +0.10% → -3（多头偏重）
 *   > +0.10%/8h → -7（极端正值，崩盘风险）
 *
 * 加分条件: FR 连续 ≥3 个周期维持极端负值 → 额外 +2
 *
 * @param {{ current: number|null, history: number[] }} frData
 * @returns {{ score: number, maxScore: number, details: string, signal: string }}
 */
export function scoreFundingRate(frData) {
  const { current, history = [] } = frData;
  const result = { score: 0, maxScore: 10, details: '', signal: 'neutral' };

  if (current === null || current === undefined) {
    result.details = '无 FR 数据';
    return result;
  }

  // FR 转为百分比数值（OKX 返回的可能是小数如 "0.0001" 代表 0.01%）
  const fr = parseFloat(current);

  // 基础评分
  if (fr < -0.0010) {
    result.score = 10;
    result.signal = 'extreme_short';
    result.details = `极端负值 ${ (fr * 100).toFixed(4) }%/8h → 逼空风险极高`;
  } else if (fr < -0.0005) {
    result.score = 7;
    result.signal = 'heavy_short';
    result.details = `显著负值 ${ (fr * 100).toFixed(4) }%/8h → 逼空潜力`;
  } else if (fr < -0.0003) {
    result.score = 5;
    result.signal = 'short_bias';
    result.details = `空头偏重 ${ (fr * 100).toFixed(4) }%/8h`;
  } else if (fr < -0.0001) {
    result.score = 3;
    result.signal = 'slight_short';
    result.details = `轻微空头 ${ (fr * 100).toFixed(4) }%/8h`;
  } else if (fr <= 0.0001) {
    result.score = 0;
    result.signal = 'neutral';
    result.details = `中性 ${ (fr * 100).toFixed(4) }%/8h`;
  } else if (fr <= 0.0005) {
    result.score = 2;
    result.signal = 'slight_long';
    result.details = `轻微多头 ${ (fr * 100).toFixed(4) }%/8h`;
  } else if (fr <= 0.0010) {
    result.score = -3;
    result.signal = 'heavy_long';
    result.details = `多头偏重 ${ (fr * 100).toFixed(4) }%/8h → 注意风险`;
  } else {
    result.score = -7;
    result.signal = 'extreme_long';
    result.details = `极端正值 ${ (fr * 100).toFixed(4) }%/8h → 崩盘风险`;
  }

  // 加分: 连续负值（逼空燃料）
  if (history.length >= 3) {
    const consecutiveNeg = history.filter(v => parseFloat(v) < -0.0003).length;
    if (consecutiveNeg >= 3 && result.score > 0) {
      result.score = Math.min(10, result.score + 2);
      result.details += ` | 连续 ${consecutiveNeg} 期负值`;
    }
  }

  log.debug(`FR 评分: ${result.score}/${result.maxScore} | ${result.details}`);
  return result;
}

// ── 持仓量 (OI) 评分 ─────────────────────────────────────────────────

/**
 * 分析 OI 变化与价格的关系，返回 -5~8 分
 * 评分逻辑:
 *   价格下跌 + OI 上升 → +8（空头在加仓 → 积累逼空弹药）
 *   价格横盘 + OI 上升 → +5（双方积累 → 即将突破）
 *   价格上涨 + OI 上升 → +5（多头主导 → 趋势确认）
 *   价格上涨 + OI 下降 → +3（空头被爆 → 逼空进行中）
 *   价格下跌 + OI 下降 → -5（多头平仓 → 下跌趋势）
 *
 * @param {{ current: number|null, prev: number|null, priceChange24h: number, history?: Array }} oiData
 * @returns {{ score: number, maxScore: number, details: string, signal: string }}
 */
export function scoreOpenInterest(oiData) {
  const { current, prev, priceChange24h = 0, history } = oiData;
  const result = { score: 0, maxScore: 8, details: '', signal: 'neutral' };

  // 尝试从 OI 历史中推导 prev（OKX v1.3.1 oi-history）
  let effectivePrev = prev;
  if (!effectivePrev && Array.isArray(history) && history.length >= 2) {
    const latestOi = parseFloat(history[0]?.oi || history[0]?.oiUsd || 0);
    const prevOi = parseFloat(history[history.length - 1]?.oi || history[history.length - 1]?.oiUsd || 0);
    if (latestOi > 0 && prevOi > 0) {
      effectivePrev = prevOi;
      // 如果 current 也没有，用历史最新值
      if (!current) {
        // 不设置 current，因为没有传入就直接跳过
      }
    }
  }

  if (current === null || effectivePrev === null) {
    result.details = '无 OI 数据';
    return result;
  }

  const oiChange = ((current - effectivePrev) / effectivePrev) * 100; // OI 变化百分比
  const oiRising = oiChange > 5;
  const oiFalling = oiChange < -5;
  const priceUp = priceChange24h > 3;
  const priceDown = priceChange24h < -3;

  if (priceDown && oiRising) {
    result.score = 8;
    result.signal = 'squeeze_fuel';
    result.details = `价格跌 ${priceChange24h.toFixed(1)}% + OI 升 ${oiChange.toFixed(1)}% → 空头加仓，逼空弹药`;
  } else if (!priceUp && !priceDown && oiRising) {
    result.score = 5;
    result.signal = 'accumulation';
    result.details = `价格横盘 + OI 升 ${oiChange.toFixed(1)}% → 即将突破`;
  } else if (priceUp && oiRising) {
    result.score = 5;
    result.signal = 'trend_confirmed';
    result.details = `价格涨 ${priceChange24h.toFixed(1)}% + OI 升 ${oiChange.toFixed(1)}% → 多头主导`;
  } else if (priceUp && oiFalling) {
    result.score = 3;
    result.signal = 'squeeze_ongoing';
    result.details = `价格涨 + OI 降 ${oiChange.toFixed(1)}% → 逼空进行中`;
  } else if (priceDown && oiFalling) {
    result.score = -5;
    result.signal = 'bearish';
    result.details = `价格跌 + OI 降 ${oiChange.toFixed(1)}% → 多头平仓`;
  } else {
    result.score = 0;
    result.details = `OI 变化 ${oiChange.toFixed(1)}% 无明显信号`;
  }

  log.debug(`OI 评分: ${result.score}/${result.maxScore} | ${result.details}`);
  return result;
}

// ── 多空比评分 ───────────────────────────────────────────────────────

/**
 * 分析 Long/Short Ratio，返回 -5~8 分
 * 评分逻辑:
 *   空头占比 > 60% → +8（散户大量做空，逼空条件完美）
 *   空头占比 55-60% → +5（空头偏重）
 *   空头占比 45-55% → 0（中性）
 *   多头占比 55-60% → -2（多头偏重）
 *   多头占比 > 60% → -5（散户大量做多，危险）
 *
 * @param {{ shortRatio: number|null, history: Array }} lsData
 * @returns {{ score: number, maxScore: number, details: string, signal: string }}
 */
export function scoreLongShortRatio(lsData) {
  const { shortRatio, history = [] } = lsData;
  const result = { score: 0, maxScore: 8, details: '', signal: 'neutral' };

  if (shortRatio === null || shortRatio === undefined) {
    result.details = '无 L/S Ratio 数据';
    return result;
  }

  // shortRatio 表示空头占比 (0~1)
  const short = parseFloat(shortRatio);
  const shortPct = short * 100;

  if (shortPct > 60) {
    result.score = 8;
    result.signal = 'extreme_short';
    result.details = `空头占比 ${shortPct.toFixed(1)}% → 逼空条件完美`;
  } else if (shortPct > 55) {
    result.score = 5;
    result.signal = 'short_heavy';
    result.details = `空头占比 ${shortPct.toFixed(1)}% → 空头偏重`;
  } else if (shortPct >= 45) {
    result.score = 0;
    result.signal = 'neutral';
    result.details = `多空均衡 ${shortPct.toFixed(1)}%`;
  } else if (shortPct >= 40) {
    result.score = -2;
    result.signal = 'long_heavy';
    result.details = `多头偏重 ${(100 - shortPct).toFixed(1)}%`;
  } else {
    result.score = -5;
    result.signal = 'extreme_long';
    result.details = `多头占比 ${(100 - shortPct).toFixed(1)}% → 散户追多，危险`;
  }

  log.debug(`L/S 评分: ${result.score}/${result.maxScore} | ${result.details}`);
  return result;
}

// ── 爆仓数据评分 ─────────────────────────────────────────────────────

/**
 * 分析爆仓数据，返回 -5~7 分
 * 评分逻辑:
 *   空头爆仓 > 多头 3x → +7（逼空连锁反应中）
 *   空头爆仓 > 多头 1.5x → +4（逼空初期）
 *   多空均衡 → 0
 *   多头爆仓 > 空头 2x → -5（多头崩溃）
 *
 * @param {{ shortLiqUsd: number, longLiqUsd: number }} liqData
 * @returns {{ score: number, maxScore: number, details: string, signal: string }}
 */
export function scoreLiquidations(liqData) {
  const { shortLiqUsd = 0, longLiqUsd = 0 } = liqData;
  const result = { score: 0, maxScore: 7, details: '', signal: 'neutral' };

  if (shortLiqUsd === 0 && longLiqUsd === 0) {
    result.details = '无爆仓数据';
    return result;
  }

  const total = shortLiqUsd + longLiqUsd;
  if (total === 0) {
    result.details = '爆仓数据为零';
    return result;
  }

  const ratio = shortLiqUsd / Math.max(longLiqUsd, 1); // 空头爆仓 / 多头爆仓

  if (ratio > 3) {
    result.score = 7;
    result.signal = 'squeeze_cascade';
    result.details = `空头爆仓 $${(shortLiqUsd / 1e6).toFixed(1)}M vs 多头 $${(longLiqUsd / 1e6).toFixed(1)}M (${ratio.toFixed(1)}x) → 逼空连锁`;
  } else if (ratio > 1.5) {
    result.score = 4;
    result.signal = 'squeeze_starting';
    result.details = `空头爆仓偏多 (${ratio.toFixed(1)}x) → 逼空初期`;
  } else if (ratio > 0.67) {
    result.score = 0;
    result.signal = 'balanced';
    result.details = `多空爆仓均衡`;
  } else if (ratio > 0.5) {
    result.score = -3;
    result.signal = 'long_liquidating';
    result.details = `多头爆仓偏多 (${(1/ratio).toFixed(1)}x)`;
  } else {
    result.score = -5;
    result.signal = 'long_cascade';
    result.details = `多头爆仓 $${(longLiqUsd / 1e6).toFixed(1)}M vs 空头 $${(shortLiqUsd / 1e6).toFixed(1)}M → 多头崩溃`;
  }

  log.debug(`爆仓评分: ${result.score}/${result.maxScore} | ${result.details}`);
  return result;
}

// ── 综合逼空指数 ─────────────────────────────────────────────────────

/**
 * 计算综合逼空指数 (Squeeze Score)
 *
 * @param {{
 *   fundingRate: { current: number|null, history: number[] },
 *   openInterest: { current: number|null, prev: number|null, priceChange24h: number },
 *   longShortRatio: { shortRatio: number|null, history: Array },
 *   liquidations: { shortLiqUsd: number, longLiqUsd: number }
 * }} data
 * @returns {{
 *   totalScore: number,
 *   normalizedScore: number,   // 归一化到 30 分制
 *   grade: string,             // 'none' | 'potential' | 'high' | 'extreme'
 *   isSLevel: boolean,         // 是否独立 S 级信号
 *   breakdown: { fr: object, oi: object, ls: object, liq: object },
 *   summary: string
 * }}
 */
export function analyzeSqueeze(data) {
  const frResult = scoreFundingRate(data.fundingRate || {});
  const oiResult = scoreOpenInterest(data.openInterest || {});
  const lsResult = scoreLongShortRatio(data.longShortRatio || {});
  const liqResult = scoreLiquidations(data.liquidations || {});

  // 原始总分 (理论最高 ~33，最低 ~-17)
  const rawTotal = frResult.score + oiResult.score + lsResult.score + liqResult.score;

  // 归一化到 0~30 分制（clamp 负值到 0）
  const normalizedScore = Math.max(0, Math.min(30, Math.round(rawTotal * (30 / 33))));

  // 逼空等级判定
  let grade = 'none';
  let isSLevel = false;
  if (rawTotal >= 25) {
    grade = 'extreme';
    isSLevel = true;
  } else if (rawTotal >= 20) {
    grade = 'high';
  } else if (rawTotal >= 10) {
    grade = 'potential';
  }

  // 摘要
  const signals = [frResult, oiResult, lsResult, liqResult]
    .filter(r => r.score > 0)
    .map(r => r.details);
  const summary = signals.length > 0
    ? signals.join(' | ')
    : '无逼空信号';

  const result = {
    totalScore: rawTotal,
    normalizedScore,
    grade,
    isSLevel,
    breakdown: { fr: frResult, oi: oiResult, ls: lsResult, liq: liqResult },
    summary,
  };

  log.info(`逼空指数: ${rawTotal} (归一化: ${normalizedScore}/30) 等级: ${grade}${isSLevel ? ' ⚡S级' : ''}`);
  return result;
}

export default analyzeSqueeze;
