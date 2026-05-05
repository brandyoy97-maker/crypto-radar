/**
 * event-reasoner.js — LLM 智能推理引擎（v3.4）
 *
 * 核心升级: Chain-of-Thought + Few-Shot + Self-Critique
 * 5 步推理: 市场周期 → 信号融合 → 历史类比 → 风险概率 → 自我质疑
 *
 * 输入: cluePackage（rawSignals + statisticalContext + historicalSimilar）
 * 输出: shouldPush + confidenceScore + CoT 思考过程 + 结构化分析
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from './logger.js';
import { getLessons } from './reviewer.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const log = createLogger('reasoner');

const USAGE_FILE = resolve(__dirname, '..', 'data', 'claude-usage.json');
const LESSONS_FILE = resolve(__dirname, '..', 'data', 'lessons.json');

// ── 月度调用预算管理 ──────────────────────────────────────────────────

function getUsage() {
  try {
    if (existsSync(USAGE_FILE)) {
      const data = JSON.parse(readFileSync(USAGE_FILE, 'utf-8'));
      const currentMonth = new Date().toISOString().slice(0, 7);
      if (data.month === currentMonth) return data;
    }
  } catch { /* ignore */ }
  return { month: new Date().toISOString().slice(0, 7), calls: 0 };
}

function saveUsage(data) {
  try {
    const dir = resolve(__dirname, '..', 'data');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(USAGE_FILE, JSON.stringify(data, null, 2), 'utf-8');
  } catch (err) {
    log.warn('保存 LLM 用量失败:', err.message);
  }
}

export function canCallClaude(config = {}) {
  if (!config.apiKey) return false;
  const usage = getUsage();
  return usage.calls < (config.maxMonthlyCalls || 500);
}

export function getLLMUsage() {
  return getUsage();
}

function recordCall() {
  const usage = getUsage();
  usage.calls += 1;
  saveUsage(usage);
  log.debug(`LLM 本月调用: ${usage.calls}`);
}

// ── 规则兜底推理（LLM 不可用时）────────────────────────────────────

const EVENT_PATTERNS = [
  { name: '做市商故障', keywords: ['volume_surge', 'price_flash'], label: '异常波动' },
  { name: '逼空前兆', keywords: ['fr_extreme', 'oi_surge'], label: '逼空信号' },
  { name: '钱包集群操纵', keywords: ['concentration', 'oi_surge'], label: '操纵风险' },
  { name: '团队/项目退出', keywords: ['news_event', 'sentiment_reversal'], label: '项目风险' },
  { name: '黑客攻击', keywords: ['news_event', 'price_flash'], label: '安全事件' },
  { name: '聪明钱布局', keywords: ['smart_money', 'volume_surge'], label: '资金异动' },
  { name: '市场操纵信号', keywords: ['cross_signal'], label: '多信号汇聚' },
  { name: '链上操纵', keywords: ['on_chain_manipulation'], label: '链上操纵' },
  { name: '代币安全风险', keywords: ['rug_risk'], label: 'Rug风险' },
  { name: '新闻爆发', keywords: ['news_density', 'news_event'], label: '消息驱动' },
  { name: '系统性操纵', keywords: ['fr_oi_price_pattern', 'oi_mc_ratio'], label: '操纵预警' },
  { name: '数据盘操纵', keywords: ['oi_mc_ratio', 'rug_risk', 'concentration'], label: '操纵预警' },
  { name: '庄家出货', keywords: ['holder_price_diverge', 'vol_holder_ratio'], label: '操纵预警' },
];

export function ruleBasedReasoning(anomalyReport) {
  const anomalyTypes = new Set(anomalyReport.anomalies.map(a => a.type));
  const matched = [];

  for (const pattern of EVENT_PATTERNS) {
    const matchCount = pattern.keywords.filter(k =>
      anomalyTypes.has(k) || (k === 'cross_signal' && anomalyReport.hasCrossSignal)
    ).length;
    if (matchCount >= Math.ceil(pattern.keywords.length / 2)) {
      matched.push(pattern);
    }
  }

  const label = matched.length > 0 ? matched[0].label : '异常监控';
  const anomalyDetails = anomalyReport.anomalies.map(a => a.detail).join('；');

  return {
    shouldPush: anomalyReport.anomalyScore >= 6,
    title: `【妖币预警】${anomalyReport.symbol} ${label}`,
    analysis: [
      `触发原因: 检测到 ${anomalyReport.anomalyCount} 个异常信号`,
      `关键指标: ${anomalyDetails}`,
      `风险提示: ${matched.length > 0 ? matched.map(m => m.name).join('、') : '需持续观察'}`,
    ].join('\n\n'),
    conclusion: matched.length > 0 ? `${matched[0].name}模式匹配，建议密切关注` : '信号不足以确认具体事件',
    confidence: matched.length > 0 ? Math.min(0.9, 0.5 + matched.length * 0.1) : 0.3,
    urgency: anomalyReport.hasCritical ? 'critical' : 'medium',
    confidenceScore: matched.length > 0 ? 50 + matched.length * 10 : 30,
    cotTrace: ['[兜底模式] LLM 不可用，使用规则引擎推理'],
  };
}

// ── Few-Shot 示例构建 ───────────────────────────────────────────────

/**
 * 从推送历史构建 Few-Shot 示例（v3.4）
 * 筛选有事后表现的案例，分为成功预测和假阳性两类
 */
function buildFewShotExamples(pushHistory = []) {
  if (!pushHistory || pushHistory.length < 2) return '';

  // 按事后涨跌分类
  const cases = pushHistory
    .filter(p => p.postAlert24hChg !== undefined)
    .slice(-10);

  if (cases.length === 0) {
    // 没有事后数据时用原始记录模拟
    const recent = pushHistory.slice(-5);
    return recent.map(p =>
      `示例: ${p.symbol} | ${p.title}\n推送时: 价格$${p.price || '?'} FR${((p.fundingRate || 0) * 100).toFixed(4)}% 异常分${p.anomalyScore || '?'} | 结论: ${p.conclusion}`
    ).join('\n\n');
  }

  const winners = cases.filter(p => Math.abs(p.postAlert24hChg) > 10);
  const falsePositives = cases.filter(p => Math.abs(p.postAlert24hChg) < 3);

  let examples = '';
  if (winners.length > 0) {
    examples += '### 成功预测案例:\n' + winners.slice(0, 3).map(p =>
      `${p.symbol}: 推送时$${p.price} → 24h${p.postAlert24hChg > 0 ? '+' : ''}${p.postAlert24hChg.toFixed(1)}% | ${p.conclusion}`
    ).join('\n');
  }
  if (falsePositives.length > 0) {
    examples += '\n\n### 假阳性案例（需警惕）:\n' + falsePositives.slice(0, 2).map(p =>
      `${p.symbol}: 推送时$${p.price} → 24h${p.postAlert24hChg > 0 ? '+' : ''}${p.postAlert24hChg.toFixed(1)}%（波动不大）| ${p.conclusion}`
    ).join('\n');
  }
  return examples;
}

// ── DeepSeek LLM 推理（v3.4 CoT 版）────────────────────────────────

/**
 * 调用 DeepSeek v4 生成 5 步 CoT 分析 + 推送判定
 *
 * @param {object} anomalyReport - 异常报告（含 cluePackage）
 * @param {object} marketContext - 市场数据上下文
 * @param {object} config - LLM 配置
 * @param {object} smartMoneyContext - 聪明钱信号上下文
 * @param {object} extendedContext - { pushHistory, onChainAnalysis, verificationData }
 */
export async function reasonAboutEvents(anomalyReport, marketContext = {}, config = {}, smartMoneyContext = null, extendedContext = null) {
  if (!canCallClaude(config)) {
    log.info('LLM 预算已用尽或未配置，使用规则兜底');
    return ruleBasedReasoning(anomalyReport);
  }

  // ── 提取 cluePackage（v3.4 核心输入）──
  const cp = anomalyReport.cluePackage || {};
  const raw = cp.rawSignals || {};
  const stats = cp.statisticalContext || {};
  const similar = cp.historicalSimilar || [];

  // 基础市场数据（兜底：当 cluePackage 缺失时从 marketContext 取）
  const price = marketContext.price || raw.price?.current || '?';
  const chg24h = marketContext.priceChange24h ?? raw.price?.change24h ?? 0;
  const fr = marketContext.fundingRate ?? raw.fundingRate?.current ?? null;
  const oi = marketContext.oi ?? raw.openInterest?.current ?? 0;
  const vol = marketContext.volume24h ?? raw.volume?.current ?? 0;

  const anomalyList = anomalyReport.anomalies.map(a =>
    `- ${a.type}: ${a.detail}`
  ).join('\n');

  // ── 信号详情 section ──
  const signalSection = Object.entries(raw).length > 0
    ? '\n## 结构化信号数据 (cluePackage)\n```json\n' + JSON.stringify(raw, null, 2) + '\n```'
    : '';

  // ── 统计上下文 section ──
  const statsSection = stats.regime
    ? `\n## 统计上下文\n- 市场周期: ${stats.regime}\n- 成交量 z-score: ${stats.zScore24h?.volume || 'N/A'}\n- FR z-score: ${stats.zScore24h?.fundingRate || 'N/A'}\n- 同辈百分位: ${stats.percentileVsPeers || 'N/A'}%\n- 信号强度: ${stats.signalStrength} 条, 最高单条 ${stats.maxSingleScore} 分`
    : '';

  // ── 聪明钱 section ──
  const smData = anomalyReport.anomalies.find(a => a.smartMoneyData)?.smartMoneyData
    || smartMoneyContext;
  const hasSmartMoney = anomalyReport.anomalies.some(a =>
    a.type === 'smart_money_buy' || a.type === 'smart_money_volume'
  );
  let smartMoneySection = '';
  if (hasSmartMoney || smData) {
    const sm = smData || {};
    const soldInfo = sm.soldRatioPercent !== undefined ? `\n- 已卖出比例: ${sm.soldRatioPercent}%（<30% 说明大部分仍持有）` : '';
    const mcapInfo = sm.marketCapUsd ? `\n- 市值: $${(sm.marketCapUsd / 1e3).toFixed(0)}K` : '';
    const holdersInfo = sm.holders ? `\n- 持有人数: ${sm.holders}` : '';
    smartMoneySection = `
## ⚠️ 聪明钱信号（最核心 alpha）
${sm.walletCount ? `- ${sm.walletCount} 个聪明钱地址同时买入` : '- 有聪明钱买入信号'}
${sm.totalUsd ? `- 累计买入: $${(sm.totalUsd / 1e3).toFixed(0)}K` : ''}${soldInfo}${mcapInfo}${holdersInfo}`;
  }

  // ── v3.5: 聪明钱共识数据 section ──
  const smConsensusData = raw.smConsensus || extendedContext?.smConsensus;
  let smConsensusSection = '';
  if (smConsensusData) {
    const c = smConsensusData;
    smConsensusSection = `
## 🧠 聪明钱共识分析（v3.5 高级信号）
- 资金加权多头比: ${c.weightedLongRatio !== null ? c.weightedLongRatio + '%' : 'N/A'}
- 简单多空比: ${c.longRatio !== null ? c.longRatio + '%' : 'N/A'}（买入信号数/总信号数）
- SM 平均胜率: ${c.avgTraderWinRate !== null ? c.avgTraderWinRate + '%' : 'N/A'}
- 高胜率交易员(≥70%): ${c.highWinRateTraderCount || 0} 个
- 持仓 SM 数量: ${c.holdingTraderCount || 0} / ${c.totalTraderCount || 0}
- 资金净流入: $${((c.capitalFlow || 0) / 1000).toFixed(0)}K
- SM 平均入场价: ${c.avgEntryPrice ? '$' + c.avgEntryPrice.toPrecision(4) : 'N/A'}
- 信号笔数: 买入 ${c.buySignalCount || 0} / 卖出 ${c.sellSignalCount || 0} / 总 ${c.signalCount || 0}`;
  }

  // ── 新闻 section ──
  const newsData = marketContext.news || [];
  const newsSection = newsData.length > 0
    ? '\n## 新闻/消息面\n' + newsData.slice(0, 5).map(n => {
        const s = n.ccySentiments?.[0]?.sentiment || 'neutral';
        return `- [${s}] ${n.title || n.content?.slice(0, 80) || ''}`;
      }).join('\n')
    : '';

  // ── v3.6: Token 安全风险 section ──
  const tokenRiskData = raw.tokenRisk || extendedContext?.tokenRisk;
  let tokenRiskSection = '';
  if (tokenRiskData) {
    const r = tokenRiskData;
    const flags = [];
    if (r.isHoneypot) flags.push('⚠️ 蜜罐');
    if (r.isMintable) flags.push('⚠️ 可增发');
    if (r.isDumping) flags.push('🚨 跑路中');
    if (r.isFakeLiquidity) flags.push('⚠️ 假流动性');
    if (r.isCounterfeit) flags.push('⚠️ 仿冒币');
    if ((r.buyTaxes || 0) > 5) flags.push(`买税${r.buyTaxes}%`);
    if ((r.sellTaxes || 0) > 5) flags.push(`卖税${r.sellTaxes}%`);
    tokenRiskSection = `
## 🔒 代币安全检测（v3.6）
- 风险评分: ${r.rugRiskScore}/100 (${r.riskLevel})
${flags.length > 0 ? '- 安全标记: ' + flags.join(' | ') : '- 安全标记: 无明显风险'}
${r.riskSummary ? '- 摘要: ' + r.riskSummary : ''}
${r.rugRiskScore >= 40 ? '\n⚠️ 高风险！如果用户持有此代币，务必在结论中明确警告。' : ''}`;
  }

  // ── v3.6: 新闻密度 section ──
  const newsDensityData = raw.newsDensity || extendedContext?.newsDensity;
  let newsDensitySection = '';
  if (newsDensityData && newsDensityData.count > 0) {
    const nd = newsDensityData;
    const direction = nd.sentimentAcceleration > 0 ? '看多' : nd.sentimentAcceleration < 0 ? '看空' : '中性';
    newsDensitySection = `
## 📰 新闻密度分析（v3.6）
- 近${nd.windowHours}h新闻: ${nd.count}条 (密度 ${nd.density}条/h)
- 情绪倾向: ${direction} (bullish ${nd.bullishCount} / bearish ${nd.bearishCount})
- 情绪加速: ${nd.sentimentAcceleration > 0 ? '+' : ''}${nd.sentimentAcceleration}%
${nd.topHeadlines?.length > 0 ? '- 头条: ' + nd.topHeadlines.map(h => h.title).join(' | ') : ''}`;
  }

  // ── 情绪 section ──
  const sentimentData = marketContext.sentiment;
  const sentimentSection = sentimentData
    ? `\n## 情绪数据\n- 综合: ${sentimentData.sentiment || sentimentData.direction || 'N/A'}\n- 得分: ${sentimentData.score || 'N/A'}`
    : '';

  // ── v3.7: 方向评分 section ──
  const dirScore = extendedContext?.directionalScore;
  let directionScoreSection = '';
  if (dirScore) {
    const lines = [`## 🧭 方向评分 (v3.7 多因子)`, `- 综合评分: ${dirScore.score > 0 ? '+' : ''}${dirScore.score} (${dirScore.label})`, `- 逼空燃料: ${dirScore.squeezeFuel.detected ? `✅ ${dirScore.squeezeFuel.strength}` : '❌ 无'}`];
    if (dirScore.riskModifier) lines.push(`- 风险衰减: ×${dirScore.riskModifier}`);
    lines.push('- 因子分解:');
    for (const [factor, detail] of Object.entries(dirScore.breakdown)) {
      if (detail.contribution !== 0 || detail.signal !== '无数据') {
        const sign = detail.contribution > 0 ? '+' : '';
        lines.push(`  ${factor}: ${sign}${detail.contribution} (${detail.signal})`);
      }
    }
    directionScoreSection = lines.join('\n');
  }

  // ── 推送历史 section ──
  const pushHistory = extendedContext?.pushHistory || [];
  const pushCount = pushHistory.length;
  const pushHistorySection = pushCount > 0
    ? `\n## 历史推送 (${pushCount} 次)\n` + pushHistory.slice(0, 3).map((p, i) =>
        `- 第${i + 1}次 (${new Date(p.timestamp).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}): ${p.title || p.conclusion} | 价格$${p.price || '?'} | FR${((p.fundingRate || 0) * 100).toFixed(4)}%`
      ).join('\n')
    : '';

  // ── 链上操纵 section ──
  const onChainAnalysis = extendedContext?.onChainAnalysis;
  const onChainSection = onChainAnalysis
    ? `\n## 链上操纵分析\n- 可疑程度: ${onChainAnalysis.suspicion ? '⚠️ 高度可疑' : '正常'}\n${onChainAnalysis.evidence ? '- 证据: ' + onChainAnalysis.evidence : ''}`
    : '';

  // ── 历史类比 section（v3.4 新增）──
  const similarSection = similar.length > 0
    ? '\n## 历史类似案例\n' + similar.map(s =>
        `- ${s.symbol}: 异常分${s.anomalyScore || '?'} | 推送结论: ${s.conclusion || '?'} | 24h表现: ${s.postAlert24hChg !== undefined ? (s.postAlert24hChg > 0 ? '+' : '') + s.postAlert24hChg.toFixed(1) + '%' : '未知'}`
      ).join('\n')
    : '';

  // ── Few-Shot 示例（v3.4）──
  const fewShotSection = buildFewShotExamples(pushHistory);

  // ── 历史教训（v3.6 复盘学习）──
  let lessonsSection = '';
  try {
    const lessonsData = getLessons();
    if (lessonsData?.lessons?.length > 0) {
      const lessonLines = lessonsData.lessons
        .filter(l => l.confidence === 'high' || l.confidence === 'medium')
        .slice(-8)
        .map(l => `- [${l.confidence}] ${l.rule} (命中率 ${typeof l.hitRate === 'number' ? (l.hitRate * 100).toFixed(0) + '%' : l.hitRate}, 样本 ${l.sampleSize || '?'})${l.action ? ' → ' + l.action : ''}`)
        .join('\n');
      if (lessonLines) {
        lessonsSection = `\n## 从过去的错误中学习 (自动复盘)\n${lessonLines}`;
        if (lessonsData.strategySuggestion) {
          lessonsSection += `\n\n策略改进方向: ${lessonsData.strategySuggestion}`;
        }
      }
    }
  } catch { /* lessons.json 不存在或损坏，跳过 */ }

  // ── 验证数据 section ──
  const verificationData = extendedContext?.verificationData;
  let verificationSection = '';
  if (verificationData) {
    const parts = [];
    if (verificationData.frHistory?.length > 0) {
      parts.push(`FR 历史趋势 (近 ${verificationData.frHistory.length} 期): ${verificationData.frHistory.map(f => `${(f.rate * 100).toFixed(4)}%`).join(' → ')}`);
    }
    if (verificationData.oiTrend?.length > 0) {
      parts.push(`OI 变化趋势: ${verificationData.oiTrend.map(o => `$${(o.oiUsd / 1e6).toFixed(1)}M(${o.deltaPct > 0 ? '+' : ''}${o.deltaPct?.toFixed(1)}%)`).join(' → ')}`);
    }
    if (verificationData.intradayMoves?.length > 0) {
      parts.push(`5分钟 K 线异动:\n${verificationData.intradayMoves.map(m => '  - ' + m).join('\n')}`);
    }
    if (verificationData.orderbook) {
      parts.push(`订单簿深度: 买1-5 ${verificationData.orderbook.bidDepth5} | 卖1-5 ${verificationData.orderbook.askDepth5} | 买卖比 ${verificationData.orderbook.bidAskRatio}`);
    }
    if (verificationData.smTrades?.length > 0) {
      parts.push(`聪明钱近期交易:\n${verificationData.smTrades.map(t => `  - ${t.wallet} ${t.type} $${t.amountUsd} @ ${t.time}`).join('\n')}`);
    }
    if (verificationData.additionalNews?.length > 0) {
      parts.push(`补充新闻:\n${verificationData.additionalNews.map(n => `  - [${n.sentiment}] ${n.title}`).join('\n')}`);
    }
    if (verificationData.sentimentTrend?.length > 0) {
      parts.push(`情绪趋势: ${verificationData.sentimentTrend.map(s => `${s.sentiment}(${s.score})`).join(' → ')}`);
    }
    if (parts.length > 0) {
      verificationSection = '\n## 🔍 验证数据（第二轮深度分析）\n' + parts.join('\n\n');
    }
  }

  const isFirstPass = !verificationData;

  // ── v3.7: 操纵模式知识注入 ──
  const hasManipulationSignal = anomalyReport.anomalies.some(a =>
    a.type === 'fr_oi_price_pattern' || a.type === 'oi_mc_ratio'
    || a.type === 'holder_price_diverge' || a.type === 'vol_holder_ratio'
  );
  const manipulationKnowledge = hasManipulationSignal ? `
## 操纵模式参考知识（客观市场机制）
1. **OI/MC比率**: OI > MC 意味着衍生品持仓超过现货市值，合约端主导定价。极端比率(>1.5x)常见于高控盘妖币。
2. **FR武器化**: 庄家通过现货控盘制造极端FR，让空头持续失血。案例: TRB、ALPACA、MYX。
3. **数据盘操纵**: 高FDV + 低流通 + 筹码集中 = 为操纵而生的结构。操纵路径: 现货控盘 → 指数价格污染 → 合约端收割。
4. **阶段判断**: 持有人增长远超价格上涨 = 出货阶段; 价格涨但持有人不增 = 自拉自演; 价格跌但持有人不减 = 散户被套。
5. **Vol/Holder异常**: 人均交易额异常高 = 少数地址对倒刷量。
6. **XYZ圆锥模型**: Meme市值需要底面积(社区共识×传播节点)支撑，没有底面积的资金高度只是"针"。
请用这些知识辅助判断，但不要武断下结论，要基于具体数据说话。
` : '';

  // ── 核心 Prompt ──
  // 不再强迫 5 步格式。给 LLM 原始数据 + 自由思考空间 + 输出结构。
  const prompt = `你是一个实战派的加密货币分析师，风格像 @lookonchain：用数据说话，给出明确结论，不做模糊分析。

## ${anomalyReport.symbol} 实时数据
价格 $${price} | 24h ${chg24h.toFixed(1)}% | FR ${fr !== null ? (fr * 100).toFixed(4) + '%/8h' : 'N/A'} | OI $${(oi / 1e6).toFixed(1)}M | 成交量 $${(vol / 1e6).toFixed(1)}M

## 触发的异常 (${anomalyReport.anomalyCount} 个, 得分 ${anomalyReport.anomalyScore})
${anomalyList}
${signalSection}${statsSection}${smartMoneySection}${smConsensusSection}${newsSection}${tokenRiskSection}${newsDensitySection}${directionScoreSection}${sentimentSection}${pushHistorySection}${onChainSection}${similarSection}${verificationSection}

${fewShotSection ? '## 历史参考\n' + fewShotSection : ''}
${lessonsSection}
${manipulationKnowledge}

## ${isFirstPass ? '分析这些数据，给出你的判断。' : '第二轮验证：结合新数据确认或修正你的首轮结论。'}

## 你的思考过程（先想再写结论）
1. 这些信号组合在一起说明了什么？是真正的异动还是噪音？
2. 如果有聪明钱/共识数据，它们是在低位建仓还是高位追涨？
3. 最可能出错的地方是什么？
4. 24h 内最可能的走势？

## 输出（纯 JSON，无 markdown）
{
  "thinking": "你的自由推理过程（2-4句话，用交易者语言）",
  "should_push": true/false,
  "confidence_score": 0-100,
  "title": "【标识】SYMBOL 结论（8字内）",
  "trigger": "触发原因（一句话，含具体数据）",
  "key_metrics": "关键指标（价格/涨跌/FR/OI，带对比数据）",
  "catalyst": "催化剂（新闻/事件，无则写'暂无'）",
  "risk_warning": "风险提示+操作建议（直白具体）",
  "conclusion": "一句话结论",
  "expected_move": "24h 预期走势",
  "direction_score": -100到+100的整数(正=偏多,负=偏空,你可以在系统评分基础上微调±20，但不要翻转方向)",
  "operation_suggestion": "操作建议",
  "phase_assessment": "阶段判定",
  "changes_vs_last": "与上次对比",
  "urgency": "critical/high/medium/low"
}

## 推送判定
- push 的条件: 信号有实质性含义（不是噪音）、有可操作的交易建议、信息对决策有增量价值
- 不 push: 信号轻微/矛盾/没有明确的交易含义
- 有 SM 共识或链上操纵时优先 push`;

  // 温度调高让输出更多样化
  const temperature = isFirstPass ? 0.4 : 0.3;

  const baseUrl = config.baseUrl || 'https://api.deepseek.com/v1';

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model || 'deepseek-v4-pro',
        max_tokens: 2000,
        messages: [{ role: 'user', content: prompt }],
        temperature,
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      log.warn(`DeepSeek API 错误: ${response.status} ${errText.slice(0, 100)}`);
      return ruleBasedReasoning(anomalyReport);
    }

    const result = await response.json();
    const text = result.choices?.[0]?.message?.content || '';

    let parsed;
    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
    } catch {
      parsed = null;
    }

    recordCall();

    if (parsed) {
      // 构建 CoT 轨迹（供 Dashboard 展示）
      const cotTrace = [];
      if (parsed.thinking) {
        cotTrace.push(`[分析推理] ${parsed.thinking}`);
      }
      // 兼容旧格式
      if (parsed.cot) {
        if (parsed.cot.step1_regime) cotTrace.push(`[市场周期] ${parsed.cot.step1_regime}`);
        if (parsed.cot.step2_signal_fusion) cotTrace.push(`[信号融合] ${parsed.cot.step2_signal_fusion}`);
        if (parsed.cot.step5_self_critique) cotTrace.push(`[自我质疑] ${parsed.cot.step5_self_critique}`);
      }

      log.info(`DeepSeek v3.4: ${parsed.title} | push=${parsed.should_push} | conf=${parsed.confidence_score} | ${parsed.conclusion}`);

      return {
        shouldPush: parsed.should_push ?? true,
        title: parsed.title || `【妖币预警】${anomalyReport.symbol}`,
        analysis: [
          `触发原因: ${parsed.trigger || '异常信号触发'}`,
          `关键指标: ${parsed.key_metrics || ''}`,
          `消息面: ${parsed.catalyst || '暂无'}`,
          `风险提示: ${parsed.risk_warning || ''}`,
          parsed.phase_assessment ? `阶段分析: ${parsed.phase_assessment}` : '',
          parsed.operation_suggestion ? `操作建议: ${parsed.operation_suggestion}` : '',
          parsed.changes_vs_last ? `与上次对比: ${parsed.changes_vs_last}` : '',
        ].filter(Boolean).join('\n\n'),
        conclusion: parsed.conclusion || '',
        confidence: (parsed.confidence_score || 50) / 100,
        urgency: parsed.urgency || 'medium',
        phaseAssessment: parsed.phase_assessment || '',
        operationSuggestion: parsed.operation_suggestion || '',
        changesVsLast: parsed.changes_vs_last || '',
        // v3.4 新字段
        confidenceScore: parsed.confidence_score || 50,
        cotTrace,
        analogousCases: parsed.analogous_cases || [],
        regimeContext: parsed.regime_context || '',
        expectedMove: parsed.expected_move || '',
        // v3.5 新字段
        smartMoneyConsensus: parsed.smart_money_consensus || '',
        qualityScore: parsed.quality_score || null,
        trendContext: parsed.trend_context || '',
        expectedMove: parsed.expected_move || '',
        // v3.7 方向评分
        directionScore: parsed.direction_score ?? dirScore?.score ?? 0,
        llmRaw: text,
      };
    }

    return ruleBasedReasoning(anomalyReport);
  } catch (err) {
    log.warn('DeepSeek API 调用失败:', err.message);
    return ruleBasedReasoning(anomalyReport);
  }
}
