/**
 * anomaly-detector.js — 异常检测引擎（v3.6）
 *
 * 双输出架构：
 *   - 旧字段 anomalyCount/anomalyScore/hasCritical/hasCrossSignal 保持不变（向后兼容）
 *   - cluePackage: 供 LLM 深度推理的结构化信号包
 *     - rawSignals: 所有信号详情
 *     - statisticalContext: z-score / 百分位 / 市场周期
 *     - historicalSimilar: 从 push-history 拉取的类比案例
 *
 * 17 条规则（v3.8 新增 cross_exchange_price + cross_exchange_fr）：
 */

import { createLogger } from './logger.js';

const log = createLogger('anomaly');

// ── 动态统计阈值计算 ──────────────────────────────────────────────────

/**
 * 基于历史数据计算动态阈值
 * 使用 z-score 方法：threshold = mean + k * stdDev
 * @param {number} currentValue - 当前值
 * @param {number[]} history - 历史值数组
 * @param {number} multiplier - 标准差倍数（默认 2）
 * @returns {{ isAnomaly: boolean, zScore: number, threshold: number, mean: number, stdDev: number }}
 */
function computeDynamicThreshold(currentValue, history, multiplier = 2) {
  if (!history || history.length < 3) {
    return { isAnomaly: false, zScore: 0, threshold: 0, mean: 0, stdDev: 0 };
  }
  const n = history.length;
  const mean = history.reduce((s, v) => s + v, 0) / n;
  const variance = history.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  const stdDev = Math.sqrt(variance) || 1e-10; // 防止除零
  const zScore = (currentValue - mean) / stdDev;
  const threshold = mean + multiplier * stdDev;
  return { isAnomaly: Math.abs(zScore) >= multiplier, zScore, threshold, mean, stdDev };
}

/**
 * 计算在同辈中的百分位数
 * @param {number} value
 * @param {number[]} peers
 * @returns {number} 0-100
 */
function percentileAmongPeers(value, peers) {
  if (!peers || peers.length === 0) return 50;
  const below = peers.filter(p => p < value).length;
  return Math.round((below / peers.length) * 100);
}

/**
 * 判断市场周期
 * 简化版：基于最近一轮扫描的涨跌分布
 * @param {object[]} tier1Results - 最近一轮 Tier1 结果
 * @returns {'meme_bull' | 'meme_bear' | 'sideways'}
 */
function inferMarketRegime(tier1Results = []) {
  if (!tier1Results || tier1Results.length < 5) return 'sideways';
  const changes = tier1Results
    .map(r => r.priceChange24h || r.okxData?.priceChange24h || 0)
    .filter(c => Math.abs(c) < 200); // 过滤极端值
  if (changes.length < 5) return 'sideways';

  const avgChange = changes.reduce((s, c) => s + c, 0) / changes.length;
  const positiveRatio = changes.filter(c => c > 5).length / changes.length;
  const negativeRatio = changes.filter(c => c < -5).length / changes.length;

  if (positiveRatio > 0.4 && avgChange > 5) return 'meme_bull';
  if (negativeRatio > 0.4 && avgChange < -5) return 'meme_bear';
  return 'sideways';
}

// ── 单条规则检测 ─────────────────────────────────────────────────────

/**
 * 1. 成交量倍数异常（v3.7 增强：含小时分布集中度检测）
 */
function checkVolumeAnomaly(okxData, historicalState, thresholds) {
  const vol24h = okxData.volume24h || 0;
  const avgVol = historicalState?.avgVol7d || 0;
  if (avgVol <= 0 || vol24h <= 0) return null;

  const multiplier = vol24h / avgVol;
  // 动态阈值：默认 5x，但如果有历史扫描量数据则用统计阈值
  const threshold = thresholds.volumeMultiplier || 5;
  if (multiplier >= threshold) {
    // v3.7: 检查小时分布集中度
    const concentrationInfo = analyzeHourlyVolumeConcentration(okxData.candles1h || []);

    let detail = `成交量 ${multiplier.toFixed(1)}x 于7日均值 ($${(vol24h / 1e6).toFixed(1)}M)`;
    let extraScore = 0;

    if (concentrationInfo.isConcentrated) {
      detail += ` | ${concentrationInfo.detail}`;
      extraScore = 2; // 集中刷量额外加分
    }

    return {
      type: 'volume_surge',
      severity: multiplier >= threshold * 2 ? 'critical' : 'high',
      score: Math.min(12, Math.round(multiplier) + extraScore),
      detail,
      rawValue: multiplier,
      hourlyConcentration: concentrationInfo,
    };
  }
  return null;
}

/**
 * 分析小时成交量分布集中度
 * 如果某几个小时成交量异常集中（>30%集中在2小时内），标记为集中刷量
 */
function analyzeHourlyVolumeConcentration(candles1h) {
  if (!candles1h || candles1h.length < 6) {
    return { isConcentrated: false, reason: '数据不足' };
  }

  // 提取每小时的 USDT 成交量
  const hourlyVols = candles1h
    .map(c => parseFloat(c[7] || c[6] || 0)) // volCcyQuote or volCcy
    .filter(v => v > 0);

  if (hourlyVols.length < 6) {
    return { isConcentrated: false, reason: '有效数据不足' };
  }

  const totalVol = hourlyVols.reduce((s, v) => s + v, 0);
  if (totalVol <= 0) return { isConcentrated: false, reason: '总量为零' };

  // 排序找最大的2小时
  const sorted = [...hourlyVols].sort((a, b) => b - a);
  const top2Sum = sorted[0] + sorted[1];
  const top2Ratio = top2Sum / totalVol;

  // 计算均值和标准差
  const mean = totalVol / hourlyVols.length;
  const maxHour = sorted[0];
  const maxToMeanRatio = maxHour / (mean || 1);

  const isConcentrated = top2Ratio > 0.4 && maxToMeanRatio > 3;

  return {
    isConcentrated,
    top2Ratio: +(top2Ratio * 100).toFixed(0),
    maxToMeanRatio: +maxToMeanRatio.toFixed(1),
    detail: isConcentrated
      ? `小时分布集中: Top2h占${(top2Ratio * 100).toFixed(0)}% (峰值/均值${maxToMeanRatio.toFixed(1)}x) → 疑似集中刷量`
      : `小时分布正常`,
  };
}

/**
 * 2. FR 极端偏移
 */
function checkFrAnomaly(okxData, historicalState, thresholds) {
  const currentFr = okxData.fundingRateCurrent;
  const prevFr = historicalState?.lastFr ?? null;
  if (currentFr === null || currentFr === undefined || prevFr === null) return null;

  const delta = Math.abs(currentFr - prevFr);
  const threshold = thresholds.frDeltaAbs || 0.0005;
  if (delta >= threshold) {
    const direction = currentFr < prevFr ? '空头加剧' : '多头加剧';
    return {
      type: 'fr_extreme',
      severity: delta >= threshold * 2 ? 'critical' : 'high',
      score: Math.min(8, Math.round(delta / threshold * 4)),
      detail: `FR ${direction} (${(prevFr * 100).toFixed(4)}% → ${(currentFr * 100).toFixed(4)}%)`,
      rawValue: delta,
    };
  }
  return null;
}

/**
 * 3. OI 激增
 */
function checkOiSurge(okxData, historicalState, thresholds) {
  const oiHistory = okxData.oiHistory || [];
  if (oiHistory.length < 2) return null;

  const latest = parseFloat(oiHistory[0]?.oiUsd || oiHistory[0]?.oi || 0);
  const prev = parseFloat(oiHistory[oiHistory.length - 1]?.oiUsd || oiHistory[oiHistory.length - 1]?.oi || 0);
  if (prev <= 0) return null;

  const pctChange = ((latest - prev) / prev) * 100;
  const threshold = thresholds.oiSurgePct || 20;
  if (Math.abs(pctChange) >= threshold) {
    const direction = pctChange > 0 ? '激增' : '骤降';
    return {
      type: 'oi_surge',
      severity: Math.abs(pctChange) >= threshold * 2 ? 'critical' : 'high',
      score: Math.min(8, Math.round(Math.abs(pctChange) / threshold * 4)),
      detail: `OI ${direction} ${pctChange.toFixed(1)}% ($${(latest / 1e6).toFixed(1)}M)`,
      rawValue: pctChange,
    };
  }
  return null;
}

/**
 * 4. 价格闪动
 */
function checkPriceFlash(okxData, historicalState, thresholds) {
  const candles1h = okxData.candles1h || [];
  if (candles1h.length < 1) return null;

  const latest = candles1h[0];
  const open = parseFloat(latest[1] || 0);
  const close = parseFloat(latest[4] || 0);
  if (open <= 0) return null;

  const pctChange = ((close - open) / open) * 100;
  const threshold = thresholds.priceFlashPct || 10;
  if (Math.abs(pctChange) >= threshold) {
    const direction = pctChange > 0 ? '暴涨' : '暴跌';
    return {
      type: 'price_flash',
      severity: Math.abs(pctChange) >= threshold * 2 ? 'critical' : 'high',
      score: Math.min(10, Math.round(Math.abs(pctChange) / threshold * 5)),
      detail: `1h ${direction} ${pctChange.toFixed(1)}%`,
      rawValue: pctChange,
    };
  }
  return null;
}

/**
 * 5. 情绪反转
 */
function checkSentimentReversal(okxData, historicalState, thresholds) {
  if (!thresholds.sentimentReversal) return null;
  const current = okxData.sentiment?.sentiment || okxData.sentiment?.direction;
  const prev = historicalState?.lastSentiment;
  if (!current || !prev) return null;

  const isBullish = s => /bullish|greed|positive/i.test(s);
  const isBearish = s => /bearish|fear|negative/i.test(s);

  if ((isBullish(prev) && isBearish(current)) || (isBearish(prev) && isBullish(current))) {
    return {
      type: 'sentiment_reversal',
      severity: 'high',
      score: 6,
      detail: `情绪反转: ${prev} → ${current}`,
      rawValue: 1,
    };
  }
  return null;
}

/**
 * 6. 筹码集中度
 */
function checkConcentration(okxData, historicalState, thresholds) {
  const concentration = okxData.concentration || historicalState?.concentration;
  if (!concentration) return null;

  const threshold = thresholds.concentrationPct || 30;
  if (concentration.top10Pct >= threshold) {
    return {
      type: 'concentration',
      severity: concentration.top10Pct >= 50 ? 'critical' : 'medium',
      score: Math.min(6, Math.round((concentration.top10Pct - threshold) / 10 * 2)),
      detail: `Top10 集中度 ${concentration.top10Pct.toFixed(1)}%`,
      rawValue: concentration.top10Pct,
    };
  }
  return null;
}

/**
 * 7. 聪明钱异动
 */
function checkSmartMoneyMove(okxData, historicalState, thresholds, smartMoneySignal) {
  const anomalies = [];

  if (smartMoneySignal && smartMoneySignal.walletCount > 0) {
    const { walletCount, totalUsd, maxSingleBuy } = smartMoneySignal;
    const criticalCount = thresholds.smartMoneyBuyCountCritical || 3;
    const highCount = thresholds.smartMoneyBuyCountHigh || 2;
    const volumeHigh = thresholds.smartMoneyVolumeHigh || 100000;

    let severity, score;
    if (walletCount >= criticalCount) {
      severity = 'critical';
      score = Math.min(12, 4 + walletCount * 2);
    } else if (walletCount >= highCount) {
      severity = 'high';
      score = 6;
    } else {
      severity = 'medium';
      score = 3;
    }

    if (totalUsd >= volumeHigh) {
      score = Math.min(15, score + 3);
      if (severity !== 'critical') severity = 'high';
    }

    anomalies.push({
      type: 'smart_money_buy',
      severity,
      score,
      detail: `${walletCount} 个聪明钱地址买入，合计 $${(totalUsd / 1e3).toFixed(0)}K（最大单笔 $${(maxSingleBuy / 1e3).toFixed(0)}K）`,
      smartMoneyData: smartMoneySignal,
      rawValue: { walletCount, totalUsd },
    });

    if (totalUsd >= volumeHigh * 5) {
      anomalies.push({
        type: 'smart_money_volume',
        severity: 'critical',
        score: 5,
        detail: `聪明钱累计买入 $${(totalUsd / 1e6).toFixed(2)}M，超大额异动`,
        rawValue: totalUsd,
      });
    }
  }

  const largeTrades = okxData.largeTrades || [];
  const bigBuys = largeTrades.filter(t =>
    (parseFloat(t.amount_usd || t.amount || 0) > 100000) &&
    (t.side === 'buy' || t.direction === 'buy')
  );

  if (bigBuys.length >= 3 && anomalies.length === 0) {
    const totalUsd = bigBuys.reduce((s, t) => s + parseFloat(t.amount_usd || t.amount || 0), 0);
    anomalies.push({
      type: 'smart_money',
      severity: totalUsd > 1000000 ? 'critical' : 'high',
      score: Math.min(8, bigBuys.length * 2),
      detail: `${bigBuys.length} 笔大额买入合计 $${(totalUsd / 1e6).toFixed(2)}M`,
      rawValue: { count: bigBuys.length, totalUsd },
    });
  }

  return anomalies.length > 0 ? anomalies.sort((a, b) => b.score - a.score)[0] : null;
}

/**
 * 8. 新闻事件
 */
function checkNewsEvent(okxData, historicalState, thresholds) {
  const news = okxData.news || [];
  const keywords = /hack|exploit|rug|exit|scam|investigation|被盗|漏洞|跑路|调查/i;

  const alerts = news.filter(n => {
    const text = `${n.title || ''} ${n.summary || ''} ${n.content || ''}`;
    return keywords.test(text);
  });

  if (alerts.length > 0) {
    const top = alerts[0];
    return {
      type: 'news_event',
      severity: 'critical',
      score: 8,
      detail: `新闻预警: ${top.title?.slice(0, 60) || '重大事件'}`,
      rawValue: alerts.length,
    };
  }
  return null;
}

/**
 * 9. 跨信号汇聚（meta 规则）
 */
function checkCrossSignal(anomalies, thresholds) {
  const minCount = thresholds.crossSignalMin || 3;
  if (anomalies.length >= minCount) {
    const types = anomalies.map(a => a.type).join('+');
    const totalScore = anomalies.reduce((s, a) => s + a.score, 0);
    return {
      type: 'cross_signal',
      severity: 'critical',
      score: Math.min(15, totalScore),
      detail: `${anomalies.length} 个异常汇聚: ${types}`,
      rawValue: anomalies.length,
    };
  }
  return null;
}

/**
 * 10. 高质量聪明钱共识（v3.5 新增）
 * 基于 fetchSmartMoneyConsensus 返回的结构化共识数据
 * 判定条件:
 *   critical: 资金加权多头 ≥60% + 交易员平均胜率 ≥70% + 持仓 SM ≥3
 *   high: 信号从低位持续加强（买入量递增趋势）
 */
function checkHighQualitySMConsensus(consensusData, thresholds) {
  if (!consensusData) return null;

  const smThresholds = thresholds.smartMoneyQuality || {};
  const minWeightedLong = smThresholds.weightedLong || 60;
  const minWinRate = smThresholds.avgWinRate || 70;
  const minHoldingTraders = smThresholds.holdingTraders || 3;

  const { weightedLongRatio, avgTraderWinRate, holdingTraderCount, highWinRateTraderCount, capitalFlow } = consensusData;

  // 临界条件: 高资金多头共识 + 高胜率交易员
  const isHighQuality = (
    weightedLongRatio !== null && weightedLongRatio >= minWeightedLong &&
    avgTraderWinRate !== null && avgTraderWinRate >= minWinRate &&
    holdingTraderCount >= minHoldingTraders
  );

  if (isHighQuality) {
    return {
      type: 'sm_consensus_strong',
      severity: 'critical',
      score: 10 + Math.min(5, highWinRateTraderCount),
      detail: `高质量SM共识: 资金多头${weightedLongRatio}% | SM胜率${avgTraderWinRate}% | ${holdingTraderCount}个SM持仓 | 净流入$${(capitalFlow / 1000).toFixed(0)}K`,
      rawValue: { weightedLongRatio, avgTraderWinRate, holdingTraderCount },
      consensusData,
    };
  }

  // 中等条件: 有共识但不够极端
  const isModerate = (
    weightedLongRatio !== null && weightedLongRatio >= 50 &&
    highWinRateTraderCount >= 2
  );

  if (isModerate) {
    return {
      type: 'sm_consensus_moderate',
      severity: 'high',
      score: 6 + highWinRateTraderCount,
      detail: `SM共识形成中: 资金多头${weightedLongRatio}% | ${highWinRateTraderCount}个高胜率SM持仓`,
      rawValue: { weightedLongRatio, highWinRateTraderCount },
      consensusData,
    };
  }

  return null;
}

/**
 * 11. Rug 风险 / 代币安全检测（v3.6）
 * 基于 onchainos token report 的 rugRiskScore
 * 判定条件:
 *   critical: rugRiskScore ≥ 60（蜜罐/跑路/假流动性）
 *   high: rugRiskScore ≥ 40（可增发/超发）
 *   medium: rugRiskScore ≥ 20（高税/洗盘）
 */
function checkRugRisk(tokenRiskData, thresholds) {
  if (!tokenRiskData) return null;

  const score = tokenRiskData.rugRiskScore || 0;
  const threshold = thresholds.rugRiskMin || 20;

  if (score < threshold) return null;

  let severity, detailScore;
  if (score >= 60) {
    severity = 'critical';
    detailScore = Math.min(15, Math.round(score / 5));
  } else if (score >= 40) {
    severity = 'high';
    detailScore = Math.min(10, Math.round(score / 6));
  } else {
    severity = 'medium';
    detailScore = Math.min(6, Math.round(score / 5));
  }

  return {
    type: 'rug_risk',
    severity,
    score: detailScore,
    detail: `代币安全风险: ${tokenRiskData.riskSummary || `风险分${score}/100`}`,
    rawValue: score,
    tokenRiskData,
  };
}

/**
 * 12. 新闻密度异常（v3.6）
 * 当某代币在短时间内出现大量新闻 + 情绪一致时触发
 * 判定条件: density ≥ 2条/小时 且 |sentimentAcceleration| ≥ 40
 */
function checkNewsDensity(newsDensityData, thresholds) {
  if (!newsDensityData || !newsDensityData.isDense) return null;

  const density = newsDensityData.density || 0;
  const acceleration = Math.abs(newsDensityData.sentimentAcceleration || 0);
  const minDensity = thresholds.newsDensityMin || 2;
  const minAcceleration = thresholds.newsAccelerationMin || 40;

  if (density < minDensity) return null;

  // 高密度 + 情绪加速 = 值得关注
  const hasAcceleration = acceleration >= minAcceleration;
  const direction = (newsDensityData.sentimentAcceleration || 0) > 0 ? '看多' : '看空';

  let severity, score;
  if (density >= 5 && hasAcceleration) {
    severity = 'critical';
    score = 8;
  } else if (density >= 3 && hasAcceleration) {
    severity = 'high';
    score = 6;
  } else if (density >= minDensity) {
    severity = 'medium';
    score = 4;
  } else {
    return null;
  }

  return {
    type: 'news_density',
    severity,
    score,
    detail: `新闻密度${density.toFixed(1)}条/h (${newsDensityData.count}条/${newsDensityData.windowHours}h) | 情绪偏${direction}${hasAcceleration ? ` (加速${acceleration}%)` : ''}`,
    rawValue: { density, acceleration: newsDensityData.sentimentAcceleration },
    newsDensityData,
  };
}

/**
 * 13. OI/MC 比率异常（v3.7 新增）
 * OI > MC 意味着衍生品持仓超过现货市值，价格发现已转移到合约端
 * 这是妖币操纵（数据盘）的核心结构性信号
 * 判定条件:
 *   critical: OI/MC ≥ 1.5（衍生品持仓是市值1.5倍以上）
 *   high: OI/MC ≥ 1.0（衍生品持仓超过市值）
 *   medium: OI/MC ≥ 0.6（衍生品持仓占市值60%以上）
 */
function checkOiMcRatio(okxData, historicalState, thresholds) {
  const mc = okxData.marketCapUsd || 0;
  if (mc <= 0) return null;

  // 从 OI 历史中获取最新值
  const oiHistory = okxData.oiHistory || [];
  const oiUsd = oiHistory.length > 0
    ? parseFloat(oiHistory[0]?.oiUsd || 0)
    : (okxData.oiCurrent || 0);

  if (oiUsd <= 0) return null;

  const ratio = oiUsd / mc;

  // 最小阈值：OI 至少 $100K 且 MC 至少 $50K 才有意义
  if (oiUsd < 100000 || mc < 50000) return null;

  const minRatio = thresholds.oiMcMinRatio || 0.6;
  if (ratio < minRatio) return null;

  let severity, score;
  if (ratio >= 1.5) {
    severity = 'critical';
    score = Math.min(12, Math.round(ratio * 5));
  } else if (ratio >= 1.0) {
    severity = 'high';
    score = Math.min(8, Math.round(ratio * 4));
  } else {
    severity = 'medium';
    score = Math.min(5, Math.round(ratio * 3));
  }

  return {
    type: 'oi_mc_ratio',
    severity,
    score,
    detail: `OI/MC = ${ratio.toFixed(2)}x (OI $${(oiUsd / 1e6).toFixed(1)}M / MC $${(mc / 1e6).toFixed(1)}M)${ratio >= 1 ? ' → 合约尾巴摇现货狗' : ''}`,
    rawValue: ratio,
    oiMcRatio: ratio,
  };
}

/**
 * 14. FR×OI×Price 三元操纵模式检测（v3.7 新增）
 * 单独看 FR、OI、Price 异常可能是噪音，但三元组合出现时高度可疑操纵
 * 检测模式:
 *   A. 逼空螺旋进行中: FR极负 + OI↑ + Price↑ = 庄家轧空
 *   B. 弹药积累阶段: FR极负 + OI↑ + Price↓/横盘 = 庄家积累空头弹药
 *   C. 崩盘前兆: FR极正 + OI↑ + Price↑ = 多头拥挤，即将崩盘
 *   D. 庄家出货: FR极正 + OI↓ + Price横盘/↑ = 多头在平仓，庄在出货
 */
function checkFrOiPricePattern(okxData, historicalState, anomalies) {
  const fr = okxData.fundingRateCurrent;
  const priceChg = okxData.priceChange24h || 0;

  // 从 OI 历史中计算变化
  const oiHistory = okxData.oiHistory || [];
  if (fr === null || fr === undefined || oiHistory.length < 2) return null;

  const latestOi = parseFloat(oiHistory[0]?.oiUsd || 0);
  const prevOi = parseFloat(oiHistory[oiHistory.length - 1]?.oiUsd || 0);
  if (prevOi <= 0) return null;

  const oiChange = ((latestOi - prevOi) / prevOi) * 100;

  // 条件判定
  const frExtremeNeg = fr < -0.0005;  // FR < -0.05%/8h
  const frExtremePos = fr > 0.0005;   // FR > +0.05%/8h
  const oiRising = oiChange > 10;     // OI 上升 10%+
  const oiFalling = oiChange < -10;   // OI 下降 10%+
  const priceUp = priceChg > 5;       // 价格涨 5%+
  const priceDown = priceChg < -5;    // 价格跌 5%+
  const priceFlat = Math.abs(priceChg) <= 3; // 价格横盘

  let pattern = null;
  let severity, score;

  // 模式 A: 逼空螺旋进行中
  if (frExtremeNeg && oiRising && priceUp) {
    pattern = 'squeeze_spiral';
    severity = 'critical';
    score = 12;
  }
  // 模式 B: 弹药积累（庄家在低位积累空头弹药）
  else if (frExtremeNeg && oiRising && (priceDown || priceFlat)) {
    pattern = 'squeeze_fuel_accumulation';
    severity = 'high';
    score = 10;
  }
  // 模式 C: 多头拥挤 / 崩盘前兆
  else if (frExtremePos && oiRising && priceUp) {
    pattern = 'long_crowding';
    severity = 'high';
    score = 8;
  }
  // 模式 D: 庄家出货
  else if (frExtremePos && oiFalling && !priceDown) {
    pattern = 'distribution';
    severity = 'medium';
    score = 6;
  }

  if (!pattern) return null;

  const patternNames = {
    squeeze_spiral: '逼空螺旋进行中',
    squeeze_fuel_accumulation: '逼空弹药积累',
    long_crowding: '多头拥挤/崩盘前兆',
    distribution: '庄家出货',
  };

  return {
    type: 'fr_oi_price_pattern',
    severity,
    score,
    detail: `三元操纵模式: ${patternNames[pattern]} (FR ${(fr * 100).toFixed(4)}% + OI ${oiChange > 0 ? '+' : ''}${oiChange.toFixed(0)}% + 价格 ${priceChg > 0 ? '+' : ''}${priceChg.toFixed(1)}%)`,
    rawValue: { fr, oiChange, priceChg, pattern },
    manipulationPattern: pattern,
  };
}

/**
 * 15. 持有人变化 vs 价格背离（v3.7 新增）
 * 判断庄家处于哪个阶段：
 *   价格↑大 + 持有人↑小 = 自拉自演（筹码没散出）
 *   价格横盘 + 持有人↑大 = 出货阶段（庄在高位派发给散户）
 *   价格↓ + 持有人不变 = 散户被套，庄已跑完
 *   价格↓ + 持有人↓ = 恐慌出逃
 * 需要连续两次扫描都有持有人数据才能计算变化率
 */
function checkHolderPriceDivergence(okxData, historicalState, thresholds) {
  const currentHolders = historicalState.holders;
  const prevHolders = historicalState.prevHolders;

  // 需要当前和上次的持有人数据
  if (!currentHolders || !prevHolders || prevHolders <= 0) return null;

  const holderChange = ((currentHolders - prevHolders) / prevHolders) * 100;
  const priceChg = okxData.priceChange24h || 0;

  // 变化太小则跳过
  if (Math.abs(holderChange) < 5) return null;

  let phase, severity, score;

  // 价格涨 > 10% 但持有人增长 < 5% → 自拉自演
  if (priceChg > 10 && holderChange < 5) {
    phase = 'self_dealing';
    severity = 'high';
    score = 8;
  }
  // 价格涨 > 20% 但持人增长 < 10% → 强力自拉
  else if (priceChg > 20 && holderChange < 10) {
    phase = 'self_dealing_strong';
    severity = 'critical';
    score = 12;
  }
  // 价格横盘/微跌但持有人增长 > 15% → 出货阶段
  else if (Math.abs(priceChg) <= 5 && holderChange > 15) {
    phase = 'distribution';
    severity = 'high';
    score = 10;
  }
  // 价格下跌但持有人几乎不变 → 散户被套
  else if (priceChg < -10 && Math.abs(holderChange) < 5) {
    phase = 'trapped_retail';
    severity = 'medium';
    score = 5;
  }
  else {
    return null;
  }

  const phaseNames = {
    self_dealing: '自拉自演（筹码未分散）',
    self_dealing_strong: '强力自拉（少数人控盘）',
    distribution: '出货阶段（庄在派发）',
    trapped_retail: '散户被套（庄已离场）',
  };

  return {
    type: 'holder_price_diverge',
    severity,
    score,
    detail: `阶段判定: ${phaseNames[phase]} (持有人${holderChange > 0 ? '+' : ''}${holderChange.toFixed(0)}% | 价格${priceChg > 0 ? '+' : ''}${priceChg.toFixed(1)}% | 持有人${currentHolders})`,
    rawValue: { holderChange, priceChg, phase },
    holderPhase: phase,
  };
}

/**
 * 16. Vol/Holder 比率异常（v3.7 新增）
 * 24h成交量 ÷ 持有人数 = 人均交易额
 * 异常高 = 少数地址对倒刷量
 * 需要持有人数据和成交量数据
 */
function checkVolHolderRatio(okxData, historicalState, thresholds) {
  const vol24h = okxData.volume24h || 0;
  const holders = historicalState.holders;

  if (!holders || holders <= 0 || vol24h <= 0) return null;

  const volPerHolder = vol24h / holders;

  // 持有人 < 1000 时此指标才有意义（meme 币场景）
  if (holders > 50000) return null;

  // 人均交易额阈值
  const criticalThreshold = thresholds.volPerHolderCritical || 5000;
  const highThreshold = thresholds.volPerHolderHigh || 2000;

  let severity, score;
  if (volPerHolder >= criticalThreshold) {
    severity = 'high';
    score = Math.min(8, Math.round(volPerHolder / criticalThreshold * 4));
  } else if (volPerHolder >= highThreshold) {
    severity = 'medium';
    score = Math.min(5, Math.round(volPerHolder / highThreshold * 3));
  } else {
    return null;
  }

  return {
    type: 'vol_holder_ratio',
    severity,
    score,
    detail: `人均交易额 $${volPerHolder.toFixed(0)}/人 (${holders}持有人 / $${(vol24h / 1e6).toFixed(1)}M日量)${volPerHolder >= criticalThreshold ? ' → 疑似对倒刷量' : ''}`,
    rawValue: volPerHolder,
    volPerHolder,
  };
}

// ── 规则 17: 跨交易所价差/FR 背离（v3.8）──────────────────────────────

/**
 * 检测 OKX 与其他交易所之间的价格/FR 背离
 * 大价差 = 疑似单所操纵（套利机器人应能抹平 <0.5% 的差价）
 * FR 方向相反 = 多空力量在两所分叉，经典操纵手法
 */
function checkCrossExchangeDivergence(crossExchange) {
  if (!crossExchange?.comparison) return null;
  const comp = crossExchange.comparison;
  const xe = crossExchange;

  // 没有其他所数据则跳过
  if (!xe.available.bitget && !xe.available.binance) return null;

  const anomalies = [];

  // 价差异常
  if (comp.maxPriceDivergePct >= 1.0) {
    let severity, score;
    if (comp.maxPriceDivergePct >= 3.0) {
      severity = 'critical';
      score = 10;
    } else if (comp.maxPriceDivergePct >= 2.0) {
      severity = 'high';
      score = 7;
    } else {
      severity = 'medium';
      score = 4;
    }

    const details = comp.priceDetails.join('; ');
    anomalies.push({
      type: 'cross_exchange_price',
      severity,
      score,
      detail: `跨所价差 ${comp.maxPriceDivergePct.toFixed(2)}% (${details})${comp.maxPriceDivergePct >= 3.0 ? ' → 疑似单所操纵' : ''}`,
      rawValue: comp.maxPriceDivergePct,
    });
  }

  // FR 背离
  if (comp.frOpposite) {
    anomalies.push({
      type: 'cross_exchange_fr',
      severity: 'critical',
      score: 8,
      detail: `FR跨所方向相反 → 多空力量在两所分叉，疑似定向操纵`,
      rawValue: comp.frDivergence,
    });
  } else if (comp.frDivergence != null && Math.abs(comp.frDivergence) >= 0.0005) {
    anomalies.push({
      type: 'cross_exchange_fr',
      severity: 'high',
      score: 5,
      detail: `FR跨所背离: 差值${(comp.frDivergence * 100).toFixed(3)}%/8h`,
      rawValue: comp.frDivergence,
    });
  }

  // 合并为一条 anomaly（取最严重的）
  if (anomalies.length === 0) return null;
  anomalies.sort((a, b) => b.score - a.score);
  const primary = anomalies[0];
  if (anomalies.length > 1) {
    primary.subAnomalies = anomalies.slice(1);
    primary.score = Math.min(15, primary.score + anomalies.slice(1).reduce((s, a) => s + a.score, 0));
    primary.detail += `; ${anomalies[1].detail}`;
  }

  return primary;
}

// ── cluePackage 构建 ─────────────────────────────────────────────────

/**
 * 从检测结果构建 cluePackage（v3.4 + v3.5）
 * @param {object[]} anomalies
 * @param {object} okxData
 * @param {object} historicalState
 * @param {object} smartMoneySignal
 * @param {object[]} [historicalSimilar=[]]
 * @param {object[]} [tier1Peers=[]]
 * @param {object} [smConsensus=null] - v3.5 SM 共识数据
 * @returns {object} cluePackage
 */
function buildCluePackage(anomalies, okxData, historicalState, smartMoneySignal, historicalSimilar = [], tier1Peers = [], smConsensus = null, tokenRisk = null, newsDensity = null, v34ctx = {}) {
  // rawSignals: 所有信号详情
  const rawSignals = {};

  const vol24h = okxData.volume24h || 0;
  const avgVol7d = historicalState?.avgVol7d || 0;
  if (avgVol7d > 0) {
    rawSignals.volume = {
      current: vol24h,
      avg7d: avgVol7d,
      multiplier: (vol24h / avgVol7d).toFixed(1),
      isSurge: anomalies.some(a => a.type === 'volume_surge'),
    };
  }

  const currentFr = okxData.fundingRateCurrent;
  const prevFr = historicalState?.lastFr ?? null;
  if (currentFr !== null && currentFr !== undefined) {
    rawSignals.fundingRate = {
      current: currentFr,
      previous: prevFr,
      delta: prevFr !== null ? currentFr - prevFr : null,
      isExtreme: anomalies.some(a => a.type === 'fr_extreme'),
    };
  }

  const oiHistory = okxData.oiHistory || [];
  if (oiHistory.length >= 2) {
    const latestOi = parseFloat(oiHistory[0]?.oiUsd || 0);
    const prevOi = parseFloat(oiHistory[oiHistory.length - 1]?.oiUsd || 0);
    rawSignals.openInterest = {
      current: latestOi,
      changePct: prevOi > 0 ? ((latestOi - prevOi) / prevOi * 100).toFixed(1) : null,
      isSurge: anomalies.some(a => a.type === 'oi_surge'),
    };
  }

  rawSignals.price = {
    current: okxData.ticker?.last || null,
    change24h: okxData.priceChange24h || 0,
    change7d: okxData.priceChange7d || 0,
    isFlash: anomalies.some(a => a.type === 'price_flash'),
  };

  const smAnomaly = anomalies.find(a => a.type === 'smart_money_buy' || a.type === 'smart_money_volume');
  if (smAnomaly?.smartMoneyData || smartMoneySignal) {
    const sm = smAnomaly?.smartMoneyData || smartMoneySignal;
    rawSignals.smartMoney = {
      walletCount: sm.walletCount || 0,
      totalUsd: sm.totalUsd || 0,
      soldRatioPercent: sm.soldRatioPercent,
      marketCapUsd: sm.marketCapUsd,
      holders: sm.holders,
    };
  }

  const newsData = okxData.news || [];
  if (newsData.length > 0) {
    rawSignals.news = {
      count: newsData.length,
      topHeadlines: newsData.slice(0, 3).map(n => n.title),
      hasNegativeEvent: anomalies.some(a => a.type === 'news_event'),
    };
  }

  const sentiment = okxData.sentiment;
  if (sentiment) {
    rawSignals.sentiment = {
      direction: sentiment.sentiment || sentiment.direction,
      score: sentiment.score,
      isReversal: anomalies.some(a => a.type === 'sentiment_reversal'),
    };
  }

  // v3.5: 聪明钱共识数据
  const smConsensusAnomaly = anomalies.find(a => a.consensusData);
  if (smConsensusAnomaly?.consensusData || smConsensus) {
    rawSignals.smConsensus = smConsensusAnomaly?.consensusData || smConsensus;
  }

  // v3.6: 代币安全风险数据
  const rugAnomaly = anomalies.find(a => a.type === 'rug_risk');
  if (rugAnomaly?.tokenRiskData || tokenRisk) {
    const risk = rugAnomaly?.tokenRiskData || tokenRisk;
    rawSignals.tokenRisk = {
      rugRiskScore: risk.rugRiskScore,
      riskLevel: risk.riskLevel,
      isHoneypot: risk.isHoneypot,
      isMintable: risk.isMintable,
      isDumping: risk.isDumping,
      buyTaxes: risk.buyTaxes,
      sellTaxes: risk.sellTaxes,
      riskSummary: risk.riskSummary,
    };
  }

  // v3.6: 新闻密度数据
  const newsAnomaly = anomalies.find(a => a.type === 'news_density');
  if (newsAnomaly?.newsDensityData || newsDensity) {
    const nd = newsAnomaly?.newsDensityData || newsDensity;
    rawSignals.newsDensity = {
      count: nd.count,
      density: nd.density,
      sentimentAcceleration: nd.sentimentAcceleration,
      bullishCount: nd.bullishCount,
      bearishCount: nd.bearishCount,
      topHeadlines: nd.topHeadlines,
    };
  }

  // v3.7: OI/MC 比率
  const oiMcAnomaly = anomalies.find(a => a.type === 'oi_mc_ratio');
  if (oiMcAnomaly) {
    rawSignals.oiMcRatio = {
      ratio: oiMcAnomaly.oiMcRatio,
      severity: oiMcAnomaly.severity,
    };
  }

  // v3.7: 三元操纵模式
  const manipulationAnomaly = anomalies.find(a => a.type === 'fr_oi_price_pattern');
  if (manipulationAnomaly) {
    rawSignals.manipulationPattern = {
      pattern: manipulationAnomaly.manipulationPattern,
      detail: manipulationAnomaly.detail,
    };
  }

  // v3.7: 持有人阶段判断
  const holderPhaseAnomaly = anomalies.find(a => a.type === 'holder_price_diverge');
  if (holderPhaseAnomaly) {
    rawSignals.holderPhase = {
      phase: holderPhaseAnomaly.holderPhase,
      holderChange: holderPhaseAnomaly.rawValue.holderChange,
      priceChange: holderPhaseAnomaly.rawValue.priceChg,
    };
  }

  // v3.7: Vol/Holder 比率
  const volHolderAnomaly = anomalies.find(a => a.type === 'vol_holder_ratio');
  if (volHolderAnomaly) {
    rawSignals.volPerHolder = {
      ratio: volHolderAnomaly.volPerHolder,
      holders: historicalState.holders,
    };
  }

  // v3.8: 跨交易所对比信号
  if (v34ctx.crossExchange?.comparison) {
    const xe = v34ctx.crossExchange;
    rawSignals.crossExchange = {
      priceDivergePct: xe.comparison.maxPriceDivergePct,
      frDivergence: xe.comparison.frDivergence,
      frOpposite: xe.comparison.frOpposite,
      priceConsensus: xe.comparison.priceConsensus,
      flags: xe.comparison.flags,
      bitget: xe.exchanges.bitget ? { price: xe.exchanges.bitget.price, fr: xe.exchanges.bitget.fundingRate } : null,
      binance: xe.exchanges.binance ? { price: xe.exchanges.binance.price, fr: xe.exchanges.binance.fundingRate } : null,
    };
  }

  // statisticalContext
  const volPeers = tier1Peers.map(r => r.okxData?.volume24h || 0).filter(v => v > 0);
  const volStats = avgVol7d > 0
    ? computeDynamicThreshold(vol24h, [avgVol7d], 2)
    : { zScore: 0, mean: 0 };
  const frHistory = okxData.frHistory || okxData.fundingRateHistory || [];
  const frStats = frHistory.length >= 3
    ? computeDynamicThreshold(currentFr || 0, frHistory, 2)
    : { zScore: 0, mean: 0 };

  const statisticalContext = {
    zScore24h: {
      volume: Math.abs(volStats.zScore) > 0 ? volStats.zScore.toFixed(2) : null,
      fundingRate: Math.abs(frStats.zScore) > 0 ? frStats.zScore.toFixed(2) : null,
    },
    percentileVsPeers: percentileAmongPeers(vol24h, volPeers),
    regime: inferMarketRegime(tier1Peers),
    avgVol24h: avgVol7d || vol24h,
    frMean7d: frStats.mean || currentFr,
    signalStrength: anomalies.length,
    maxSingleScore: anomalies.length > 0 ? Math.max(...anomalies.map(a => a.score)) : 0,
  };

  // historicalSimilar: 供 LLM 做类比推理
  return { rawSignals, statisticalContext, historicalSimilar };
}

// ── 主检测函数 ───────────────────────────────────────────────────────

/**
 * 对单个候选代币进行异常检测
 *
 * @param {object} okxData - 预获取的 OKX 数据
 * @param {object} historicalState - 上次扫描的状态（用于对比）
 * @param {object} thresholds - 异常检测阈值配置
 * @param {object} [smartMoneySignal] - 聪明钱信号
 * @param {object} [v34ctx] - v3.4/v3.6 扩展上下文 { historicalSimilar, tier1Peers, smConsensus, tokenRisk, newsDensity }
 * @returns {object} 包含旧字段 + cluePackage 的报告
 */
export function detectAnomalies(okxData, historicalState = {}, thresholds = {}, smartMoneySignal = null, v34ctx = {}) {
  const anomalies = [];

  const checks = [
    checkVolumeAnomaly(okxData, historicalState, thresholds),
    checkFrAnomaly(okxData, historicalState, thresholds),
    checkOiSurge(okxData, historicalState, thresholds),
    checkPriceFlash(okxData, historicalState, thresholds),
    checkSentimentReversal(okxData, historicalState, thresholds),
    checkConcentration(okxData, historicalState, thresholds),
    checkSmartMoneyMove(okxData, historicalState, thresholds, smartMoneySignal),
    checkNewsEvent(okxData, historicalState, thresholds),
  ];

  for (const result of checks) {
    if (result) anomalies.push(result);
  }

  // 规则 9: 跨信号汇聚
  const crossSignal = checkCrossSignal(anomalies, thresholds);
  if (crossSignal) anomalies.push(crossSignal);

  // 规则 10: 高质量聪明钱共识（v3.5）
  const smConsensus = checkHighQualitySMConsensus(v34ctx.smConsensus || null, thresholds);
  if (smConsensus) anomalies.push(smConsensus);

  // 规则 11: Rug 风险检测（v3.6）
  const rugRisk = checkRugRisk(v34ctx.tokenRisk || null, thresholds);
  if (rugRisk) anomalies.push(rugRisk);

  // 规则 12: 新闻密度异常（v3.6）
  const newsDensity = checkNewsDensity(v34ctx.newsDensity || null, thresholds);
  if (newsDensity) anomalies.push(newsDensity);

  // 规则 13: OI/MC 比率异常（v3.7）
  const oiMcAnomaly = checkOiMcRatio(okxData, historicalState, thresholds);
  if (oiMcAnomaly) anomalies.push(oiMcAnomaly);

  // 规则 14: FR×OI×Price 三元操纵模式（v3.7）
  const frOiPriceAnomaly = checkFrOiPricePattern(okxData, historicalState, anomalies);
  if (frOiPriceAnomaly) anomalies.push(frOiPriceAnomaly);

  // 规则 15: 持有人变化 vs 价格背离（v3.7）
  const holderPriceAnomaly = checkHolderPriceDivergence(okxData, historicalState, thresholds);
  if (holderPriceAnomaly) anomalies.push(holderPriceAnomaly);

  // 规则 16: Vol/Holder 比率异常（v3.7）
  const volHolderAnomaly = checkVolHolderRatio(okxData, historicalState, thresholds);
  if (volHolderAnomaly) anomalies.push(volHolderAnomaly);

  // 规则 17: 跨交易所价差/FR 背离（v3.8）
  const crossExchangeAnomaly = checkCrossExchangeDivergence(v34ctx.crossExchange || null);
  if (crossExchangeAnomaly) anomalies.push(crossExchangeAnomaly);

  const totalScore = anomalies.reduce((s, a) => s + a.score, 0);
  const hasCritical = anomalies.some(a => a.severity === 'critical');

  // ── v3.4 新增: cluePackage ──
  const cluePackage = buildCluePackage(
    anomalies, okxData, historicalState, smartMoneySignal,
    v34ctx.historicalSimilar || [], v34ctx.tier1Peers || [],
    v34ctx.smConsensus || null,
    v34ctx.tokenRisk || null,
    v34ctx.newsDensity || null,
    v34ctx,
  );

  const report = {
    // 旧字段（向后兼容）
    symbol: okxData.symbol,
    anomalies,
    anomalyCount: anomalies.length,
    anomalyScore: totalScore,
    hasCritical,
    hasCrossSignal: crossSignal !== null,
    timestamp: new Date().toISOString(),

    // v3.4 新增: 结构化信号包
    cluePackage,
  };

  if (anomalies.length > 0) {
    log.info(`异常检测 [${okxData.symbol}]: ${anomalies.length} 个异常, 得分 ${totalScore}${hasCritical ? ' (含关键)' : ''}`);
  }

  return report;
}

/**
 * 批量检测所有候选
 */
export function batchDetectAnomalies(candidates, historicalStates = {}, config = {}) {
  const thresholds = config.anomalyThresholds || {};
  return candidates.map(c => {
    const okxData = { ...c.okxData, symbol: c.symbol };
    const state = historicalStates[c.symbol] || {};
    return detectAnomalies(okxData, state, thresholds);
  });
}

/**
 * 过滤出需要 Tier 2 深度扫描的候选
 */
export function filterTier2Candidates(anomalyResults, threshold = 3) {
  return anomalyResults.filter(r => r.anomalyCount >= threshold || r.hasCritical || r.hasCrossSignal);
}

/**
 * 导出工具函数供其他模块使用
 */
export { computeDynamicThreshold, percentileAmongPeers, inferMarketRegime };
