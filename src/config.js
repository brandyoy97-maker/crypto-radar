/**
 * config.js — 妖币监控雷达 配置中心 v2
 *
 * 从多层配置源加载设置（优先级从高到低）:
 * 1. 环境变量 (.env)
 * 2. thresholds.json（可热更新的阈值）
 * 3. lists.json（黑名单/白名单）
 * 4. 代码默认值
 */

import { existsSync, readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, '..', '.env');
const THRESHOLDS_FILE = resolve(__dirname, '..', 'thresholds.json');
const LISTS_FILE = resolve(__dirname, '..', 'lists.json');

// ── .env 加载 ────────────────────────────────────────────────────────

if (existsSync(envPath)) {
  const content = readFileSync(envPath, 'utf-8');
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

// ── JSON 配置加载（支持热更新）─────────────────────────────────────────

/**
 * 安全读取 JSON 文件
 * @param {string} filePath
 * @returns {object|null}
 */
function readJsonFile(filePath) {
  try {
    if (existsSync(filePath)) return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch { /* ignore parse errors, use defaults */ }
  return null;
}

/**
 * 获取当前配置（每次调用重新读取 JSON，支持热更新）
 */
export function getConfig() {
  const thresholds = readJsonFile(THRESHOLDS_FILE) || {};
  const lists = readJsonFile(LISTS_FILE) || {};

  // 快速过滤阈值
  const filter = thresholds['快速过滤'] || {};
  // 评级门槛
  const grades = thresholds['评级门槛'] || {};
  // 逼空阈值
  const squeezeThresholds = thresholds['模块C_逼空前兆_满分30'] || {};
  // 控筹阈值
  const concThresholds = thresholds['模块D_控筹风险_满分正负15'] || {};
  // 扫描配置
  const scanConfig = thresholds['扫描'] || {};

  return Object.freeze({
    // Telegram
    telegram: {
      token: process.env.TELEGRAM_BOT_TOKEN || '',
      chatId: process.env.TELEGRAM_CHAT_ID || '',
      enabled: process.env.TELEGRAM_ENABLED === 'true',
    },

    // 飞书 Webhook
    feishu: {
      webhookUrl: process.env.FEISHU_WEBHOOK_URL || '',
      enabled: process.env.FEISHU_ENABLED === 'true',
    },

    // 飞书 lark-cli（直接发送消息）
    lark: {
      enabled: process.env.LARK_CLI_ENABLED === 'true',
      chatId: process.env.LARK_CHAT_ID || '',       // 群聊 ID (oc_xxx)
      userId: process.env.LARK_USER_ID || '',        // 用户 ID (ou_xxx)，与 chatId 二选一
    },

    // OKX
    okx: {
      profile: process.env.OKX_PROFILE || 'default',
      demoMode: process.env.OKX_DEMO_MODE === 'true',
    },

    // 跨交易所对比
    exchange: {
      enabled: process.env.EXCHANGE_COMPARE_ENABLED !== 'false',
      bitgetApiKey: process.env.BITGET_API_KEY || '',
      binanceApiKey: process.env.BINANCE_API_KEY || '',
    },

    // Surf
    surf: {
      dailyBudget: parseInt(process.env.SURF_DAILY_BUDGET || '300', 10),
      enabled: process.env.SURF_ENABLED !== 'false',
    },

    // Dashboard
    dashboard: {
      port: parseInt(process.env.DASHBOARD_PORT || '3456', 10),
      enabled: process.env.DASHBOARD_ENABLED !== 'false',
    },

    // 扫描参数（从 thresholds.json 读取，支持热更新）
    scan: {
      intervalMinutes: scanConfig['间隔_分钟'] || parseInt(process.env.SCAN_INTERVAL_MINUTES || '30', 10),
      maxCandidates: scanConfig['每次最多评分候选数'] || parseInt(process.env.MAX_CANDIDATES || '5', 10),
      minMarketCap: filter['最低市值_USD'] || parseInt(process.env.MIN_MARKET_CAP || '1000000', 10),
      minVolume24h: filter['最低24h交易量_USD'] || parseInt(process.env.MIN_VOLUME_24H || '100000', 10),
      maxConcentration: filter['最大控筹合并率'] || parseFloat(process.env.MAX_CONCENTRATION || '0.60'),
      alertMinGrade: scanConfig['触发警报最低等级'] || process.env.ALERT_MIN_GRADE || 'A',
      cacheTtlMinutes: scanConfig['数据缓存有效期_分钟'] || 15,
    },

    // 评级门槛（支持热更新）
    gradeThresholds: {
      S: grades['S级_立即行动'] || 80,
      A: grades['A级_高度关注'] || 60,
      B: grades['B级_持续观察'] || 40,
    },

    // 逼空评分阈值（支持热更新）
    squeezeThresholds: {
      fundingRate: squeezeThresholds['资金费率阈值'] || {},
      oi: squeezeThresholds['OI评分'] || {},
      lsRatio: squeezeThresholds['多空比评分'] || {},
      liquidation: squeezeThresholds['爆仓评分'] || {},
      gradeThresholds: squeezeThresholds['逼空等级阈值'] || {},
    },

    // 控筹风险阈值（支持热更新）
    concentrationThresholds: {
      exclude: concThresholds['最大关联组_极端风险_排除'] || 0.60,
      high: concThresholds['最大关联组_高风险'] || 0.40,
      medium: concThresholds['最大关联组_中等风险'] || 0.30,
      normal: concThresholds['最大关联组_正常'] || 0.20,
      top5DeductHigh: concThresholds['Top5关联组_额外扣分线'] || 0.70,
      top5DeductLow: concThresholds['Top5关联组_额外扣分线2'] || 0.50,
      top5Bonus: concThresholds['Top5关联组_加分线'] || 0.30,
      smartMoneyBonus: concThresholds['聪明钱流入_额外加分'] || 3,
    },

    // 黑名单/白名单
    lists: {
      blacklistedAddresses: new Set(
        (lists['黑名单_地址'] || []).filter(a => !a.startsWith('//'))
      ),
      blacklistedTokens: new Set(
        (lists['黑名单_代币'] || []).filter(t => !t.startsWith('//'))
      ),
      smartMoneyWallets: new Set([
        ...(lists['smartMoneyWallets'] || []).filter(a => !a.startsWith('//')),
        ...(lists['白名单_聪明钱地址'] || []).filter(a => !a.startsWith('//')),
      ]),
      highReputationDeployers: new Set(
        (lists['highReputationDeployers'] || []).filter(a => !a.startsWith('//'))
      ),
      // 保留旧字段兼容
      whitelistedSmartMoney: new Set([
        ...(lists['smartMoneyWallets'] || []).filter(a => !a.startsWith('//')),
        ...(lists['白名单_聪明钱地址'] || []).filter(a => !a.startsWith('//')),
      ]),
      priorityTokens: new Set(
        (lists['白名单_优先监控代币'] || []).filter(t => !t.startsWith('//'))
      ),
      excludedSymbols: new Set(
        (filter['排除主流币'] || ['BTC','ETH','BNB','SOL','XRP','ADA','DOGE'])
      ),
      dedupHours: lists['已监控_去重_小时'] || 4,
    },

    // 日志
    log: {
      level: process.env.LOG_LEVEL || 'info',
      dir: process.env.LOG_DIR || resolve(__dirname, '..', 'logs'),
    },

    // Tier 1 轻扫参数（v3.0）
    tier1: {
      maxCandidates: parseInt(process.env.TIER1_MAX_CANDIDATES || '60', 10),
      anomalyThreshold: 3, // 异常信号数 ≥ 此值时进入 Tier 2
    },

    // 异常检测阈值
    anomalyThresholds: {
      volumeMultiplier: 5,      // 成交量倍数异常 (>5x)
      frDeltaAbs: 0.0005,       // |ΔFR| > 0.05%/8h
      oiSurgePct: 20,           // OI 激增 >20%/24h
      priceFlashPct: 10,        // 价格闪动 >10%/1h
      sentimentReversal: true,  // 情绪反转检测
      concentrationPct: 30,     // 筹码集中度 >30%
      crossSignalMin: 3,        // 跨信号汇聚阈值
      smartMoneyBuyCountCritical: 3,  // ≥3 个 Smart Money 买入 → critical
      smartMoneyBuyCountHigh: 2,      // ≥2 → high
      smartMoneyBuyCountMedium: 1,    // ≥1 → medium
      smartMoneyVolumeHigh: 100000,   // Smart Money 累计买入 ≥$100K → high
      smartMoneyQuality: {            // v3.5: 高质量 SM 共识阈值
        weightedLong: parseInt(process.env.SM_QUALITY_WEIGHTED_LONG || '60', 10),
        avgWinRate: parseInt(process.env.SM_QUALITY_AVG_WIN_RATE || '70', 10),
        holdingTraders: parseInt(process.env.SM_QUALITY_HOLDING_TRADERS || '3', 10),
      },
    },

    // Smart Money 配置
    smartMoney: {
      enabled: process.env.SMART_MONEY_ENABLED !== 'false',
      chain: process.env.SMART_MONEY_CHAIN || 'ethereum',
      detectionHours: parseInt(process.env.SMART_MONEY_HOURS || '24', 10),
      minBuyUsd: parseInt(process.env.SMART_MONEY_MIN_BUY_USD || '100', 10),
      syncIntervalHours: parseInt(process.env.SMART_MONEY_SYNC_HOURS || '24', 10),
    },

    // Smart Money 质量阈值（v3.5）
    smartMoneyQuality: {
      weightedLong: parseInt(process.env.SM_QUALITY_WEIGHTED_LONG || '60', 10),    // 资金加权多头比 ≥60%
      avgWinRate: parseInt(process.env.SM_QUALITY_AVG_WIN_RATE || '70', 10),        // SM 平均胜率 ≥70%
      holdingTraders: parseInt(process.env.SM_QUALITY_HOLDING_TRADERS || '3', 10),  // 持仓 SM 数 ≥3
      consensusEnabled: process.env.SM_CONSENSUS_ENABLED !== 'false',
    },

    // LLM 配置（DeepSeek v4）
    claude: {
      apiKey: process.env.DEEPSEEK_API_KEY || '',
      model: process.env.DEEPSEEK_MODEL || 'deepseek-v4-flash',
      maxMonthlyCalls: parseInt(process.env.LLM_MAX_MONTHLY_CALLS || '500', 10),
      baseUrl: 'https://api.deepseek.com/v1',
    },

    // 每日总结配置
    dailySummary: {
      hourGMT8: 8,   // GMT+8 08:00 = GMT 00:00
      topN: 10,
    },
  });
}

export default getConfig;
