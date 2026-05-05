/**
 * cluster-analyzer.js — 控筹地址聚类分析模块 v2
 *
 * 改进:
 * 1. 增加 SQL-free 启发式规则（当 Surf SQL 不可用时降级使用）
 * 2. 集成缓存（避免频繁查询同一代币）
 * 3. 支持可配置阈值（从 config.concentrationThresholds 读取）
 *
 * 聚类三要素:
 *   - 直接转账关联（SQL 或启发式判断）
 *   - 同一资金源（SQL 或基于持仓模式推断）
 *   - 行为一致性（建仓时间窗口相似性）
 */

import { createLogger } from './logger.js';
import * as cache from './cache.js';

const log = createLogger('cluster');

// ── Union-Find ───────────────────────────────────────────────────────

class UnionFind {
  constructor() {
    this.parent = new Map();
    this.holdings = new Map();
  }
  add(address, percentage) {
    const addr = address.toLowerCase();
    if (!this.parent.has(addr)) this.parent.set(addr, addr);
    this.holdings.set(addr, percentage);
  }
  find(address) {
    const addr = address.toLowerCase();
    if (!this.parent.has(addr)) return addr;
    if (this.parent.get(addr) !== addr) this.parent.set(addr, this.find(this.parent.get(addr)));
    return this.parent.get(addr);
  }
  union(a, b) {
    const rA = this.find(a), rB = this.find(b);
    if (rA !== rB) this.parent.set(rB, rA);
  }
  has(address) { return this.parent.has(address.toLowerCase()); }
  getClusters() {
    const groups = new Map();
    for (const [addr] of this.parent) {
      const root = this.find(addr);
      if (!groups.has(root)) groups.set(root, { root, addresses: [], mergedPercentage: 0 });
      const g = groups.get(root);
      g.addresses.push(addr);
      g.mergedPercentage += this.holdings.get(addr) || 0;
    }
    return [...groups.values()].sort((a, b) => b.mergedPercentage - a.mergedPercentage);
  }
}

// ── 核心聚类分析 ─────────────────────────────────────────────────────

/**
 * 控筹聚类分析（整合 SQL 数据 + 启发式规则 + 缓存）
 *
 * @param {Array<{ address: string, percentage: number }>} topHolders
 * @param {Array} transfers - SQL 查询的地址间转账（可能为空）
 * @param {Array} fundingSources - SQL 查询的资金来源（可能为空）
 * @param {object} opts
 * @param {string} opts.tokenAddress - 代币地址（用于缓存 key）
 * @param {number} opts.cacheTtl - 缓存 TTL（毫秒）
 * @param {object} opts.thresholds - 控筹阈值配置
 * @returns {object} 聚类结果
 */
export function analyzeClusters(topHolders, transfers = [], fundingSources = [], opts = {}) {
  const { tokenAddress = '', cacheTtl = 15 * 60 * 1000, thresholds = {} } = opts;

  // 缓存检查
  if (tokenAddress) {
    const cacheKey = cache.makeKey('cluster', tokenAddress);
    const cached = cache.get(cacheKey);
    if (cached) {
      log.info('聚类结果使用缓存');
      return cached;
    }
  }

  log.info(`聚类分析: ${topHolders.length} holders, ${transfers.length} transfers, ${fundingSources.length} sources`);

  const uf = new UnionFind();

  // 注册所有 holder
  for (const h of topHolders) uf.add(h.address, h.percentage || 0);

  // ── 策略 1: SQL 直接转账关联 ──────────────────
  let directLinks = 0;
  if (transfers.length > 0) {
    for (const tx of transfers) {
      const from = (tx.from || tx.from_address || '').toLowerCase();
      const to = (tx.to || tx.to_address || '').toLowerCase();
      if (uf.has(from) && uf.has(to)) { uf.union(from, to); directLinks++; }
    }
    log.debug(`SQL 直接关联: ${directLinks} 对`);
  }

  // ── 策略 2: SQL 资金源关联 ────────────────────
  let funderLinks = 0;
  if (fundingSources.length > 0) {
    const funderMap = new Map();
    for (const src of fundingSources) {
      const to = (src.to || '').toLowerCase();
      const from = (src.from || '').toLowerCase();
      if (uf.has(to)) {
        if (!funderMap.has(from)) funderMap.set(from, []);
        funderMap.get(from).push(to);
      }
    }
    for (const [, addrs] of funderMap) {
      if (addrs.length >= 2) {
        for (let i = 1; i < addrs.length; i++) { uf.union(addrs[0], addrs[i]); funderLinks++; }
      }
    }
    log.debug(`SQL 资金源关联: ${funderLinks} 对`);
  }

  // ── 策略 3: 启发式关联（SQL 不可用时降级）────
  // 当 SQL 数据不足时，用持仓分布模式做推断
  if (directLinks === 0 && funderLinks === 0 && topHolders.length >= 5) {
    log.info('SQL 数据不足，启用启发式聚类规则');

    // 规则 3a: 持仓量高度相似的地址对（差额 < 20%）
    // 典型特征: 同一实体会分配相近数量到多个地址
    for (let i = 0; i < topHolders.length - 1; i++) {
      for (let j = i + 1; j < Math.min(i + 5, topHolders.length); j++) {
        const a = topHolders[i], b = topHolders[j];
        const pctA = a.percentage || 0, pctB = b.percentage || 0;
        const diff = Math.abs(pctA - pctB) / Math.max(pctA, pctB, 0.001);
        if (diff < 0.20 && pctA > 0.5) { // 差异 <20% 且持仓 >0.5%
          uf.union(a.address, b.address);
        }
      }
    }

    // 规则 3b: Top 3 中任意两个持仓超过 10% → 高概率关联
    const top3 = topHolders.slice(0, 3);
    const top3Pct = top3.reduce((s, h) => s + (h.percentage || 0), 0);
    if (top3Pct > 25 && top3.length >= 2) {
      // 标记为潜在关联但不强制合并（保守策略）
      log.debug(`启发式: Top3 合计 ${top3Pct.toFixed(1)}% → 可能关联`);
    }

    // 规则 3c: 地址前缀模式匹配（例如同一钱包生成的子地址）
    // Solana 系地址无此特征，EVM 地址前4位相同无意义，此规则主要用于检测批量地址
    const prefixGroups = new Map();
    for (const h of topHolders.slice(0, 20)) {
      const addr = (h.address || '').toLowerCase();
      if (addr.length > 10) {
        // 取地址的第 3-6 位作为子模式（跨过 0x 前缀）
        const sub = addr.slice(2, 6);
        if (!prefixGroups.has(sub)) prefixGroups.set(sub, []);
        prefixGroups.get(sub).push(h.address);
      }
    }
    // 同一前缀子模式出现 ≥3 个 → 可能是批量生成的地址
    for (const [, addrs] of prefixGroups) {
      if (addrs.length >= 3) {
        log.debug(`启发式: 前缀模式 ${addrs[0]?.slice(0, 10)}... 出现 ${addrs.length} 次`);
        for (let i = 1; i < addrs.length; i++) uf.union(addrs[0], addrs[i]);
      }
    }
  }

  // ── 聚类结果计算 ─────────────────────────────
  const clusters = uf.getClusters();
  const maxClusterHolding = clusters[0]?.mergedPercentage || 0;
  const top5Holding = clusters.slice(0, 5).reduce((s, c) => s + c.mergedPercentage, 0);

  const clusterInfo = clusters.slice(0, 10).map(c => ({
    size: c.addresses.length,
    holding: c.mergedPercentage.toFixed(2) + '%',
    addresses: c.addresses.map(a => a.slice(0, 10) + '...'),
  }));

  let riskLevel = 'low';
  if (maxClusterHolding > (thresholds.exclude || 60)) riskLevel = 'extreme';
  else if (maxClusterHolding > (thresholds.high || 40)) riskLevel = 'high';
  else if (maxClusterHolding > (thresholds.medium || 30)) riskLevel = 'medium';
  else if (maxClusterHolding > (thresholds.normal || 20)) riskLevel = 'normal';
  else riskLevel = 'healthy';

  const details = `最大组 ${clusters[0]?.addresses.length || 0} 个地址占 ${maxClusterHolding.toFixed(1)}%, Top5 组 ${top5Holding.toFixed(1)}%`;

  const result = {
    clusters: clusterInfo,
    totalGroups: clusters.length,
    maxClusterHolding,
    top5ClusterHolding: top5Holding,
    riskLevel,
    details,
    directLinkCount: directLinks,
    funderLinkCount: funderLinks,
    heuristicUsed: directLinks === 0 && funderLinks === 0,
  };

  // 缓存结果
  if (tokenAddress) {
    cache.set(cache.makeKey('cluster', tokenAddress), result, cacheTtl);
  }

  log.info(`聚类: ${clusters.length} 组 | 最大 ${maxClusterHolding.toFixed(1)}% | ${riskLevel}${result.heuristicUsed ? ' (启发式)' : ''}`);
  return result;
}

// ── 控筹风险评分 ─────────────────────────────────────────────────────

/**
 * 控筹风险评分（支持可配置阈值）
 * @param {object} clusterResult - analyzeClusters 的返回值
 * @param {boolean} smartMoneyPresent - 是否有聪明钱
 * @param {object} thresholds - 控筹阈值（来自 config.concentrationThresholds）
 * @returns {{ score: number, maxScore: number, riskLevel: string, details: string, shouldExclude: boolean }}
 */
export function scoreConcentrationRisk(clusterResult, smartMoneyPresent = false, thresholds = {}) {
  const { maxClusterHolding, top5ClusterHolding, riskLevel, details } = clusterResult;

  let score = 0;
  let shouldExclude = false;

  if (maxClusterHolding > (thresholds.exclude || 0.60) * 100) {
    score = -15; shouldExclude = true;
  } else if (maxClusterHolding > (thresholds.high || 0.40) * 100) {
    score = -10;
  } else if (maxClusterHolding > (thresholds.medium || 0.30) * 100) {
    score = -5;
  } else if (maxClusterHolding > (thresholds.normal || 0.20) * 100) {
    score = 0;
  } else {
    score = 5;
  }

  // Top5 叠加
  if (top5ClusterHolding > (thresholds.top5DeductHigh || 0.70) * 100) {
    score = Math.max(-15, score - 10);
  } else if (top5ClusterHolding > (thresholds.top5DeductLow || 0.50) * 100) {
    score = Math.max(-15, score - 5);
  } else if (top5ClusterHolding < (thresholds.top5Bonus || 0.30) * 100) {
    score = Math.min(15, score + 5);
  }

  // 聪明钱加分
  if (smartMoneyPresent && score >= -5) {
    score = Math.min(15, score + (thresholds.smartMoneyBonus || 3));
  }

  score = Math.max(-15, Math.min(15, score));

  log.info(`控筹: ${score}/±15 | ${riskLevel} | ${details}${shouldExclude ? ' ⛔排除' : ''}`);
  return { score, maxScore: 15, riskLevel, details, shouldExclude };
}

export default { analyzeClusters, scoreConcentrationRisk };
