/**
 * scoring-engine.js — 妖币评分引擎（核心模块）
 *
 * 整合四大评分模块，对候选代币进行完整评估:
 *   模块 A: 链上与聪明钱信号 (30 分)
 *   模块 B: 社媒与热度信号 (25 分)
 *   模块 C: 衍生品逼空前兆 (30 分) → 调用 squeeze-analyzer
 *   模块 D: 控筹风险 (±15 分) → 调用 cluster-analyzer
 *
 * 总分 = A + B + C + D，评级 S/A/B/C
 * 同时自动判定生命周期阶段: Pre-Breakout / Breakout / Mania / Exhaustion
 */

import { createLogger } from './logger.js';
import * as okx from './okx-fetcher.js';
import * as surf from './surf-fetcher.js';
import { analyzeSqueeze } from './squeeze-analyzer.js';
import { analyzeClusters, scoreConcentrationRisk } from './cluster-analyzer.js';
import { fetchCrossExchangeData, recalibrateCrossExchange } from './exchange-fetcher.js';
import * as cache from './cache.js';

// ── 常见代币合约地址（避免重复查询 SQL）─────────────────────────────
const KNOWN_ADDRESSES = {
  'PEPE': '0x6982508145454Ce325dDbE47a25d4ec3d2311933',
  'SHIB': '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE',
  'FLOKI': '0xcf0C122c6b73ff809C693DB761e7BaeBe62b6a2E',
  'BONK': null, // Solana
  'WIF': null,  // Solana
  'DOGE': null, // 原生链
  'MEME': '0xb9bEf531Ee74E56b0B1EBe8eA4CE1e49b4848E69',
};

const log = createLogger('scorer');

// ── 评级 ─────────────────────────────────────────────────────────────

/**
 * 根据总分和可配置阈值返回评级
 */
function getGrade(score, gradeThresholds = {}) {
  const S = gradeThresholds.S ?? 80;
  const A = gradeThresholds.A ?? 60;
  const B = gradeThresholds.B ?? 40;
  if (score >= S) return 'S';
  if (score >= A) return 'A';
  if (score >= B) return 'B';
  return 'C';
}

// ── 模块 A: 链上与聪明钱信号 (30 分) ────────────────────────────────

/**
 * 评估链上指标
 *
 * @param {object} data - 已获取的数据
 * @param {Array} data.holders - Token holders 数据
 * @param {Array} data.dexTrades - DEX 交易数据
 * @param {Array} data.smartMoneyLabels - 聪明钱标签
 * @param {object} data.dexAggregated - DEX 聚合统计
 * @returns {{ score: number, maxScore: number, details: object, smartMoneyPresent: boolean }}
 */
function scoreOnChain(data) {
  const result = {
    score: 0,
    maxScore: 30,
    details: {},
    smartMoneyPresent: false,
  };

  // A1. Holder 增长率 (0~5 分)
  // 实际计算需要对比历史数据，这里简化为基于当前数据估算
  const holderCount = data.holders?.length || 0;
  if (holderCount > 10000) result.score += 5;
  else if (holderCount > 5000) result.score += 4;
  else if (holderCount > 1000) result.score += 3;
  else if (holderCount > 500) result.score += 2;
  result.details.holderCount = holderCount;

  // A2. DEX 交易量活跃度 (0~5 分)
  const dexTradeCount = data.dexTrades?.length || 0;
  const dexVolume = data.dexTrades?.reduce((sum, t) => sum + (parseFloat(t.amount_usd) || 0), 0) || 0;
  if (dexVolume > 5_000_000) result.score += 5;
  else if (dexVolume > 1_000_000) result.score += 4;
  else if (dexVolume > 500_000) result.score += 3;
  else if (dexVolume > 100_000) result.score += 2;
  result.details.dexVolume24h = dexVolume;

  // A3. 聪明钱买入 (0~5 分)
  const smartMoneyLabels = data.smartMoneyLabels || [];
  const whaleAddresses = smartMoneyLabels.filter(l =>
    (l.labels || []).some(label =>
      /whale|fund|smart.?money|early.?adopter|mev/i.test(label)
    )
  );
  result.smartMoneyPresent = whaleAddresses.length > 0;
  if (whaleAddresses.length >= 5) result.score += 5;
  else if (whaleAddresses.length >= 3) result.score += 4;
  else if (whaleAddresses.length >= 2) result.score += 3;
  else if (whaleAddresses.length >= 1) result.score += 1;
  result.details.smartMoneyCount = whaleAddresses.length;

  // A4. DEX 活跃地址趋势 (0~5 分)
  const dexAgg = data.dexAggregated || [];
  if (dexAgg.length >= 3) {
    const recentTraders = dexAgg[0]?.active_traders || 0;
    const prevTraders = dexAgg[2]?.active_traders || 1;
    const growthRate = (recentTraders - prevTraders) / Math.max(prevTraders, 1);
    if (growthRate > 0.4) result.score += 5;
    else if (growthRate > 0.2) result.score += 3;
    else if (growthRate > 0) result.score += 2;
    result.details.activeTraderGrowth = `${(growthRate * 100).toFixed(1)}%`;
  }

  // A5. 大单占比 (0~5 分)
  const largeTrades = data.dexTrades?.filter(t => (parseFloat(t.amount_usd) || 0) > 100_000) || [];
  const largeTradeRatio = dexTradeCount > 0 ? largeTrades.length / dexTradeCount : 0;
  if (largeTradeRatio > 0.2) result.score += 5;
  else if (largeTradeRatio > 0.1) result.score += 3;
  else if (largeTradeRatio > 0.05) result.score += 2;
  result.details.largeTradeRatio = `${(largeTradeRatio * 100).toFixed(1)}%`;

  // A6. Top 50 集中度变化 (0~5 分)
  const top50 = (data.holders || []).slice(0, 50);
  const top50Pct = top50.reduce((sum, h) => sum + (parseFloat(h.percentage) || 0), 0);
  if (top50Pct < 30) result.score += 5;
  else if (top50Pct < 40) result.score += 3;
  else if (top50Pct < 50) result.score += 1;
  result.details.top50Concentration = `${top50Pct.toFixed(1)}%`;

  log.debug(`链上评分: ${result.score}/30`, result.details);
  return result;
}

// ── 模块 B: 社媒与热度信号 (25 分) ──────────────────────────────────

/**
 * 评估社媒指标
 *
 * @param {object} data
 * @param {object} data.sentiment - 情绪数据
 * @param {Array} data.mindshareHistory - Mindshare 时序数据
 * @param {object} data.mindshareRank - Mindshare 排名
 * @param {Array} data.smartFollowerHistory - Smart Follower 历史数据
 * @param {Array} data.socialPosts - 社交帖子搜索结果
 * @returns {{ score: number, maxScore: number, details: object }}
 */
function scoreSocial(data) {
  const result = {
    score: 0,
    maxScore: 25,
    details: {},
  };

  // B1. Mindshare 排名跃升 (0~5 分)
  const rank = data.mindshareRank?.rank || data.mindshareRank?.position;
  if (rank !== undefined) {
    if (rank <= 10) result.score += 5;
    else if (rank <= 30) result.score += 4;
    else if (rank <= 50) result.score += 3;
    else if (rank <= 100) result.score += 2;
    result.details.mindshareRank = rank;
  }

  // B2. Mindshare 增长趋势 (0~5 分)
  const msHistory = data.mindshareHistory || [];
  if (msHistory.length >= 2) {
    const latest = msHistory[0]?.value || msHistory[0]?.mindshare || 0;
    const prev = msHistory[msHistory.length - 1]?.value || msHistory[msHistory.length - 1]?.mindshare || 0;
    const growth = prev > 0 ? ((latest - prev) / prev) * 100 : 0;
    if (growth > 50) result.score += 5;
    else if (growth > 20) result.score += 4;
    else if (growth > 10) result.score += 3;
    else if (growth > 0) result.score += 1;
    result.details.mindshareGrowth = `${growth.toFixed(1)}%`;
  }

  // B3. Smart Follower 增长 (0~4 分)
  const sfHistory = data.smartFollowerHistory || [];
  if (sfHistory.length >= 2) {
    const latest = sfHistory[0]?.count || sfHistory[0]?.smart_followers || 0;
    const prev = sfHistory[sfHistory.length - 1]?.count || sfHistory[sfHistory.length - 1]?.smart_followers || 0;
    const growth = prev > 0 ? ((latest - prev) / prev) * 100 : 0;
    if (growth > 20) result.score += 4;
    else if (growth > 10) result.score += 3;
    else if (growth > 0) result.score += 1;
    result.details.smartFollowerGrowth = `${growth.toFixed(1)}%`;
  }

  // B4. 情绪指数 (0~4 分)
  const sentiment = data.sentiment?.sentiment || data.sentiment?.score;
  if (sentiment !== undefined) {
    const s = parseFloat(sentiment);
    // 情绪 60-80 为最佳（看好但未极度贪婪）
    if (s >= 60 && s <= 80) result.score += 4;
    else if (s >= 40 && s < 60) result.score += 3;
    else if (s > 80) result.score += 1; // 极度贪婪反而扣分
    else result.score += 2;
    result.details.sentiment = s;
  }

  // B5. 社交提及量 (0~4 分)
  const postCount = data.socialPosts?.length || 0;
  if (postCount > 100) result.score += 4;
  else if (postCount > 50) result.score += 3;
  else if (postCount > 20) result.score += 2;
  else if (postCount > 5) result.score += 1;
  result.details.socialPostCount = postCount;

  // B6. 恐惧贪婪指数 (0~3 分)
  const fgi = data.fearGreedIndex;
  if (fgi !== undefined) {
    if (fgi < 25) result.score += 3; // 极度恐惧 = 买入机会
    else if (fgi < 45) result.score += 2;
    else if (fgi < 60) result.score += 1;
    else if (fgi > 80) result.score -= 1; // 极度贪婪扣分
    result.details.fearGreed = fgi;
  }

  log.debug(`社媒评分: ${result.score}/25`, result.details);
  return result;
}

// ── 阶段判定 ─────────────────────────────────────────────────────────

/**
 * 根据所有指标判定代币所处的生命周期阶段
 *
 * 判定逻辑:
 * - Pre-Breakout: 价格横盘/微涨，链上活跃但社媒平静，聪明钱在布局
 * - Breakout: 价格突破，交易量爆发，衍生品出现逼空信号
 * - Mania: 价格已大幅上涨，FOMO 情绪，FR 极端正，鲸鱼开始出货
 * - Exhaustion: 价格下跌，Smart Money 出逃，OI 急降，讨论量萎缩
 *
 * @param {object} allData - 所有收集的数据
 * @returns {{ phase: string, confidence: number, reasons: string[] }}
 */
export function determinePhase(allData) {
  const scores = allData.scores || {};
  const squeeze = allData.squeeze || {};
  const cluster = allData.cluster || {};

  // 提取关键指标
  const priceChange24h = allData.priceChange24h || 0;
  const priceChange7d = allData.priceChange7d || 0;
  const frScore = squeeze.breakdown?.fr?.score || 0;
  const oiScore = squeeze.breakdown?.oi?.score || 0;
  const onChainScore = scores.onChain?.score || 0;
  const socialScore = scores.social?.score || 0;
  const clusterRisk = cluster.riskLevel || 'normal';

  const signals = { preBreakout: 0, breakout: 0, mania: 0, exhaustion: 0 };
  const reasons = [];

  // ── Pre-Breakout 信号 ─────────────────────────────
  if (priceChange24h < 10 && onChainScore >= 15) {
    signals.preBreakout += 2;
    reasons.push('价格横盘但链上活跃');
  }
  if (frScore >= 5 && oiScore >= 3) {
    signals.preBreakout += 2;
    reasons.push('FR 负值 + OI 上升 → 逼空前兆');
  }
  if (scores.onChain?.details?.smartMoneyCount >= 3 && socialScore < 10) {
    signals.preBreakout += 2;
    reasons.push('聪明钱在布局但社媒还未爆发');
  }

  // ── Breakout 信号 ────────────────────────────────
  if (priceChange24h > 20) {
    signals.breakout += 3;
    reasons.push(`24h 涨幅 ${priceChange24h.toFixed(1)}%`);
  }
  if (squeeze.grade === 'high' || squeeze.grade === 'extreme') {
    signals.breakout += 3;
    reasons.push(`逼空信号: ${squeeze.grade}`);
  }
  if (priceChange24h > 15 && socialScore >= 12) {
    signals.breakout += 2;
    reasons.push('价格上涨 + 社媒爆发');
  }

  // ── Mania 信号 ───────────────────────────────────
  if (priceChange7d > 100) {
    signals.mania += 3;
    reasons.push(`7日涨幅 ${priceChange7d.toFixed(0)}% → 可能过热`);
  }
  if (frScore <= -3) {
    signals.mania += 2;
    reasons.push('FR 极端正 → 多头过度拥挤');
  }
  if (socialScore >= 20 && priceChange7d > 50) {
    signals.mania += 2;
    reasons.push('社媒狂热 + 价格暴涨');
  }
  if (clusterRisk === 'high' || clusterRisk === 'extreme') {
    signals.mania += 1;
    reasons.push('控筹风险偏高');
  }

  // ── Exhaustion 信号 ──────────────────────────────
  if (priceChange24h < -10) {
    signals.exhaustion += 2;
    reasons.push(`24h 跌幅 ${priceChange24h.toFixed(1)}%`);
  }
  if (oiScore <= -3) {
    signals.exhaustion += 2;
    reasons.push('OI 急降 → 资金撤退');
  }
  if (socialScore < 5 && onChainScore < 10) {
    signals.exhaustion += 2;
    reasons.push('社媒和链上同时萎缩');
  }

  // 判定结果
  const maxSignal = Math.max(signals.preBreakout, signals.breakout, signals.mania, signals.exhaustion);
  let phase = 'unknown';
  if (maxSignal === signals.preBreakout) phase = 'Pre-Breakout';
  else if (maxSignal === signals.breakout) phase = 'Breakout';
  else if (maxSignal === signals.mania) phase = 'Mania';
  else if (maxSignal === signals.exhaustion) phase = 'Exhaustion';

  // 置信度: 最大信号占总信号的比例
  const totalSignal = Object.values(signals).reduce((a, b) => a + b, 0) || 1;
  const confidence = Math.round((maxSignal / totalSignal) * 100);

  log.info(`阶段判定: ${phase} (置信度 ${confidence}%) | 信号: PB=${signals.preBreakout} BO=${signals.breakout} MA=${signals.mania} EX=${signals.exhaustion}`);

  return { phase, confidence, reasons, signals };
}

// ── 数据获取编排 ─────────────────────────────────────────────────────

/**
 * 获取 OKX 免费数据（Tier 1 使用，不消耗 Surf credits）
 *
 * @param {object} candidate - 候选代币信息
 * @param {object} config - 全局配置
 * @returns {Promise<object>} OKX 数据
 */
export async function fetchOkxData(candidate, config) {
  const { symbol, instId } = candidate;
  const profile = config.okx.profile;

  log.info(`获取 OKX 数据: ${symbol}`);

  // 并行获取所有 OKX 数据 + 跨交易所数据
  const okxPromises = {
    ticker: instId ? okx.getTicker(instId, profile) : Promise.resolve(null),
    fundingRate: instId ? okx.getFundingRate(instId, profile) : Promise.resolve(null),
    frHistory: instId ? okx.getFundingRateHistory(instId, 10, profile) : Promise.resolve([]),
    oi: instId ? okx.getOpenInterest(instId, profile) : Promise.resolve(null),
    oiHistory: instId ? okx.getOiHistory(instId, '1D', 7, profile) : Promise.resolve([]),
    candles: instId ? okx.getCandles(instId, '1D', 7, profile) : Promise.resolve([]),
    candles1h: instId ? okx.getCandles(instId, '1H', 24, profile) : Promise.resolve([]),
    sentiment: okx.getCoinSentiment(symbol, '24h', profile).catch(() => null),
    news: okx.getNewsSearch(symbol, { limit: 5 }, profile)
      .then(r => r.length > 0 ? r : okx.getNewsByCoin(symbol, { limit: 5 }, profile))
      .catch(() => []),
    crossExchange: fetchCrossExchangeData(symbol).catch(() => null),
  };

  const okxResults = await promiseToObj(okxPromises);

  // 提取价格变化率
  let priceChange24h = 0;
  let priceChange7d = 0;
  if (okxResults.ticker) {
    priceChange24h = parseFloat(okxResults.ticker.last || 0) > 0 && okxResults.ticker.open24h
      ? ((parseFloat(okxResults.ticker.last) - parseFloat(okxResults.ticker.open24h)) / parseFloat(okxResults.ticker.open24h)) * 100
      : 0;
  }
  if (okxResults.candles?.length >= 2) {
    const latest = parseFloat(okxResults.candles[0]?.[4] || 0);
    const weekAgo = parseFloat(okxResults.candles[okxResults.candles.length - 1]?.[4] || 0);
    priceChange7d = weekAgo > 0 ? ((latest - weekAgo) / weekAgo) * 100 : 0;
  }

  // 用 OKX 实际价格重新校准跨所对比
  const okxPrice = okxResults.ticker ? parseFloat(okxResults.ticker.last || 0) : 0;
  const okxFR = okxResults.fundingRate?.fundingRate
    ? parseFloat(okxResults.fundingRate.fundingRate)
    : null;
  const crossExchange = recalibrateCrossExchange(okxResults.crossExchange, okxPrice, okxFR);

  return {
    symbol,
    // OKX 原始数据
    ticker: okxResults.ticker,
    fundingRateCurrent: okxFR,
    fundingRateHistory: (okxResults.frHistory || []).map(fr => parseFloat(fr.fundingRate || 0)),
    oiCurrent: okxResults.oi ? parseFloat(okxResults.oi.oi || okxResults.oi.oiCcy || 0) : null,
    oiHistory: okxResults.oiHistory || [],
    candles: okxResults.candles,
    candles1h: okxResults.candles1h || [],
    sentiment: okxResults.sentiment,
    news: okxResults.news || [],
    // 跨交易所对比
    crossExchange,
    // 派生
    priceChange24h,
    priceChange7d,
    volume24h: parseFloat(okxResults.ticker?.volCcy24h || okxResults.ticker?.vol24h || 0),
    marketCapUsd: candidate.marketCapUsd || 0,
  };
}

/**
 * 获取 Surf 链上数据（Tier 2 深度扫描使用，消耗 credits）
 *
 * @param {object} candidate - 候选代币信息
 * @param {object} config - 全局配置
 * @returns {Promise<object>} Surf 链上数据
 */
export async function fetchSurfData(candidate, config) {
  let { symbol, address, chain = 'ethereum', instId } = candidate;
  const budget = config.surf.dailyBudget;

  log.info(`获取 Surf 数据: ${symbol} (${chain})`);

  // 自动解析合约地址
  if (!address && config.surf.enabled) {
    const addrCacheKey = cache.makeKey('addr', `${chain}:${symbol}`);
    const cachedAddr = cache.get(addrCacheKey);
    if (cachedAddr) {
      address = cachedAddr;
      candidate.address = address;
    } else if (KNOWN_ADDRESSES[symbol.toUpperCase()]) {
      address = KNOWN_ADDRESSES[symbol.toUpperCase()];
      candidate.address = address;
      cache.set(addrCacheKey, address, 24 * 60 * 60 * 1000);
    } else {
      address = await surf.resolveTokenAddress(symbol, chain, budget);
      if (address) {
        candidate.address = address;
        cache.set(addrCacheKey, address, 24 * 60 * 60 * 1000);
      }
    }
    if (!address) {
      log.warn(`${symbol}: 无法获取合约地址，链上数据将跳过`);
    }
  }

  if (!config.surf.enabled || !address) {
    return { holders: [], dexTrades: [], smartMoneyLabels: [], dexAggregated: [], holderTransfers: [], fundingSources: [], lsRatioData: null, liquidations: [] };
  }

  // 并行获取链上数据
  const surfPromises = {
    holders: surf.getTokenHolders(address, chain, 100, budget),
    dexTrades: surf.getTokenDexTrades(address, chain, 100, budget),
    lsRatio: instId ? surf.getLongShortRatio(
      instId.replace('-SWAP', '').replace('-USDT', '-USDT'),
      '8h', 10, budget
    ).catch(() => null) : Promise.resolve(null),
    liquidations: instId ? surf.getLargeLiquidations(
      symbol.toUpperCase(), 50000, budget
    ).catch(() => []) : Promise.resolve([]),
  };

  const surfResults = await promiseToObj(surfPromises);

  // 钱包标签: 对 top holders 进行批量标记
  let smartMoneyLabels = [];
  const topHolderAddrs = (surfResults.holders || []).slice(0, 20).map(h => h.address || h.owner || '');
  if (topHolderAddrs.length > 0) {
    smartMoneyLabels = await surf.getWalletLabels(topHolderAddrs, budget).catch(() => []);
  }

  // DEX 聚合统计
  let dexAggregated = [];
  dexAggregated = await surf.getDexAggregated(address, chain, 7, budget).catch(() => []);

  // 聚类分析数据
  let holderTransfers = [];
  let fundingSources = [];
  if (topHolderAddrs.length > 0) {
    const creditsRemaining = budget - surf.getCreditsUsed();
    if (creditsRemaining >= 3) {
      [holderTransfers, fundingSources] = await Promise.all([
        surf.getHolderTransferRelations(topHolderAddrs, address, chain, budget).catch(() => []),
        surf.getHolderFundingSources(topHolderAddrs, address, chain, budget).catch(() => []),
      ]);
    }
  }

  return {
    holders: surfResults.holders || [],
    dexTrades: surfResults.dexTrades || [],
    smartMoneyLabels,
    dexAggregated,
    holderTransfers,
    fundingSources,
    lsRatioData: surfResults.lsRatio,
    liquidations: surfResults.liquidations || [],
  };
}

/**
 * 为一个候选代币获取所有评分所需数据（兼容旧接口）
 */
async function fetchAllData(candidate, config) {
  const [okxData, surfData] = await Promise.all([
    fetchOkxData(candidate, config),
    fetchSurfData(candidate, config),
  ]);

  // Surf 社交数据（已被 OKX v1.3.1 替代，此处用于兼容）
  let sentiment = okxData.sentiment;
  let smartFollowerHistory = [];
  let socialPosts = okxData.news || [];

  // 如果 OKX 没有情绪数据，尝试从 Surf 获取（兜底）
  if (!sentiment && config.surf.enabled) {
    sentiment = await surf.getSentiment(candidate.symbol, config.surf.dailyBudget).catch(() => null);
  }
  if (socialPosts.length === 0 && config.surf.enabled) {
    socialPosts = await surf.getSocialPostSearch(candidate.symbol, 50, config.surf.dailyBudget).catch(() => []);
  }
  if (config.surf.enabled) {
    smartFollowerHistory = await surf.getSmartFollowerCount(candidate.symbol, 14, config.surf.dailyBudget).catch(() => []);
  }

  return {
    ...okxData,
    holders: surfData.holders,
    dexTrades: surfData.dexTrades,
    sentiment,
    smartFollowerHistory,
    socialPosts,
    smartMoneyLabels: surfData.smartMoneyLabels,
    dexAggregated: surfData.dexAggregated,
    holderTransfers: surfData.holderTransfers,
    fundingSources: surfData.fundingSources,
    lsRatioData: surfData.lsRatioData,
    liquidations: surfData.liquidations,
  };
}

/**
 * 将 Promise 对象转换为结果对象（不抛异常）
 */
async function promiseToObj(promises) {
  const keys = Object.keys(promises);
  const results = await Promise.allSettled(Object.values(promises));
  const obj = {};
  keys.forEach((key, i) => {
    obj[key] = results[i].status === 'fulfilled' ? results[i].value : null;
    if (results[i].status === 'rejected') {
      log.debug(`数据获取失败 [${key}]:`, results[i].reason?.message);
    }
  });
  return obj;
}

// ── Tier 1 轻量评分 ───────────────────────────────────────────────────

/**
 * Tier 1 轻量评分（只用 OKX 免费数据）
 * 只评 Module B (社交 25分) + Module C (衍生品 30分)
 * 不评 Module A (链上) 和 Module D (控筹)，省 Surf credits
 *
 * @param {object} candidate - 候选代币
 * @param {object} okxData - fetchOkxData 返回的数据
 * @param {object} config - 全局配置
 * @returns {{ candidate: object, lightScore: number, socialScore: number, squeezeScore: number, squeeze: object, phase: object, summary: string }}
 */
export function lightScore(candidate, okxData, config) {
  const { symbol } = candidate;
  log.info(`Tier 1 轻量评分: ${symbol}`);

  // Module B: 社媒与热度（使用 OKX v1.3.1 情绪数据替代 Surf）
  const socialScore = scoreSocial({
    sentiment: okxData.sentiment,
    mindshareHistory: [],
    mindshareRank: okxData.sentiment, // 简化
    smartFollowerHistory: [],
    socialPosts: okxData.news || [],
  });

  // Module C: 衍生品逼空
  const squeezeResult = analyzeSqueeze({
    fundingRate: {
      current: okxData.fundingRateCurrent,
      history: okxData.fundingRateHistory,
    },
    openInterest: {
      current: okxData.oiCurrent,
      prev: null,
      priceChange24h: okxData.priceChange24h,
      history: okxData.oiHistory,
    },
    longShortRatio: {
      shortRatio: null,
      history: [],
    },
    liquidations: {
      shortLiqUsd: 0,
      longLiqUsd: 0,
    },
  });

  const lightTotal = socialScore.score + squeezeResult.normalizedScore;

  // 阶段判定（简化版）
  const phase = determinePhase({
    scores: { social: socialScore },
    squeeze: squeezeResult,
    cluster: {},
    priceChange24h: okxData.priceChange24h,
    priceChange7d: okxData.priceChange7d,
  });

  const summary = `${symbol} | T1 ${lightTotal}分 | 社媒:${socialScore.score}/25 | 衍生:${squeezeResult.normalizedScore}/30`;

  log.info(`Tier 1 完成: ${symbol} = ${lightTotal}分 (社媒:${socialScore.score}/25 衍生:${squeezeResult.normalizedScore}/30)`);

  return {
    candidate,
    lightScore: lightTotal,
    socialScore: socialScore.score,
    squeezeScore: squeezeResult.normalizedScore,
    squeeze: squeezeResult,
    socialDetails: socialScore,
    phase,
    priceChange24h: okxData.priceChange24h,
    priceChange7d: okxData.priceChange7d,
    fundingRateCurrent: okxData.fundingRateCurrent,
    oiCurrent: okxData.oiCurrent,
    volume24h: okxData.volume24h,
    summary,
    timestamp: new Date().toISOString(),
  };
}

// ── 主评分函数 ───────────────────────────────────────────────────────

/**
 * 对一个候选代币进行完整评分
 *
 * @param {object} candidate - 候选代币 { symbol, address, chain, instId }
 * @param {object} config - 全局配置
 * @returns {Promise<{
 *   candidate: object,
 *   totalScore: number,
 *   grade: string,
 *   phase: object,
 *   scores: { onChain: object, social: object, squeeze: object, concentration: object },
 *   squeeze: object,
 *   cluster: object,
 *   alert: boolean,
 *   summary: string
 * }>}
 */
export async function scoreCandidate(candidate, config) {
  const { symbol } = candidate;
  log.info(`========== 开始评分: ${symbol} ==========`);

  // 1. 获取所有数据（带缓存）
  const cacheTtl = (config.scan.cacheTtlMinutes || 15) * 60 * 1000;
  let data;
  const dataCacheKey = candidate.address
    ? cache.makeKey('data', `${candidate.chain}:${candidate.address}`)
    : cache.makeKey('data', candidate.symbol);
  data = cache.get(dataCacheKey);
  if (!data) {
    data = await fetchAllData(candidate, config);
    cache.set(dataCacheKey, data, cacheTtl);
  } else {
    log.info(`${symbol}: 使用缓存数据`);
  }

  // 2. 模块 A: 链上与聪明钱 (30 分)
  const onChainScore = scoreOnChain({
    holders: data.holders,
    dexTrades: data.dexTrades,
    smartMoneyLabels: data.smartMoneyLabels,
    dexAggregated: data.dexAggregated,
  });

  // 3. 模块 B: 社媒与热度 (25 分)
  const socialScore = scoreSocial({
    sentiment: data.sentiment,
    mindshareHistory: [], // 需要 Mindshare 时序（暂用 Smart Follower 替代）
    mindshareRank: data.sentiment, // 简化
    smartFollowerHistory: data.smartFollowerHistory,
    socialPosts: data.socialPosts,
  });

  // 4. 模块 C: 衍生品逼空前兆 (30 分)
  // 计算爆仓数据汇总
  const liqShort = data.liquidations
    .filter(l => l.side === 'short' || l.type === 'short')
    .reduce((s, l) => s + (parseFloat(l.amount) || parseFloat(l.size) || 0), 0);
  const liqLong = data.liquidations
    .filter(l => l.side === 'long' || l.type === 'long')
    .reduce((s, l) => s + (parseFloat(l.amount) || parseFloat(l.size) || 0), 0);

  // 从 OKX v1.3.1 OI 历史推导 prev
  const oiHistory = data.oiHistory || [];
  let prevOi = null;
  if (oiHistory.length >= 2) {
    prevOi = parseFloat(oiHistory[oiHistory.length - 1]?.oi || oiHistory[oiHistory.length - 1]?.oiUsd || 0);
  }

  const squeezeResult = analyzeSqueeze({
    fundingRate: {
      current: data.fundingRateCurrent,
      history: data.fundingRateHistory,
    },
    openInterest: {
      current: data.oiCurrent,
      prev: prevOi,
      priceChange24h: data.priceChange24h,
      history: oiHistory,
    },
    longShortRatio: {
      shortRatio: data.lsRatioData?.short_ratio || data.lsRatioData?.shortRatio || null,
      history: [],
    },
    liquidations: {
      shortLiqUsd: liqShort,
      longLiqUsd: liqLong,
    },
  });

  // 5. 模块 D: 控筹风险 (±15 分) — 使用可配置阈值
  const holdersList = data.holders || [];
  const holderTransfers = data.holderTransfers || [];
  const fundingSources = data.fundingSources || [];
  const clusterResult = analyzeClusters(
    holdersList.map(h => ({
      address: h.address || h.owner || '',
      percentage: parseFloat(h.percentage || h.share || 0),
    })),
    holderTransfers,
    fundingSources,
    { tokenAddress: candidate.address, cacheTtl, thresholds: config.concentrationThresholds },
  );
  const concentrationScore = scoreConcentrationRisk(
    clusterResult, onChainScore.smartMoneyPresent, config.concentrationThresholds,
  );

  // 6. 合并总分（使用可配置评级阈值）
  const totalScore = Math.max(0,
    onChainScore.score +
    squeezeResult.normalizedScore +
    socialScore.score +
    concentrationScore.score
  );
  const grade = getGrade(totalScore, config.gradeThresholds);

  // 7. 阶段判定
  const phase = determinePhase({
    scores: { onChain: onChainScore, social: socialScore },
    squeeze: squeezeResult,
    cluster: clusterResult,
    priceChange24h: data.priceChange24h,
    priceChange7d: data.priceChange7d,
  });

  // 8. 是否需要警报
  const alertMinGrade = config.scan.alertMinGrade || 'A';
  const gradeOrder = { S: 4, A: 3, B: 2, C: 1 };
  const shouldAlert = gradeOrder[grade] >= gradeOrder[alertMinGrade]
    && (phase.phase === 'Pre-Breakout' || phase.phase === 'Breakout');

  // 9. 生成摘要
  const summary = [
    `${symbol} | ${grade}级 (${totalScore}分) | ${phase.phase}`,
    `  链上:${onChainScore.score}/30 | 衍生:${squeezeResult.normalizedScore}/30 | 社媒:${socialScore.score}/25 | 控筹:${concentrationScore.score}/±15`,
    `  ${squeezeResult.grade !== 'none' ? `⚡ 逼空:${squeezeResult.grade} (${squeezeResult.totalScore})` : ''}`,
    `  控筹:${clusterResult.riskLevel} (最大组${clusterResult.maxClusterHolding.toFixed(1)}%)`,
  ].filter(Boolean).join('\n');

  const report = {
    candidate,
    totalScore,
    grade,
    phase,
    scores: {
      onChain: onChainScore,
      social: socialScore,
      squeeze: squeezeResult,
      concentration: concentrationScore,
    },
    squeeze: squeezeResult,
    cluster: clusterResult,
    alert: shouldAlert,
    summary,
    timestamp: new Date().toISOString(),
  };

  log.info(`评分完成: ${symbol} = ${grade}级 (${totalScore}分) 阶段:${phase.phase} 警报:${shouldAlert}`);
  return report;
}

export default scoreCandidate;
