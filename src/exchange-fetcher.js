/**
 * exchange-fetcher.js — 多交易所数据采集 & 跨所对比
 *
 * 并行采集 Bitget + Binance 公共行情数据，与 OKX 做交叉验证。
 * 公共端点无需认证，API key 仅留作备用。
 */

import { createLogger } from './logger.js';

const log = createLogger('exchange');

const BITGET_BASE = 'https://api.bitget.com';
const BINANCE_BASE = 'https://fapi.binance.com';

// ── 符号转换 ──────────────────────────────────────────────────────────

function symbolToBitget(symbol) {
  return `${symbol.toUpperCase()}USDT`;
}

function symbolToBinance(symbol) {
  return `${symbol.toUpperCase()}USDT`;
}

// ── 通用请求 ──────────────────────────────────────────────────────────

async function apiRequest(baseUrl, path, params = {}) {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v != null && v !== '')
  ).toString();
  const url = `${baseUrl}${path}${qs ? '?' + qs : ''}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const json = await res.json();
    return json;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── Bitget 数据采集 ──────────────────────────────────────────────────

async function fetchBitget(symbol) {
  const bgSymbol = symbolToBitget(symbol);

  // 并行: 现货 ticker + 合约 ticker (合约 ticker 含 FR + OI)
  const [spotRes, futuresRes] = await Promise.all([
    apiRequest(BITGET_BASE, '/api/v2/spot/market/tickers', { symbol: bgSymbol }),
    apiRequest(BITGET_BASE, '/api/v2/mix/market/ticker', {
      symbol: bgSymbol,
      productType: 'USDT-FUTURES',
    }),
  ]);

  if (!spotRes?.data?.length && !futuresRes?.data?.length) return null;

  const spot = spotRes?.data?.[0];
  const futures = futuresRes?.data?.[0];

  return {
    price: spot ? parseFloat(spot.lastPr || spot.close || '0') : (futures ? parseFloat(futures.lastPr || '0') : 0),
    vol24h: spot ? parseFloat(spot.usdtVolume || spot.quoteVolume || '0') : 0,
    change24h: spot ? parseFloat(spot.change24h || '0') * 100 : 0,
    fundingRate: futures ? parseFloat(futures.fundingRate || '0') : null,
    oi: futures ? parseFloat(futures.holdingAmount || '0') : null,
    markPrice: futures ? parseFloat(futures.markPrice || '0') : null,
    indexPrice: futures ? parseFloat(futures.indexPrice || '0') : null,
  };
}

// ── Binance 数据采集 ─────────────────────────────────────────────────

// Binance 对小币价代币使用 1000 前缀 (如 1000PEPE, 1000BONK)
// 需要归一化: 1000PEPE 的价格 ÷ 1000 = PEPE 实际价格
const BINANCE_SPOT_BASE = 'https://api.binance.com';

async function fetchBinance(symbol) {
  const bnSymbol = symbolToBinance(symbol);
  const bn1000Symbol = `1000${symbol.toUpperCase()}USDT`;
  let priceScale = 1; // 归一化倍率

  // 尝试标准符号，失败则尝试 1000 前缀
  let premiumRes = await apiRequest(BINANCE_BASE, '/fapi/v1/premiumIndex', { symbol: bnSymbol });

  if (!premiumRes || premiumRes.code) {
    premiumRes = await apiRequest(BINANCE_BASE, '/fapi/v1/premiumIndex', { symbol: bn1000Symbol });
    if (!premiumRes || premiumRes.code) return null;
    priceScale = 0.001;
  }

  // 拿到了合约符号，用实际 symbol 取 ticker
  const actualSymbol = premiumRes.symbol;
  const tickerRes = await apiRequest(BINANCE_BASE, '/fapi/v1/ticker/24hr', { symbol: actualSymbol });

  // 现货价格（用于归一化对比）
  const spotSymbol = priceScale === 1 ? bnSymbol : `1000${symbol.toUpperCase()}USDT`;
  const spotRes = await apiRequest(BINANCE_SPOT_BASE, '/api/v3/ticker/price', { symbol: spotSymbol });

  const markPrice = parseFloat(premiumRes.markPrice || '0') * priceScale;
  const indexPrice = parseFloat(premiumRes.indexPrice || '0') * priceScale;

  return {
    price: markPrice || (spotRes ? parseFloat(spotRes.price || '0') * priceScale : 0),
    vol24h: parseFloat(tickerRes?.quoteVolume || '0'),
    change24h: parseFloat(tickerRes?.priceChangePercent || '0'),
    fundingRate: parseFloat(premiumRes.lastFundingRate || '0'),
    indexPrice,
    markPrice,
    nextFundingTime: premiumRes.nextFundingTime || null,
    _rawSymbol: actualSymbol,
    _priceScale: priceScale,
  };
}

// ── 跨所对比计算 ──────────────────────────────────────────────────────

function computeComparison(okxPrice, okxFR, bitgetData, binanceData) {
  const flags = [];
  const prices = [];
  const frs = [];

  if (okxPrice > 0) prices.push({ source: 'okx', price: okxPrice });
  if (bitgetData?.price > 0) prices.push({ source: 'bitget', price: bitgetData.price });
  if (binanceData?.price > 0) prices.push({ source: 'binance', price: binanceData.price });

  if (okxFR != null) frs.push({ source: 'okx', fr: okxFR });
  if (bitgetData?.fundingRate != null) frs.push({ source: 'bitget', fr: bitgetData.fundingRate });
  if (binanceData?.fundingRate != null) frs.push({ source: 'binance', fr: binanceData.fundingRate });

  // 价差
  let maxPriceDivergePct = 0;
  let priceDetails = [];
  if (prices.length >= 2) {
    for (let i = 0; i < prices.length; i++) {
      for (let j = i + 1; j < prices.length; j++) {
        const avg = (prices[i].price + prices[j].price) / 2;
        const diverge = Math.abs(prices[i].price - prices[j].price) / avg * 100;
        if (diverge > maxPriceDivergePct) maxPriceDivergePct = diverge;
        priceDetails.push(`${prices[i].source} $${prices[i].price.toPrecision(6)} vs ${prices[j].source} $${prices[j].price.toPrecision(6)} (${diverge.toFixed(2)}%)`);
      }
    }
  }

  // FR 背离
  let frDivergence = null;
  let frOpposite = false;
  if (frs.length >= 2) {
    const okx = frs.find(f => f.source === 'okx');
    const others = frs.filter(f => f.source !== 'okx');
    if (okx && others.length > 0) {
      const avgOther = others.reduce((s, f) => s + f.fr, 0) / others.length;
      frDivergence = okx.fr - avgOther;
      frOpposite = okx.fr * avgOther < 0; // 方向相反
    }
  }

  // 成交量异常 (OKX vs 其他所比率极端)
  let volRatio = null;
  if (okxPrice > 0) {
    const otherVols = [bitgetData?.vol24h, binanceData?.vol24h].filter(v => v && v > 0);
    if (otherVols.length > 0) {
      // 不直接对比 vol（不同所成交量定义不同），只标记极端情况
      // 留作后续扩展
    }
  }

  // 标记
  if (maxPriceDivergePct >= 1.0) flags.push('PRICE_DIVERGE');
  if (frOpposite || (frDivergence != null && Math.abs(frDivergence) >= 0.0005)) flags.push('FR_DIVERGE');

  return {
    maxPriceDivergePct,
    frDivergence,
    frOpposite,
    priceConsensus: maxPriceDivergePct < 1.0 && prices.length >= 2,
    priceDetails,
    flags,
  };
}

// ── 主导出函数 ────────────────────────────────────────────────────────

/**
 * 采集多交易所数据并与 OKX 对比
 *
 * @param {string} symbol - 代币符号 (如 PEPE)
 * @param {number} okxPrice - OKX 当前价格 (可为 null，后续通过 recalibrate 补充)
 * @param {number} okxFR - OKX 当前 funding rate (可为 null)
 * @returns {object} 跨所对比数据
 */
export async function fetchCrossExchangeData(symbol, okxPrice = null, okxFR = null) {
  const [bitget, binance] = await Promise.all([
    fetchBitget(symbol).catch(() => null),
    fetchBinance(symbol).catch(() => null),
  ]);

  const available = {
    bitget: bitget != null,
    binance: binance != null,
  };

  if (!available.bitget && !available.binance) {
    return { available, exchanges: { bitget: null, binance: null }, comparison: null };
  }

  log.debug(`跨所数据: ${symbol} bitget=${available.bitget} binance=${available.binance}`);

  const comparison = computeComparison(okxPrice || 0, okxFR, bitget, binance);

  if (comparison.flags.length > 0) {
    log.info(`跨所异常: ${symbol} ${comparison.flags.join(',')} 价差${comparison.maxPriceDivergePct?.toFixed(2)}%`);
  }

  return {
    available,
    exchanges: { bitget, binance },
    comparison,
    // 保存参数以便 recalibrate
    _okxPrice: okxPrice,
    _okxFR: okxFR,
  };
}

/**
 * 用 OKX 实际价格重新计算对比（fetchOkxData 完成后调用）
 */
export function recalibrateCrossExchange(crossExchangeData, okxPrice, okxFR) {
  if (!crossExchangeData || !crossExchangeData.available) return crossExchangeData;

  const comparison = computeComparison(
    okxPrice,
    okxFR,
    crossExchangeData.exchanges.bitget,
    crossExchangeData.exchanges.binance,
  );

  return {
    ...crossExchangeData,
    comparison,
    _okxPrice: okxPrice,
    _okxFR: okxFR,
  };
}
