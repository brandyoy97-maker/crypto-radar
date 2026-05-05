/**
 * okx-fetcher.js — OKX 市场数据获取模块
 *
 * 封装 OKX Trade CLI 的 market 子命令，提供行情、衍生品数据查询。
 * 所有命令均为 read-only，不需要 API Key。
 *
 * 依赖: 全局安装的 @okx_ai/okx-trade-cli (okx 命令)
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { createLogger } from './logger.js';

const execAsync = promisify(exec);
const log = createLogger('okx');

// ── 通用执行器 ────────────────────────────────────────────────────────

/**
 * 执行 OKX CLI 命令并返回解析后的 data 数组
 * @param {string} args - 命令参数（不含 okx 前缀和 --json）
 * @param {object} opts
 * @param {string} opts.profile - OKX profile 名称
 * @param {number} opts.timeout - 超时毫秒数
 * @returns {Promise<any[]>} OKX API 返回的 data 字段
 */
async function okxExec(args, { profile = 'default', timeout = 30000 } = {}) {
  const cmd = `okx --profile ${profile} --json ${args}`;
  log.debug('执行:', cmd);

  try {
    const { stdout, stderr } = await execAsync(cmd, {
      maxBuffer: 10 * 1024 * 1024, // 10MB 缓冲
      timeout,
    });

    if (!stdout?.trim()) {
      // OKX 有时把错误信息输出到 stderr 但 stdout 为空
      if (stderr?.trim()) {
        log.warn('OKX stderr:', stderr.trim());
      }
      return [];
    }

    const result = JSON.parse(stdout.trim());

    // OKX API 标准响应格式: { code: "0", msg: "", data: [...] }
    if (result.code !== undefined && result.code !== '0') {
      throw new Error(`OKX API 错误: ${result.msg} (code=${result.code})`);
    }

    return result.data ?? result;
  } catch (err) {
    // JSON 解析错误
    if (err instanceof SyntaxError) {
      log.error('OKX 返回非 JSON 数据:', err.message);
      return [];
    }
    // 命令不存在
    if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      log.error('OKX 输出超过缓冲区限制');
      return [];
    }
    throw err;
  }
}

// ── 市场数据接口 ──────────────────────────────────────────────────────

/**
 * 获取单个交易对的最新 Ticker
 * @param {string} instId - 如 "PEPE-USDT-SWAP" 或 "PEPE-USDT"
 * @param {string} profile
 * @returns {Promise<object|null>} { last, vol24h, high24h, low24h, ... }
 */
export async function getTicker(instId, profile = 'default') {
  try {
    // OKX CLI v1.2.x: instId 是位置参数
    const data = await okxExec(`market ticker ${instId}`, { profile });
    return data?.[0] ?? null;
  } catch (err) {
    log.warn(`获取 Ticker 失败 [${instId}]:`, err.message);
    return null;
  }
}

/**
 * 获取所有永续合约 Ticker（用于候选池发现）
 * @param {string} profile
 * @returns {Promise<object[]>} [{ instId, last, vol24h, ... }]
 */
export async function getSwapTickers(profile = 'default') {
  try {
    // OKX CLI v1.2.x: instType 是位置参数而非 --instType flag
    const data = await okxExec('market tickers SWAP', { profile, timeout: 60000 });
    return Array.isArray(data) ? data : [];
  } catch (err) {
    log.warn('获取永续合约 Tickers 失败:', err.message);
    return [];
  }
}

/**
 * 获取现货 Tickers（用于价格发现）
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getSpotTickers(profile = 'default') {
  try {
    const data = await okxExec('market tickers SPOT', { profile, timeout: 60000 });
    return Array.isArray(data) ? data : [];
  } catch (err) {
    log.warn('获取现货 Tickers 失败:', err.message);
    return [];
  }
}

/**
 * 获取当前资金费率
 * @param {string} instId - 永续合约 instId，如 "PEPE-USDT-SWAP"
 * @param {string} profile
 * @returns {Promise<object|null>} { fundingRate, fundingTime, nextFundingRate, ... }
 */
export async function getFundingRate(instId, profile = 'default') {
  try {
    const data = await okxExec(`market funding-rate ${instId}`, { profile });
    return data?.[0] ?? null;
  } catch (err) {
    log.warn(`获取 Funding Rate 失败 [${instId}]:`, err.message);
    return null;
  }
}

/**
 * 获取历史资金费率
 * @param {string} instId
 * @param {number} limit - 返回条数
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getFundingRateHistory(instId, limit = 30, profile = 'default') {
  try {
    const data = await okxExec(
      `market funding-rate ${instId} --history --limit ${limit}`,
      { profile }
    );
    return Array.isArray(data) ? data : [];
  } catch (err) {
    log.warn(`获取 Funding Rate 历史失败 [${instId}]:`, err.message);
    return [];
  }
}

/**
 * 获取持仓量 (Open Interest)
 * @param {string} instId - 永续合约 instId
 * @param {string} profile
 * @returns {Promise<object|null>} { oi, oiCcy, oiUsd, ... }
 */
export async function getOpenInterest(instId, profile = 'default') {
  try {
    // OKX CLI: open-interest 需要 --instType flag
    const data = await okxExec(
      `market open-interest --instType SWAP ${instId}`,
      { profile }
    );
    // 返回的是所有 SWAP 的 OI，需过滤
    const arr = Array.isArray(data) ? data : [];
    return arr.find(d => d.instId === instId) ?? arr?.[0] ?? null;
  } catch (err) {
    log.warn(`获取 OI 失败 [${instId}]:`, err.message);
    return null;
  }
}

/**
 * 获取 K 线数据（用于价格趋势分析）
 * @param {string} instId
 * @param {string} bar - K线周期: 1m/5m/15m/30m/1H/4H/1D/1W
 * @param {number} limit
 * @param {string} profile
 * @returns {Promise<string[][]>} OKX K线数组格式 [ts, o, h, l, c, vol, volCcy, ...]
 */
export async function getCandles(instId, bar = '1D', limit = 30, profile = 'default') {
  try {
    const data = await okxExec(
      `market candles ${instId} --bar ${bar} --limit ${limit}`,
      { profile }
    );
    return Array.isArray(data) ? data : [];
  } catch (err) {
    log.warn(`获取 K 线失败 [${instId}]:`, err.message);
    return [];
  }
}

/**
 * 获取订单簿深度
 * @param {string} instId
 * @param {number} depth - 档位数
 * @param {string} profile
 * @returns {Promise<object|null>} { bids: [...], asks: [...] }
 */
export async function getOrderBook(instId, depth = 20, profile = 'default') {
  try {
    const data = await okxExec(
      `market orderbook --instId ${instId} --depth ${depth}`,
      { profile }
    );
    return data?.[0] ?? null;
  } catch (err) {
    log.warn(`获取订单簿失败 [${instId}]:`, err.message);
    return null;
  }
}

/**
 * 搜索交易对（用于从代币名找到 OKX instId）
 * @param {string} keyword - 如 "PEPE", "WIF"
 * @param {string} instType - SPOT 或 SWAP
 * @param {string} profile
 * @returns {Promise<object[]>} 匹配的交易对列表
 */
export async function searchInstruments(keyword, instType = 'SPOT', profile = 'default') {
  try {
    const data = await okxExec(
      `market instruments --instType ${instType} --instId ${keyword}`,
      { profile }
    );
    return Array.isArray(data) ? data : [];
  } catch (err) {
    log.debug(`搜索交易对失败 [${keyword}]:`, err.message);
    return [];
  }
}

/**
 * 健康检查 — 验证 OKX CLI 可用
 * @returns {Promise<{ ok: boolean, version?: string, error?: string }>}
 */
export async function healthCheck() {
  try {
    const { stdout } = await execAsync('okx --version', { timeout: 5000 });
    const version = stdout.trim().split('\n')[0];
    log.info('OKX CLI 检测通过:', version);
    return { ok: true, version };
  } catch (err) {
    const error = 'OKX CLI 未安装或不在 PATH 中。请运行: npm install -g @okx_ai/okx-trade-cli';
    log.error(error);
    return { ok: false, error };
  }
}

// ── v1.3.1 新增命令 ──────────────────────────────────────────────────

/**
 * 市场筛选（v1.3.1）— 多维度筛选交易对
 * 替代 Surf market-ranking，免费
 *
 * @param {object} opts
 * @param {string} opts.instType - SPOT|SWAP|FUTURES
 * @param {string} [opts.sortBy] - 排序字段
 * @param {string} [opts.sortOrder] - asc|desc
 * @param {number} [opts.limit]
 * @param {number} [opts.minVolUsd24h] - 最低24h成交量
 * @param {number} [opts.minChg24hPct] - 最低24h涨跌幅
 * @param {number} [opts.minMarketCapUsd] - 最低市值
 * @param {number} [opts.minFundingRate] - 最低资金费率
 * @param {number} [opts.maxFundingRate] - 最高资金费率
 * @param {number} [opts.minOiUsd] - 最低持仓量
 * @param {string} profile
 * @returns {Promise<object[]>} 筛选结果，v1.2.7 返回 null
 */
export async function getMarketFilter(opts = {}, profile = 'default') {
  const {
    instType = 'SWAP', sortBy, sortOrder, limit = 50,
    minVolUsd24h, minChg24hPct, maxChg24hPct,
    minMarketCapUsd, minFundingRate, maxFundingRate,
    minOiUsd, baseCcy, quoteCcy,
  } = opts;

  const args = [`market filter --instType ${instType}`];
  if (sortBy) args.push(`--sortBy ${sortBy}`);
  if (sortOrder) args.push(`--sortOrder ${sortOrder}`);
  if (limit) args.push(`--limit ${limit}`);
  if (minChg24hPct !== undefined) args.push(`--minChg24hPct ${minChg24hPct}`);
  if (maxChg24hPct !== undefined) args.push(`--maxChg24hPct ${maxChg24hPct}`);
  if (minMarketCapUsd) args.push(`--minMarketCapUsd ${minMarketCapUsd}`);
  if (minFundingRate !== undefined) args.push(`--minFundingRate ${minFundingRate}`);
  if (maxFundingRate !== undefined) args.push(`--maxFundingRate ${maxFundingRate}`);
  if (minOiUsd) args.push(`--minOiUsd ${minOiUsd}`);
  if (baseCcy) args.push(`--baseCcy ${baseCcy}`);
  if (quoteCcy) args.push(`--quoteCcy ${quoteCcy}`);

  try {
    const data = await okxExec(args.join(' '), { profile, timeout: 60000 });
    // market filter 返回 { rows: [...], total: N } 分页格式
    return data;
  } catch (err) {
    // v1.2.7 优雅降级
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      log.debug('market filter 不可用 (需要 v1.3.1+)');
      return [];
    }
    log.warn('Market Filter 失败:', err.message);
    return [];
  }
}

/**
 * OI 历史时序（v1.3.1）— 替代 Surf exchange-perp-snapshot
 * @param {string} instId - 如 "PEPE-USDT-SWAP"
 * @param {string} period - 5m|15m|1H|4H|1D
 * @param {number} limit
 * @param {string} profile
 * @returns {Promise<object[]>} [{ ts, oi, oiCcy, oiUsd, deltaPct }]
 */
export async function getOiHistory(instId, period = '1D', limit = 30, profile = 'default') {
  try {
    const data = await okxExec(
      `market oi-history ${instId} --bar ${period} --limit ${limit}`,
      { profile }
    );
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      log.debug('oi-history 不可用 (需要 v1.3.1+)');
      return [];
    }
    log.warn(`OI History 失败 [${instId}]:`, err.message);
    return [];
  }
}

/**
 * OI 变化扫描（v1.3.1）— 扫描 OI 大幅变化的交易对
 * @param {object} opts
 * @param {string} opts.instType - SWAP|FUTURES
 * @param {string} opts.bar - 5m|15m|1H|4H|1D
 * @param {string} [opts.sortBy] - 排序字段
 * @param {number} [opts.limit]
 * @param {number} [opts.minAbsOiDeltaPct] - 最小 OI 变化百分比
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getOiChange(opts = {}, profile = 'default') {
  const { instType = 'SWAP', bar = '1D', sortBy, sortOrder, limit = 20, minAbsOiDeltaPct, minOiUsd, minVolUsd24h } = opts;
  const args = [`market oi-change --instType ${instType} --bar ${bar}`];
  if (sortBy) args.push(`--sortBy ${sortBy}`);
  if (sortOrder) args.push(`--sortOrder ${sortOrder}`);
  if (limit) args.push(`--limit ${limit}`);
  if (minAbsOiDeltaPct) args.push(`--minAbsOiDeltaPct ${minAbsOiDeltaPct}`);
  if (minOiUsd) args.push(`--minOiUsd ${minOiUsd}`);
  if (minVolUsd24h) args.push(`--minVolUsd24h ${minVolUsd24h}`);

  try {
    const data = await okxExec(args.join(' '), { profile, timeout: 60000 });
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      return [];
    }
    log.warn('OI Change 扫描失败:', err.message);
    return [];
  }
}

/**
 * 代币情绪快照（v1.3.1）— 替代 Surf social-sentiment + social-ranking
 * @param {string} coins - 逗号分隔的代币列表，如 "BTC,ETH,PEPE"
 * @param {string} period - 24h|7d
 * @param {string} profile
 * @returns {Promise<object|null>} 情绪数据
 */
export async function getCoinSentiment(coins, period = '24h', profile = 'default') {
  try {
    const data = await okxExec(
      `news coin-sentiment --coins ${coins} --period ${period}`,
      { profile }
    );
    return data ?? null;
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      log.debug('coin-sentiment 不可用 (需要 v1.3.1+)');
      return null;
    }
    log.warn('Coin Sentiment 失败:', err.message);
    return null;
  }
}

/**
 * 情绪排行（v1.3.1）— 替代 Surf social-ranking
 * @param {string} period - 24h|7d
 * @param {number} limit
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getSentimentRank(period = '24h', limit = 30, profile = 'default') {
  try {
    const data = await okxExec(
      `news sentiment-rank --period ${period} --limit ${limit}`,
      { profile }
    );
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      return [];
    }
    log.warn('Sentiment Rank 失败:', err.message);
    return [];
  }
}

/**
 * 新闻搜索（v1.3.1）— 新能力
 * @param {string} keyword
 * @param {object} opts
 * @param {string} [opts.coins] - 逗号分隔代币
 * @param {string} [opts.sentiment] - bullish|bearish|neutral
 * @param {number} [opts.limit]
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getNewsSearch(keyword, opts = {}, profile = 'default') {
  const { coins, sentiment, limit = 10 } = opts;
  const args = [`news search --keyword "${keyword}"`];
  if (coins) args.push(`--coins ${coins}`);
  if (sentiment) args.push(`--sentiment ${sentiment}`);
  if (limit) args.push(`--limit ${limit}`);

  try {
    const data = await okxExec(args.join(' '), { profile });
    const items = Array.isArray(data) ? data : data?.details || [];
    return items;
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      return [];
    }
    log.warn(`News Search 失败 [${keyword}]:`, err.message);
    return [];
  }
}

/**
 * 最新新闻（v1.3.1）
 * @param {object} opts
 * @param {string} [opts.coins] - 逗号分隔代币
 * @param {number} [opts.limit]
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getLatestNews(opts = {}, profile = 'default') {
  const { coins, limit = 20 } = opts;
  const args = ['news latest'];
  if (coins) args.push(`--coins ${coins}`);
  if (limit) args.push(`--limit ${limit}`);

  try {
    const data = await okxExec(args.join(' '), { profile });
    const items = Array.isArray(data) ? data : data?.details || [];
    return items;
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      return [];
    }
    log.warn('Latest News 失败:', err.message);
    return [];
  }
}

/**
 * 按币种获取新闻（v1.3.1 news by-coin）
 * @param {string} coin - 代币符号
 * @param {object} opts
 * @param {number} [opts.limit]
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getNewsByCoin(coin, opts = {}, profile = 'default') {
  const { limit = 10 } = opts;
  const args = [`news by-coin --coins ${coin}`];
  if (limit) args.push(`--limit ${limit}`);

  try {
    const data = await okxExec(args.join(' '), { profile });
    const items = Array.isArray(data) ? data : data?.details || [];
    return items;
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      return [];
    }
    log.debug(`News by-coin 失败 [${coin}]:`, err.message);
    return [];
  }
}

/**
 * 代币情绪趋势（v1.3.1）
 * @param {string} coin - 代币符号
 * @param {string} period - 24h|7d
 * @param {number} points - 数据点数
 * @param {string} profile
 * @returns {Promise<object[]>}
 */
export async function getCoinTrend(coin, period = '24h', points = 24, profile = 'default') {
  try {
    const data = await okxExec(
      `news coin-trend ${coin} --period ${period} --points ${points}`,
      { profile }
    );
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.message?.includes('Unknown subgroup') || err.message?.includes('Unknown command')) {
      return [];
    }
    log.warn(`Coin Trend 失败 [${coin}]:`, err.message);
    return [];
  }
}

// ── Onchain OS 聪明钱信号（免费，替代 Surf SQL）────────────────────────

/**
 * 通用 Onchain OS 命令执行器
 */
async function onchainosExec(args, { timeout = 15000 } = {}) {
  const cmd = `onchainos ${args}`;
  log.debug('执行:', cmd);
  try {
    const { stdout } = await execAsync(cmd, { timeout, maxBuffer: 5 * 1024 * 1024 });
    if (!stdout?.trim()) return null;
    const result = JSON.parse(stdout.trim());
    if (!result.ok) {
      log.warn(`OnchainOS 错误:`, result.error || result.message || 'unknown');
      return null;
    }
    return result.data;
  } catch (err) {
    log.warn(`OnchainOS 失败 [${args.slice(0, 60)}]:`, err.message?.slice(0, 80));
    return null;
  }
}

/**
 * 获取聪明钱/鲸鱼聚合买入信号（Tier 1 主用）
 * 返回被多个聪明钱同时买入的 token 列表
 *
 * @param {string} chain - 链名 (ethereum/solana/base/arbitrum_one 等)
 * @param {string} walletType - 1=Smart Money, 2=KOL, 3=Whale, 1,3=SM+Whale
 * @param {number} limit
 * @returns {Promise<Array<{symbol, tokenAddress, walletCount, amountUsd, soldRatioPercent, walletAddresses, chainIndex}>>}
 */
export async function fetchSmartMoneySignals(chain = 'ethereum', walletType = '1', limit = 50) {
  const data = await onchainosExec(
    `signal list --chain ${chain} --wallet-type ${walletType} --limit ${limit}`
  );
  if (!Array.isArray(data)) return [];

  return data.map(item => ({
    symbol: item.token?.symbol?.toUpperCase() || '',
    tokenAddress: item.token?.tokenAddress || '',
    name: item.token?.name || '',
    walletCount: parseInt(item.triggerWalletCount) || 0,
    amountUsd: parseFloat(item.amountUsd) || 0,
    soldRatioPercent: parseFloat(item.soldRatioPercent) || 0,
    walletAddresses: (item.triggerWalletAddress || '').split(',').filter(Boolean),
    marketCapUsd: parseFloat(item.token?.marketCapUsd) || 0,
    holders: parseInt(item.token?.holders) || 0,
    top10HolderPercent: parseFloat(item.token?.top10HolderPercent) || 0,
    chainIndex: item.chainIndex,
    timestamp: item.timestamp,
  })).filter(s => s.symbol);
}

/**
 * 获取聪明钱最近交易明细（Tier 2 深度用）
 *
 * @param {string} trackerType - smart_money / kol / multi_address
 * @param {number} tradeType - 0=all, 1=buy, 2=sell
 * @param {string} chain
 * @param {number} limit
 * @returns {Promise<Array>}
 */
export async function fetchSmartMoneyActivities(trackerType = 'smart_money', tradeType = 1, chain, limit = 20) {
  const chainArg = chain ? ` --chain ${chain}` : '';
  const data = await onchainosExec(
    `tracker activities --tracker-type ${trackerType} --trade-type ${tradeType}${chainArg} --limit ${limit}`
  );
  return Array.isArray(data) ? data : [];
}

// ── v3.5 聪明钱信号套件（OKX Onchain OS）──────────────────────────────

/**
 * 全市场聪明钱概览（v3.5）
 * 从多个维度获取聪明钱活动: signal list 按钱包类型聚合 + leaderboard 顶尖交易员
 * 用于 Tier 1 批量扫描，发现全市场聪明钱偏好
 *
 * @param {object} opts
 * @param {string} [opts.chain='ethereum'] - 链名
 * @param {number} [opts.signalLimit=50] - 信号数量
 * @param {string} [opts.walletType='1'] - 1=SM, 3=Whale, '1,3'=SM+Whale
 * @param {string} [opts.timeFrame='3'] - leaderboard 时间框架: 1=1D, 2=3D, 3=7D
 * @param {number} [opts.leaderboardLimit=20] - 交易员排行数量
 * @param {number} [opts.minWinRate=65] - 最低胜率%（筛选高质量交易员）
 * @returns {Promise<{ signals: Array, topTraders: Array, summary: object }>}
 */
export async function fetchSmartMoneyOverview(opts = {}) {
  const {
    chain = 'ethereum', signalLimit = 50, walletType = '1',
    timeFrame = '3', leaderboardLimit = 20, minWinRate = 65,
  } = opts;

  // 并行获取信号列表和交易员排行
  const [signals, leaderboardRaw] = await Promise.all([
    fetchSmartMoneySignals(chain, walletType, signalLimit),
    // leaderboard: 按 PnL 排序，筛选高胜率
    _fetchLeaderboard(chain, timeFrame, '1', 'smartMoney', leaderboardLimit, minWinRate),
  ]);

  // 构建全市场概览摘要
  const symbolCounts = {};
  for (const s of signals) {
    const sym = s.symbol;
    if (!symbolCounts[sym]) {
      symbolCounts[sym] = { walletCount: 0, totalUsd: 0, count: 0 };
    }
    symbolCounts[sym].walletCount += s.walletCount;
    symbolCounts[sym].totalUsd += s.amountUsd || 0;
    symbolCounts[sym].count += 1;
  }

  // 按 walletCount 排序
  const hotTokens = Object.entries(symbolCounts)
    .sort((a, b) => b[1].walletCount - a[1].walletCount)
    .slice(0, 20)
    .map(([symbol, data]) => ({ symbol, ...data }));

  // 交易员质量统计
  const topTraders = (leaderboardRaw || [])
    .filter(t => parseFloat(t.winRatePercent || 0) >= minWinRate)
    .map(t => ({
      address: t.address || t.walletAddress,
      pnl: parseFloat(t.realizedPnlUsd || 0),
      winRate: parseFloat(t.winRatePercent || 0),
      roi: parseFloat(t.roiPercent || 0),
      txs: parseInt(t.txCount || 0),
      volume: parseFloat(t.txVolumeUsd || 0),
    }));

  const summary = {
    totalSignals: signals.length,
    uniqueTokens: Object.keys(symbolCounts).length,
    avgWinRate: topTraders.length > 0
      ? (topTraders.reduce((s, t) => s + t.winRate, 0) / topTraders.length).toFixed(1)
      : null,
    topTraderCount: topTraders.length,
  };

  return { signals, topTraders, hotTokens, summary };
}

/**
 * 单币种聪明钱共识信号（v3.5）
 * 聚合 signal list（单 token）+ token top-trader（SM 标签）
 * 构建 weightedLongRatio / longRatio / capitalFlow / entryPrice 等共识指标
 *
 * @param {string} symbol - 代币符号（如 PEPE）
 * @param {string} tokenAddress - 合约地址
 * @param {object} opts
 * @param {string} [opts.chain='ethereum']
 * @param {number} [opts.signalLimit=20]
 * @returns {Promise<object|null>} 共识数据，失败返回 null
 */
export async function fetchSmartMoneyConsensus(symbol, tokenAddress, opts = {}) {
  const { chain = 'ethereum', signalLimit = 20 } = opts;

  if (!tokenAddress) {
    log.debug(`共识查询跳过: ${symbol} 无合约地址`);
    return null;
  }

  // 并行: signal list(按 token 过滤) + token top-trader(SM 标签)
  const [tokenSignals, topTradersRaw] = await Promise.all([
    onchainosExec(
      `signal list --chain ${chain} --token-address ${tokenAddress} --limit ${signalLimit}`
    ),
    onchainosExec(
      `token top-trader --chain ${chain} --address ${tokenAddress} --tag-filter 3 --limit 50`
    ),
  ]);

  // 解析信号：统计多头共识
  const signals = Array.isArray(tokenSignals) ? tokenSignals : [];
  const buySignals = signals.filter(s => s.tradeType === 'buy' || s.side === 'buy');
  const sellSignals = signals.filter(s => s.tradeType === 'sell' || s.side === 'sell');
  const totalVolume = signals.reduce((s, sig) => s + (parseFloat(sig.amountUsd) || 0), 0);
  const buyVolume = buySignals.reduce((s, sig) => s + (parseFloat(sig.amountUsd) || 0), 0);

  // 解析 top-trader: 胜率加权多头比
  const topTraders = Array.isArray(topTradersRaw) ? topTradersRaw : [];
  const profitableTraders = topTraders.filter(t =>
    parseFloat(t.unrealizedPnlUsd || t.unrealizedProfitUsd || 0) > 0
  );
  const holdingTraders = topTraders.filter(t =>
    parseFloat(t.holdingAmount || t.holdingUsd || 0) > 0
  );

  const weightedLongRatio = topTraders.length > 0
    ? (holdingTraders.length / topTraders.length * 100).toFixed(1)
    : null;

  const longRatio = signals.length > 0
    ? (buySignals.length / signals.length * 100).toFixed(1)
    : null;

  const capitalFlow = buyVolume - (totalVolume - buyVolume);

  // 平均成本（从 topTrader 的 avgCost 估算）
  const entryPrices = topTraders
    .map(t => parseFloat(t.avgCost || t.avgCostUsd || 0))
    .filter(p => p > 0);
  const avgEntryPrice = entryPrices.length > 0
    ? entryPrices.reduce((s, p) => s + p, 0) / entryPrices.length
    : null;

  // 交易员胜率统计
  const traderWinRates = topTraders
    .map(t => parseFloat(t.winRatePercent || 0))
    .filter(w => w > 0);
  const avgWinRate = traderWinRates.length > 0
    ? (traderWinRates.reduce((s, w) => s + w, 0) / traderWinRates.length).toFixed(1)
    : null;

  return {
    symbol,
    tokenAddress,
    // 资金加权多空比
    weightedLongRatio: weightedLongRatio ? parseFloat(weightedLongRatio) : null,
    // 简单多空比（买信号数/总信号数）
    longRatio: longRatio ? parseFloat(longRatio) : null,
    // 资金净流入
    capitalFlow,
    // SM 买入量
    buyVolumeUsd: buyVolume,
    // SM 总交易量
    totalVolumeUsd: totalVolume,
    // SM 交易笔数
    signalCount: signals.length,
    buySignalCount: buySignals.length,
    sellSignalCount: sellSignals.length,
    // 持仓 SM 数量
    holdingTraderCount: holdingTraders.length,
    totalTraderCount: topTraders.length,
    // 平均入场价
    avgEntryPrice,
    // 平均胜率
    avgTraderWinRate: avgWinRate ? parseFloat(avgWinRate) : null,
    // 高胜率交易员（>=70%）数量
    highWinRateTraderCount: traderWinRates.filter(w => w >= 70).length,
  };
}

/**
 * 聪明钱信号历史时间线（v3.5）
 * 获取某 token 的 tracker activities，按时间排列
 * 用于判断信号趋势（低位建仓 vs 高位追涨）
 *
 * @param {string} symbol - 代币符号
 * @param {string} tokenAddress - 合约地址
 * @param {object} opts
 * @param {string} [opts.chain='ethereum']
 * @param {string} [opts.granularity='1h'] - 时间粒度（仅用于概念，实际 API 返回逐笔）
 * @param {number} [opts.limit=24]
 * @returns {Promise<Array<{timestamp, side, amountUsd, price, walletAddress}>>}
 */
export async function fetchSmartMoneySignalHistory(symbol, tokenAddress, opts = {}) {
  const { chain = 'ethereum', limit = 24 } = opts;

  if (!tokenAddress) return [];

  const data = await onchainosExec(
    `tracker activities --tracker-type smart_money --trade-type 0 --chain ${chain} --limit ${limit}`
  );

  if (!Array.isArray(data)) return [];

  // 过滤该 token 的交易 + 提取关键字段
  const addrLower = tokenAddress.toLowerCase();
  return data
    .filter(a => {
      const tokenAddr = (a.token?.tokenAddress || a.tokenAddress || '').toLowerCase();
      return tokenAddr === addrLower || (a.token?.symbol || '').toUpperCase() === symbol.toUpperCase();
    })
    .map(a => ({
      timestamp: a.timestamp || a.time,
      side: a.side || (a.tradeType === 1 ? 'buy' : 'sell'),
      amountUsd: parseFloat(a.amountUsd || a.amount || 0),
      price: parseFloat(a.price || a.tokenPrice || 0),
      walletAddress: a.address || a.walletAddress || '',
      walletTag: a.walletTag || '',
    }))
    .sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
}

/**
 * 交易员排行榜（v3.5）
 * 筛选高胜率、低回撤的聪明钱交易员
 *
 * @param {object} opts
 * @param {string} [opts.chain='ethereum']
 * @param {string} [opts.timeFrame='3'] - 1=1D, 2=3D, 3=7D, 4=1M, 5=3M
 * @param {string} [opts.sortBy='1'] - 1=PnL, 2=WinRate, 3=Txs, 4=Volume, 5=ROI
 * @param {number} [opts.minWinRate=65]
 * @param {number} [opts.minPnl=0]
 * @param {number} [opts.limit=20]
 * @returns {Promise<Array<{address, pnl, winRate, roi, txs, volume}>>}
 */
export async function fetchSmartMoneyTraders(opts = {}) {
  const {
    chain = 'ethereum', timeFrame = '3', sortBy = '1',
    minWinRate = 65, minPnl = 0, limit = 20,
  } = opts;

  const raw = await _fetchLeaderboard(chain, timeFrame, sortBy, 'smartMoney', limit, minWinRate);

  if (!Array.isArray(raw)) return [];

  return raw
    .filter(t => parseFloat(t.realizedPnlUsd || 0) >= minPnl)
    .map(t => ({
      address: t.address || t.walletAddress,
      pnl: parseFloat(t.realizedPnlUsd || 0),
      winRate: parseFloat(t.winRatePercent || 0),
      roi: parseFloat(t.roiPercent || 0),
      txs: parseInt(t.txCount || 0),
      volume: parseFloat(t.txVolumeUsd || 0),
    }));
}

/**
 * 单个交易员详情（v3.5，Tier 2 用）
 * 获取某个交易员的持仓概览和最近交易
 *
 * @param {string} walletAddress - 钱包地址
 * @param {object} opts
 * @param {string} [opts.chain='ethereum']
 * @returns {Promise<object|null>}
 */
export async function fetchSmartMoneyTraderDetail(walletAddress, opts = {}) {
  const { chain = 'ethereum' } = opts;

  // 并行获取: 持仓概览 + 最近交易
  const [overview, recentPnl] = await Promise.all([
    onchainosExec(
      `market portfolio-overview --chain ${chain} --address ${walletAddress}`
    ),
    onchainosExec(
      `market portfolio-recent-pnl --chain ${chain} --address ${walletAddress}`
    ),
  ]);

  if (!overview) return null;

  return {
    address: walletAddress,
    // 持仓概览
    totalPnl: parseFloat(overview.totalPnlUsd || overview.realizedPnl || 0),
    unrealizedPnl: parseFloat(overview.unrealizedPnlUsd || 0),
    winRate: parseFloat(overview.winRatePercent || 0),
    totalTxCount: parseInt(overview.txCount || 0),
    totalVolume: parseFloat(overview.totalVolumeUsd || 0),
    // 最近持仓收益
    recentPositions: Array.isArray(recentPnl) ? recentPnl.slice(0, 10).map(p => ({
      symbol: p.token?.symbol || '',
      pnlUsd: parseFloat(p.unrealizedPnlUsd || p.pnlUsd || 0),
      roiPercent: parseFloat(p.roiPercent || 0),
      holdingAmount: parseFloat(p.holdingAmount || 0),
    })) : [],
  };
}

// ── v3.6 Token 风险评估（OKX Onchain OS，免登录）────────────────────────

/**
 * 获取代币安全报告（v3.6）
 * 使用 onchainos token report，免登录，返回安全检测数据
 * 包含: honeypot/mintable/fakeLiquidity/isCounterfeit/washTrading/tax 等
 *
 * @param {string} tokenAddress - 合约地址
 * @param {string} chain - 链名 (ethereum/solana/base 等)
 * @returns {Promise<object|null>} 安全报告 + rugRiskScore(0-100)
 */
export async function fetchTokenReport(tokenAddress, chain = 'ethereum') {
  if (!tokenAddress) return null;

  // onchainos chain 参数映射
  const chainMap = { ethereum: 'ethereum', solana: 'solana', base: 'base', arbitrum_one: 'arbitrum', bsc: 'bsc' };
  const chainName = chainMap[chain] || chain;

  try {
    const data = await onchainosExec(
      `token report --chain ${chainName} --address ${tokenAddress}`,
      { timeout: 20000 }
    );

    if (!data) return null;

    // 从安全数据计算 rugRiskScore (0-100, 100=极高风险)
    let riskScore = 0;

    // 蜜罐检测 (+40)
    if (data.isHoneypot) riskScore += 40;
    // 可增发 (+20)
    if (data.isMintable) riskScore += 20;
    // 假流动性 (+20)
    if (data.isFakeLiquidity) riskScore += 20;
    // 仿冒币 (+15)
    if (data.isCounterfeit) riskScore += 15;
    // 超发 (+10)
    if (data.isOverIssued) riskScore += 10;
    // 洗盘 (+10)
    if (data.isWash) riskScore += 10;
    // 跑路标记 (+30)
    if (data.isDumping) riskScore += 30;
    // 买入税过高 (+5 per 5%)
    const buyTax = parseFloat(data.buyTaxes) || 0;
    if (buyTax > 5) riskScore += Math.min(15, Math.floor(buyTax / 5) * 5);
    // 卖出税过高
    const sellTax = parseFloat(data.sellTaxes) || 0;
    if (sellTax > 5) riskScore += Math.min(15, Math.floor(sellTax / 5) * 5);

    riskScore = Math.min(100, riskScore);

    // 风险等级映射
    let riskLevel = 'LOW';
    if (riskScore >= 60) riskLevel = 'CRITICAL';
    else if (riskScore >= 40) riskLevel = 'HIGH';
    else if (riskScore >= 20) riskLevel = 'MEDIUM';

    return {
      tokenAddress,
      chain: chainName,
      rugRiskScore: riskScore,
      riskLevel,
      // 原始安全标记
      isHoneypot: !!data.isHoneypot,
      isMintable: !!data.isMintable,
      isDumping: !!data.isDumping,
      isFakeLiquidity: !!data.isFakeLiquidity,
      isCounterfeit: !!data.isCounterfeit,
      isOverIssued: !!data.isOverIssued,
      isWash: !!data.isWash,
      buyTaxes: buyTax,
      sellTaxes: sellTax,
      lpBurnt: data.lpBurnt,
      isFreezable: !!data.isFreezable,
      // 原始风险等级（Onchain OS 判定）
      rawRiskLevel: data.riskLevel || null,
      // 用于 LLM 的摘要
      riskSummary: buildRiskSummary(data, riskScore),
    };
  } catch (err) {
    log.debug(`Token Report 失败 [${tokenAddress?.slice(0, 10)}]:`, err.message?.slice(0, 60));
    return null;
  }
}

/**
 * 批量代币安全扫描（v3.6）
 * 使用 onchainos security token-scan，免登录
 * 适合对多个 token 做快速安全检查
 *
 * @param {Array<{chainId: number, address: string}>} tokens - 代币列表
 * @returns {Promise<Array>} 安全扫描结果
 */
export async function batchTokenSecurityScan(tokens) {
  if (!tokens || tokens.length === 0) return [];

  // security token-scan 格式: "chainId:addr,chainId:addr"
  const tokenStr = tokens
    .filter(t => t.address)
    .map(t => `${t.chainId || 1}:${t.address}`)
    .join(',');

  if (!tokenStr) return [];

  try {
    const data = await onchainosExec(
      `security token-scan --tokens "${tokenStr}"`,
      { timeout: 20000 }
    );

    return Array.isArray(data) ? data : [];
  } catch (err) {
    log.debug('Batch Token Security Scan 失败:', err.message?.slice(0, 60));
    return [];
  }
}

/**
 * 获取代币新闻密度（v3.6）
 * 计算单位时间内某代币的新闻数量 + 情绪变化速率
 * 使用 getLatestNews + getNewsSearch
 *
 * @param {string} symbol - 代币符号
 * @param {object} opts
 * @param {string} [opts.profile='default']
 * @param {number} [opts.windowHours=6] - 时间窗口（小时）
 * @returns {Promise<{count, sentimentAcceleration, density, topHeadlines}>}
 */
export async function fetchNewsDensity(symbol, opts = {}) {
  const { profile = 'default', windowHours = 6 } = opts;

  try {
    const [latestNews, relatedNews] = await Promise.all([
      getLatestNews({ coins: symbol, limit: 20 }, profile),
      getNewsSearch(symbol, { limit: 10 }, profile),
    ]);

    const allNews = [
      ...(Array.isArray(latestNews) ? latestNews : []),
      ...(Array.isArray(relatedNews) ? relatedNews : []),
    ];

    // 按 title 去重
    const seen = new Set();
    const unique = allNews.filter(n => {
      const key = n.title || n.content?.slice(0, 40) || '';
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // 计算时间窗口内的新闻
    const cutoff = Date.now() - windowHours * 3600 * 1000;
    const recentNews = unique.filter(n => {
      // OKX 返回 cTime (Unix ms 字符串)，兼容 publishedDate/timestamp
      const raw = n.cTime || n.publishedDate || n.timestamp || 0;
      const ts = typeof raw === 'string' && /^\d{13}$/.test(raw) ? parseInt(raw) : new Date(raw).getTime();
      return ts > cutoff;
    });

    // 新闻密度: 条/小时
    const density = recentNews.length / windowHours;

    // 情绪加速: bullish占比 vs bearish占比 的差值变化
    let bullishCount = 0, bearishCount = 0;
    for (const n of recentNews) {
      const s = n.ccySentiments?.[0]?.sentiment || '';
      if (s === 'bullish') bullishCount++;
      else if (s === 'bearish') bearishCount++;
    }
    const sentimentAcceleration = recentNews.length > 0
      ? ((bullishCount - bearishCount) / recentNews.length * 100).toFixed(0)
      : 0;

    // 高密度阈值: >2条/小时 算密集
    const isDense = density >= 2;

    return {
      symbol,
      count: recentNews.length,
      density: parseFloat(density.toFixed(2)),
      windowHours,
      sentimentAcceleration: parseFloat(sentimentAcceleration),
      bullishCount,
      bearishCount,
      isDense,
      topHeadlines: recentNews.slice(0, 3).map(n => ({
        title: n.title || '',
        sentiment: n.ccySentiments?.[0]?.sentiment || 'neutral',
      })),
    };
  } catch (err) {
    log.debug(`News Density 失败 [${symbol}]:`, err.message?.slice(0, 60));
    return { symbol, count: 0, density: 0, windowHours, sentimentAcceleration: 0, bullishCount: 0, bearishCount: 0, isDense: false, topHeadlines: [] };
  }
}

/**
 * 构建风险摘要（供 LLM 消费）
 */
function buildRiskSummary(data, riskScore) {
  const flags = [];
  if (data.isHoneypot) flags.push('蜜罐');
  if (data.isMintable) flags.push('可增发');
  if (data.isDumping) flags.push('跑路中');
  if (data.isFakeLiquidity) flags.push('假流动性');
  if (data.isCounterfeit) flags.push('仿冒币');
  if (data.isOverIssued) flags.push('超发');
  if (data.isWash) flags.push('洗盘');

  const taxInfo = [];
  const buyTax = parseFloat(data.buyTaxes) || 0;
  const sellTax = parseFloat(data.sellTaxes) || 0;
  if (buyTax > 0) taxInfo.push(`买税${buyTax}%`);
  if (sellTax > 0) taxInfo.push(`卖税${sellTax}%`);

  let summary = `风险分${riskScore}/100`;
  if (flags.length > 0) summary += ` | ${flags.join('+')}`;
  if (taxInfo.length > 0) summary += ` | ${taxInfo.join(', ')}`;
  return summary;
}

// ── 内部辅助 ──────────────────────────────────────────────────────────

/**
 * 调用 leaderboard list 并返回解析结果
 * @param {string} chain
 * @param {string} timeFrame - 1=1D, 2=3D, 3=7D, 4=1M, 5=3M
 * @param {string} sortBy - 1=PnL, 2=WinRate, 3=Txs, 4=Volume, 5=ROI
 * @param {string} walletType - sniper/dev/fresh/pump/smartMoney/influencer
 * @param {number} limit
 * @param {number} minWinRate
 * @returns {Promise<Array|null>}
 */
async function _fetchLeaderboard(chain, timeFrame, sortBy, walletType, limit, minWinRate = 0) {
  const args = [
    `leaderboard list`,
    `--chain ${chain}`,
    `--time-frame ${timeFrame}`,
    `--sort-by ${sortBy}`,
    `--wallet-type ${walletType}`,
  ];
  if (minWinRate > 0) args.push(`--min-win-rate-percent ${minWinRate}`);

  const data = await onchainosExec(args.join(' '));
  if (!Array.isArray(data)) return [];

  return data.slice(0, limit);
}
