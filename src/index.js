#!/usr/bin/env node
/**
 * index.js — 妖币监控雷达 主入口 v3.8
 *
 * v3.6 Phase 2 风险评估:
 *   - Token 安全报告 (onchainos token report, rugRiskScore 0-100)
 *   - 新闻密度分析 (条/h + 情绪加速)
 *   - 新增异常规则: rug_risk / news_density
 *
 * v3.5 聪明钱信号套件:
 *   - OKX Onchain OS 共识数据（加权多头比/胜率/资金流）
 *   - 高质量 SM 共识独立触发推送
 *   - Tier1 批量 consensus 查询
 *
 * v3.4 智能推理引擎:
 *   - cluePackage 结构化信号包 → LLM 5步 CoT 推理
 *   - 推送历史事后追踪（24h/48h 涨跌）
 *
 * v3.0 两层扫描架构:
 *   Tier 1: OKX 免费轻扫全部候选 → 异常检测 → 有异常才推送
 *   Tier 2: Surf 深度扫描异常币 → 完整评分 → LLM 事件推理
 *
 * 调度:
 *   - 每小时 runScan()
 *   - 每日 GMT+8 08:00 sendDailySummary()
 *   - 无异常 = 静默（不发任何消息）
 */

import schedule from 'node-schedule';
import { existsSync, readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { getConfig } from './config.js';
import { createLogger } from './logger.js';
import { healthCheck as okxHealthCheck, getSwapTickers, getMarketFilter, getSentimentRank, fetchSmartMoneySignals, getLatestNews, getNewsSearch, getFundingRateHistory, getCandles, getOrderBook, getOiHistory, getCoinTrend, fetchSmartMoneyActivities, fetchSmartMoneyOverview, fetchSmartMoneyConsensus, fetchTokenReport, fetchNewsDensity } from './okx-fetcher.js';
import { healthCheck as surfHealthCheck, getTokenRankings, getCreditsUsed, setDailyBudget, batchDetectSmartMoneyActivity, getLabeledSmartMoneyWallets, syncSmartMoneyWalletsToFile, resolveTokenAddress, getTokenHolders, getHolderTransferRelations } from './surf-fetcher.js';
import { scoreCandidate, fetchOkxData, fetchSurfData, lightScore } from './scoring-engine.js';
import { sendAlert, sendAnomalyAlert, sendDailySummary } from './alerter.js';
import { startDashboard, saveScanResult, saveTier1Result, saveAnomalies } from './dashboard.js';
import { detectAnomalies, batchDetectAnomalies, filterTier2Candidates } from './anomaly-detector.js';
import { reasonAboutEvents, canCallClaude, getLLMUsage } from './event-reasoner.js';
import { runReview } from './reviewer.js';
import { computeDirectionalScore } from './directional-scorer.js';
import * as cache from './cache.js';

const log = createLogger('radar');

// ── 新闻驱动候选发现（v3.3）─────────────────────────────────────────────

const MAINSTREAM_COINS = new Set(['BTC', 'ETH', 'USDT', 'USDC', 'BNB', 'SOL', 'XRP', 'ADA', 'DOGE', 'DOT', 'MATIC', 'AVAX', 'LINK', 'UNI', 'SHIB', 'LTC', 'ATOM', 'ETC', 'BCH', 'TRX']);

async function discoverNewsCandidates(config) {
  log.info('=== 新闻驱动候选发现 ===');
  const candidates = [];

  try {
    // Step 1: 获取最新新闻
    const news = await getLatestNews({ limit: 30 }, config.okx.profile);
    if (!Array.isArray(news) || news.length === 0) {
      log.info('新闻候选: 无最新新闻');
      return candidates;
    }

    // Step 2: 过滤提及具体币种的文章，提取 symbol
    const symbolNewsMap = new Map();
    const FAKE_SYMBOLS = new Set(['CFD', 'IPO', 'MLM', 'SEC', 'FDA', 'ETF', 'NFT', 'CEO', 'CTO', 'API', 'USD', 'EUR', 'UK', 'USA', 'AI']);
    for (const article of news) {
      const ccyList = article.ccyList || article.coins || [];
      const symbols = Array.isArray(ccyList) ? ccyList : [];
      const title = article.title || '';
      const summary = article.summary || '';

      // 从标题和摘要中用正则提取 3-6 位大写字母作为候选 symbol
      const textToScan = `${title} ${summary}`;
      const titleSymbols = (textToScan.match(/\b([A-Z]{3,6})\b/g) || [])
        .filter(s => !MAINSTREAM_COINS.has(s) && !FAKE_SYMBOLS.has(s) && s.length >= 3);

      const allSymbols = [...new Set([...symbols.map(s => String(s).toUpperCase()), ...titleSymbols])];

      for (const sym of allSymbols) {
        if (MAINSTREAM_COINS.has(sym)) continue;
        if (!symbolNewsMap.has(sym)) symbolNewsMap.set(sym, []);
        symbolNewsMap.get(sym).push({
          title,
          sentiment: article.ccySentiments?.[0]?.sentiment || 'neutral',
          publishedAt: article.publishedDate || article.cTime || article.timestamp,
        });
      }
    }

    // Step 3: 对每个 symbol 搜索关联新闻（最多处理 10 个）
    const topSymbols = [...symbolNewsMap.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10);

    for (const [symbol, newsItems] of topSymbols) {
      try {
        const relatedNews = await getNewsSearch(symbol, { limit: 5 }, config.okx.profile);
        const allNews = [...newsItems, ...(Array.isArray(relatedNews) ? relatedNews.map(n => ({
          title: n.title || '',
          sentiment: n.ccySentiments?.[0]?.sentiment || 'neutral',
          publishedAt: n.publishedDate || n.timestamp,
        })) : [])];

        candidates.push({
          symbol,
          source: 'news_driven',
          priority: true,
          news: allNews.slice(0, 5),
          newsCount: allNews.length,
          newsSentiment: allNews.reduce((acc, n) => {
            if (n.sentiment === 'bullish') acc.bullish++;
            else if (n.sentiment === 'bearish') acc.bearish++;
            else acc.neutral++;
            return acc;
          }, { bullish: 0, bearish: 0, neutral: 0 }),
        });
      } catch (err) {
        // 单个 symbol 失败不影响整体
        candidates.push({
          symbol,
          source: 'news_driven',
          priority: true,
          news: newsItems.slice(0, 5),
          newsCount: newsItems.length,
          newsSentiment: { bullish: 0, bearish: 0, neutral: newsItems.length },
        });
      }
    }

    log.info(`新闻候选: ${candidates.length} 个`);
  } catch (err) {
    log.warn('新闻候选发现失败:', err.message);
  }

  return candidates;
}

// ── 链上操纵检测（v3.3 Surf+OKX 协同）───────────────────────────────────

/**
 * 对 Smart Money 信号 token 做链上操纵分析
 * 利用 Surf 的 getHolderTransferRelations 检测 top holders 之间的转账关系
 *
 * @param {Map} smartMoneyMap - SM 信号 map
 * @param {object} config
 * @returns {Map<string, { suspicion: boolean, evidence: string }>}
 */
async function detectOnChainManipulation(smartMoneyMap, config) {
  const results = new Map();

  if (!config.surf.enabled) return results;

  // 筛选 walletCount >= 2 的 token（多个 SM 买入的更有分析价值）
  const targets = [...smartMoneyMap.entries()]
    .filter(([, sm]) => (sm.walletCount || 0) >= 2)
    .slice(0, 10); // 限制 10 个 token 避免消耗过多 credits

  if (targets.length === 0) {
    log.debug('链上操纵检测: 无符合条件的 SM token');
    return results;
  }

  log.info(`链上操纵检测: ${targets.length} 个 SM token`);

  for (const [symbol, smData] of targets) {
    try {
      const chain = config.smartMoney?.chain || 'ethereum';
      const tokenAddress = smData.tokenAddress || await resolveTokenAddress(symbol, chain);

      if (!tokenAddress) {
        log.debug(`链上操纵: ${symbol} 无法解析合约地址`);
        continue;
      }

      // 获取 top 20 holders
      const holders = await getTokenHolders(tokenAddress, chain, 20);
      if (!Array.isArray(holders) || holders.length < 3) continue;

      const holderAddresses = holders
        .map(h => h.address || h.holderAddress)
        .filter(Boolean);

      if (holderAddresses.length < 3) continue;

      // 检测 top holders 之间的转账关系
      const relations = await getHolderTransferRelations(holderAddresses, tokenAddress, chain);

      if (Array.isArray(relations) && relations.length >= 3) {
        // 发现 3+ 条转账关系 → 高度可疑
        const evidence = `${relations.length} 条 top holder 间转账关系 (${holderAddresses.length} 个 top holder)`;
        results.set(symbol, { suspicion: true, evidence });
        log.info(`链上操纵: ${symbol} ⚠️ ${evidence}`);
      } else {
        results.set(symbol, { suspicion: false, evidence: '' });
      }
    } catch (err) {
      log.debug(`链上操纵: ${symbol} 检测失败:`, err.message);
    }
  }

  return results;
}

/**
 * 根据 LLM 首轮分析的异常类型，追加获取验证数据
 * 每种异常类型对应不同的数据获取策略
 *
 * @param {object} anomalyReport - 异常报告
 * @param {object} eventAnalysis - LLM 首轮分析结果
 * @param {object} candidate - 候选代币
 * @param {object} okxData - 已有的 OKX 数据
 * @param {object} smSignal - 聪明钱信号
 * @param {object} config
 * @returns {Promise<object>} 验证数据
 */
async function fetchVerificationData(anomalyReport, eventAnalysis, candidate, okxData, smSignal, config) {
  const symbol = candidate.symbol;
  const instId = candidate.instId;
  const profile = config.okx.profile;
  const anomalyTypes = new Set(anomalyReport.anomalies.map(a => a.type));
  const verification = {};

  log.info(`验证数据获取: ${symbol} (异常类型: ${[...anomalyTypes].join(', ')})`);

  // 并行获取所有验证数据
  const promises = {};

  // ── FR 极端 → FR 历史 + OI 历史（判断逼空阶段）──
  if (anomalyTypes.has('fr_extreme') && instId) {
    promises.frHistory = getFundingRateHistory(instId, 30, profile).catch(() => []);
    promises.oiHistoryDetailed = getOiHistory(instId, '4H', 24, profile).catch(() => []);
  }

  // ── 成交量异常 / 价格闪动 → 5分钟K线（定位异动时间点）──
  if ((anomalyTypes.has('volume_surge') || anomalyTypes.has('price_flash')) && instId) {
    promises.candles5m = getCandles(instId, '5m', 48, profile).catch(() => []);
    promises.candles15m = getCandles(instId, '15m', 48, profile).catch(() => []);
  }

  // ── OI 激增 → OI 4h 历史（看 OI 变化趋势）──
  if (anomalyTypes.has('oi_surge') && instId) {
    promises.oiHistoryDetailed = getOiHistory(instId, '4H', 48, profile).catch(() => []);
    promises.orderbook = getOrderBook(instId, 20, profile).catch(() => null);
  }

  // ── 聪明钱信号 → SM 交易明细（具体买了多少、什么时候买的）──
  if ((anomalyTypes.has('smart_money_buy') || anomalyTypes.has('smart_money_volume')) && config.surf.enabled) {
    const chain = config.smartMoney?.chain || 'ethereum';
    promises.smActivities = fetchSmartMoneyActivities('smart_money', 1, chain, 10).catch(() => []);
  }

  // ── 新闻事件 / 有新闻 → 更多关联新闻 + 情绪趋势 ──
  if (anomalyTypes.has('news_event') || (okxData.news && okxData.news.length > 0)) {
    promises.moreNews = getNewsSearch(symbol, { limit: 10 }, profile).catch(() => []);
    promises.sentimentTrend = getCoinTrend(symbol, '24h', 24, profile).catch(() => []);
  }

  // ── 所有异常都获取订单簿（买卖力量对比）──
  if (instId && !promises.orderbook) {
    promises.orderbook = getOrderBook(instId, 20, profile).catch(() => null);
  }

  // 执行所有并行请求
  const results = {};
  await Promise.all(
    Object.entries(promises).map(async ([key, promise]) => {
      try {
        results[key] = await promise;
      } catch (err) {
        log.debug(`验证数据 ${key} 获取失败: ${err.message}`);
      }
    })
  );

  // 格式化验证数据供 LLM 消费
  if (results.frHistory?.length > 0) {
    verification.frHistory = results.frHistory.slice(0, 10).map(fr => ({
      rate: parseFloat(fr.fundingRate || 0),
      time: fr.fundingTime || fr.timestamp,
    }));
  }

  if (results.oiHistoryDetailed?.length > 0) {
    verification.oiTrend = results.oiHistoryDetailed.slice(0, 12).map(oi => ({
      oiUsd: parseFloat(oi.oiUsd || 0),
      deltaPct: parseFloat(oi.deltaPct || 0),
      time: oi.timestamp,
    }));
  }

  if (results.candles5m?.length > 0) {
    // 找出 5m K线中涨跌幅最大的几根
    verification.intradayMoves = results.candles5m
      .map(c => ({ o: parseFloat(c[1]), h: parseFloat(c[2]), l: parseFloat(c[3]), c: parseFloat(c[4]), vol: parseFloat(c[5]) }))
      .filter(c => c.o > 0)
      .sort((a, b) => Math.abs((b.c - b.o) / b.o) - Math.abs((a.c - a.o) / a.o))
      .slice(0, 5)
      .map(c => `涨跌${((c.c - c.o) / c.o * 100).toFixed(1)}% (H:$${c.h} L:$${c.l} Vol:${c.vol})`);
  }

  if (results.orderbook) {
    const ob = results.orderbook;
    const bidDepth = (ob.bids || []).slice(0, 5).reduce((s, b) => s + parseFloat(b[1] || 0), 0);
    const askDepth = (ob.asks || []).slice(0, 5).reduce((s, a) => s + parseFloat(a[1] || 0), 0);
    verification.orderbook = {
      bidDepth5: bidDepth.toFixed(2),
      askDepth5: askDepth.toFixed(2),
      bidAskRatio: askDepth > 0 ? (bidDepth / askDepth).toFixed(2) : 'N/A',
    };
  }

  if (results.smActivities?.length > 0) {
    verification.smTrades = results.smActivities.slice(0, 5).map(t => ({
      token: t.token?.symbol || '',
      wallet: (t.walletAddress || '').slice(0, 10) + '...',
      type: t.tradeType || '',
      amountUsd: parseFloat(t.amountUsd || 0).toFixed(0),
      time: t.timestamp,
    }));
  }

  if (results.moreNews?.length > 0) {
    verification.additionalNews = results.moreNews.slice(0, 5).map(n => ({
      title: n.title || '',
      sentiment: n.ccySentiments?.[0]?.sentiment || 'neutral',
    }));
  }

  if (results.sentimentTrend?.length > 0) {
    verification.sentimentTrend = results.sentimentTrend.slice(-6).map(s => ({
      sentiment: s.sentiment || s.direction,
      score: s.score,
      time: s.timestamp,
    }));
  }

  const fetchedCount = Object.keys(verification).length;
  if (fetchedCount > 0) {
    log.info(`验证数据: ${symbol} 获取 ${fetchedCount} 类验证数据`);
  }

  return verification;
}

// ── 候选池发现 ───────────────────────────────────────────────────────

async function discoverCandidates(config) {
  log.info('=== 开始候选池发现 ===');
  const candidates = new Map();

  // 来源 1: OKX v1.3.1 market filter — 按涨跌幅双向抓异动
  try {
    const [gainers, losers] = await Promise.all([
      getMarketFilter({ instType: 'SWAP', sortBy: 'chg24hPct', sortOrder: 'desc', limit: 30 }, config.okx.profile),
      getMarketFilter({ instType: 'SWAP', sortBy: 'chg24hPct', sortOrder: 'asc', limit: 30 }, config.okx.profile),
    ]);
    for (const page of [...(gainers || []), ...(losers || [])]) {
      for (const t of (page?.rows || [])) {
        const symbol = t.baseCcy || t.instId?.replace('-USDT-SWAP', '') || '';
        if (symbol && !candidates.has(symbol)) {
          candidates.set(symbol, {
            instId: t.instId, symbol,
            lastPrice: parseFloat(t.last || 0),
            volume24h: parseFloat(t.volUsd24h || 0),
            change24h: parseFloat(t.chg24hPct || 0),
            oiUsd: parseFloat(t.oiUsd || 0),
            marketCapUsd: parseFloat(t.marketCapUsd || 0),
            fundingRate: parseFloat(t.fundingRate || 0),
            source: 'okx_filter_price',
          });
        }
      }
    }
    log.info(`来源1 涨跌幅: ${candidates.size} 个`);
  } catch (err) { log.warn('Market Filter 涨跌幅失败:', err.message); }

  // 来源 2: OKX v1.3.1 market filter — 按 FR 绝对值双向（逼空/多头拥挤信号）
  try {
    const [frHigh, frLow] = await Promise.all([
      getMarketFilter({ instType: 'SWAP', sortBy: 'fundingRate', sortOrder: 'desc', limit: 15 }, config.okx.profile),
      getMarketFilter({ instType: 'SWAP', sortBy: 'fundingRate', sortOrder: 'asc', limit: 15 }, config.okx.profile),
    ]);
    let frAdded = 0;
    for (const page of [...(frHigh || []), ...(frLow || [])]) {
      for (const t of (page?.rows || [])) {
        const symbol = t.baseCcy || t.instId?.replace('-USDT-SWAP', '') || '';
        // 排除无成交量的噪声币
        const vol = parseFloat(t.volUsd24h || 0);
        if (symbol && !candidates.has(symbol) && vol >= 100000) {
          candidates.set(symbol, {
            instId: t.instId, symbol,
            lastPrice: parseFloat(t.last || 0),
            volume24h: vol,
            change24h: parseFloat(t.chg24hPct || 0),
            oiUsd: parseFloat(t.oiUsd || 0),
            fundingRate: parseFloat(t.fundingRate || 0),
            source: 'okx_filter_fr',
          });
          frAdded++;
        }
      }
    }
    log.info(`来源2 FR极端: +${frAdded} 个`);
  } catch (err) { log.warn('Market Filter FR 失败:', err.message); }

  // 来源 3: OKX SWAP tickers（兜底，v1.2.7 兼容）
  if (candidates.size < 30) {
    try {
      const swapTickers = await getSwapTickers(config.okx.profile);
      if (Array.isArray(swapTickers)) {
        const sorted = swapTickers
          .filter(t => t.instId && t.instId.endsWith('-USDT-SWAP'))
          .map(t => ({
            instId: t.instId,
            symbol: t.instId.replace('-USDT-SWAP', ''),
            volume24h: parseFloat(t.vol24h || t.volCcy24h || 0),
            change24h: parseFloat(t.last || 0) > 0 && parseFloat(t.open24h || 0) > 0
              ? ((parseFloat(t.last) - parseFloat(t.open24h)) / parseFloat(t.open24h)) * 100 : 0,
            source: 'okx_swap',
          }))
          .filter(t => t.volume24h > config.scan.minVolume24h)
          .sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h))
          .slice(0, 20);
        let added = 0;
        for (const t of sorted) {
          if (!candidates.has(t.symbol)) { candidates.set(t.symbol, t); added++; }
        }
        log.info(`来源3 SWAP兜底: +${added} 个`);
      }
    } catch (err) { log.warn('SWAP Tickers 失败:', err.message); }
  }

  // 来源 4: OKX v1.3.1 情绪排行
  try {
    const sentimentRank = await getSentimentRank('24h', 20, config.okx.profile);
    if (Array.isArray(sentimentRank) && sentimentRank.length > 0) {
      let added = 0;
      for (const item of sentimentRank) {
        const symbol = item.coin || item.symbol || item.name || '';
        if (symbol && !candidates.has(symbol)) {
          candidates.set(symbol, { symbol, chain: 'ethereum', source: 'okx_sentiment' });
          added++;
        }
      }
      log.info(`来源4 情绪排行: +${added} 个`);
    }
  } catch (err) { log.debug('Sentiment Rank 失败:', err.message); }

  // 来源 5: Surf Meme Rankings（兜底）
  if (config.surf.enabled && candidates.size < 40) {
    try {
      const memeRanking = await getTokenRankings({ category: 'meme', sortBy: 'change_24h', limit: 20 });
      if (Array.isArray(memeRanking)) {
        let added = 0;
        for (const token of memeRanking) {
          const symbol = token.symbol || token.name || '';
          if (symbol && !candidates.has(symbol)) {
            candidates.set(symbol, {
              symbol,
              address: token.address || token.contract_address || token.token_address,
              chain: token.chain || 'ethereum',
              change24h: parseFloat(token.change_24h || token.price_change_24h || 0),
              source: 'surf_ranking',
            });
            added++;
          }
        }
        log.info(`来源5 Surf Meme: +${added} 个`);
      }
    } catch (err) { log.warn('Surf Ranking 失败:', err.message); }
  }

  // 来源 6: 新闻驱动发现（v3.3）
  try {
    const newsCandidates = await discoverNewsCandidates(config);
    let newsAdded = 0;
    for (const nc of newsCandidates) {
      if (!candidates.has(nc.symbol)) {
        candidates.set(nc.symbol, {
          symbol: nc.symbol,
          source: nc.source,
          priority: true,
          newsContext: nc.news,
          newsCount: nc.newsCount,
          newsSentiment: nc.newsSentiment,
        });
        newsAdded++;
      } else {
        // 已存在，补充新闻上下文
        const existing = candidates.get(nc.symbol);
        existing.newsContext = nc.news;
        existing.newsSentiment = nc.newsSentiment;
      }
    }
    log.info(`来源6 新闻驱动: +${newsAdded} 个`);
  } catch (err) { log.warn('新闻候选发现失败:', err.message); }

  // 插入白名单优先代币
  for (const symbol of config.lists.priorityTokens) {
    if (!candidates.has(symbol)) {
      candidates.set(symbol, { symbol, source: 'whitelist', priority: true });
    }
  }

  log.info(`候选池: ${candidates.size} 个`);
  return Array.from(candidates.values());
}

// ── 快速过滤 + 黑名单 ────────────────────────────────────────────────

function quickFilter(candidates, config) {
  const { lists, scan, tier1 } = config;

  const filtered = candidates.filter(c => {
    if (c.symbol && lists.blacklistedTokens.has(c.symbol)) return false;
    if (c.address && lists.blacklistedAddresses.has(c.address.toLowerCase())) return false;
    if (c.symbol && lists.excludedSymbols.has(c.symbol)) return false;
    if (!c.symbol || typeof c.symbol !== 'string') return false;
    if (c.volume24h !== undefined && c.volume24h < scan.minVolume24h) return false;
    if (c.marketCap !== undefined && c.marketCap < scan.minMarketCap) return false;
    return true;
  });

  // 去重检查
  const deduped = filtered.filter(c => {
    const dedup = cache.checkDedup(c.symbol, lists.dedupHours);
    if (dedup.skip) {
      log.debug(`去重跳过: ${c.symbol} (上次 ${dedup.lastGrade}级 ${dedup.lastScore}分)`);
      return false;
    }
    return true;
  });

  // 优先有永续合约的
  deduped.sort((a, b) => {
    const pa = a.priority ? 2 : a.instId ? 1 : 0;
    const pb = b.priority ? 2 : b.instId ? 1 : 0;
    return pb - pa;
  });

  log.info(`过滤: ${candidates.length} → ${deduped.length} 个`);
  return deduped;
}

// ── 补充 OKX 合约信息 ────────────────────────────────────────────────

async function enrichCandidates(candidates, config) {
  const { exec } = await import('child_process');
  const { promisify } = await import('util');
  const execAsync = promisify(exec);
  const enriched = [];

  for (const c of candidates) {
    if (c.instId) { enriched.push(c); continue; }
    const symbol = String(c.symbol || '').toUpperCase();
    if (!symbol) { enriched.push(c); continue; }
    const swapInstId = `${symbol}-USDT-SWAP`;
    try {
      const { stdout } = await execAsync(
        `okx --profile ${config.okx.profile} --json market ticker ${swapInstId}`,
        { timeout: 5000 }
      );
      const result = JSON.parse(stdout.trim());
      if (result.code === '0' && result.data?.length > 0) c.instId = swapInstId;
    } catch { /* 无永续 */ }
    enriched.push(c);
  }
  return enriched;
}

// ── Tier 1: OKX 免费轻扫 ─────────────────────────────────────────────

async function runTier1Scan(candidates, config) {
  log.info('─── Tier 1: OKX 轻扫开始 ───');
  const tier1Results = [];
  const anomalyReports = [];

  // ── Smart Money 信号检测（OKX onchainos，免费）──
  let smartMoneyMap = new Map();
  if (config.smartMoney?.enabled) {
    try {
      const chain = config.smartMoney.chain || 'ethereum';
      log.info(`Smart Money 信号检测: chain=${chain}`);
      const signals = await fetchSmartMoneySignals(chain, '1,3', 50);
      if (signals.length > 0) {
        for (const s of signals) {
          smartMoneyMap.set(s.symbol, {
            walletCount: s.walletCount,
            totalUsd: s.amountUsd,
            maxSingleBuy: 0,
            buyCount: s.walletCount,
            lastBuyTime: s.timestamp,
            tokenAddress: s.tokenAddress,
            soldRatioPercent: s.soldRatioPercent,
            walletAddresses: s.walletAddresses,
            marketCapUsd: s.marketCapUsd,
            holders: s.holders,
            top10HolderPercent: s.top10HolderPercent,
            source: 'okx_signal',
          });
        }
        log.info(`聪明钱信号: ${signals.length} 个 token 有 SM 买入`);
      } else {
        log.info('Smart Money 信号检测: 当前无聪明钱买入信号');
      }
    } catch (err) {
      log.warn('Smart Money OKX 信号检测失败，回退 Surf:', err.message);
      // 回退到 Surf SQL 方案
      const smWallets = [...config.lists.smartMoneyWallets];
      if (smWallets.length > 0) {
        try {
          smartMoneyMap = await batchDetectSmartMoneyActivity(smWallets, config.smartMoney.chain || 'ethereum');
        } catch (e2) { log.warn('Surf 回退也失败:', e2.message); }
      }
    }
  }

  // ── v3.5: 聪明钱共识数据批量获取 ──
  // 对有 SM 信号的 token 获取深度共识（加权多头比/胜率/资金流）
  const smConsensusMap = new Map();
  if (config.smartMoneyQuality?.consensusEnabled !== false && smartMoneyMap.size > 0) {
    const chain = config.smartMoney.chain || 'ethereum';
    const smEntries = [...smartMoneyMap.entries()].slice(0, 15); // 限制并发数
    log.info(`聪明钱共识查询: ${smEntries.length} 个 token`);

    // 并行获取共识数据（最多 15 个 token）
    const consensusPromises = smEntries.map(async ([symbol, smData]) => {
      if (!smData.tokenAddress) return [symbol, null];
      try {
        const consensus = await fetchSmartMoneyConsensus(symbol, smData.tokenAddress, { chain });
        return [symbol, consensus];
      } catch (err) {
        log.debug(`共识查询失败 [${symbol}]:`, err.message);
        return [symbol, null];
      }
    });

    const consensusResults = await Promise.allSettled(consensusPromises);
    for (const r of consensusResults) {
      if (r.status === 'fulfilled' && r.value?.[1]) {
        smConsensusMap.set(r.value[0], r.value[1]);
      }
    }
    log.info(`聪明钱共识完成: ${smConsensusMap.size}/${smEntries.length} 个有数据`);
  }

  // ── 链上操纵检测（v3.3）──
  // 全量检测：每 8 小时一次；可疑 token 跟踪：每 2 小时一次
  let onChainAnalysisMap = new Map();
  if (config.surf.enabled && smartMoneyMap.size > 0) {
    try {
      // 加载之前已知的可疑 token
      const knownSuspicious = cache.getSuspiciousTokens();

      // 阶段 1: 可疑 token 跟踪（只检查已知的，每 2 小时）
      for (const st of knownSuspicious) {
        if (cache.shouldTrackSuspicious(st.symbol) && smartMoneyMap.has(st.symbol)) {
          try {
            const trackResult = await detectOnChainManipulation(
              new Map([[st.symbol, smartMoneyMap.get(st.symbol)]]), config,
            );
            if (trackResult.size > 0) {
              for (const [sym, data] of trackResult) onChainAnalysisMap.set(sym, data);
              cache.recordSuspiciousTrack(st.symbol);
              log.info(`链上跟踪: ${st.symbol} ${trackResult.get(st.symbol)?.suspicion ? '⚠️ 仍可疑' : '✅ 已缓解'}`);
            }
          } catch (err) { log.debug(`链上跟踪 ${st.symbol} 失败:`, err.message); }
        }
      }

      // 阶段 2: 全量检测（每 8 小时）
      if (cache.shouldRunFullOnChainScan()) {
        onChainAnalysisMap = await detectOnChainManipulation(smartMoneyMap, config);
        const suspiciousSymbols = [...onChainAnalysisMap.entries()]
          .filter(([, r]) => r.suspicion).map(([sym]) => sym);
        cache.recordOnChainScan(suspiciousSymbols);
        if (onChainAnalysisMap.size > 0) {
          const suspicious = suspiciousSymbols.length;
          log.info(`链上全量检测: ${onChainAnalysisMap.size} 个分析, ${suspicious} 个可疑`);
        }
      } else {
        const lastScan = cache.getLastOnChainScan();
        const nextScan = new Date(new Date(lastScan).getTime() + 8 * 3600 * 1000);
        log.debug(`链上全量检测: 跳过 (下次 ${nextScan.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })})`);
      }
    } catch (err) { log.warn('链上操纵检测失败:', err.message); }
  }

  for (const candidate of candidates) {
    try {
      // 获取 OKX 免费数据
      const okxData = await fetchOkxData(candidate, config);

      // v3.4: 补全该代币推送记录的事后表现
      const currentPrice = parseFloat(okxData.ticker?.last);
      if (!isNaN(currentPrice) && currentPrice > 0) {
        cache.backfillPostAlertPerformance(candidate.symbol, currentPrice);
      }

      // 轻量评分
      const t1Score = lightScore(candidate, okxData, config);

      // 获取历史异常状态
      const historicalState = cache.getAnomalyState(candidate.symbol) || {};

      // 异常检测（传入 Smart Money 信号）
      const smSignal = smartMoneyMap.get(candidate.symbol?.toUpperCase()) || null;

      // v3.4: 准备历史类比案例供 cluePackage 使用
      const historicalSimilar = cache.getSimilarHistoricalCases([], candidate.symbol, 3);

      // v3.6: Token 安全风险评估（仅对有 SM 信号或新闻驱动的候选执行）
      let tokenRiskData = null;
      const tokenAddress = smSignal?.tokenAddress || candidate.address || candidate.tokenAddress;
      const chain = config.smartMoney?.chain || 'ethereum';
      if (tokenAddress && (smSignal || candidate.source === 'news_driven' || candidate.priority)) {
        try {
          tokenRiskData = await fetchTokenReport(tokenAddress, chain);
          if (tokenRiskData?.rugRiskScore >= 40) {
            log.info(`🔒 Token安全: ${candidate.symbol} 风险分${tokenRiskData.rugRiskScore}/100 (${tokenRiskData.riskLevel})`);
          }
        } catch (err) {
          log.debug(`Token Report 失败 [${candidate.symbol}]:`, err.message?.slice(0, 60));
        }
      }

      // v3.6: 新闻密度分析（仅对新闻驱动候选或有新闻上下文的币执行）
      let newsDensityData = null;
      if (candidate.source === 'news_driven' || (okxData.news && okxData.news.length >= 3)) {
        try {
          newsDensityData = await fetchNewsDensity(candidate.symbol, { profile: config.okx.profile });
          if (newsDensityData?.isDense) {
            log.info(`📰 新闻密度: ${candidate.symbol} ${newsDensityData.density}条/h (${newsDensityData.count}条)`);
          }
        } catch (err) {
          log.debug(`News Density 失败 [${candidate.symbol}]:`, err.message?.slice(0, 60));
        }
      }

      const anomalyReport = detectAnomalies(
        { ...okxData, symbol: candidate.symbol },
        historicalState,
        config.anomalyThresholds || {},
        smSignal,
        {
          historicalSimilar,
          tier1Peers: tier1Results.slice(0, 30),
          smConsensus: smConsensusMap.get(candidate.symbol?.toUpperCase()) || null,
          tokenRisk: tokenRiskData,
          newsDensity: newsDensityData,
          crossExchange: okxData.crossExchange,
        },
      );

      // 用检测到的异常类型检索更精准的历史案例
      if (anomalyReport.anomalyCount > 0) {
        const detectedTypes = anomalyReport.anomalies.map(a => a.type);
        const betterMatches = cache.getSimilarHistoricalCases(detectedTypes, candidate.symbol, 3);
        if (betterMatches.length > historicalSimilar.length) {
          anomalyReport.cluePackage.historicalSimilar = betterMatches;
        }
      }

      // ── v3.7: 方向评分 (多因子加权) ──
      const oiChange24h = okxData.oiHistory?.length >= 2
        ? ((parseFloat(okxData.oiHistory[0]?.oi || okxData.oiHistory[0]?.oiUsd || 0) -
            parseFloat(okxData.oiHistory[okxData.oiHistory.length - 1]?.oi || okxData.oiHistory[okxData.oiHistory.length - 1]?.oiUsd || 0)) /
            parseFloat(okxData.oiHistory[okxData.oiHistory.length - 1]?.oi || okxData.oiHistory[okxData.oiHistory.length - 1]?.oiUsd || 1)) * 100
        : 0;
      const directionalScore = computeDirectionalScore({
        fr: okxData.fundingRateCurrent,
        priceChange24h: okxData.priceChange24h,
        oiChange24h,
        oiMcRatio: anomalyReport.anomalies.find(a => a.type === 'oi_mc_ratio')?.oiMcRatio || null,
        smConsensus: smConsensusMap.get(candidate.symbol?.toUpperCase()),
        newsDensity: newsDensityData,
        sentiment: okxData.sentiment,
        volumeSurge: anomalyReport.anomalies.some(a => a.type === 'volume_surge'),
        tokenRisk: tokenRiskData,
      });

      const result = {
        candidate,
        okxData,
        t1Score,
        anomalyReport,
        directionalScore,
      };

      tier1Results.push(result);

      // 保存异常状态（供下次对比）
      cache.saveAnomalyState(candidate.symbol, {
        avgVol7d: historicalState.avgVol7d
          ? (historicalState.avgVol7d * 6 + okxData.volume24h) / 7
          : okxData.volume24h,
        lastFr: okxData.fundingRateCurrent,
        lastSentiment: okxData.sentiment?.sentiment || okxData.sentiment?.direction,
        concentration: historicalState.concentration,
        holders: smSignal?.holders || candidate.holders || historicalState.holders,
        prevHolders: historicalState.holders || null,
      });

      // 有异常 → LLM 分析 → 评估是否推送
      if (anomalyReport.anomalyCount > 0) {
        const pushHistory = cache.getPushHistory(candidate.symbol);
        const marketContext = {
          price: okxData.ticker?.last,
          priceChange24h: okxData.priceChange24h,
          fundingRate: okxData.fundingRateCurrent,
          oi: okxData.oiCurrent,
          volume24h: okxData.volume24h,
          news: okxData.news || [],
          sentiment: okxData.sentiment,
        };
        const extendedCtx = {
          pushHistory,
          onChainAnalysis: onChainAnalysisMap.get(candidate.symbol?.toUpperCase()) || null,
          smConsensus: smConsensusMap.get(candidate.symbol?.toUpperCase()) || null,
          tokenRisk: tokenRiskData,
          newsDensity: newsDensityData,
          directionalScore,
        };

        // ── 第一轮 LLM 分析 ──
        const firstPass = await reasonAboutEvents(
          anomalyReport, marketContext, config.claude, smSignal, extendedCtx,
        );
        result.eventAnalysis = firstPass;

        // ── 第二轮验证分析（首轮判定推送 或 异常分 >= 5）──
        if (firstPass.shouldPush || anomalyReport.anomalyScore >= 5) {
          try {
            const verificationData = await fetchVerificationData(
              anomalyReport, firstPass, candidate, okxData, smSignal, config,
            );
            if (Object.keys(verificationData).length > 0) {
              const secondPass = await reasonAboutEvents(
                anomalyReport, marketContext, config.claude, smSignal,
                { ...extendedCtx, verificationData },
              );
              // 用第二轮结果覆盖（更深入）
              result.eventAnalysis = secondPass;
              log.info(`深度验证: ${candidate.symbol} → ${secondPass.conclusion?.slice(0, 40)}`);
            }
          } catch (err) {
            log.warn(`深度验证失败 [${candidate.symbol}]:`, err.message);
            // 保留第一轮结果
          }
        }

        const finalAnalysis = result.eventAnalysis;

        // v3.5: 高质量 SM 共识独立触发（即使 anomalyCount==0 也可触发 LLM 分析）
        if (!finalAnalysis && smConsensusMap.has(candidate.symbol?.toUpperCase())) {
          const consensus = smConsensusMap.get(candidate.symbol?.toUpperCase());
          if (consensus?.weightedLongRatio >= (config.smartMoneyQuality?.weightedLong || 60)
              && consensus?.avgTraderWinRate >= (config.smartMoneyQuality?.avgWinRate || 70)) {
            log.info(`🧠 高质量SM共识独立分析: ${candidate.symbol} (多头${consensus.weightedLongRatio}%, 胜率${consensus.avgTraderWinRate}%)`);
            try {
              const fakeReport = {
                symbol: candidate.symbol,
                anomalyCount: 1,
                anomalyScore: 8,
                anomalies: [{
                  type: 'sm_consensus_strong',
                  detail: `SM共识: 资金多头${consensus.weightedLongRatio}% | SM胜率${consensus.avgTraderWinRate}%`,
                  consensusData: consensus,
                }],
                hasCritical: true,
                hasCrossSignal: false,
              };
              const marketCtx = {
                price: okxData.ticker?.last,
                priceChange24h: okxData.priceChange24h,
                fundingRate: okxData.fundingRateCurrent,
                oi: okxData.oiCurrent,
                volume24h: okxData.volume24h,
                news: okxData.news || [],
                sentiment: okxData.sentiment,
              };
              const analysis = await reasonAboutEvents(
                fakeReport, marketCtx, config.claude, smSignal,
                { pushHistory: cache.getPushHistory(candidate.symbol), smConsensus: consensus },
              );
              result.eventAnalysis = analysis;
              if (analysis.shouldPush) {
                await sendAnomalyAlert(result, config, cache.getPushHistory(candidate.symbol));
                anomalyReports.push(fakeReport);
                cache.recordPush(candidate.symbol, {
                  title: analysis.title,
                  conclusion: analysis.conclusion,
                  price: okxData.ticker?.last,
                  priceChange24h: okxData.priceChange24h,
                  fundingRate: okxData.fundingRateCurrent,
                  oi: okxData.oiCurrent,
                  volume24h: okxData.volume24h,
                  anomalyScore: 8,
                  anomalyTypes: ['sm_consensus_strong'],
                });
              }
            } catch (err) {
              log.warn(`SM共识独立分析失败 [${candidate.symbol}]:`, err.message);
            }
          }
        }

        if (finalAnalysis.shouldPush) {
          log.warn(`🚨 推送: ${candidate.symbol} — ${finalAnalysis.title}`);
          await sendAnomalyAlert(result, config, cache.getPushHistory(candidate.symbol));
          anomalyReports.push(anomalyReport);
          cache.recordPush(candidate.symbol, {
            title: finalAnalysis.title,
            conclusion: finalAnalysis.conclusion,
            price: okxData.ticker?.last,
            priceChange24h: okxData.priceChange24h,
            fundingRate: okxData.fundingRateCurrent,
            oi: okxData.oiCurrent,
            volume24h: okxData.volume24h,
            anomalyScore: anomalyReport.anomalyScore,
            anomalyTypes: anomalyReport.anomalies.map(a => a.type),
            directionalScore,
          });
        } else {
          log.info(`静默: ${candidate.symbol} — ${finalAnalysis.conclusion || 'LLM判定无需推送'}`);
        }
      }

      // ── 链上可疑独立触发 LLM（即使 anomalyCount==0）──
      const onChainResult = onChainAnalysisMap.get(candidate.symbol?.toUpperCase());
      if (onChainResult?.suspicion && !result.eventAnalysis) {
        log.info(`🔗 链上可疑独立分析: ${candidate.symbol}`);
        try {
          const pushHistory = cache.getPushHistory(candidate.symbol);
          const fakeReport = {
            symbol: candidate.symbol,
            anomalyCount: 1,
            anomalyScore: 5,
            anomalies: [{
              type: 'on_chain_manipulation',
              detail: `链上操纵检测: ${onChainResult.evidence}`,
            }],
            hasCritical: true,
            hasCrossSignal: false,
          };
          const marketContext = {
            price: okxData.ticker?.last,
            priceChange24h: okxData.priceChange24h,
            fundingRate: okxData.fundingRateCurrent,
            oi: okxData.oiCurrent,
            volume24h: okxData.volume24h,
            news: okxData.news || [],
            sentiment: okxData.sentiment,
          };
          const analysis = await reasonAboutEvents(
            fakeReport, marketContext, config.claude, smSignal,
            { pushHistory, onChainAnalysis: onChainResult },
          );
          result.eventAnalysis = analysis;

          if (analysis.shouldPush) {
            log.warn(`🚨 链上操纵推送: ${candidate.symbol} — ${analysis.title}`);
            await sendAnomalyAlert(result, config, pushHistory);
            anomalyReports.push(fakeReport);
            cache.recordPush(candidate.symbol, {
              title: analysis.title,
              conclusion: analysis.conclusion,
              price: okxData.ticker?.last,
              priceChange24h: okxData.priceChange24h,
              fundingRate: okxData.fundingRateCurrent,
              oi: okxData.oiCurrent,
              volume24h: okxData.volume24h,
              anomalyScore: 5,
              anomalyTypes: ['on_chain_manipulation'],
            });
          }
        } catch (err) {
          log.warn(`链上可疑分析失败 [${candidate.symbol}]:`, err.message);
        }
      }

      // 记录到历史
      cache.recordScan(candidate.symbol, t1Score.lightScore, 'T1', anomalyReport.anomalyScore);
    } catch (err) {
      log.error(`Tier 1 失败 [${candidate.symbol}]:`, err.message);
    }
  }

  log.info(`─── Tier 1 完成: ${tier1Results.length} 个扫描, ${anomalyReports.length} 个异常 ───`);

  // ── 链上可疑独立分析（处理不在 Tier 1 候选中的可疑 token）──
  const analyzedSymbols = new Set(tier1Results.map(r => r.candidate?.symbol?.toUpperCase()));
  for (const [sym, onChainResult] of onChainAnalysisMap) {
    if (!onChainResult.suspicion) continue;
    if (analyzedSymbols.has(sym)) continue; // 已在候选循环中处理
    log.info(`🔗 链上可疑独立分析: ${sym} (不在候选池中)`);
    try {
      // 快速获取 OKX 数据
      const okxData = await fetchOkxData({ symbol: sym, instId: `${sym}-USDT-SWAP` }, config);
      const pushHistory = cache.getPushHistory(sym);
      const smSignal = smartMoneyMap.get(sym) || null;
      const fakeReport = {
        symbol: sym,
        anomalyCount: 1,
        anomalyScore: 5,
        anomalies: [{
          type: 'on_chain_manipulation',
          detail: `链上操纵检测: ${onChainResult.evidence}`,
        }],
        hasCritical: true,
        hasCrossSignal: false,
      };
      const marketContext = {
        price: okxData.ticker?.last,
        priceChange24h: okxData.priceChange24h,
        fundingRate: okxData.fundingRateCurrent,
        oi: okxData.oiCurrent,
        volume24h: okxData.volume24h,
        news: okxData.news || [],
        sentiment: okxData.sentiment,
      };
      const analysis = await reasonAboutEvents(
        fakeReport, marketContext, config.claude, smSignal,
        { pushHistory, onChainAnalysis: onChainResult },
      );

      if (analysis.shouldPush) {
        log.warn(`🚨 链上操纵推送: ${sym} — ${analysis.title}`);
        const fakeResult = {
          candidate: { symbol: sym },
          okxData,
          eventAnalysis: analysis,
          anomalyReport: fakeReport,
        };
        await sendAnomalyAlert(fakeResult, config, pushHistory);
        anomalyReports.push(fakeReport);
        cache.recordPush(sym, {
          title: analysis.title,
          conclusion: analysis.conclusion,
          price: okxData.ticker?.last,
          priceChange24h: okxData.priceChange24h,
          fundingRate: okxData.fundingRateCurrent,
          oi: okxData.oiCurrent,
          volume24h: okxData.volume24h,
          anomalyScore: 5,
          anomalyTypes: ['on_chain_manipulation'],
        });
      } else {
        log.info(`链上操纵静默: ${sym} — ${analysis.conclusion}`);
      }
    } catch (err) {
      log.warn(`链上可疑独立分析失败 [${sym}]:`, err.message);
    }
  }

  return { tier1Results, anomalyReports, onChainAnalysisMap, smartMoneyMap };
}

// ── Tier 2: Surf 深度扫描 ────────────────────────────────────────────

async function runTier2DeepScan(tier2Candidates, config, smartMoneyMap = new Map()) {
  log.info('─── Tier 2: 深度扫描开始 ───');
  const reports = [];

  for (const t1Result of tier2Candidates) {
    const { candidate, okxData, anomalyReport, t1Score } = t1Result;

    // 检查 Surf credits 预算
    const creditsRemaining = config.surf.dailyBudget - getCreditsUsed();
    if (creditsRemaining < 5) {
      log.warn(`Surf credits 不足 (${creditsRemaining}), 跳过 ${candidate.symbol}`);
      continue;
    }

    try {
      // 获取 Surf 链上数据
      const surfData = await fetchSurfData(candidate, config);

      // 完整评分（使用 scoring-engine 原有逻辑）
      const report = await scoreCandidate(candidate, config);
      reports.push(report);

      // 跨信号汇聚 → LLM 事件推理
      if (anomalyReport.hasCrossSignal) {
        log.info(`跨信号汇聚: ${candidate.symbol}, 启动 LLM 推理`);
        const smSignal = smartMoneyMap?.get(candidate.symbol?.toUpperCase()) || null;
        const eventAnalysis = await reasonAboutEvents(
          anomalyReport,
          {
            price: okxData.ticker?.last,
            priceChange24h: okxData.priceChange24h,
            fundingRate: okxData.fundingRateCurrent,
            oi: okxData.oiCurrent,
            volume24h: okxData.volume24h,
            news: okxData.news || [],
            sentiment: okxData.sentiment,
          },
          config.claude,
          smSignal,
        );
        report.eventAnalysis = eventAnalysis;
        log.info(`事件推理: ${eventAnalysis.patterns?.join(', ')} (置信度 ${eventAnalysis.confidence})`);
      }

      // alert 级 → 发送
      cache.recordScan(candidate.symbol, report.totalScore, report.grade);

      if (report.alert) {
        log.warn(`⚡ ${report.grade}级信号: ${candidate.symbol} | ${report.phase.phase}`);
        await sendAlert(report, config);
      }
    } catch (err) {
      log.error(`Tier 2 失败 [${candidate.symbol}]:`, err.message);
    }
  }

  log.info(`─── Tier 2 完成: ${reports.length} 个深度评分 ───`);
  return reports;
}

// ── Smart Money 地址同步 ──────────────────────────────────────────────

let lastSmartMoneySync = null;

/**
 * 每日同步聪明钱地址（从 Surf wallet-labels → lists.json）
 * 仅在首次运行或距上次同步 > N 小时时触发
 */
async function maybeSyncSmartMoneyWallets(config) {
  const syncIntervalMs = (config.smartMoney?.syncIntervalHours || 24) * 3600 * 1000;
  const now = Date.now();

  if (lastSmartMoneySync && (now - lastSmartMoneySync) < syncIntervalMs) return;

  log.info('开始同步聪明钱地址...');
  try {
    const autoAddresses = await getLabeledSmartMoneyWallets();
    if (autoAddresses.length > 0) {
      await syncSmartMoneyWalletsToFile(autoAddresses);
      lastSmartMoneySync = now;
      log.info(`聪明钱同步完成: ${autoAddresses.length} 个地址`);
    } else {
      log.info('Surf 未返回聪明钱地址，保留现有列表');
    }
  } catch (err) {
    log.warn('聪明钱同步失败:', err.message);
  }
}

// ── 主扫描流程 ───────────────────────────────────────────────────────

export async function runScan(config) {
  const scanStart = Date.now();
  log.info('╔══════════════════════════════════════════╗');
  log.info('║        妖币监控雷达 v3.8 — 开始扫描       ║');
  log.info('╚══════════════════════════════════════════╝');

  // 每次扫描重新读取配置（支持热更新）
  let freshConfig = getConfig();
  setDailyBudget(freshConfig.surf.dailyBudget);

  // ── Smart Money 地址同步（仅作 Surf 兜底用）──
  if (freshConfig.smartMoney?.enabled) {
    await maybeSyncSmartMoneyWallets(freshConfig);
    // 同步后重新加载配置（lists.json 已更新）
    if (freshConfig.lists.smartMoneyWallets.size === 0) {
      freshConfig = getConfig();
      setDailyBudget(freshConfig.surf.dailyBudget);
    }
  }

  try {
    // 候选发现
    const candidates = await discoverCandidates(freshConfig);
    const filtered = quickFilter(candidates, freshConfig);
    if (filtered.length === 0) {
      log.info('本轮无合格候选');
      saveScanResult([], { scanTime: new Date().toISOString(), creditsUsed: getCreditsUsed() });
      return [];
    }

    const enriched = await enrichCandidates(filtered, freshConfig);
    const tier1Candidates = enriched.slice(0, freshConfig.tier1.maxCandidates);
    log.info(`Tier 1 候选: ${tier1Candidates.length} 个`);

    // ── Tier 1: OKX 免费轻扫 ──
    const { tier1Results, anomalyReports, onChainAnalysisMap, smartMoneyMap } = await runTier1Scan(tier1Candidates, freshConfig);

    // 保存 Tier 1 结果到 Dashboard
    saveTier1Result(
      tier1Results.map(r => ({
        symbol: r.candidate.symbol,
        lightScore: r.t1Score.lightScore,
        anomalyCount: r.anomalyReport.anomalyCount,
        anomalyScore: r.anomalyReport.anomalyScore,
        priceChange24h: r.okxData.priceChange24h,
        fundingRate: r.okxData.fundingRateCurrent,
      })),
      {
        scanTime: new Date().toISOString(),
        candidatesScanned: tier1Results.length,
        anomaliesFound: anomalyReports.length,
        creditsUsed: getCreditsUsed(),
      },
    );

    // 保存异常状态到 Dashboard
    saveAnomalies(anomalyReports);

    // ── Tier 2: Surf 深度扫描（仅异常币）──
    const tier2Threshold = freshConfig.tier1?.anomalyThreshold || 3;
    const tier2Base = filterTier2Candidates(
      tier1Results.map(r => ({ anomalyReport: r.anomalyReport, candidate: r.candidate })),
      tier2Threshold,
    );

    // v3.3: 放宽 Tier 2 门槛 — 链上可疑 或 新闻驱动的也可进
    const tier2SymbolSet = new Set(tier2Base.map(r => r.anomalyReport?.symbol));
    for (const r of tier1Results) {
      const sym = r.candidate?.symbol;
      if (tier2SymbolSet.has(sym)) continue;
      const isOnChainSuspicious = onChainAnalysisMap.get(sym?.toUpperCase())?.suspicion;
      const isNewsDriven = r.candidate?.source === 'news_driven';
      if ((isOnChainSuspicious || isNewsDriven) && r.anomalyReport?.anomalyCount > 0) {
        tier2Base.push({ anomalyReport: r.anomalyReport, candidate: r.candidate });
        tier2SymbolSet.add(sym);
        log.info(`Tier 2 降门槛: ${sym} (${isOnChainSuspicious ? '链上可疑' : '新闻驱动'})`);
      }
    }
    const tier2Candidates = tier2Base;

    let tier2Reports = [];
    if (tier2Candidates.length > 0) {
      // 将 tier2Candidates 的 t1Result 找出来
      const t1Map = new Map(tier1Results.map(r => [r.candidate.symbol, r]));
      const tier2WithData = tier2Candidates
        .map(ar => t1Map.get(ar.anomalyReport.symbol))
        .filter(Boolean);

      tier2Reports = await runTier2DeepScan(tier2WithData, freshConfig, smartMoneyMap);
    }

    // ── 保存到 Dashboard ──
    const duration = ((Date.now() - scanStart) / 1000).toFixed(1);
    const allReports = [
      ...tier1Results.map(r => ({
        candidate: r.candidate,
        totalScore: r.t1Score.lightScore,
        grade: 'T1',
        phase: r.t1Score.phase,
        scores: { social: r.t1Score.socialDetails, squeeze: r.t1Score.squeeze },
        squeeze: r.t1Score.squeeze,
        cluster: { riskLevel: 'pending', maxClusterHolding: 0 },
        alert: false,
        summary: r.t1Score.summary,
        timestamp: r.t1Score.timestamp,
        anomalyScore: r.anomalyReport.anomalyScore,
        anomalyCount: r.anomalyReport.anomalyCount,
      })),
      ...tier2Reports,
    ];

    saveScanResult(allReports, {
      scanTime: new Date().toISOString(),
      creditsUsed: getCreditsUsed(),
      nextScanIn: (freshConfig.scan.intervalMinutes || 60) * 60,
      duration: parseFloat(duration),
      tier1Count: tier1Results.length,
      tier2Count: tier2Reports.length,
      anomalyCount: anomalyReports.length,
      llmUsage: getLLMUsage().calls,
      llmMax: freshConfig.claude?.maxMonthlyCalls || 500,
    });

    log.info('── 扫描结果 ──');
    for (const r of tier1Results) {
      const a = r.anomalyReport;
      log.info(`  T1 ${r.candidate.symbol}: ${r.t1Score.lightScore}分 | 异常:${a.anomalyCount}(${a.anomalyScore})${a.hasCritical ? ' ⚠️' : ''}`);
    }
    for (const r of tier2Reports) {
      log.info(`  T2 ${r.candidate.symbol}: ${r.grade}级 (${r.totalScore}分) [${r.phase.phase}]${r.alert ? ' ⚡' : ''}`);
    }
    log.info(`── ${duration}s | Credits: ${getCreditsUsed()} ──`);

    return allReports;
  } catch (err) {
    log.error('扫描异常:', err.message);
    return [];
  }
}

// ── 每日总结数据构建 ──────────────────────────────────────────────────

const __dir = dirname(fileURLToPath(import.meta.url));

function buildDailySummary() {
  const anomalies24h = cache.getAnomalies24h();

  // 从 latest-tier1.json 读最近一轮扫描数据
  let tier1Results = [];
  try {
    const tier1File = resolve(__dir, '..', 'data', 'latest-tier1.json');
    if (existsSync(tier1File)) {
      tier1Results = JSON.parse(readFileSync(tier1File, 'utf-8')).results || [];
    }
  } catch { /* ignore */ }

  // top 涨幅（带 FR 和异常标记）
  const gainers = tier1Results
    .filter(r => (r.priceChange24h || 0) > 0)
    .sort((a, b) => (b.priceChange24h || 0) - (a.priceChange24h || 0))
    .slice(0, 5)
    .map(r => ({
      symbol: r.symbol,
      change: r.priceChange24h || 0,
      fr: r.fundingRate || 0,
      anomalyScore: r.anomalyScore || 0,
      anomalyCount: r.anomalyCount || 0,
    }));

  // top 跌幅
  const losers = tier1Results
    .filter(r => (r.priceChange24h || 0) < 0)
    .sort((a, b) => (a.priceChange24h || 0) - (b.priceChange24h || 0))
    .slice(0, 5)
    .map(r => ({
      symbol: r.symbol,
      change: r.priceChange24h || 0,
      fr: r.fundingRate || 0,
      anomalyScore: r.anomalyScore || 0,
      anomalyCount: r.anomalyCount || 0,
    }));

  // 高 FR 异常代币（逼空信号）
  const frExtreme = tier1Results
    .filter(r => Math.abs(r.fundingRate || 0) > 0.001)
    .sort((a, b) => Math.abs(b.fundingRate || 0) - Math.abs(a.fundingRate || 0))
    .slice(0, 5)
    .map(r => ({
      symbol: r.symbol,
      fr: r.fundingRate || 0,
      change: r.priceChange24h || 0,
    }));

  // 有异常的代币（从 tier1 结果）
  const anomalyTokens = tier1Results
    .filter(r => (r.anomalyCount || 0) > 0)
    .sort((a, b) => (b.anomalyScore || 0) - (a.anomalyScore || 0))
    .slice(0, 10)
    .map(r => ({
      symbol: r.symbol,
      anomalyCount: r.anomalyCount || 0,
      anomalyScore: r.anomalyScore || 0,
      change: r.priceChange24h || 0,
      fr: r.fundingRate || 0,
    }));

  // 推送历史（过去 24h 实际推送了什么）
  const pushHistory = [];
  try {
    const pushFile = resolve(__dir, '..', 'data', 'push-history.json');
    if (existsSync(pushFile)) {
      const allPushes = JSON.parse(readFileSync(pushFile, 'utf-8'));
      const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      for (const p of allPushes) {
        if (p.timestamp > cutoff) {
          pushHistory.push(p);
        }
      }
    }
  } catch { /* ignore */ }

  // SM 共识热点
  let smHotTokens = [];
  try {
    const overviewFile = resolve(__dir, '..', 'data', 'sm-overview.json');
    if (existsSync(overviewFile)) {
      smHotTokens = JSON.parse(readFileSync(overviewFile, 'utf-8')) || [];
    }
  } catch { /* ignore */ }

  return {
    topGainers: gainers,
    topLosers: losers,
    frExtreme,
    anomalyTokens,
    anomalies24h: anomalyTokens, // 用 tier1 实时数据替代 scan-history
    pushHistory24h: pushHistory,
    smHotTokens,
    tier1Total: tier1Results.length,
    creditReport: { used: getCreditsUsed(), budget: 300 },
  };
}

// ── 启动 ─────────────────────────────────────────────────────────────

async function startupHealthCheck(config) {
  log.info('启动健康检查...');
  const [okxStatus, surfStatus] = await Promise.all([
    okxHealthCheck(),
    config.surf.enabled ? surfHealthCheck() : Promise.resolve({ ok: true }),
  ]);

  if (!okxStatus.ok) {
    log.error('❌ OKX CLI 不可用:', okxStatus.error);
    log.error('   npm install -g @okx_ai/okx-trade-cli');
  } else log.info(`✅ OKX: ${okxStatus.version}`);

  if (!surfStatus.ok) log.warn('⚠️ Surf 不可用 → 仅 OKX 数据');
  else log.info(`✅ Surf: ${surfStatus.version || '已安装'}`);

  // 飞书 lark-cli 检查
  if (config.lark?.enabled) {
    try {
      const { exec } = await import('child_process');
      const { promisify } = await import('util');
      await promisify(exec)('lark-cli --version', { timeout: 5000 });
      log.info('✅ lark-cli: 已安装');
    } catch { log.warn('⚠️ lark-cli 未安装或不在 PATH'); }
  }

  // LLM API 检查
  if (config.claude?.apiKey) {
    if (canCallClaude(config.claude)) {
      log.info(`✅ DeepSeek LLM: 已配置 (${config.claude.model})`);
    } else {
      log.warn('⚠️ DeepSeek LLM: 月度预算已用尽');
    }
  } else {
    log.info('ℹ️ DeepSeek LLM: 未配置（使用规则兜底推理）');
  }

  return okxStatus.ok;
}

async function main() {
  const config = getConfig();
  setDailyBudget(config.surf.dailyBudget);
  const args = process.argv.slice(2);
  const runOnce = args.includes('--once');
  const devMode = args.includes('--dev');
  const reviewMode = args.includes('--review');

  // ── 复盘模式: 只跑复盘，不启动扫描 ──
  if (reviewMode) {
    const days = parseInt(args.find(a => a.startsWith('--days='))?.split('=')[1]) || 7;
    log.info('═══ 复盘模式 ═══');
    await runReview(config.claude, { days, force: true });
    process.exit(0);
    return;
  }

  log.info('╔══════════════════════════════════════════╗');
  log.info('║        妖币监控雷达 v3.8                  ║');
  log.info('╚══════════════════════════════════════════╝');
  log.info(`模式: ${runOnce ? '单次' : devMode ? '开发(5min)' : `定时(${config.scan.intervalMinutes}min)`}`);
  log.info(`架构: 两层扫描 + Token风险评估 + 新闻密度 + 自我复盘`);

  const healthy = await startupHealthCheck(config);
  if (!healthy && !args.includes('--force')) {
    log.error('健康检查失败，--force 强制启动');
    process.exit(1);
  }

  // 启动 Dashboard
  if (config.dashboard.enabled !== false) {
    try {
      await startDashboard(config.dashboard.port);
    } catch (err) { log.warn('Dashboard 启动失败:', err.message); }
  }

  if (runOnce) { await runScan(config); process.exit(0); return; }

  await runScan(config);

  // 定时扫描
  const intervalMin = devMode ? 5 : config.scan.intervalMinutes;
  const cronExpr = `0 */${intervalMin} * * * *`;
  log.info(`定时扫描: 每 ${intervalMin} 分钟 (${cronExpr})`);

  const scanJob = schedule.scheduleJob(cronExpr, async () => {
    try { await runScan(); } catch (err) { log.error('定时异常:', err.message); }
  });

  // 每日总结: GMT+8 08:00 = GMT 00:00
  const summaryHour = config.dailySummary?.hourGMT8 || 8;
  const summaryMin = 0; // 精确到分钟，GMT+8 对应的 UTC 小时
  const summaryCron = `${summaryMin} ${summaryHour - 8} * * *`;
  log.info(`每日总结: GMT+8 ${String(summaryHour).padStart(2, '0')}:00 (cron: ${summaryCron})`);

  const dailyJob = schedule.scheduleJob(summaryCron, async () => {
    try {
      log.info('── 每日总结 ──');
      const summaryData = buildDailySummary();
      await sendDailySummary(config, summaryData);
    } catch (err) { log.error('每日总结异常:', err.message); }
  });

  // 每周复盘: 周日 GMT+8 07:00 = GMT 23:00 周六
  const reviewJob = schedule.scheduleJob('0 23 * * 6', async () => {
    try {
      log.info('── 每周自我复盘 ──');
      const freshConfig = getConfig();
      await runReview(freshConfig.claude, { days: 7 });
    } catch (err) { log.error('每周复盘异常:', err.message); }
  });
  log.info('每周复盘: 周日 GMT+8 07:00');

  const shutdown = (sig) => {
    log.info(`${sig}, 退出`);
    scanJob.cancel();
    dailyJob.cancel();
    reviewJob.cancel();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  log.info('雷达运行中... (Ctrl+C 退出)');
}

main().catch(err => { console.error('启动失败:', err); process.exit(1); });
