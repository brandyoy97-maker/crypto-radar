/**
 * surf-fetcher.js — Surf Skill 数据获取模块
 *
 * 封装 Surf CLI 命令，提供链上数据、社交数据、交易所衍生品数据查询。
 * 内置每日额度追踪，防止超用免费 credits。
 *
 * 依赖: 全局安装的 surf CLI
 * 链名映射: eth→ethereum, sol→solana, arb→arbitrum, bnb→bsc
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { createLogger } from './logger.js';

const execAsync = promisify(exec);
const log = createLogger('surf');

// ── 链名映射（Surf 要求全称）─────────────────────────────────────────
const CHAIN_MAP = {
  eth: 'ethereum', sol: 'solana', arb: 'arbitrum',
  op: 'optimism', bnb: 'bsc', matic: 'polygon',
  ava: 'avalanche', ftm: 'fantom', base: 'base',
};

/** 标准化链名 */
function normalizeChain(chain) {
  return CHAIN_MAP[chain.toLowerCase()] || chain.toLowerCase();
}

// ── 额度追踪 ─────────────────────────────────────────────────────────

let creditsUsedToday = 0;
let creditsResetDate = new Date().toISOString().slice(0, 10);
let dailyBudget = parseInt(process.env.SURF_DAILY_BUDGET || '300', 10);

/**
 * 设置每日预算（由 config.js 调用，覆盖 .env 值）
 * @param {number} budget
 */
export function setDailyBudget(budget) {
  dailyBudget = budget;
}

/**
 * 检查并重置每日额度计数器
 * @param {number} budget - 每日预算
 */
function checkBudgetReset(budget) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== creditsResetDate) {
    log.info(`Surf 额度已重置: 昨日使用 ${creditsUsedToday}, 今日预算 ${budget}`);
    creditsUsedToday = 0;
    creditsResetDate = today;
  }
}

/**
 * 获取今日已用 credits
 * @returns {number}
 */
export function getCreditsUsed() {
  return creditsUsedToday;
}

// ── 通用执行器 ────────────────────────────────────────────────────────

/**
 * 执行 Surf CLI 命令
 * @param {string} args - 命令参数（不含 surf 前缀）
 * @param {{ budget?: number, timeout?: number }} opts
 * @returns {Promise<any>} Surf API 返回的 data 字段
 */
async function surfExec(args, { budget: budgetOverride, timeout = 30000 } = {}) {
  const budget = budgetOverride ?? dailyBudget;
  checkBudgetReset(budget);

  // 额度检查
  if (creditsUsedToday >= budget) {
    log.warn(`Surf 每日额度已用尽 (${creditsUsedToday}/${budget})，跳过查询`);
    return null;
  }

  const cmd = `surf ${args} --json`;
  log.debug('执行:', cmd);

  try {
    const { stdout, stderr } = await execAsync(cmd, {
      maxBuffer: 10 * 1024 * 1024,
      timeout,
      shell: '/bin/zsh',
    });

    if (!stdout?.trim()) {
      log.debug('Surf 返回空数据:', args);
      return null;
    }

    const result = JSON.parse(stdout.trim());

    // 额度追踪
    if (result.meta?.credits_used) {
      creditsUsedToday += result.meta.credits_used;
      log.debug(`Surf credits: +${result.meta.credits_used}, 今日累计: ${creditsUsedToday}/${budget}`);
    }

    // 错误处理
    if (result.error) {
      const code = result.error.code || '';
      if (code === 'FREE_QUOTA_EXHAUSTED') {
        creditsUsedToday = budget; // 标记已用尽
        log.warn('Surf 免费额度已用尽，跳过后续链上查询');
      }
      log.warn(`Surf 错误 [${code}]:`, result.error.message || '');
      return null;
    }

    return result.data ?? result;
  } catch (err) {
    if (err instanceof SyntaxError) {
      log.error('Surf 返回非 JSON:', err.message);
      return null;
    }
    if (err.killed) {
      log.warn('Surf 查询超时:', args.slice(0, 80));
      return null;
    }
    throw err;
  }
}

/**
 * 执行 Surf On-Chain SQL 查询
 * @param {string} sql - SQL 查询语句（不需要加 agent. 前缀，函数会自动加）
 * @param {{ budget?: number }} opts
 * @returns {Promise<Array|null>}
 */
async function surfSQL(sql, opts = {}) {
  // 确保 agent. 前缀
  // 自动给未带 agent. 前缀的链上表名加前缀
  const prefixedSql = sql.replace(/(?<![\w.])(?:(?:ethereum|solana|arbitrum|optimism|bsc|polygon|avalanche|fantom|base|tron|hyperevm|tempo)_)?(?:dex_trades|transfers|erc20|prices_day|tvl_daily|yields_daily|chain_daily|contract_calls_daily|contract_deployments|dex_base_trades|prices_dex)(?![\w])/g, (match) => {
    return match.startsWith('agent.') ? match : `agent.${match}`;
  });

  const budget = opts.budget ?? dailyBudget;
  checkBudgetReset(budget);
  if (creditsUsedToday >= budget) return null;

  const sqlJson = JSON.stringify({ sql: prefixedSql });
  const cmd = `echo '${sqlJson.replace(/'/g, "'\\''")}' | surf onchain-sql --json`;
  log.debug('SQL:', sql.slice(0, 120));

  try {
    const { stdout } = await execAsync(cmd, {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 35000, // SQL 允许稍长超时
      shell: '/bin/zsh',
    });

    if (!stdout?.trim()) return null;

    const result = JSON.parse(stdout.trim());

    if (result.meta?.credits_used) {
      creditsUsedToday += result.meta.credits_used;
    }

    if (result.error) {
      log.warn('Surf SQL 错误:', result.error.message);
      return null;
    }

    return result.data ?? null;
  } catch (err) {
    if (err.killed) {
      log.warn('Surf SQL 查询超时 (30s)');
      return null;
    }
    log.warn('Surf SQL 失败:', err.message?.slice(0, 100));
    return null;
  }
}

// ── Token 数据 ───────────────────────────────────────────────────────

/**
 * 获取 Token 排名（候选池发现）
 * @param {object} opts
 * @param {string} opts.category - 类别如 "meme"
 * @param {string} opts.sortBy - 排序字段如 "change_24h", "market_cap"
 * @param {number} opts.limit
 * @returns {Promise<Array>}
 */
export async function getTokenRankings({ category = 'MEME', sortBy = 'change_24h', limit = 50 } = {}) {
  // Surf market-ranking: category 枚举必须大写 (MEME, AI, L1, L2, DEFI...)
  return surfExec(`market-ranking --category ${category.toUpperCase()} --sort-by ${sortBy} --limit ${limit}`) ?? [];
}

/**
 * 获取 Token Holders（Top N 持仓地址）
 * @param {string} address - 代币合约地址
 * @param {string} chain - 链名
 * @param {number} limit - 获取前 N 个 holder
 * @param {number} budget
 * @returns {Promise<Array<{ address: string, balance: number, percentage: number }>>}
 */
export async function getTokenHolders(address, chain = 'ethereum', limit = 100, budget = 30) {
  const c = normalizeChain(chain);
  const data = await surfExec(
    `token-holders --address ${address} --chain ${c} --limit ${limit}`,
    { budget }
  );
  return Array.isArray(data) ? data : [];
}

/**
 * 获取 Token DEX 交易历史
 * @param {string} address
 * @param {string} chain
 * @param {number} limit
 * @param {number} budget
 * @returns {Promise<Array>}
 */
export async function getTokenDexTrades(address, chain = 'ethereum', limit = 200, budget = 30) {
  const c = normalizeChain(chain);
  return surfExec(
    `token-dex-trades --address ${address} --chain ${c} --limit ${limit}`,
    { budget }
  ) ?? [];
}

/**
 * 获取 Token 转账历史
 * @param {string} address
 * @param {string} chain
 * @param {number} limit
 * @param {number} budget
 * @returns {Promise<Array>}
 */
export async function getTokenTransfers(address, chain = 'ethereum', limit = 200, budget = 30) {
  const c = normalizeChain(chain);
  return surfExec(
    `token-transfers --address ${address} --chain ${c} --limit ${limit}`,
    { budget }
  ) ?? [];
}

// ── 钱包分析 ─────────────────────────────────────────────────────────

/**
 * 批量获取钱包标签（用于聪明钱识别）
 * @param {string[]} addresses - 地址数组
 * @param {number} budget
 * @returns {Promise<Array<{ address: string, labels: string[] }>>}
 */
export async function getWalletLabels(addresses, budget = 30) {
  // Surf wallet-labels-batch 接受逗号分隔的地址列表
  const addrStr = addresses.slice(0, 100).join(',');
  const data = await surfExec(
    `wallet-labels-batch --addresses "${addrStr}"`,
    { budget }
  );
  return Array.isArray(data) ? data : [];
}

/**
 * 获取钱包详细信息
 * @param {string} address
 * @param {string} chain
 * @param {number} budget
 * @returns {Promise<object|null>}
 */
export async function getWalletDetail(address, chain = 'ethereum', budget = 30) {
  const c = normalizeChain(chain);
  return surfExec(`wallet-detail --address ${address} --chain ${c}`, { budget });
}

/**
 * 获取钱包转账记录
 * @param {string} address
 * @param {string} chain
 * @param {string} flow - "in" | "out"
 * @param {number} limit
 * @param {number} budget
 */
export async function getWalletTransfers(address, chain = 'ethereum', flow = 'in', limit = 50, budget = 30) {
  const c = normalizeChain(chain);
  return surfExec(
    `wallet-transfers --address ${address} --chain ${c} --flow ${flow} --limit ${limit}`,
    { budget }
  ) ?? [];
}

// ── 社交数据 ─────────────────────────────────────────────────────────
// 注意: 以下社交函数已被 OKX v1.3.1 news 命令替代，标记为 deprecated
// 保留作为兜底，当 OKX 数据不可用时仍可使用（但消耗 Surf credits）

/** @deprecated 使用 okx.getCoinSentiment() 替代 */
export async function getSocialRanking(limit = 100, timeRange = '7d', budget = 30) {
  return surfExec(`social-ranking --limit ${limit} --time-range ${timeRange}`, { budget }) ?? [];
}

/** @deprecated 使用 okx.getCoinTrend() 替代 */
export async function getMindshare(query, interval = 'day', from, budget = 30) {
  const args = `social-mindshare --q "${query}" --interval ${interval}`;
  const fullArgs = from ? `${args} --from ${from}` : args;
  return surfExec(fullArgs, { budget }) ?? [];
}

/** @deprecated 使用 okx.getCoinSentiment() 替代 */
export async function getSentiment(query, budget = 30) {
  return surfExec(`social-sentiment --q "${query}"`, { budget });
}

/** @deprecated 使用 okx.getSentimentRank() 替代 */
export async function getSmartFollowerCount(query, limit = 30, budget = 30) {
  return surfExec(`social-smart-followers-history --q "${query}" --limit ${limit}`, { budget }) ?? [];
}

/** @deprecated 使用 okx.getNewsSearch() 替代 */
export async function getSocialPostSearch(query, limit = 50, budget = 30) {
  return surfExec(`search-social-posts --q "${query}" --limit ${limit}`, { budget }) ?? [];
}

// ── 交易所衍生品数据 ─────────────────────────────────────────────────
// 注意: 以下衍生品函数已被 OKX v1.3.1 market 命令替代，标记为 deprecated
// 保留作为兜底（但消耗 Surf credits）

/** @deprecated 使用 okx.getFundingRateHistory() 替代 */
export async function getFundingRateHistory(pair, limit = 30, budget = 30) {
  return surfExec(
    `exchange-funding-rate-history --pair ${pair} --limit ${limit}`,
    { budget }
  ) ?? [];
}

/** @deprecated OKX v1.3.1 暂无直接替代，但可用 oi-history + funding-rate 推断 */
export async function getLongShortRatio(pair, interval = '8h', limit = 30, budget = 30) {
  return surfExec(
    `exchange-long-short-ratio --pair ${pair} --interval ${interval} --limit ${limit}`,
    { budget }
  ) ?? [];
}

/** @deprecated 使用 okx.getOiHistory() 替代 */
export async function getPerpSnapshot(pair, budget = 30) {
  return surfExec(`exchange-perp-snapshot --pair ${pair}`, { budget });
}

/** @deprecated OKX trades + oi-history 可推断爆仓情况 */
export async function getLiquidationChart(symbol, interval = '1h', limit = 168, budget = 30) {
  return surfExec(
    `market-liquidation-chart --symbol ${symbol} --interval ${interval} --limit ${limit}`,
    { budget }
  ) ?? [];
}

/** @deprecated OKX trades 可推断大额爆仓 */
export async function getLargeLiquidations(symbol, minAmount = 100000, budget = 30) {
  return surfExec(
    `market-liquidation-order --symbol ${symbol} --min-amount ${minAmount}`,
    { budget }
  ) ?? [];
}

// ── On-Chain SQL ─────────────────────────────────────────────────────

/**
 * 查询 DEX 交易聚合统计（用于活跃地址分析）
 * @param {string} tokenAddress
 * @param {string} chain
 * @param {number} days - 查询天数
 * @param {number} budget
 * @returns {Promise<Array<{block_date, active_senders, trade_count, volume_usd}>>}
 */
export async function getDexAggregated(tokenAddress, chain = 'ethereum', days = 7, budget = 30) {
  const table = `agent.${normalizeChain(chain)}_dex_trades`;
  const sql = `
    SELECT
      block_date,
      count(DISTINCT taker) as active_traders,
      count(*) as trade_count,
      sum(amount_usd) as volume_usd
    FROM ${table}
    WHERE (token_bought_address = '${tokenAddress}' OR token_sold_address = '${tokenAddress}')
      AND block_date >= today() - INTERVAL ${days} DAY
    GROUP BY block_date
    ORDER BY block_date DESC
    LIMIT ${days}
  `.trim();

  return surfSQL(sql, { budget }) ?? [];
}

/**
 * 查询地址间转账关系（用于控筹聚类分析）
 * @param {string[]} holderAddresses - Top holder 地址列表
 * @param {string} tokenAddress - 代币合约地址
 * @param {string} chain
 * @param {number} budget
 * @returns {Promise<Array<{from, to, transfer_count}>>}
 */
export async function getHolderTransferRelations(holderAddresses, tokenAddress, chain = 'ethereum', budget = 30) {
  if (holderAddresses.length === 0) return [];

  const table = `agent.${normalizeChain(chain)}_transfers`;
  const addrList = holderAddresses.map(a => `'${a}'`).join(',');

  // 查询 top holders 之间的相互转账（直接关联证据）
  const sql = `
    SELECT \`from\`, \`to\`, count(*) as transfer_count
    FROM ${table}
    WHERE \`from\` IN (${addrList}) AND \`to\` IN (${addrList})
      AND contract_address = '${tokenAddress}'
      AND block_date >= today() - INTERVAL 90 DAY
    GROUP BY \`from\`, \`to\`
    HAVING transfer_count > 0
    LIMIT 500
  `.trim();

  return surfSQL(sql, { budget }) ?? [];
}

/**
 * 查询 top holders 的首次资金来源（溯源分析）
 * @param {string[]} holderAddresses
 * @param {string} tokenAddress
 * @param {string} chain
 * @param {number} budget
 * @returns {Promise<Array<{to, from, block_date, amount}>>}
 */
export async function getHolderFundingSources(holderAddresses, tokenAddress, chain = 'ethereum', budget = 30) {
  if (holderAddresses.length === 0) return [];

  const table = `agent.${normalizeChain(chain)}_transfers`;
  const addrList = holderAddresses.map(a => `'${a}'`).join(',');

  const sql = `
    SELECT \`to\`, \`from\`, block_date, amount
    FROM ${table}
    WHERE \`to\` IN (${addrList})
      AND contract_address = '${tokenAddress}'
      AND block_date >= today() - INTERVAL 180 DAY
    ORDER BY \`to\`, block_date ASC
    LIMIT 500
  `.trim();

  return surfSQL(sql, { budget }) ?? [];
}

/**
 * 获取价格历史（Surf 方式）
 * @param {string} symbol
 * @param {string} timeRange
 * @param {number} budget
 * @returns {Promise<Array>}
 */
export async function getTokenPriceHistory(symbol, timeRange = '30d', budget = 30) {
  return surfExec(`market-price --symbol ${symbol} --time-range ${timeRange}`, { budget }) ?? [];
}

/**
 * 通过 symbol 在链上查找合约地址
 * 使用 onchain SQL 查询 ethereum_erc20 表
 * @param {string} symbol - 代币符号
 * @param {string} chain - 链名（默认 ethereum）
 * @param {number} budget
 * @returns {Promise<string|null>} 合约地址或 null
 */
export async function resolveTokenAddress(symbol, chain = 'ethereum', budget = 30) {
  const c = normalizeChain(chain);
  const sql = `SELECT contract_address, symbol, name FROM ${c}_erc20 WHERE symbol = '${symbol.toUpperCase()}' LIMIT 1`;
  const rows = await surfSQL(sql, { budget });
  if (Array.isArray(rows) && rows.length > 0 && rows[0].contract_address) {
    log.info(`合约地址解析: ${symbol} → ${rows[0].contract_address}`);
    return rows[0].contract_address;
  }
  return null;
}

// ── Smart Money 聪明钱检测 ─────────────────────────────────────────────

/**
 * 从 Surf search-wallet 获取聪明钱地址列表
 * 通过多关键词搜索 fund/whale/institution 类型钱包
 * 每日同步一次，结果写入 lists.json
 *
 * @param {number} budget
 * @returns {Promise<string[]>} 聪明钱地址数组
 */
export async function getLabeledSmartMoneyWallets(budget = 30) {
  const allAddresses = new Map(); // address → { type, name }

  // 多关键词搜索真实机构/基金/知名交易者
  const queries = [
    'fund', 'capital', 'ventures',
    'wintermute', 'jump trading', 'paradigm', 'a16z',
    'galaxy', 'blocktower', 'dragonfly',
    'smart money', 'whale',
    'binance', 'coinbase', 'okx',
  ];

  // 目标 entity_type
  const wantedTypes = ['fund', 'institution', 'whale', 'defi_protocol'];

  for (const q of queries) {
    try {
      const data = await surfExec(
        `search-wallet --q "${q}" --limit 100 --json`,
        { budget }
      );
      if (Array.isArray(data)) {
        for (const item of data) {
          const addr = item.address;
          if (!addr || addr === 'undefined' || !addr.startsWith('0x')) continue;
          const type = item.entity_type || '';
          const name = item.entity_name || '';

          // 筛选目标类型
          const isWanted = wantedTypes.includes(type)
            || (type === 'individual' && /whale|smart|trader/i.test(name));

          if (isWanted) {
            allAddresses.set(addr.toLowerCase(), { type, name });
          }
        }
      }
    } catch (err) {
      log.debug(`search-wallet "${q}" 失败:`, err.message?.slice(0, 80));
    }
  }

  // 兜底: 用 on-chain SQL 查询近 30 天大额交易者
  if (allAddresses.size < 10) {
    log.info('Surf search-wallet 返回不足，用 SQL 查询高活跃交易者兜底');
    try {
      const sql = `
        SELECT taker, count(*) as trade_count, sum(amount_usd) as total_vol
        FROM ethereum_dex_trades
        WHERE block_date >= today() - INTERVAL 30 DAY
          AND amount_usd > 50000
        GROUP BY taker
        ORDER BY total_vol DESC
        LIMIT 50
      `.trim();
      const rows = await surfSQL(sql, { budget });
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r.taker && r.taker.startsWith('0x')) {
            allAddresses.set(r.taker.toLowerCase(), { type: 'high_volume_trader', name: '' });
          }
        }
      }
    } catch (err) {
      log.warn('SQL 高活跃交易者查询失败:', err.message?.slice(0, 80));
    }
  }

  const addresses = [...allAddresses.keys()];
  // 类型统计
  const typeCounts = {};
  for (const [, v] of allAddresses) typeCounts[v.type] = (typeCounts[v.type] || 0) + 1;
  log.info(`聪明钱地址发现: ${allAddresses.size} 个 (${Object.entries(typeCounts).map(([t,c]) => `${t}:${c}`).join(', ')})`);
  return addresses;
}

/**
 * 将聪明钱地址同步到 lists.json
 * 保留手动添加的地址，只更新自动同步部分
 *
 * @param {string[]} autoAddresses - Surf 自动发现的地址
 */
export async function syncSmartMoneyWalletsToFile(autoAddresses) {
  const { readFileSync, writeFileSync } = await import('fs');
  const { resolve, dirname } = await import('path');
  const { fileURLToPath } = await import('url');
  const __d = dirname(fileURLToPath(import.meta.url));
  const listsFile = resolve(__d, '..', 'lists.json');

  let lists = {};
  try { lists = JSON.parse(readFileSync(listsFile, 'utf-8')); } catch { /* ignore */ }

  // 分离自动同步和手动添加的地址
  const autoPrefix = '// ===== Surf 自动同步';
  const manualPrefix = '// ===== 手动补充';
  const existing = lists.smartMoneyWallets || [];
  const manualAddresses = existing.filter(a =>
    !a.startsWith('//') && !autoAddresses.includes(a)
  );

  lists.smartMoneyWallets = [
    autoPrefix + '的聪明钱地址（勿手动删除本行）=====',
    '// 标签: smart-money, whale, fund, early-adopter',
    `// 最近同步: ${new Date().toISOString().slice(0, 16)}`,
    ...autoAddresses,
    manualPrefix + '的聪明钱地址（加在下面）=====',
    ...manualAddresses,
  ];

  writeFileSync(listsFile, JSON.stringify(lists, null, 2) + '\n', 'utf-8');
  log.info(`聪明钱地址已同步到 lists.json: ${autoAddresses.length} 自动 + ${manualAddresses.length} 手动`);
}

/**
 * 批量检测聪明钱买入活动（Tier 1 高效版）
 * 一次 SQL 查询获取所有聪明钱在近 N 小时的 DEX 买入，按 token 聚合
 * 消耗 2 credits（1 查询 + 1 symbol 解析）
 *
 * @param {string[]} wallets - 聪明钱地址列表
 * @param {string} chain - 链名
 * @param {number} hours - 回溯小时数（实际用 block_date >= today()）
 * @returns {Promise<Map<string, {walletCount, buyCount, totalUsd, maxSingleBuy, lastBuyTime, tokenAddress}>>}
 *   key 是 symbol（大写），value 是聪明钱活动数据
 */
export async function batchDetectSmartMoneyActivity(wallets, chain = 'ethereum', hours = 6) {
  if (wallets.length === 0) return new Map();

  const table = `agent.${normalizeChain(chain)}_dex_trades`;
  const addrList = wallets.slice(0, 200).map(a => `'${a.toLowerCase()}'`).join(',');

  // 聚合查询: 按 token 统计聪明钱买入
  const sql = `
    SELECT
      token_bought_address,
      count(DISTINCT taker) as sm_buyer_count,
      count(*) as buy_count,
      sum(amount_usd) as total_bought_usd,
      max(amount_usd) as max_single_buy,
      max(block_date) as last_buy_time
    FROM ${table}
    WHERE lower(taker) IN (${addrList})
      AND block_date >= today() - INTERVAL 1 DAY
      AND amount_usd > 100
    GROUP BY token_bought_address
    HAVING sm_buyer_count >= 1
    ORDER BY sm_buyer_count DESC, total_bought_usd DESC
    LIMIT 200
  `.trim();

  const rows = await surfSQL(sql);
  if (!Array.isArray(rows) || rows.length === 0) return new Map();

  // token_address → activity
  const tokenMap = new Map();
  for (const r of rows) {
    const addr = r.token_bought_address?.toLowerCase();
    if (addr) {
      tokenMap.set(addr, {
        walletCount: parseInt(r.sm_buyer_count) || 0,
        buyCount: parseInt(r.buy_count) || 0,
        totalUsd: parseFloat(r.total_bought_usd) || 0,
        maxSingleBuy: parseFloat(r.max_single_buy) || 0,
        lastBuyTime: r.last_buy_time,
      });
    }
  }

  // 批量解析 token 地址 → symbol（一次 SQL）
  const addresses = [...tokenMap.keys()];
  const symbolMap = await batchResolveSymbols(addresses, chain);

  // 转为 Map<symbol, activity>
  const result = new Map();
  for (const [addr, activity] of tokenMap) {
    const symbol = symbolMap.get(addr);
    if (symbol) {
      result.set(symbol, { ...activity, tokenAddress: addr });
    } else {
      // 无法解析 symbol 的保留 address 作为 key
      result.set(addr, { ...activity, tokenAddress: addr });
    }
  }

  log.info(`聪明钱批量检测: ${result.size} 个 token 有买入活动`);
  return result;
}

/**
 * 获取单个 token 的聪明钱买入详情（Tier 2 深度用）
 *
 * @param {string} tokenAddress - 代币合约地址
 * @param {string[]} wallets - 聪明钱地址列表
 * @param {string} chain
 * @param {number} hours - 回溯小时数
 * @returns {Promise<{count, buyCount, totalUsd, details}>}
 */
export async function detectSmartMoneyBuys(tokenAddress, wallets, chain = 'ethereum', hours = 6) {
  if (!tokenAddress || wallets.length === 0) return { count: 0, buyCount: 0, totalUsd: 0, details: [] };

  const table = `agent.${normalizeChain(chain)}_dex_trades`;
  const addrList = wallets.slice(0, 200).map(a => `'${a.toLowerCase()}'`).join(',');

  const sql = `
    SELECT
      taker,
      amount_usd,
      block_date,
      token_bought_address
    FROM ${table}
    WHERE lower(taker) IN (${addrList})
      AND lower(token_bought_address) = '${tokenAddress.toLowerCase()}'
      AND block_date >= today() - INTERVAL 1 DAY
      AND amount_usd > 100
    ORDER BY block_date DESC
    LIMIT 100
  `.trim();

  const rows = await surfSQL(sql);
  if (!Array.isArray(rows) || rows.length === 0) {
    return { count: 0, buyCount: 0, totalUsd: 0, details: [] };
  }

  const uniqueWallets = new Set(rows.map(r => r.taker));
  return {
    count: uniqueWallets.size,
    buyCount: rows.length,
    totalUsd: rows.reduce((s, r) => s + (parseFloat(r.amount_usd) || 0), 0),
    details: rows.map(r => ({
      wallet: r.taker,
      amountUsd: parseFloat(r.amount_usd) || 0,
      time: r.block_date,
    })),
  };
}

/**
 * 批量解析合约地址 → symbol
 * @param {string[]} addresses
 * @param {string} chain
 * @returns {Promise<Map<string, string>>} address(lower) → symbol(upper)
 */
async function batchResolveSymbols(addresses, chain = 'ethereum') {
  if (addresses.length === 0) return new Map();

  const c = normalizeChain(chain);
  const addrList = addresses.map(a => `'${a}'`).join(',');

  const sql = `
    SELECT contract_address, symbol
    FROM ${c}_erc20
    WHERE lower(contract_address) IN (${addrList})
    LIMIT ${addresses.length}
  `.trim();

  const rows = await surfSQL(sql);
  const map = new Map();
  if (Array.isArray(rows)) {
    for (const r of rows) {
      if (r.contract_address && r.symbol) {
        map.set(r.contract_address.toLowerCase(), r.symbol.toUpperCase());
      }
    }
  }
  return map;
}

// ── 健康检查 ─────────────────────────────────────────────────────────

/**
 * 验证 Surf CLI 可用
 * @returns {Promise<{ ok: boolean, version?: string, error?: string }>}
 */
export async function healthCheck() {
  try {
    const { stdout } = await execAsync('surf --version 2>/dev/null || surf sync 2>/dev/null', {
      timeout: 10000,
    });
    const version = stdout.trim();
    log.info('Surf CLI 检测通过:', version || '(已安装)');
    return { ok: true, version };
  } catch (err) {
    const error = 'Surf CLI 未安装或不在 PATH 中。请参考 Surf Skill 安装文档。';
    log.error(error);
    return { ok: false, error };
  }
}
