/**
 * cache.js — 带 TTL 的内存缓存模块
 *
 * 用于缓存 Surf 查询结果（holders、transfers 等），避免短时间内重复查询。
 * 默认缓存 15 分钟，可按需调整。
 * 同时维护「已监控代币」去重列表。
 */

import { createLogger } from './logger.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const log = createLogger('cache');

// ── 内存缓存 ─────────────────────────────────────────────────────────

/** @type {Map<string, { data: any, expireAt: number }>} */
const memoryCache = new Map();

/**
 * 读取缓存（不存在或过期返回 null）
 * @param {string} key
 * @returns {any|null}
 */
export function get(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expireAt) {
    memoryCache.delete(key);
    return null;
  }
  log.debug(`缓存命中: ${key}`);
  return entry.data;
}

/**
 * 写入缓存
 * @param {string} key
 * @param {any} data
 * @param {number} ttlMs - 缓存毫秒数（默认 15 分钟）
 */
export function set(key, data, ttlMs = 15 * 60 * 1000) {
  memoryCache.set(key, { data, expireAt: Date.now() + ttlMs });
  log.debug(`缓存写入: ${key} (TTL=${Math.round(ttlMs / 1000)}s)`);
}

/**
 * 检查是否存在且未过期
 * @param {string} key
 * @returns {boolean}
 */
export function has(key) {
  return get(key) !== null;
}

/**
 * 清除所有缓存
 */
export function clear() {
  memoryCache.clear();
  log.debug('缓存已清空');
}

/**
 * 获取缓存统计
 * @returns {{ size: number, keys: string[] }}
 */
export function stats() {
  let active = 0;
  for (const [, entry] of memoryCache) {
    if (Date.now() <= entry.expireAt) active++;
  }
  return { size: memoryCache.size, active, keys: [...memoryCache.keys()] };
}

/**
 * 生成缓存 key（用于 holders/transfers 等查询去重）
 * @param {string} type - 查询类型 (holders, dexTrades, transfers, labels, sql)
 * @param {string} identifier - 代币地址或 SQL hash
 * @returns {string}
 */
export function makeKey(type, identifier) {
  return `${type}:${identifier}`;
}

// ── 已监控代币去重 ──────────────────────────────────────────────────

const SCAN_HISTORY_FILE = resolve(__dirname, '..', 'data', 'scan-history.json');

/**
 * 加载扫描历史
 * @returns {Array<{ symbol: string, timestamp: string, score: number, grade: string }>}
 */
function loadScanHistory() {
  try {
    if (existsSync(SCAN_HISTORY_FILE)) {
      return JSON.parse(readFileSync(SCAN_HISTORY_FILE, 'utf-8'));
    }
  } catch { /* ignore */ }
  return [];
}

/**
 * 保存扫描历史
 * @param {Array} history
 */
function saveScanHistory(history) {
  try {
    const dir = resolve(__dirname, '..', 'data');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(SCAN_HISTORY_FILE, JSON.stringify(history, null, 2), 'utf-8');
  } catch (err) {
    log.warn('保存扫描历史失败:', err.message);
  }
}

/**
 * 检查代币是否在去重期内（最近 N 小时内已评分且分数变化不大）
 * @param {string} symbol
 * @param {number} dedupHours - 去重小时数
 * @returns {{ skip: boolean, lastScore?: number, lastGrade?: string }}
 */
export function checkDedup(symbol, dedupHours = 4) {
  const history = loadScanHistory();
  const cutoff = new Date(Date.now() - dedupHours * 3600 * 1000).toISOString();

  const recent = history.find(h =>
    h.symbol === symbol && h.timestamp > cutoff
  );

  if (!recent) return { skip: false };

  return {
    skip: true,
    lastScore: recent.score,
    lastGrade: recent.grade,
    lastTime: recent.timestamp,
  };
}

/**
 * 记录一次评分结果到历史
 * @param {string} symbol
 * @param {number} score
 * @param {string} grade
 * @param {number} [anomalyScore] - v3.0 异常分
 */
export function recordScan(symbol, score, grade, anomalyScore) {
  const history = loadScanHistory();
  const entry = {
    symbol,
    score,
    grade,
    timestamp: new Date().toISOString(),
  };
  if (anomalyScore !== undefined) entry.anomalyScore = anomalyScore;
  history.push(entry);

  // 只保留最近 24 小时
  const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const trimmed = history.filter(h => h.timestamp > cutoff);

  saveScanHistory(trimmed);
}

// ── v3.0 异常状态缓存 ───────────────────────────────────────────────

/**
 * 保存异常状态（用于下次扫描对比）
 * @param {string} symbol
 * @param {object} state - { avgVol7d, lastFr, lastSentiment, concentration, ... }
 */
export function saveAnomalyState(symbol, state) {
  set(makeKey('anomaly-state', symbol), state, 24 * 60 * 60 * 1000);
}

/**
 * 获取异常状态
 * @param {string} symbol
 * @returns {object|null}
 */
export function getAnomalyState(symbol) {
  return get(makeKey('anomaly-state', symbol));
}

/**
 * 获取过去 24h 所有异常记录（用于每日总结）
 * @returns {Array<{ symbol: string, anomalyCount: number, anomalyScore: number, timestamp: string }>}
 */
export function getAnomalies24h() {
  const history = loadScanHistory();
  return history.filter(h => h.anomalyScore !== undefined && h.anomalyScore > 0);
}

// ── v3.3 推送历史追踪 ───────────────────────────────────────────────

const PUSH_HISTORY_FILE = resolve(__dirname, '..', 'data', 'push-history.json');

function loadPushHistory() {
  try {
    if (existsSync(PUSH_HISTORY_FILE)) {
      return JSON.parse(readFileSync(PUSH_HISTORY_FILE, 'utf-8'));
    }
  } catch { /* ignore */ }
  return [];
}

function savePushHistory(history) {
  try {
    const dir = resolve(__dirname, '..', 'data');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(PUSH_HISTORY_FILE, JSON.stringify(history, null, 2), 'utf-8');
  } catch (err) {
    log.warn('保存推送历史失败:', err.message);
  }
}

/**
 * 记录一次推送
 * @param {string} symbol
 * @param {object} pushData - { timestamp, title, conclusion, price, priceChange24h, fundingRate, oi, volume24h, anomalyScore, anomalyTypes }
 */
export function recordPush(symbol, pushData) {
  const history = loadPushHistory();
  history.push({
    symbol,
    ...pushData,
    timestamp: pushData.timestamp || new Date().toISOString(),
    // v3.4: 推送后效果追踪字段（下次扫描时补全）
    postAlert24hChg: pushData.postAlert24hChg ?? null,
    postAlert48hChg: pushData.postAlert48hChg ?? null,
  });

  // 保留 72 小时
  const cutoff = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
  const trimmed = history.filter(h => h.timestamp > cutoff);

  savePushHistory(trimmed);
  log.debug(`推送记录: ${symbol} (历史共 ${trimmed.filter(h => h.symbol === symbol).length} 次)`);
}

/**
 * 补全推送记录的事后表现数据（v3.4）
 * 在每次扫描时调用，为 24h/48h 前的推送记录补全实际涨跌幅
 * @param {string} symbol - 当前扫描的代币
 * @param {number} currentPrice - 当前价格
 */
export function backfillPostAlertPerformance(symbol, currentPrice) {
  const history = loadPushHistory();
  let updated = false;

  for (const entry of history) {
    if (entry.symbol !== symbol || !entry.price) continue;
    const entryPrice = parseFloat(entry.price);
    if (isNaN(entryPrice) || entryPrice <= 0) continue;

    const ageMs = Date.now() - new Date(entry.timestamp).getTime();
    const ageHours = ageMs / 3600000;

    // 补全 24h 表现
    if (ageHours >= 24 && entry.postAlert24hChg === null) {
      entry.postAlert24hChg = ((currentPrice - entryPrice) / entryPrice) * 100;
      updated = true;
    }
    // 补全 48h 表现
    if (ageHours >= 48 && entry.postAlert48hChg === null) {
      entry.postAlert48hChg = ((currentPrice - entryPrice) / entryPrice) * 100;
      updated = true;
    }
  }

  if (updated) savePushHistory(history);
}

/**
 * 获取某个代币的推送历史
 * @param {string} symbol
 * @param {number} hours - 回溯小时数（默认 72）
 * @returns {Array<object>}
 */
export function getPushHistory(symbol, hours = 72) {
  const history = loadPushHistory();
  const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  return history.filter(h => h.symbol === symbol && h.timestamp > cutoff);
}

/**
 * 获取某个代币的推送次数
 * @param {string} symbol
 * @param {number} hours
 * @returns {number}
 */
export function getPushCount(symbol, hours = 72) {
  return getPushHistory(symbol, hours).length;
}

export default { get, set, has, clear, stats, makeKey, checkDedup, recordScan, saveAnomalyState, getAnomalyState, getAnomalies24h, recordPush, getPushHistory, getPushCount, getLastOnChainScan, recordOnChainScan, backfillPostAlertPerformance, getSimilarHistoricalCases };

// ── v3.3 链上操纵检测调度 ────────────────────────────────────────────

const ONCHAIN_STATE_FILE = resolve(__dirname, '..', 'data', 'onchain-scan-state.json');

function loadOnChainState() {
  try {
    if (existsSync(ONCHAIN_STATE_FILE)) {
      return JSON.parse(readFileSync(ONCHAIN_STATE_FILE, 'utf-8'));
    }
  } catch { /* ignore */ }
  return { lastFullScan: null, suspiciousTokens: [] };
}

function saveOnChainState(state) {
  try {
    const dir = resolve(__dirname, '..', 'data');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(ONCHAIN_STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    log.warn('保存链上扫描状态失败:', err.message);
  }
}

/**
 * 判断是否需要全量链上检测（每日 3 次 = 每 8 小时）
 * @returns {boolean}
 */
export function shouldRunFullOnChainScan() {
  const state = loadOnChainState();
  if (!state.lastFullScan) return true;
  const elapsed = Date.now() - new Date(state.lastFullScan).getTime();
  return elapsed >= 8 * 3600 * 1000; // 8 小时
}

/**
 * 判断某个可疑 token 是否需要跟踪检测（每 2 小时）
 * @param {string} symbol
 * @returns {boolean}
 */
export function shouldTrackSuspicious(symbol) {
  const state = loadOnChainState();
  const entry = state.suspiciousTokens?.find(t => t.symbol === symbol);
  if (!entry) return false;
  const elapsed = Date.now() - new Date(entry.lastChecked).getTime();
  return elapsed >= 2 * 3600 * 1000; // 2 小时
}

/**
 * 记录全量链上扫描完成
 */
export function recordOnChainScan(suspiciousSymbols = []) {
  const state = loadOnChainState();
  state.lastFullScan = new Date().toISOString();

  // 合并可疑 token 列表
  const existing = new Map((state.suspiciousTokens || []).map(t => [t.symbol, t]));
  for (const sym of suspiciousSymbols) {
    existing.set(sym, { symbol: sym, lastChecked: new Date().toISOString() });
  }
  // 清理 72 小时前的
  const cutoff = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
  state.suspiciousTokens = [...existing.values()].filter(t => t.lastChecked > cutoff);

  saveOnChainState(state);
}

/**
 * 记录单个可疑 token 跟踪完成
 */
export function recordSuspiciousTrack(symbol) {
  const state = loadOnChainState();
  const existing = state.suspiciousTokens || [];
  const idx = existing.findIndex(t => t.symbol === symbol);
  if (idx >= 0) {
    existing[idx].lastChecked = new Date().toISOString();
  } else {
    existing.push({ symbol, lastChecked: new Date().toISOString() });
  }
  state.suspiciousTokens = existing;
  saveOnChainState(state);
}

/**
 * 获取上次全量链上扫描时间
 * @returns {string|null}
 */
export function getLastOnChainScan() {
  return loadOnChainState().lastFullScan;
}

/**
 * 获取当前可疑 token 列表
 * @returns {Array<{symbol: string, lastChecked: string}>}
 */
export function getSuspiciousTokens() {
  return loadOnChainState().suspiciousTokens || [];
}

// ── v3.4 历史案例检索 ──────────────────────────────────────────────

/**
 * 查找历史类似案例（供 LLM 做类比推理）
 * 匹配规则: 异常类型交集 >= 2，或同 symbol 历史
 * @param {string[]} anomalyTypes - 当前异常类型列表
 * @param {string} [symbol] - 当前代币（可选，匹配同币历史）
 * @param {number} [limit=5] - 最多返回条数
 * @returns {Array<object>}
 */
export function getSimilarHistoricalCases(anomalyTypes = [], symbol = '', limit = 5) {
  const history = loadPushHistory();
  if (history.length === 0) return [];

  const scored = history.map(entry => {
    let score = 0;
    const entryTypes = entry.anomalyTypes || [];

    // 异常类型匹配度
    const overlap = anomalyTypes.filter(t => entryTypes.includes(t)).length;
    score += overlap * 3;

    // 同币种加分
    if (symbol && entry.symbol === symbol?.toUpperCase()) score += 5;

    // 有事后表现数据加分（更有参考价值）
    if (entry.postAlert24hChg !== null && entry.postAlert24hChg !== undefined) score += 2;

    return { entry, score };
  });

  return scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(s => s.entry);
}
